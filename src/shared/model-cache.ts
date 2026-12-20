// Inspects and manages the browser Cache API storage that Transformers.js uses
// for downloaded model files. The cache is origin-partitioned, so the service
// worker, offscreen document, and pages all share it.

import type { DevicePreference } from './models';

const CACHE_NAME = 'transformers-cache';
const MARKER_ROOT = '__grammar_slm_model_cache__';
type LocalDevice = Exclude<DevicePreference, 'auto'>;
const LOCAL_DEVICES: readonly LocalDevice[] = ['webgpu', 'wasm'];
export type CompletedModelDevices = Record<string, LocalDevice[]>;

export interface ModelCacheInfo {
  cached: boolean;
  partial: boolean;
}

function cacheStorage(): CacheStorage | null {
  return typeof caches !== 'undefined' ? caches : null;
}

function incompleteMarkerUrl(modelId: string): string {
  return `https://grammar-check-slm.invalid/${MARKER_ROOT}/${modelId}/incomplete`;
}

function deletingMarkerUrl(modelId: string): string {
  return `https://grammar-check-slm.invalid/${MARKER_ROOT}/${modelId}/deleting`;
}

function completeMarkerUrl(modelId: string, device: LocalDevice): string {
  return `https://grammar-check-slm.invalid/${MARKER_ROOT}/${modelId}/complete/${device}`;
}

function inspectCache(urls: readonly string[], modelId: string) {
  const needle = `/${modelId}/`;
  const marked = LOCAL_DEVICES.filter((device) =>
    urls.includes(completeMarkerUrl(modelId, device)),
  );
  const deleting = urls.includes(deletingMarkerUrl(modelId));
  // A completion marker can survive eviction of an individual file. In
  // particular, a data shard is not a graph, and no preset works without a tokenizer.
  const files = urls.filter((url) => url.includes(needle));
  const intact =
    files.some((url) => url.endsWith('.onnx')) &&
    ['config.json', 'tokenizer.json', 'tokenizer_config.json'].every((name) =>
      files.some((url) => url.endsWith(`/${name}`)),
    );
  return {
    devices: !deleting && intact ? marked : [],
    partial:
      deleting || urls.includes(incompleteMarkerUrl(modelId)) || (marked.length > 0 && !intact),
  };
}

async function openModelCache(): Promise<Cache> {
  const store = cacheStorage();
  if (!store) throw new Error('Browser model cache is unavailable.');
  return store.open(CACHE_NAME);
}

/** Returns completed backends for multiple models with a single cache scan. */
export async function listCompletedModelDevices(
  modelIds: readonly string[],
): Promise<CompletedModelDevices> {
  const cache = await openModelCache();
  const urls = (await cache.keys()).map((request) => request.url);
  return Object.fromEntries(modelIds.map((id) => [id, inspectCache(urls, id).devices]));
}

/** Returns concrete backends that have completed successfully for this model. */
export async function getCompletedModelDevices(modelId: string): Promise<LocalDevice[]> {
  return (await listCompletedModelDevices([modelId]))[modelId] ?? [];
}

/** Marks a model download as in-progress so partial files are never reported as ready. */
export async function markModelDownloadStarted(
  modelId: string,
  devicePreference: DevicePreference,
): Promise<void> {
  const cache = await openModelCache();
  const urls = (await cache.keys()).map((request) => request.url);
  const recoveringDeletion = urls.includes(deletingMarkerUrl(modelId));
  const devicesToInvalidate =
    recoveringDeletion || devicePreference === 'auto' ? LOCAL_DEVICES : [devicePreference];

  await cache.put(incompleteMarkerUrl(modelId), new Response('incomplete'));
  await Promise.all(
    devicesToInvalidate.map((device) => cache.delete(completeMarkerUrl(modelId, device))),
  );
  await cache.delete(deletingMarkerUrl(modelId));
}

/** Records that every file needed by the model loaded successfully. */
export async function markModelDownloadComplete(
  modelId: string,
  device: LocalDevice,
): Promise<void> {
  const cache = await openModelCache();
  await cache.put(completeMarkerUrl(modelId, device), new Response('complete'));
  await cache.delete(incompleteMarkerUrl(modelId));
  await cache.delete(deletingMarkerUrl(modelId));
}

/** True if the given model's weights appear to be present in the cache. */
export async function isModelCached(
  modelId: string,
  devicePreference: DevicePreference = 'auto',
): Promise<boolean> {
  if (!modelId.trim()) return false;
  const info = await listModelCacheInfo([modelId], devicePreference);
  return info[modelId]!.cached;
}

/** Returns cache readiness and partial-download state in a single cache scan. */
export async function listModelCacheInfo(
  modelIds: string[],
  devicePreference: DevicePreference = 'auto',
): Promise<Record<string, ModelCacheInfo>> {
  const cache = await openModelCache();
  const urls = (await cache.keys()).map((req) => req.url);
  return Object.fromEntries(
    modelIds.map((id) => {
      const { devices, partial } = inspectCache(urls, id);
      const cached =
        devicePreference === 'auto' ? devices.length > 0 : devices.includes(devicePreference);
      return [id, { cached, partial }];
    }),
  );
}

/** Returns a map of modelId → cached for callers that do not need partial state. */
export async function listCachedModels(
  modelIds: string[],
  devicePreference: DevicePreference = 'auto',
): Promise<Record<string, boolean>> {
  const info = await listModelCacheInfo(modelIds, devicePreference);
  return Object.fromEntries(modelIds.map((id) => [id, info[id]?.cached ?? false]));
}

/** Deletes all cached files for a model. Returns the number of entries removed. */
export async function deleteModelCache(modelId: string): Promise<number> {
  if (!modelId.trim()) return 0;
  const cache = await openModelCache();
  const deletingMarker = deletingMarkerUrl(modelId);
  await cache.put(deletingMarker, new Response('deleting'));
  const keys = await cache.keys();
  const needle = `/${modelId}/`;
  let deleted = 0;
  for (const req of keys) {
    if (req.url !== deletingMarker && req.url.includes(needle) && (await cache.delete(req))) {
      deleted++;
    }
  }
  const remaining = (await cache.keys()).some(
    (request) => request.url !== deletingMarker && request.url.includes(needle),
  );
  if (remaining) throw new Error('Some local model files could not be deleted.');
  await cache.delete(deletingMarker);
  return deleted;
}
