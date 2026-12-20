import type { Correction } from '../core/types';
import { isEditorDraft, type EditorDraft } from './editor-draft';
import type { DevicePreference } from './models';
import { normalizeSettings, type Backend, type Settings } from './settings';

export type ModelState = 'idle' | 'loading' | 'ready' | 'error' | 'disabled';

export interface ModelStatus {
  state: ModelState;
  /** 0..100 while loading. */
  progress: number;
  modelId: string;
  device: 'webgpu' | 'wasm' | 'built-in' | 'unknown';
  message?: string;
  error?: string;
}

export const DEVICE_LABEL: Record<ModelStatus['device'], string> = {
  webgpu: 'WebGPU',
  wasm: 'WASM',
  'built-in': 'Chrome AI',
  unknown: '',
};

/**
 * Preferences handed to the offscreen model runner. The runner itself detects
 * WebGPU / built-in-AI support and resolves these into a concrete backend.
 */
export interface RunnerConfig {
  /** Backend preference. */
  backend: Backend;
  /** Preset id, or `'auto'` (Transformers.js only). */
  model: string;
  device: DevicePreference;
  language: string;
}

export interface LoadPolicy {
  /** Refuse every remote fetch; speculative warmup must never consume bandwidth. */
  cacheOnly?: boolean;
  /** Cancels an in-progress model/session load when its target is superseded. */
  signal?: AbortSignal;
}

export interface CorrectionBatch {
  corrections: Correction[];
  /** Character offset where the next bounded pass should begin. */
  nextOffset: number;
  /** Whether the entire source text has been checked. */
  complete: boolean;
}

export interface CheckResult extends CorrectionBatch {
  requestId: string;
  /** Echo of the exact text that was checked, so callers can detect staleness. */
  sourceText: string;
  /** Stable identity of the runner settings used for this batch. */
  configKey?: string;
  /** Signals that the caller must discard earlier batches and restart. */
  configurationChanged?: boolean;
  error?: string;
}

export interface ModelInfo {
  id: string;
  modelId: string;
  label: string;
  description: string;
  approxDownloadMB: number;
  requiresWebGPU: boolean;
  compatible: boolean;
  cached: boolean;
  partial: boolean;
  /** A completed legacy cache is usable, but the current export is not downloaded yet. */
  updateAvailable: boolean;
  active: boolean;
  download?: ModelDownloadStatus;
}

export interface ModelDownloadStatus {
  modelId: string;
  state: 'downloading' | 'error';
  progress: number;
  error?: string;
}

// ---- Messages addressed to the background service worker ----

export type BackgroundMessage =
  | { type: 'status'; target: 'background' }
  | { type: 'warmup'; target: 'background' }
  | { type: 'retry'; target: 'background' }
  | { type: 'check:cancel'; target: 'background'; requestId: string }
  | {
      type: 'check';
      target: 'background';
      requestId: string;
      text: string;
      startOffset?: number;
      configKey?: string;
    }
  | {
      type: 'correct';
      target: 'background';
      requestId: string;
      text: string;
      startOffset?: number;
      configKey?: string;
    }
  | { type: 'settings:get'; target: 'background' }
  | { type: 'settings:set'; target: 'background'; patch: Partial<Settings> }
  | { type: 'editor:draft:get'; target: 'background' }
  | {
      type: 'editor:draft:save';
      target: 'background';
      sourceId: string;
      sequence: number;
      revision: number;
      draft: EditorDraft;
    }
  | {
      type: 'editor:draft:clear';
      target: 'background';
      sourceId: string;
      sequence: number;
      revision: number;
    }
  | {
      type: 'editor:draft:result';
      target: 'background';
      baseRevision: number;
      text: string;
      corrections: Correction[];
      configKey: string;
    }
  | { type: 'pending:take'; target: 'background' }
  | { type: 'setup:verify'; target: 'background' }
  | { type: 'setup:complete'; target: 'background' }
  | { type: 'models:list'; target: 'background' }
  | {
      type: 'models:download';
      target: 'background';
      modelId: string;
      purpose?: 'onboarding';
    }
  | {
      type: 'models:onboarding:select';
      target: 'background';
      modelId: string;
      cached: boolean;
    }
  | { type: 'models:delete'; target: 'background'; modelId: string };

