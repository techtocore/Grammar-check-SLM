import { pipeline, env, InterruptableStoppingCriteria } from '@huggingface/transformers';

import {
  buildCorrectionRequest,
  buildMessages,
  buildT5Prompt,
  buildInitialPrompts,
} from '../core/prompt';
import {
  AUTO_MODEL,
  getPreset,
  modelCacheIds,
  resolvePreset,
  MODEL_PRESETS,
  type DType,
  type DTypeConfig,
  type ModelPreset,
} from '../shared/models';
import type { LoadPolicy, ModelStatus, RunnerConfig } from '../shared/messages';
import { createLogger } from '../shared/logger';
import { promptApiLanguageOptions } from '../shared/prompt-language';
import { progressPercentage } from '../shared/progress';
import {
  deleteModelCache,
  listCompletedModelDevices,
  markModelDownloadComplete,
  markModelDownloadStarted,
} from '../shared/model-cache';

interface BrowserGpu {
  requestAdapter(options?: Record<string, unknown>): Promise<object | null>;
}

function gpuApi(): BrowserGpu | undefined {
  return (navigator as Navigator & { gpu?: BrowserGpu }).gpu;
}

// Chromium currently ignores powerPreference on Windows and logs a warning for
// every adapter request. Preserve all useful ONNX options while dropping only
// that ignored field at the native boundary.
function suppressIgnoredWindowsPowerPreference(): void {
  if (!navigator.userAgent.includes('Windows')) return;
  const gpu = gpuApi();
  if (!gpu) return;
  const requestAdapter = gpu.requestAdapter.bind(gpu);
  Object.defineProperty(gpu, 'requestAdapter', {
    configurable: true,
    writable: true,
    value: (options?: Record<string, unknown>): Promise<object | null> => {
      if (!options || !Object.hasOwn(options, 'powerPreference')) return requestAdapter(options);
      const supportedOptions = { ...options };
      delete supportedOptions.powerPreference;
      return requestAdapter(supportedOptions);
    },
  });
}

suppressIgnoredWindowsPowerPreference();

const log = createLogger('backend');

// ---- Configure Transformers.js for the extension environment (once) ----
env.allowLocalModels = false;
env.useBrowserCache = true;
const onnxWasm = env.backends?.onnx?.wasm as
  { wasmPaths?: string; numThreads?: number; proxy?: boolean } | undefined;
if (onnxWasm) {
  onnxWasm.wasmPaths = chrome.runtime.getURL('ort/');
  onnxWasm.numThreads = 1;
  onnxWasm.proxy = false;
}
const onnxWebGPU = env.backends?.onnx?.webgpu as
  { adapter?: object; powerPreference?: 'low-power' | 'high-performance' } | undefined;
if (onnxWebGPU) onnxWebGPU.powerPreference = undefined;

let webGPUAdapter: object | null | undefined;

type Device = ModelStatus['device'];

export interface LoadedBackend {
  label: string;
  modelId: string;
  device: Device;
}

export type ProgressFn = (progress: number, modelId: string, device: Device) => void;

/** A pluggable inference backend used by the Corrector. */
export interface Backend {
  load(config: RunnerConfig, onProgress: ProgressFn, policy?: LoadPolicy): Promise<LoadedBackend>;
  /** Returns the raw model output for one sentence (cleanup happens in the Corrector). */
  generate(sentence: string, signal?: AbortSignal): Promise<string>;
  dispose(): Promise<void>;
}

/** Expected capability miss while Automatic tries its next ready backend. */
export class BackendNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackendNotReadyError';
  }
}

// =====================================================================
// Transformers.js machinery
// =====================================================================

type ChatTurn = { role: string; content: string };
interface GenerationOutputItem {
  generated_text?: string | ChatTurn[];
}
interface TextGenerator {
  (input: string, options?: Record<string, unknown>): Promise<GenerationOutputItem[]>;
  tokenizer: {
    apply_chat_template(messages: unknown, options: Record<string, unknown>): string;
  };
  dispose?(): Promise<void>;
}

const createPipeline = pipeline as unknown as (
  task: string,
  model: string,
  options?: Record<string, unknown>,
) => Promise<TextGenerator>;

export async function detectWebGPU(): Promise<boolean> {
  if (webGPUAdapter !== undefined) return webGPUAdapter !== null;
  try {
    const gpu = gpuApi();
    if (!gpu) {
      webGPUAdapter = null;
      return false;
    }
    webGPUAdapter = (await gpu.requestAdapter()) ?? null;
    if (webGPUAdapter && onnxWebGPU) onnxWebGPU.adapter = webGPUAdapter;
    return webGPUAdapter !== null;
  } catch {
    webGPUAdapter = null;
    return false;
  }
}

