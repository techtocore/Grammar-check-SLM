import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    value: { runtime: { getURL: (path: string) => `chrome-extension://extension/${path}` } },
  });
  Object.defineProperty(globalThis.navigator, 'gpu', {
    configurable: true,
    value: { requestAdapter: vi.fn(() => Promise.resolve({})) },
  });
  return {
    deleteModelCache: vi.fn(),
    pipeline: vi.fn(),
    listCompletedModelDevices: vi.fn(),
    markModelDownloadComplete: vi.fn(),
    markModelDownloadStarted: vi.fn(),
  };
});

vi.mock('@huggingface/transformers', () => ({
  pipeline: mocks.pipeline,
  InterruptableStoppingCriteria: class {
    interrupted = false;
    interrupt(): void {
      this.interrupted = true;
    }
  },
  env: {
    allowLocalModels: true,
    allowRemoteModels: true,
    useBrowserCache: false,
    backends: { onnx: { wasm: {}, webgpu: {} } },
  },
}));

vi.mock('../shared/model-cache', () => ({
  deleteModelCache: mocks.deleteModelCache,
  listCompletedModelDevices: mocks.listCompletedModelDevices,
  markModelDownloadComplete: mocks.markModelDownloadComplete,
  markModelDownloadStarted: mocks.markModelDownloadStarted,
}));

import { env, type PreTrainedTokenizer } from '@huggingface/transformers';
import { getPreset } from '../shared/models';
import { buildCorrectionRequest } from '../core/prompt';
import { downloadTransformersModel, PromptApiBackend, TransformersBackend } from './backends';