// ---- Messages addressed to the offscreen document ----

export type OffscreenMessage =
  | { type: 'status'; target: 'offscreen' }
  | { type: 'warmup'; target: 'offscreen'; cacheOnly?: boolean }
  | { type: 'reload'; target: 'offscreen' }
  | { type: 'suspend'; target: 'offscreen'; idleBefore?: number }
  | { type: 'device:detect'; target: 'offscreen' }
  | { type: 'downloads:status'; target: 'offscreen' }
  | {
      type: 'onboarding:select';
      target: 'offscreen';
      modelId: string;
      device: DevicePreference;
    }
  | { type: 'download:delete'; target: 'offscreen'; modelId: string }
  | { type: 'check:cancel'; target: 'offscreen'; requestId: string }
  | {
      type: 'check';
      target: 'offscreen';
      requestId: string;
      text: string;
      startOffset?: number;
      /** Return visible suggestions before starting another uncached inference. */
      earlyResult?: boolean;
    }
  | { type: 'config'; target: 'offscreen'; config: RunnerConfig }
  | {
      type: 'download';
      target: 'offscreen';
      modelId: string;
      device: DevicePreference;
      purpose?: 'onboarding';
    };

// ---- Messages addressed to a page's content script (via chrome.tabs.sendMessage) ----

export type ContentMessage =
  | { type: 'gc-ready-probe'; target: 'content' }
  | { type: 'gc-correcting'; target: 'content'; requestId: string; original: string }
  | {
      type: 'gc-correct-result';
      target: 'content';
      requestId: string;
      corrected: string;
      original: string;
      error?: string;
    };

// ---- Broadcasts (no response expected) ----

export interface StatusBroadcast {
  type: 'status:changed';
  target: 'ui';
  status: ModelStatus;
}

export interface DownloadProgress {
  type: 'download:progress';
  target: 'ui';
  modelId: string;
  state: 'downloading' | 'done' | 'error' | 'cancelled';
  progress: number;
  error?: string;
}

type SenderContext = 'content' | 'popup' | 'options' | 'offscreen' | 'background' | 'unknown';

const AUTHORIZED_BACKGROUND_MESSAGES: Record<
  Extract<SenderContext, 'content' | 'popup' | 'options'>,
  ReadonlySet<BackgroundMessage['type']>