function deviceCandidates(pref: RunnerConfig['device'], hasWebGPU: boolean): ('webgpu' | 'wasm')[] {
  if (pref === 'wasm') return ['wasm'];
  if (pref === 'webgpu') return ['webgpu'];
  return hasWebGPU ? ['webgpu', 'wasm'] : ['wasm'];
}

function orderedDeviceCandidates(
  pref: RunnerConfig['device'],
  hasWebGPU: boolean,
  preset: ModelPreset,
  completed: ReadonlySet<'webgpu' | 'wasm'>,
): ('webgpu' | 'wasm')[] {
  const candidates = deviceCandidates(pref, hasWebGPU).filter(
    (device) => !preset.requiresWebGPU || device === 'webgpu',
  );
  if (pref !== 'auto') return candidates;
  return [
    ...candidates.filter((device) => completed.has(device)),
    ...candidates.filter((device) => !completed.has(device)),
  ];
}

type CompletionSnapshot = Record<string, ('webgpu' | 'wasm')[]>;

function cachedPresetVariant(
  preset: ModelPreset,
  candidates: readonly ('webgpu' | 'wasm')[],
  completedByModel: CompletionSnapshot,
): { preset: ModelPreset; completed: Set<'webgpu' | 'wasm'> } | null {
  for (const modelId of modelCacheIds(preset)) {
    const completed = new Set(completedByModel[modelId] ?? []);
    if (candidates.some((device) => completed.has(device))) {
      if (modelId !== preset.modelId) {
        log.info(`Using cached legacy model ${modelId} until ${preset.modelId} is downloaded.`);
      }
      return {
        preset: modelId === preset.modelId ? preset : { ...preset, modelId, legacyModelIds: [] },
        completed,
      };
    }
  }
  return null;
}

async function resolveTransformersTarget(
  config: RunnerConfig,
  hasWebGPU: boolean,
): Promise<{ preset: ModelPreset; completed: Set<'webgpu' | 'wasm'> }> {
  const resolved = resolvePreset(config.model, hasWebGPU && config.device !== 'wasm');
  const catalogue =
    config.model === AUTO_MODEL
      ? [resolved, ...MODEL_PRESETS.filter((preset) => preset.id !== resolved.id)]
      : [resolved];
  const cacheIds = catalogue.flatMap((preset) => modelCacheIds(preset));
  const completedByModel = await listCompletedModelDevices(cacheIds).catch((error: unknown) => {
    log.warn('Could not inspect cached model backends.', error);
    const emptySnapshot: CompletionSnapshot = Object.fromEntries(
      cacheIds.map((modelId) => [modelId, []]),
    );
    return emptySnapshot;
  });

  for (const preset of catalogue) {
    const candidates = deviceCandidates(config.device, hasWebGPU).filter(
      (device) => !preset.requiresWebGPU || device === 'webgpu',
    );
    const cached = cachedPresetVariant(preset, candidates, completedByModel);
    if (cached) {
      if (preset.id !== resolved.id) {
        log.info(`Using already-cached ${preset.label} for automatic model selection.`);
      }
      return cached;
    }
  }
  return { preset: resolved, completed: new Set() };
}

async function recordCompletedModel(preset: ModelPreset, device: 'webgpu' | 'wasm'): Promise<void> {
  try {
    await markModelDownloadComplete(preset.modelId, device);
  } catch (error) {
    log.warn('Could not record the completed model cache.', error);
    return;
  }

  for (const legacyModelId of preset.legacyModelIds ?? []) {
    await deleteModelCache(legacyModelId).catch((error: unknown) =>
      log.warn(`Could not remove superseded model cache ${legacyModelId}.`, error),
    );
  }
}

function dtypeCandidates(preset: ModelPreset, device: 'webgpu' | 'wasm'): DTypeConfig[] {
  const preferred = preset.dtype[device];
  if (typeof preferred !== 'string') return [preferred];
  if (preset.task === 'text2text-generation') {
    return [...new Set<DType>([preferred, device === 'webgpu' ? 'fp16' : 'q8', 'q8'])];
  }
  // Causal LMs can be large — only try memory-frugal quantizations (never fp16/fp32).
  const fallbacks: DType[] = device === 'webgpu' ? ['q4f16', 'q4', 'q8'] : ['q4', 'q8'];
  return [...new Set<DType>([preferred, ...fallbacks])];
}

