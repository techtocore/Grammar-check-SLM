import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteModelCache,
  getCompletedModelDevices,
  listCompletedModelDevices,
  listCachedModels,
  listModelCacheInfo,
  markModelDownloadComplete,
  markModelDownloadStarted,
} from './model-cache';

const MODEL_ID = 'onnx-community/Qwen3-0.6B-ONNX';
const ROOT = `https://huggingface.co/${MODEL_ID}/resolve/main/`;

function cachedFiles(graph: string): Set<string> {
  return new Set(
    ['config.json', 'tokenizer.json', 'tokenizer_config.json', `onnx/${graph}`].map(
      (name) => ROOT + name,
    ),
  );
}

describe('model cache completion markers', () => {
  beforeEach(() => vi.unstubAllGlobals());

  it('distinguishes a storage failure from an empty or deleted cache', async () => {
    vi.stubGlobal('caches', { open: vi.fn().mockRejectedValue(new Error('Cache unavailable')) });
    await expect(listModelCacheInfo([MODEL_ID])).rejects.toThrow('Cache unavailable');
    await expect(deleteModelCache(MODEL_ID)).rejects.toThrow('Cache unavailable');
  });

  it('does not report partial downloads as cached', async () => {
    const urls = cachedFiles('model_q4.onnx');
    const requestUrl = (request: RequestInfo | URL): string => {
      if (typeof request === 'string') return request;
      if ('url' in request) return request.url;
      return request.toString();
    };
    const cache = {
      keys: vi.fn(() => Promise.resolve([...urls].map((url) => ({ url })))),
      delete: vi.fn((request: RequestInfo | URL) =>
        Promise.resolve(urls.delete(requestUrl(request))),
      ),
      put: vi.fn((request: RequestInfo | URL) => {
        urls.add(requestUrl(request));
        return Promise.resolve();
      }),
    };
    vi.stubGlobal('caches', {
      open: vi.fn(() => Promise.resolve(cache)),
    });

    await expect(listCachedModels([MODEL_ID])).resolves.toEqual({ [MODEL_ID]: false });

    await markModelDownloadStarted(MODEL_ID, 'wasm');
    await expect(listModelCacheInfo([MODEL_ID], 'wasm')).resolves.toEqual({
      [MODEL_ID]: { cached: false, partial: true },
    });

    await markModelDownloadComplete(MODEL_ID, 'wasm');
    await expect(listModelCacheInfo([MODEL_ID], 'wasm')).resolves.toEqual({
      [MODEL_ID]: { cached: true, partial: false },
    });
    await expect(getCompletedModelDevices(MODEL_ID)).resolves.toEqual(['wasm']);
    await expect(listCompletedModelDevices([MODEL_ID, 'missing-model'])).resolves.toEqual({
      [MODEL_ID]: ['wasm'],
      'missing-model': [],
    });
    await expect(listModelCacheInfo([MODEL_ID], 'auto')).resolves.toEqual({
      [MODEL_ID]: { cached: true, partial: false },
    });
    await expect(listModelCacheInfo([MODEL_ID], 'webgpu')).resolves.toEqual({
      [MODEL_ID]: { cached: false, partial: false },
    });

    await deleteModelCache(MODEL_ID);
    await expect(listModelCacheInfo([MODEL_ID], 'wasm')).resolves.toEqual({
      [MODEL_ID]: { cached: false, partial: false },
    });
    await expect(listModelCacheInfo([MODEL_ID], 'auto')).resolves.toEqual({
      [MODEL_ID]: { cached: false, partial: false },
    });
  });

  it('keeps a tombstone when deletion is interrupted', async () => {
    const urls = cachedFiles('model_q4.onnx');
    let failDeletion = true;
    const requestUrl = (request: RequestInfo | URL): string => {
      if (typeof request === 'string') return request;
      if ('url' in request) return request.url;
      return request.toString();
    };
    const cache = {
      keys: vi.fn(() => Promise.resolve([...urls].map((url) => ({ url })))),
      delete: vi.fn((request: RequestInfo | URL) => {
        const url = requestUrl(request);
        if (failDeletion && url.includes('.onnx')) {
          return Promise.reject(new Error('cache deletion interrupted'));
        }
        return Promise.resolve(urls.delete(url));
      }),
      put: vi.fn((request: RequestInfo | URL) => {
        urls.add(requestUrl(request));
        return Promise.resolve();
      }),
    };
    vi.stubGlobal('caches', {
      open: vi.fn(() => Promise.resolve(cache)),
    });

    await markModelDownloadComplete(MODEL_ID, 'wasm');
    await expect(deleteModelCache(MODEL_ID)).rejects.toThrow('cache deletion interrupted');
    await expect(listModelCacheInfo([MODEL_ID], 'wasm')).resolves.toEqual({
      [MODEL_ID]: { cached: false, partial: true },
    });

    await markModelDownloadStarted(MODEL_ID, 'wasm');
    await expect(listModelCacheInfo([MODEL_ID], 'wasm')).resolves.toEqual({
      [MODEL_ID]: { cached: false, partial: true },
    });

    failDeletion = false;
    await deleteModelCache(MODEL_ID);
    await expect(listModelCacheInfo([MODEL_ID], 'wasm')).resolves.toEqual({
      [MODEL_ID]: { cached: false, partial: false },
    });
  });

  it('does not use a WebGPU-only cache when only WASM is available', async () => {
    const urls = cachedFiles('model_q4f16.onnx');
    const requestUrl = (request: RequestInfo | URL): string => {
      if (typeof request === 'string') return request;
      if ('url' in request) return request.url;
      return request.toString();
    };
    const cache = {
      keys: vi.fn(() => Promise.resolve([...urls].map((url) => ({ url })))),
      delete: vi.fn((request: RequestInfo | URL) =>
        Promise.resolve(urls.delete(requestUrl(request))),
      ),
      put: vi.fn((request: RequestInfo | URL) => {
        urls.add(requestUrl(request));
        return Promise.resolve();
      }),
    };
    vi.stubGlobal('caches', {
      open: vi.fn(() => Promise.resolve(cache)),
    });

    await expect(listModelCacheInfo([MODEL_ID], 'wasm')).resolves.toEqual({
      [MODEL_ID]: { cached: false, partial: false },
    });
    await markModelDownloadComplete(MODEL_ID, 'webgpu');
    await expect(listModelCacheInfo([MODEL_ID], 'auto')).resolves.toEqual({
      [MODEL_ID]: { cached: true, partial: false },
    });
    await expect(listModelCacheInfo([MODEL_ID], 'wasm')).resolves.toEqual({
      [MODEL_ID]: { cached: false, partial: false },
    });
  });

  it.each(['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_q4.onnx'])(
    'reports a partial download and skips warmup after eviction of %s',
    async (missing) => {
      const urls = cachedFiles('model_q4.onnx');
      urls.add(`${ROOT}onnx/model_q4.onnx_data`);
      const requestUrl = (request: RequestInfo | URL): string => {
        if (typeof request === 'string') return request;
        if ('url' in request) return request.url;
        return request.toString();
      };
      const cache = {
        keys: vi.fn(() => Promise.resolve([...urls].map((url) => ({ url })))),
        delete: vi.fn((request: RequestInfo | URL) =>
          Promise.resolve(urls.delete(requestUrl(request))),
        ),
        put: vi.fn((request: RequestInfo | URL) => {
          urls.add(requestUrl(request));
          return Promise.resolve();
        }),
      };
      vi.stubGlobal('caches', { open: vi.fn(() => Promise.resolve(cache)) });

      await markModelDownloadComplete(MODEL_ID, 'wasm');
      expect(await getCompletedModelDevices(MODEL_ID)).toEqual(['wasm']);
      urls.delete(ROOT + missing);
      await expect(getCompletedModelDevices(MODEL_ID)).resolves.toEqual([]);
      await expect(listModelCacheInfo([MODEL_ID])).resolves.toEqual({
        [MODEL_ID]: { cached: false, partial: true },
      });
    },
  );
});