> = {
  content: new Set(['check', 'check:cancel', 'warmup']),
  popup: new Set([
    'status',
    'retry',
    'correct',
    'check:cancel',
    'settings:get',
    'settings:set',
    'editor:draft:get',
    'editor:draft:save',
    'editor:draft:clear',
    'editor:draft:result',
    'pending:take',
  ]),
  options: new Set([
    'status',
    'retry',
    'settings:get',
    'settings:set',
    'setup:verify',
    'setup:complete',
    'models:list',
    'models:download',
    'models:onboarding:select',
    'models:delete',
  ]),
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isOffset(value: unknown): value is number | undefined {
  return (
    value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  );
}

function isProgress(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

function isRunnerConfig(value: unknown): value is RunnerConfig {
  if (!isRecord(value)) return false;
  const { backend, device, model, language } = normalizeSettings(value);
  return (
    value.backend === backend &&
    value.device === device &&
    value.model === model &&
    value.language === language
  );
}

function senderContext(sender: chrome.runtime.MessageSender, extensionId: string): SenderContext {
  if (sender.id !== extensionId) return 'unknown';

  if (sender.url) {
    try {
      const url = new URL(sender.url);
      if (url.protocol === 'chrome-extension:') {
        if (url.host !== extensionId) return 'unknown';
        if (url.pathname === '/popup.html') return 'popup';
        if (url.pathname === '/options.html') return 'options';
        if (url.pathname === '/offscreen.html') return 'offscreen';
        if (url.pathname === '/background.js') return 'background';
        return 'unknown';
      }
    } catch {
      return 'unknown';
    }
  }

  if (sender.tab) return 'content';
  // Service-worker messages can omit a document URL depending on Chromium.
  return sender.url ? 'unknown' : 'background';
}

export function isBackgroundMessage(msg: unknown): msg is BackgroundMessage {
  if (!isRecord(msg) || msg.target !== 'background' || typeof msg.type !== 'string') return false;
  switch (msg.type) {
    case 'status':
    case 'warmup':
    case 'retry':
    case 'settings:get':
    case 'editor:draft:get':
    case 'pending:take':
    case 'setup:verify':
    case 'setup:complete':
      return true;
    case 'models:list':
      return msg.device === undefined;
    case 'check:cancel':
      return hasText(msg.requestId);
    case 'check':
    case 'correct':
      return (
        hasText(msg.requestId) &&
        typeof msg.text === 'string' &&
        isOffset(msg.startOffset) &&
        (msg.configKey === undefined || hasText(msg.configKey))
      );
    case 'settings:set':
      return isRecord(msg.patch);
    case 'editor:draft:save':
      return (
        hasText(msg.sourceId) &&
        msg.sourceId.length <= 100 &&
        typeof msg.sequence === 'number' &&
        Number.isSafeInteger(msg.sequence) &&
        msg.sequence >= 0 &&
        typeof msg.revision === 'number' &&
        Number.isSafeInteger(msg.revision) &&
        msg.revision >= 0 &&
        isEditorDraft(msg.draft)
      );
    case 'editor:draft:clear':
      return (
        hasText(msg.sourceId) &&
        msg.sourceId.length <= 100 &&
        typeof msg.sequence === 'number' &&
        Number.isSafeInteger(msg.sequence) &&
        msg.sequence >= 0 &&
        typeof msg.revision === 'number' &&
        Number.isSafeInteger(msg.revision) &&
        msg.revision >= 0
      );
    case 'editor:draft:result':
      return (
        typeof msg.baseRevision === 'number' &&
        Number.isSafeInteger(msg.baseRevision) &&
        msg.baseRevision >= 0 &&
        typeof msg.text === 'string' &&
        isEditorDraft({
          text: msg.text,
          corrections: msg.corrections,
          configKey: msg.configKey,
        })
      );
    case 'models:download':
      return hasText(msg.modelId) && (msg.purpose === undefined || msg.purpose === 'onboarding');
    case 'models:onboarding:select':
      return hasText(msg.modelId) && typeof msg.cached === 'boolean';
    case 'models:delete':
      return hasText(msg.modelId);
    default:
      return false;
  }
}

export function isOffscreenMessage(msg: unknown): msg is OffscreenMessage {
  if (!isRecord(msg) || msg.target !== 'offscreen' || typeof msg.type !== 'string') return false;
  switch (msg.type) {
    case 'status':
    case 'reload':
    case 'device:detect':
    case 'downloads:status':
      return true;
    case 'warmup':
      return msg.cacheOnly === undefined || typeof msg.cacheOnly === 'boolean';
    case 'suspend':
      return (
        msg.idleBefore === undefined ||
        (typeof msg.idleBefore === 'number' &&
          Number.isFinite(msg.idleBefore) &&
          msg.idleBefore >= 0)
      );
    case 'check:cancel':
      return hasText(msg.requestId);
    case 'check':
      return (
        hasText(msg.requestId) &&
        typeof msg.text === 'string' &&
        isOffset(msg.startOffset) &&
        (msg.earlyResult === undefined || typeof msg.earlyResult === 'boolean')
      );
    case 'config':
      return isRunnerConfig(msg.config);
    case 'download':
      return (
        hasText(msg.modelId) &&
        typeof msg.device === 'string' &&
        ['auto', 'webgpu', 'wasm'].includes(msg.device) &&
        (msg.purpose === undefined || msg.purpose === 'onboarding')
      );
    case 'onboarding:select':
      return (
        hasText(msg.modelId) &&
        typeof msg.device === 'string' &&
        ['auto', 'webgpu', 'wasm'].includes(msg.device)
      );
    case 'download:delete':
      return hasText(msg.modelId);
    default:
      return false;
  }
}

export function isStatusBroadcast(msg: unknown): msg is StatusBroadcast {
  if (
    !isRecord(msg) ||
    msg.target !== 'ui' ||
    msg.type !== 'status:changed' ||
    !isRecord(msg.status)
  )
    return false;
  const { state, progress, modelId, device, message, error } = msg.status;
  return (
    typeof state === 'string' &&
    ['idle', 'loading', 'ready', 'error', 'disabled'].includes(state) &&
    isProgress(progress) &&
    typeof modelId === 'string' &&
    typeof device === 'string' &&
    ['webgpu', 'wasm', 'built-in', 'unknown'].includes(device) &&
    (message === undefined || typeof message === 'string') &&
    (error === undefined || typeof error === 'string')
  );
}

export function isDownloadProgress(msg: unknown): msg is DownloadProgress {
  if (
    !isRecord(msg) ||
    msg.type !== 'download:progress' ||
    msg.target !== 'ui' ||
    !hasText(msg.modelId) ||
    typeof msg.state !== 'string' ||
    !['downloading', 'done', 'error', 'cancelled'].includes(msg.state) ||
    !isProgress(msg.progress)
  ) {
    return false;
  }
  return msg.error === undefined || typeof msg.error === 'string';
}

export function isContentMessage(msg: unknown): msg is ContentMessage {
  if (!isRecord(msg) || msg.target !== 'content' || typeof msg.type !== 'string') return false;
  if (msg.type === 'gc-ready-probe') return true;
  if (msg.type === 'gc-correcting') {
    return hasText(msg.requestId) && typeof msg.original === 'string';
  }
  return (
    msg.type === 'gc-correct-result' &&
    hasText(msg.requestId) &&
    typeof msg.corrected === 'string' &&
    typeof msg.original === 'string' &&
    (msg.error === undefined || typeof msg.error === 'string')
  );
}

/** Whether this sender is allowed to invoke the requested background operation. */
export function isAuthorizedBackgroundMessage(
  message: BackgroundMessage,
  sender: chrome.runtime.MessageSender,
  extensionId: string,
): boolean {
  const context = senderContext(sender, extensionId);
  return context === 'content' || context === 'popup' || context === 'options'
    ? AUTHORIZED_BACKGROUND_MESSAGES[context].has(message.type)
    : false;
}

/** Whether a runtime message originated in this extension's service worker. */
export function isBackgroundSender(
  sender: chrome.runtime.MessageSender,
  extensionId: string,
): boolean {
  return senderContext(sender, extensionId) === 'background';
}

/** Whether a status/progress broadcast originated in the offscreen runner. */
export function isOffscreenSender(
  sender: chrome.runtime.MessageSender,
  extensionId: string,
): boolean {
  return senderContext(sender, extensionId) === 'offscreen';
}

/** Sends a typed message to the background worker and awaits its response. */
export function sendToBackground<R>(msg: BackgroundMessage): Promise<R> {
  return chrome.runtime.sendMessage<BackgroundMessage, R>(msg);
}

/** Sends a typed message to the offscreen document and awaits its response. */
export function sendToOffscreen<R>(msg: OffscreenMessage): Promise<R> {
  return chrome.runtime.sendMessage<OffscreenMessage, R>(msg);
}

/** Broadcasts a model-status change to any listening UI (popup). Errors ignored. */
export function broadcastStatus(status: ModelStatus): void {
  const message: StatusBroadcast = { type: 'status:changed', target: 'ui', status };
  void chrome.runtime.sendMessage(message).catch(() => undefined);
}

/** Broadcasts per-model download progress to any listening UI (options page). */
export function broadcastDownload(progress: Omit<DownloadProgress, 'type' | 'target'>): void {
  const message: DownloadProgress = { type: 'download:progress', target: 'ui', ...progress };
  void chrome.runtime.sendMessage(message).catch(() => undefined);
}

/** Generates a unique request id. */
export function newRequestId(): string {
  // Content scripts on HTTP pages may lack the secure-context-only randomUUID.
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return crypto.getRandomValues(new Uint32Array(4)).join('-');
}