/** Whether an error looks like an out-of-memory / allocation failure. */
export function isMemoryError(error: unknown): boolean {
  const text = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    text.includes('memory') ||
    text.includes('allocation') ||
    text.includes('array buffer') ||
    text.includes('oom') ||
    text.includes('aborted')
  );
}

const DTYPE_MEMORY_RANK: Record<DType, number> = {
  auto: 100,
  fp32: 32,
  fp16: 16,
  q8: 8,
  q4f16: 5,
  q4: 4,
};

function dtypeMemoryRank(dtype: DTypeConfig): number {
  if (typeof dtype === 'string') return DTYPE_MEMORY_RANK[dtype];
  return Math.max(...Object.values(dtype).map((component) => DTYPE_MEMORY_RANK[component]));
}

function hasSmallerCandidate(candidates: readonly DTypeConfig[], index: number): boolean {
  const current = candidates[index];
  return (
    current !== undefined &&
    candidates
      .slice(index + 1)
      .some((candidate) => dtypeMemoryRank(candidate) < dtypeMemoryRank(current))
  );
}

interface RawProgress {
  status?: string;
  file?: string;
  loaded?: number;
  total?: number;
}

/** Aggregates per-file download progress into a single, monotonic 0–99% value. */
class ProgressAggregator {
  private readonly files = new Map<string, { loaded: number; total: number }>();
  private max = -1;
  private loaded = 0;
  private total = 0;

  constructor(
    private readonly expectedBytes: number,
    private readonly report: (progress: number) => void,
  ) {}

  update(raw: RawProgress): void {
    if (raw.status !== 'progress' && raw.status !== 'done') return;
    const file = raw.file ?? '';
    if (file) {
      const prev = this.files.get(file) ?? { loaded: 0, total: 0 };
      const bytes = typeof raw.loaded === 'number' && Number.isFinite(raw.loaded) ? raw.loaded : 0;
      const size = typeof raw.total === 'number' && Number.isFinite(raw.total) ? raw.total : 0;
      const total = Math.max(size, bytes, prev.total);
      const loaded = raw.status === 'done' ? total : Math.max(bytes, prev.loaded);
      this.loaded += loaded - prev.loaded;
      this.total += total - prev.total;
      this.files.set(file, { loaded, total });
    }
    const denom = Math.max(this.total, this.expectedBytes, 1);
    const percent = Math.min(99, Math.round((this.loaded / denom) * 100));
    if (percent <= this.max) return;
    this.max = percent;
    this.report(percent);
  }
}

function extractText(out: GenerationOutputItem[]): string {
  const first = out[0];
  const gen = first?.generated_text;
  if (typeof gen === 'string') return gen;
  if (Array.isArray(gen)) {
    const last = gen[gen.length - 1];
    if (last && typeof last.content === 'string') return last.content;
  }
  return '';
}

function dtypeLabel(dtype: DTypeConfig): string {
  return typeof dtype === 'string' ? dtype : JSON.stringify(dtype);
}

async function buildPipeline(
  preset: ModelPreset,
  device: 'webgpu' | 'wasm',
  dtype: DTypeConfig,
  onRaw: (raw: RawProgress) => void,
  policy: LoadPolicy = {},
): Promise<TextGenerator> {
  policy.signal?.throwIfAborted();
  if (device === 'webgpu' && onnxWebGPU) {
    onnxWebGPU.powerPreference = undefined;
    if (webGPUAdapter) onnxWebGPU.adapter = webGPUAdapter;
  }
  const progress_callback = (raw: unknown): void => onRaw(raw as RawProgress);
  log.info(`Loading ${preset.modelId} on ${device} (${dtypeLabel(dtype)}).`);
  const previousAllowLocalModels = env.allowLocalModels;
  const previousAllowRemoteModels = env.allowRemoteModels;
  const previousFetch = env.fetch;
  if (policy.cacheOnly) {
    // Pipeline metadata discovery can run before local_files_only takes effect.
    // The runner serializes pipeline creation, including explicit downloads.
    env.allowLocalModels = true;
    env.allowRemoteModels = false;
  }
  if (policy.signal) {
    const signal = policy.signal;
    env.fetch = (input, init) => previousFetch(input, { ...init, signal });
  }
  try {
    const generator = await createPipeline(preset.task, preset.modelId, {
      device,
      dtype,
      progress_callback,
      local_files_only: policy.cacheOnly === true,
    });
    // Some initialization steps don't use fetch and can finish after cancellation.
    if (policy.signal?.aborted) {
      await generator.dispose?.();
      policy.signal.throwIfAborted();
    }
    return generator;
  } finally {
    env.allowLocalModels = previousAllowLocalModels;
    env.allowRemoteModels = previousAllowRemoteModels;
    env.fetch = previousFetch;
  }
}