describe('downloadTransformersModel', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
    mocks.deleteModelCache.mockResolvedValue(0);
    mocks.listCompletedModelDevices.mockResolvedValue({});
    mocks.markModelDownloadStarted.mockResolvedValue(undefined);
    mocks.markModelDownloadComplete.mockResolvedValue(undefined);
  });

  it('sends Chrome AI an explicit editing request instead of a bare question', async () => {
    const prompt = vi.fn(() => Promise.resolve('How are you doing?'));
    const childSession = { prompt, destroy: vi.fn() };
    const baseSession = {
      clone: vi.fn(() => Promise.resolve(childSession)),
      destroy: vi.fn(),
    };
    vi.stubGlobal('LanguageModel', {
      availability: vi.fn(() => Promise.resolve('available')),
      params: vi.fn(() => Promise.resolve(null)),
      create: vi.fn(() => Promise.resolve(baseSession)),
    });
    const backend = new PromptApiBackend();
    await backend.load(
      {
        backend: 'auto',
        model: 'auto',
        device: 'auto',
        language: 'en',
      },
      vi.fn(),
    );

    const { signal } = new AbortController();
    await expect(backend.generate('How is you doing?', signal)).resolves.toBe('How are you doing?');
    expect(prompt).toHaveBeenCalledWith(buildCorrectionRequest('How is you doing?'), { signal });
    expect(childSession.destroy).toHaveBeenCalledOnce();
    await backend.dispose();
  });

  it('renders correction prompts with the installed Transformers chat template engine', async () => {
    const { PreTrainedTokenizer: Tokenizer } = await vi.importActual<{
      PreTrainedTokenizer: typeof PreTrainedTokenizer;
    }>('@huggingface/transformers');
    const tokenizer = new Tokenizer(
      {
        version: '1.0',
        truncation: null,
        padding: null,
        added_tokens: [],
        normalizer: null,
        pre_tokenizer: { type: 'Whitespace' },
        post_processor: null,
        decoder: null,
        model: { type: 'WordLevel', vocab: { '[UNK]': 0 }, unk_token: '[UNK]' },
      },
      {
        chat_template: [
          '{% for message in messages %}',
          '<|im_start|>{{ message.role }}\n{{ message.content }}<|im_end|>\n',
          '{% endfor %}',
          '{% if add_generation_prompt %}<|im_start|>assistant\n',
          '{% if enable_thinking is defined and not enable_thinking %}<think>\n\n</think>\n\n{% endif %}',
          '{% endif %}',
        ].join(''),
      },
    );

    const messages = [
      { role: 'system', content: 'Correct grammar only.' },
      { role: 'user', content: 'How is you doing?' },
    ];
    const options = {
      tokenize: false,
      add_generation_prompt: true,
      enable_thinking: false,
    } as const;
    const prompt = tokenizer.apply_chat_template(messages, options);

    expect(prompt).toContain('<|im_start|>system\nCorrect grammar only.<|im_end|>\n');
    expect(prompt).toContain('<|im_start|>user\nHow is you doing?<|im_end|>\n');
    expect(prompt).toMatch(/<\|im_start\|>assistant\n<think>\n\n<\/think>\n\n$/);
  });

  it('interrupts only the obsolete generation and never returns its partial output', async () => {
    const controller = new AbortController();
    const generator = Object.assign(
      vi.fn((_input: string, options: { stopping_criteria: { interrupted: boolean } }) => {
        controller.abort();
        return Promise.resolve([
          { generated_text: options.stopping_criteria.interrupted ? 'Partial' : 'She goes home.' },
        ]);
      }),
      { tokenizer: { apply_chat_template: () => 'prompt' } },
    );
    mocks.pipeline.mockResolvedValue(generator);
    const backend = new TransformersBackend();
    await backend.load(
      { backend: 'transformers', model: 'auto', device: 'wasm', language: 'en' },
      vi.fn(),
    );
    await expect(backend.generate('She go home.', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(generator.mock.calls[0]?.[1].stopping_criteria.interrupted).toBe(true);
    await expect(backend.generate('She go home.', new AbortController().signal)).resolves.toBe(
      'She goes home.',
    );
    expect(mocks.pipeline).toHaveBeenCalledOnce();
    await backend.dispose();
  });

  it('does not reload cached weights when writing the completion marker fails', async () => {
    const dispose = vi.fn(() => Promise.resolve());
    mocks.pipeline.mockResolvedValue({ dispose });
    mocks.markModelDownloadComplete.mockRejectedValue(new Error('storage unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const preset = getPreset('qwen3-0.6b');

    await expect(downloadTransformersModel(preset!, vi.fn(), 'wasm')).resolves.toBeUndefined();

    expect(mocks.pipeline).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(mocks.markModelDownloadComplete).toHaveBeenCalledWith(preset!.modelId, 'wasm');
    warn.mockRestore();
  });

  it('reports integer progress only when it advances, combining files and ignoring invalid samples', async () => {
    const preset = getPreset('qwen3-0.6b')!;
    const half = (preset.approxDownloadMB * 1024 * 1024) / 2;
    mocks.pipeline.mockImplementation(
      (_task, _id, options: { progress_callback: (raw: object) => void }) => {
        const send = options.progress_callback;
        send({ status: 'progress', file: 'first', loaded: half / 2, total: half });
        send({ status: 'progress', file: 'first', loaded: half / 2 + 1, total: half });
        send({ status: 'progress', file: 'first', loaded: NaN });
        send({ status: 'done', file: 'first' });
        send({ status: 'progress', file: 'second', loaded: half / 2, total: half });
        send({ status: 'done', file: 'second' });
        return Promise.resolve({});
      },
    );
    const progress = vi.fn();
    await downloadTransformersModel(preset, progress, 'wasm');
    expect(progress.mock.calls).toEqual([[25], [50], [75], [99]]);
    expect(mocks.markModelDownloadStarted).toHaveBeenCalledWith(preset.modelId, 'wasm');
  });

  it('does not retry other dtypes or invalidate a completed device when cancelled', async () => {
    const preset = getPreset('qwen3-0.6b')!;
    mocks.listCompletedModelDevices.mockResolvedValue({ [preset.modelId]: ['wasm'] });
    const controller = new AbortController();
    const dispose = vi.fn(() => Promise.resolve());
    mocks.pipeline.mockImplementation(() => {
      controller.abort();
      return Promise.resolve({ dispose });
    });
    await expect(
      downloadTransformersModel(preset, vi.fn(), 'auto', controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(mocks.pipeline).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(mocks.markModelDownloadStarted).not.toHaveBeenCalled();
    expect(mocks.markModelDownloadComplete).not.toHaveBeenCalled();
  });

  it('uses Chrome AI even when optional sampling parameters are unavailable', async () => {
    const create = vi.fn(() => Promise.resolve({ destroy: vi.fn() }));
    vi.stubGlobal('LanguageModel', { availability: () => Promise.resolve('available'), create });
    const backend = new PromptApiBackend();
    await backend.load({ backend: 'auto', model: 'auto', device: 'auto', language: 'en' }, vi.fn());
    expect(create).toHaveBeenCalledOnce();
    await backend.dispose();
  });

  it('directs Chrome-only checks to user-initiated setup when a download is needed', async () => {
    const create = vi.fn();
    vi.stubGlobal('LanguageModel', { availability: () => Promise.resolve('downloadable'), create });
    await expect(
      new PromptApiBackend().load(
        { backend: 'prompt', model: 'auto', device: 'auto', language: 'en' },
        vi.fn(),
      ),
    ).rejects.toThrow('setup in Settings');
    expect(create).not.toHaveBeenCalled();
  });
  it('keeps an existing model cache usable until its optimized replacement is downloaded', async () => {
    mocks.listCompletedModelDevices.mockResolvedValue({
      'onnx-community/Qwen3.5-0.8B-ONNX-OPT': [],
      'onnx-community/Qwen3.5-0.8B-ONNX': ['webgpu'],
    });
    mocks.pipeline.mockResolvedValue({});
    const backend = new TransformersBackend();

    await expect(
      backend.load(
        {
          backend: 'transformers',
          model: 'qwen3.5-0.8b',
          device: 'webgpu',
          language: 'en',
        },
        vi.fn(),
      ),
    ).resolves.toMatchObject({
      modelId: 'onnx-community/Qwen3.5-0.8B-ONNX',
      device: 'webgpu',
    });

    expect(mocks.pipeline).toHaveBeenCalledWith(
      'text-generation',
      'onnx-community/Qwen3.5-0.8B-ONNX',
      expect.any(Object),
    );
    expect(mocks.deleteModelCache).not.toHaveBeenCalled();
  });

  it('removes a superseded cache after the optimized model is recorded', async () => {
    const dispose = vi.fn(() => Promise.resolve());
    mocks.pipeline.mockResolvedValue({ dispose });
    const preset = getPreset('qwen3.5-0.8b');

    await downloadTransformersModel(preset!, vi.fn(), 'webgpu');

    expect(mocks.markModelDownloadComplete).toHaveBeenCalledWith(preset!.modelId, 'webgpu');
    expect(mocks.deleteModelCache).toHaveBeenCalledWith('onnx-community/Qwen3.5-0.8B-ONNX');
  });

  it('never opens the network path during cache-only local warmup', async () => {
    mocks.listCompletedModelDevices.mockResolvedValue({
      'onnx-community/Qwen3.5-0.8B-ONNX-OPT': [],
      'onnx-community/Qwen3.5-0.8B-ONNX': [],
      'onnx-community/Qwen3-0.6B-ONNX': [],
    });
    const backend = new TransformersBackend();

    await expect(
      backend.load(
        {
          backend: 'transformers',
          model: 'auto',
          device: 'auto',
          language: 'en',
        },
        vi.fn(),
        { cacheOnly: true },
      ),
    ).rejects.toThrow('fully cached');

    expect(mocks.pipeline).not.toHaveBeenCalled();
    expect(mocks.markModelDownloadStarted).not.toHaveBeenCalled();
  });

  it('uses local-files-only when warming a completed cache', async () => {
    mocks.listCompletedModelDevices.mockResolvedValue({
      'onnx-community/Qwen3.5-0.8B-ONNX-OPT': ['webgpu'],
      'onnx-community/Qwen3.5-0.8B-ONNX': [],
      'onnx-community/Qwen3-0.6B-ONNX': [],
    });
    const modes: boolean[] = [];
    mocks.pipeline.mockImplementation(() => {
      modes.push(env.allowRemoteModels);
      return Promise.resolve({});
    });
    const backend = new TransformersBackend();

    await backend.load(
      {
        backend: 'transformers',
        model: 'auto',
        device: 'auto',
        language: 'en',
      },
      vi.fn(),
      { cacheOnly: true },
    );

    expect(mocks.pipeline).toHaveBeenCalledWith(
      'text-generation',
      'onnx-community/Qwen3.5-0.8B-ONNX-OPT',
      expect.objectContaining({ local_files_only: true }),
    );
    expect(mocks.markModelDownloadStarted).not.toHaveBeenCalled();
    expect(modes).toEqual([false]);
    expect(env.allowRemoteModels).toBe(true);
    expect(env.allowLocalModels).toBe(false);
  });

  it('keeps all warmup retries offline but permits a real check to repair an evicted file', async () => {
    const preset = getPreset('qwen3-0.6b')!;
    const config = {
      backend: 'transformers',
      model: preset.id,
      device: 'wasm',
      language: 'en',
    } as const;
    mocks.listCompletedModelDevices.mockResolvedValue({ [preset.modelId]: ['wasm'] });
    const remoteMetadata = vi.fn();
    mocks.pipeline.mockImplementation(() => {
      // Transformers.js probes metadata without forwarding local_files_only.
      if (!env.allowRemoteModels) return Promise.reject(new Error('Missing cached file'));
      remoteMetadata();
      return Promise.resolve({});
    });
    const backend = new TransformersBackend();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(backend.load(config, vi.fn(), { cacheOnly: true })).rejects.toThrow(
        'incomplete',
      );
      expect(remoteMetadata).not.toHaveBeenCalled();
      expect(mocks.markModelDownloadStarted).not.toHaveBeenCalled();
      await expect(backend.load(config, vi.fn())).resolves.toMatchObject({ device: 'wasm' });
      expect(remoteMetadata).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it('does not invalidate a completed cache when its load is cancelled', async () => {
    mocks.listCompletedModelDevices.mockResolvedValue({
      'onnx-community/Qwen3.5-0.8B-ONNX-OPT': ['webgpu'],
      'onnx-community/Qwen3.5-0.8B-ONNX': [],
      'onnx-community/Qwen3-0.6B-ONNX': [],
    });
    mocks.pipeline.mockImplementation(
      (_task, _model, options: { local_files_only?: boolean }) =>
        new Promise((_resolve, reject) => {
          expect(options.local_files_only).toBe(false);
          reject(new DOMException('Superseded', 'AbortError'));
        }),
    );
    const backend = new TransformersBackend();

    await expect(
      backend.load(
        {
          backend: 'transformers',
          model: 'auto',
          device: 'auto',
          language: 'en',
        },
        vi.fn(),
        { signal: new AbortController().signal },
      ),
    ).rejects.toThrow('Superseded');

    expect(mocks.markModelDownloadStarted).not.toHaveBeenCalled();
    expect(mocks.markModelDownloadComplete).not.toHaveBeenCalled();
  });

  it('prefers an already-cached compatible model in automatic selection', async () => {
    mocks.listCompletedModelDevices.mockResolvedValue({
      'onnx-community/Qwen3.5-0.8B-ONNX-OPT': [],
      'onnx-community/Qwen3.5-0.8B-ONNX': [],
      'onnx-community/Qwen3-0.6B-ONNX': ['wasm'],
    });
    mocks.pipeline.mockResolvedValue({});
    const backend = new TransformersBackend();

    await expect(
      backend.load(
        {
          backend: 'transformers',
          model: 'auto',
          device: 'auto',
          language: 'en',
        },
        vi.fn(),
      ),
    ).resolves.toMatchObject({
      modelId: 'onnx-community/Qwen3-0.6B-ONNX',
      device: 'wasm',
    });
  });

  it('does not start a Chrome AI download during speculative warmup', async () => {
    const create = vi.fn();
    vi.stubGlobal('LanguageModel', {
      availability: vi.fn(() => Promise.resolve('downloadable')),
      params: vi.fn(() => Promise.resolve(null)),
      create,
    });
    const backend = new PromptApiBackend();

    await expect(
      backend.load(
        {
          backend: 'prompt',
          model: 'auto',
          device: 'auto',
          language: 'en',
        },
        vi.fn(),
        { cacheOnly: true },
      ),
    ).rejects.toThrow('not ready');
    expect(create).not.toHaveBeenCalled();
  });
});