export class TransformersBackend implements Backend {
  private generator: TextGenerator | null = null;
  private preset: ModelPreset | null = null;

  async load(
    config: RunnerConfig,
    onProgress: ProgressFn,
    policy: LoadPolicy = {},
  ): Promise<LoadedBackend> {
    const hasWebGPU = await detectWebGPU();
    if (config.device === 'webgpu' && !hasWebGPU) {
      throw new Error('WebGPU is not available on this device.');
    }
    const { preset, completed } = await resolveTransformersTarget(config, hasWebGPU);
    let devices = orderedDeviceCandidates(config.device, hasWebGPU, preset, completed);
    if (policy.cacheOnly) devices = devices.filter((device) => completed.has(device));
    if (devices.length === 0) {
      throw new BackendNotReadyError('No compatible local model is fully cached.');
    }
    const expectedBytes = preset.approxDownloadMB * 1024 * 1024;
    let lastError: unknown = new Error('No backend available');

    for (const device of devices) {
      policy.signal?.throwIfAborted();
      if (!policy.cacheOnly && !completed.has(device)) {
        await markModelDownloadStarted(preset.modelId, device);
      }
      const dtypes = dtypeCandidates(preset, device);
      const aggregator = new ProgressAggregator(expectedBytes, (progress) =>
        onProgress(progress, preset.modelId, device),
      );
      for (const [index, dtype] of dtypes.entries()) {
        try {
          const generator = await buildPipeline(
            preset,
            device,
            dtype,
            (raw) => aggregator.update(raw),
            policy,
          );
          this.generator = generator;
          this.preset = preset;
          if (!policy.cacheOnly) await recordCompletedModel(preset, device);
          return { label: preset.label, modelId: preset.modelId, device };
        } catch (error) {
          policy.signal?.throwIfAborted();
          if (error instanceof DOMException && error.name === 'AbortError') throw error;
          lastError = error;
          log.warn(`Load failed on ${device}/${dtypeLabel(dtype)}.`, error);
          if (isMemoryError(error) && !hasSmallerCandidate(dtypes, index)) break;
        }
      }
    }
    if (policy.cacheOnly) {
      throw new BackendNotReadyError('The cached local model is incomplete.');
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  async generate(sentence: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const generator = this.generator;
    const preset = this.preset;
    if (!generator || !preset) throw new Error('Transformers backend not loaded');

    const maxNewTokens = Math.min(256, Math.max(32, Math.round(sentence.length / 2) + 24));
    const chat = preset.task === 'text-generation';
    const prompt = chat
      ? generator.tokenizer.apply_chat_template(buildMessages(sentence), {
          tokenize: false,
          add_generation_prompt: true,
          enable_thinking: false,
        })
      : buildT5Prompt(sentence);
    const stopping = new InterruptableStoppingCriteria();
    const interrupt = (): void => stopping.interrupt();
    signal?.addEventListener('abort', interrupt, { once: true });
    try {
      const output = await generator(prompt, {
        max_new_tokens: maxNewTokens,
        stopping_criteria: stopping,
        ...(chat ? { do_sample: false, repetition_penalty: 1.05, return_full_text: false } : {}),
      });
      signal?.throwIfAborted();
      return extractText(output);
    } finally {
      signal?.removeEventListener('abort', interrupt);
    }
  }

  async dispose(): Promise<void> {
    const gen = this.generator;
    this.generator = null;
    this.preset = null;
    await gen?.dispose?.();
  }
}

/** Downloads and caches a Transformers.js model's files (load a throwaway pipeline, then dispose). */
export async function downloadTransformersModel(
  preset: ModelPreset,
  onProgress: (progress: number) => void,
  devicePreference: RunnerConfig['device'] = 'auto',
  signal?: AbortSignal,
): Promise<void> {
  const hasWebGPU = await detectWebGPU();
  if (devicePreference === 'webgpu' && !hasWebGPU) {
    throw new Error('WebGPU is not available on this device.');
  }
  if (preset.requiresWebGPU && (devicePreference === 'wasm' || !hasWebGPU)) {
    throw new Error(`${preset.label} requires WebGPU.`);
  }
  const completedByModel = await listCompletedModelDevices([preset.modelId]);
  const completed = new Set(completedByModel[preset.modelId]);
  const devices = orderedDeviceCandidates(devicePreference, hasWebGPU, preset, completed);
  const expectedBytes = preset.approxDownloadMB * 1024 * 1024;
  let lastError: unknown = new Error('No backend available');
  for (const device of devices) {
    signal?.throwIfAborted();
    if (!completed.has(device)) await markModelDownloadStarted(preset.modelId, device);
    const dtypes = dtypeCandidates(preset, device);
    const aggregator = new ProgressAggregator(expectedBytes, onProgress);
    for (const [index, dtype] of dtypes.entries()) {
      try {
        const generator = await buildPipeline(
          preset,
          device,
          dtype,
          (raw) => aggregator.update(raw),
          { cacheOnly: false, signal },
        );
        await generator.dispose?.();
        signal?.throwIfAborted();
        await recordCompletedModel(preset, device);
        return;
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
        lastError = error;
        log.warn(`Download failed on ${device}/${dtypeLabel(dtype)}.`, error);
        if (isMemoryError(error) && !hasSmallerCandidate(dtypes, index)) break;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

// =====================================================================
// Chrome built-in AI (Prompt API / Gemini Nano)
// =====================================================================

export class PromptApiBackend implements Backend {
  private session: LanguageModelSession | null = null;
  private createOptions: LanguageModelCreateOptions | null = null;

  static isPresent(): boolean {
    return typeof globalThis.LanguageModel !== 'undefined';
  }

  async load(
    config: RunnerConfig,
    onProgress: ProgressFn,
    policy: LoadPolicy = {},
  ): Promise<LoadedBackend> {
    const lm = globalThis.LanguageModel;
    if (!lm) throw new Error('Chrome built-in AI (Prompt API) is not available in this browser.');

    // Pin the input/output language so Chrome can attest output safety (a
    // missing output language logs a warning and can lower quality).
    const languageOptions = promptApiLanguageOptions(config.language);
    const availability = await lm.availability(languageOptions);
    if (availability !== 'available' && (config.backend === 'auto' || policy.cacheOnly === true)) {
      throw new BackendNotReadyError('Chrome built-in AI is not ready; using the local model.');
    }
    if (availability === 'unavailable') {
      throw new Error('Chrome built-in AI is unavailable on this device.');
    }
    if (availability !== 'available') {
      throw new Error('Finish Chrome built-in AI setup in Settings before checking text.');
    }
    const params = await lm.params?.().catch(() => null);
    const tuning = params ? { topK: 1, temperature: params.defaultTemperature } : {};
    this.createOptions = { initialPrompts: buildInitialPrompts(), ...languageOptions, ...tuning };

    onProgress(100, 'Chrome built-in AI', 'built-in');
    this.session = await lm.create({
      ...this.createOptions,
      ...(policy.signal ? { signal: policy.signal } : {}),
      monitor(monitor) {
        monitor.addEventListener('downloadprogress', (event) => {
          const progress = Math.min(99, progressPercentage(event as ProgressEvent));
          onProgress(progress, 'Chrome built-in AI', 'built-in');
        });
      },
    });
    return {
      label: 'Chrome built-in AI',
      modelId: 'Chrome built-in AI',
      device: 'built-in',
    };
  }

  async generate(sentence: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const base = this.session;
    if (!base) throw new Error('Prompt API backend not loaded');

    // Always run on a throwaway session (clone, else a fresh one) so independent
    // sentences never accumulate context in the shared base session.
    let session: LanguageModelSession;
    try {
      session = await base.clone();
    } catch {
      signal?.throwIfAborted();
      const lm = globalThis.LanguageModel;
      if (!lm || !this.createOptions) throw new Error('Could not create a Prompt API session');
      session = await lm.create(this.createOptions);
    }

    try {
      signal?.throwIfAborted();
      return await session.prompt(buildCorrectionRequest(sentence), { signal });
    } finally {
      session.destroy();
    }
  }

  dispose(): Promise<void> {
    this.session?.destroy();
    this.session = null;
    this.createOptions = null;
    return Promise.resolve();
  }
}

/** Ordered list of backend factories to try for a given preference. */
export function pickBackends(config: RunnerConfig): (() => Backend)[] {
  if (config.backend === 'transformers') return [() => new TransformersBackend()];
  if (config.backend === 'prompt') return [() => new PromptApiBackend()];
  // auto: prefer Chrome built-in AI when present, then fall back to Transformers.js.
  const backends: (() => Backend)[] = [];
  if (PromptApiBackend.isPresent()) backends.push(() => new PromptApiBackend());
  backends.push(() => new TransformersBackend());
  return backends;
}

export { getPreset, MODEL_PRESETS };
