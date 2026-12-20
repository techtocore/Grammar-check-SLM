import {
  DEVICE_LABEL,
  isDownloadProgress,
  isOffscreenSender,
  isStatusBroadcast,
  sendToBackground,
  type ModelInfo,
  type ModelStatus,
} from '../shared/messages';
import {
  languageTag,
  onSettingsChanged,
  parseSiteList,
  runnerSettingsKey,
  type Settings,
} from '../shared/settings';
import { AUTO_MODEL, getPreset, MODEL_PRESETS } from '../shared/models';
import { promptApiLanguageOptions } from '../shared/prompt-language';
import { progressPercentage } from '../shared/progress';
import {
  completeFirstRunSetup,
  FIRST_RUN_QUERY_PARAM,
  isFirstRunSetupPending,
  markFirstRunSetupPending,
} from '../shared/onboarding';

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

let settings: Settings | null = null;
let settingsChangeGeneration = 0;
let savedTimer: number | null = null;
let models: ModelInfo[] = [];
let activeStatus: ModelStatus | null = null;
let firstRunVisible = false;
let firstRunComplete = false;
let firstRunModelId: string | null = null;
let downloadPollTimer: number | null = null;
let setupChangeInFlight = 0;
let setupTargetRevision = 0;
let modelRefreshGeneration = 0;
let lastPropagatedSetupTarget: string | null = null;
let setupVerificationInFlight = false;
let setupVerificationError: string | null = null;
let catalogueError: string | null = null;
let aiCheckGeneration = 0;
const progressViews = new Map<
  string,
  { wrap: HTMLElement; bar: HTMLElement; label: HTMLElement }
>();
const downloads = new Map<
  string,
  { progress: number; state: 'downloading' | 'error'; error?: string }
>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function showPageError(context: string, error: unknown): void {
  const alert = el('page-error');
  alert.textContent = `${context} ${errorMessage(error)}`;
  alert.hidden = false;
}

function flashSaved(): void {
  const saved = el('saved');
  saved.hidden = false;
  if (savedTimer !== null) clearTimeout(savedTimer);
  savedTimer = window.setTimeout(() => {
    saved.hidden = true;
  }, 1500);
}

async function save(patch: Partial<Settings>): Promise<void> {
  const settingsGeneration = settingsChangeGeneration;
  const changesSetupTarget = firstRunVisible && ('model' in patch || 'device' in patch);
  if (changesSetupTarget) {
    setupChangeInFlight++;
    setupTargetRevision++;
    firstRunComplete = false;
    setupVerificationError = null;
    lastPropagatedSetupTarget = null;
    if ('model' in patch) firstRunModelId = null;
  }
  try {
    if (changesSetupTarget) {
      await markFirstRunSetupPending().catch((error: unknown) =>
        showPageError('The new model choice could not be marked for setup.', error),
      );
    }
    const next = await sendToBackground<Settings | null>({
      type: 'settings:set',
      target: 'background',
      patch,
    });
    if (!next) throw new Error('The extension did not return updated settings.');
    if (settingsGeneration === settingsChangeGeneration) {
      const languageChanged = next.language !== settings?.language;
      settings = next;
      if (languageChanged) initBuiltinAi();
    }
  } finally {
    if (changesSetupTarget) setupChangeInFlight--;
  }

  flashSaved();
  render();
  if (
    'model' in patch ||
    'backend' in patch ||
    'device' in patch ||
    (firstRunVisible && 'enabled' in patch)
  ) {
    try {
      await refreshModels();
    } catch (error) {
      showPageError('Settings were saved, but the model list could not be refreshed.', error);
    }
  }
  try {
    activeStatus = await sendToBackground<ModelStatus | null>({
      type: 'status',
      target: 'background',
    });
  } catch (error) {
    activeStatus = null;
    showPageError('Settings were saved, but model status could not be refreshed.', error);
  }
  renderModelStatus();
}

function saveFromUi(patch: Partial<Settings>): void {
  el('page-error').hidden = true;
  void save(patch).catch((error: unknown) => {
    render();
    showPageError('Could not save Settings.', error);
    if (firstRunVisible) {
      void refreshModels().catch((refreshError: unknown) =>
        showPageError('First-time setup status could not be recovered.', refreshError),
      );
    }
  });
}

// ---- Model manager ----

function button(label: string, className: string, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `model-btn ${className}`;
  btn.textContent = label;
  btn.addEventListener('click', onClick);
  return btn;
}

function renderModelStatus(): void {
  const container = el('model-status');
  container.replaceChildren();
  const status = activeStatus;
  if (
    !status ||
    status.state === 'idle' ||
    status.state === 'disabled' ||
    settings?.backend === 'prompt' ||
    status.device === 'built-in'
  )
    return;

  const badge = document.createElement('span');
  badge.className = `status-pill ${status.state}`;
  if (status.state === 'loading') badge.textContent = `Loading… ${status.progress}%`;
  else if (status.state === 'ready')
    badge.textContent =
      status.device === 'unknown' ? 'Ready' : `Ready · ${DEVICE_LABEL[status.device]}`;
  else badge.textContent = 'Load failed';
  container.append(badge);

  if (status.state === 'error') {
    container.append(
      button('Retry', 'retry', () => {
        void sendToBackground<ModelStatus>({ type: 'retry', target: 'background' })
          .then((s) => {
            activeStatus = s;
            renderModelStatus();
          })
          .catch((error: unknown) => showPageError('Could not retry the model load.', error));
      }),
    );
    if (status.message || status.error) {
      const detail = document.createElement('div');
      detail.className = 'model-error';
      detail.textContent = status.message ?? status.error ?? '';
      container.append(detail);
    }
  }
}

function paintProgress(modelId: string, progress: number): void {
  const view = progressViews.get(modelId);
  if (!view) return;
  view.bar.style.width = `${progress}%`;
  view.wrap.setAttribute('aria-valuenow', String(progress));
  view.label.textContent = `${progress}%`;
}

function updateProgress(modelId: string, progress: number): void {
  downloads.set(modelId, { state: 'downloading', progress });
  if (!progressViews.has(modelId)) {
    renderModels();
    return;
  }
  // Progress should not rebuild the other rows or steal keyboard focus.
  paintProgress(modelId, progress);
  renderFirstRunSetup();
}

function renderModels(): void {
  const list = el('models-list');
  progressViews.clear();
  list.replaceChildren();

  for (const model of models) {
    const row = document.createElement('div');
    row.className = 'model-row';

    const info = document.createElement('div');
    info.className = 'model-info';
    const title = document.createElement('div');
    title.className = 'model-title';
    title.textContent = model.label;
    if (model.active) {
      const activeBadge = document.createElement('span');
      activeBadge.className = 'badge active';
      activeBadge.textContent = settings?.backend === 'auto' ? 'Fallback' : 'Selected';
      title.append(activeBadge);
    }
    if (model.cached) {
      const cachedBadge = document.createElement('span');
      cachedBadge.className = 'badge cached';
      cachedBadge.textContent = 'Downloaded';
      title.append(cachedBadge);
    }
    if (model.updateAvailable) {
      const updateBadge = document.createElement('span');
      updateBadge.className = 'badge partial';
      updateBadge.textContent = 'Update available';
      title.append(updateBadge);
    }
    if (model.partial && downloads.get(model.modelId)?.state !== 'downloading') {
      const partialBadge = document.createElement('span');
      partialBadge.className = 'badge partial';
      partialBadge.textContent = 'Partial download';
      title.append(partialBadge);
    }
    const desc = document.createElement('div');
    desc.className = 'model-desc';
    desc.textContent = `${model.description} About ${model.approxDownloadMB} MB.`;
    info.append(title, desc);

    const actions = document.createElement('div');
    actions.className = 'model-actions';
    const dl = downloads.get(model.modelId);

    if (dl?.state === 'downloading') {
      const wrap = document.createElement('div');
      wrap.className = 'mini-progress';
      wrap.setAttribute('role', 'progressbar');
      wrap.setAttribute('aria-label', `${model.label} download progress`);
      wrap.setAttribute('aria-valuemin', '0');
      wrap.setAttribute('aria-valuemax', '100');
      const bar = document.createElement('div');
      bar.className = 'mini-bar';
      const label = document.createElement('span');
      label.className = 'download-percent';
      wrap.append(bar);
      progressViews.set(model.modelId, { wrap, bar, label });
      paintProgress(model.modelId, dl.progress);
      actions.append(wrap, label);
    } else {
      if (!model.compatible) {
        desc.textContent =
          settings?.device === 'wasm'
            ? 'Requires WebGPU. Change acceleration from WASM to use this model.'
            : 'WebGPU is not available on this device.';
      } else if (!model.active) {
        actions.append(
          button('Use', 'use', () =>
            saveFromUi({
              model: model.id,
              ...(settings?.backend === 'prompt' ? { backend: 'transformers' } : {}),
            }),
          ),
        );
      }
      if (model.compatible && (!model.cached || model.updateAvailable)) {
        actions.append(
          button(model.updateAvailable ? 'Update' : 'Download', 'download', () => {
            void startModelDownload(model);
          }),
        );
      }
      if (model.cached || model.partial) {
        actions.append(
          button('Delete', 'delete', () => {
            void deleteModel(model);
          }),
        );
      }
      if (dl?.state === 'error') {
        const err = document.createElement('div');
        err.className = 'model-error';
        err.textContent = dl.error ?? 'Download failed';
        actions.append(err);
      }
    }

    for (const btn of actions.querySelectorAll('button')) {
      btn.setAttribute('aria-label', `${btn.textContent} ${model.label}`);
    }
    row.append(info, actions);
    list.append(row);
  }
  renderFirstRunSetup();
  syncDownloadPolling();
}

async function refreshModels(): Promise<void> {
  const targetRevision = setupTargetRevision;
  const refreshGeneration = ++modelRefreshGeneration;
  let response: ModelInfo[] | { error: string };
  try {
    response = await sendToBackground<ModelInfo[] | { error: string }>({
      type: 'models:list',
      target: 'background',
    });
  } catch (error) {
    response = { error: errorMessage(error) };
  }
  if (targetRevision !== setupTargetRevision || refreshGeneration !== modelRefreshGeneration) {
    return;
  }
  if (!Array.isArray(response) || response.length === 0) {
    catalogueError = Array.isArray(response)
      ? 'The local model catalogue could not be loaded.'
      : response.error;
    renderFirstRunSetup();
    throw new Error(catalogueError);
  }
  catalogueError = null;
  models = response;
  renderModelOptions();
  for (const model of models) {
    const status = activeStatus;
    const loadingThisModel =
      status?.state === 'loading' &&
      (status.modelId === model.modelId || (!status.modelId && model.active));
    if (model.download) {
      downloads.set(model.modelId, { ...model.download });
    } else if (model.partial && !model.cached && loadingThisModel) {
      downloads.set(model.modelId, {
        progress: status?.progress ?? 0,
        state: 'downloading',
      });
    } else if (model.partial && !model.cached) {
      downloads.set(model.modelId, {
        progress: 0,
        state: 'error',
        error: 'The previous download was interrupted. Retry it or delete the partial files.',
      });
    } else {
      downloads.delete(model.modelId);
    }
  }
  renderModels();
  if (firstRunVisible) void beginFirstRunSetup();
}

function syncDownloadPolling(): void {
  const active = [...downloads.values()].some((download) => download.state === 'downloading');
  if (!active) {
    if (downloadPollTimer !== null) window.clearTimeout(downloadPollTimer);
    downloadPollTimer = null;
    return;
  }
  if (downloadPollTimer !== null) return;

  downloadPollTimer = window.setTimeout(() => {
    downloadPollTimer = null;
    void refreshModels()
      .catch((error: unknown) => showPageError('Download status could not be refreshed.', error))
      .finally(syncDownloadPolling);
  }, 3000);
}

async function startModelDownload(model: ModelInfo, purpose?: 'onboarding'): Promise<void> {
  const alreadyDownloading = downloads.get(model.modelId)?.state === 'downloading';
  if (alreadyDownloading && purpose !== 'onboarding') return;

  if (!alreadyDownloading) {
    downloads.set(model.modelId, { progress: 0, state: 'downloading' });
    renderModels();
  }
  if (purpose === 'onboarding') {
    lastPropagatedSetupTarget = setupTargetKey(model);
  }
  try {
    const response = await sendToBackground<{ ok: boolean; error?: string }>({
      type: 'models:download',
      target: 'background',
      modelId: model.modelId,
      purpose,
    });
    if (!response?.ok) {
      throw new Error(response?.error ?? 'The model download could not be started.');
    }
  } catch (error) {
    if (purpose === 'onboarding') lastPropagatedSetupTarget = null;
    downloads.set(model.modelId, {
      progress: 0,
      state: 'error',
      error: errorMessage(error),
    });
    renderModels();
  }
}

async function deleteModel(model: ModelInfo): Promise<void> {
  try {
    const response = await sendToBackground<{ ok: boolean; error?: string }>({
      type: 'models:delete',
      target: 'background',
      modelId: model.modelId,
    });
    if (!response.ok) {
      throw new Error(response.error ?? 'The downloaded model could not be deleted.');
    }
    downloads.delete(model.modelId);
    if (firstRunComplete && firstRunModelId === model.modelId) {
      firstRunComplete = false;
      firstRunVisible = false;
    }
    await refreshModels();
  } catch (error) {
    downloads.set(model.modelId, {
      progress: 0,
      state: 'error',
      error: errorMessage(error),
    });
    renderModels();
  }
}

// ---- First-run setup ----

function firstRunModel(): ModelInfo | undefined {
  const active = models.find((model) => model.active);
  if (firstRunVisible && !firstRunComplete && active && active.modelId !== firstRunModelId) {
    firstRunModelId = active.modelId;
    return active;
  }

  const existing = models.find((model) => model.modelId === firstRunModelId);
  if (existing) return existing;

  const target = active ?? models[0];
  firstRunModelId = target?.modelId ?? null;
  return target;
}

function setupTargetKey(model: ModelInfo): string {
  return `${model.modelId}\u0000${settings?.device ?? 'auto'}`;
}

async function propagateSetupTarget(
  model: ModelInfo,
): Promise<{ ok: boolean; reset: boolean; error?: string }> {
  return sendToBackground<{ ok: boolean; reset: boolean; error?: string }>({
    type: 'models:onboarding:select',
    target: 'background',
    modelId: model.modelId,
    cached: model.cached,
  });
}

function renderFirstRunSetup(): void {
  const card = el('first-run-card');
  card.hidden = !firstRunVisible || settings?.backend === 'prompt';
  if (card.hidden) return;

  const copy = el('first-run-copy');
  const title = el('first-run-title');
  const status = el('first-run-status');
  const progress = el('first-run-progress');
  const bar = el<HTMLDivElement>('first-run-bar');
  const action = el<HTMLButtonElement>('first-run-action');
  const model = firstRunModel();

  action.hidden = true;
  progress.hidden = false;
  title.textContent = firstRunComplete ? 'Setup complete' : 'Preparing your local model';
  el('first-run-hint').hidden = firstRunComplete || settings?.enabled === false;

  if (settings?.enabled === false) {
    title.textContent = 'Website checks are paused';
    status.textContent = 'Turn on website checks to resume setup.';
    progress.hidden = true;
    return;
  }

  if (model) {
    copy.textContent = `${model.label} uses about ${model.approxDownloadMB} MB. It stays on this device for offline checks.`;
  }

  if (firstRunComplete) {
    status.textContent =
      'The model corrected the test sentence. You can start typing in your browser tabs.';
    bar.style.width = '100%';
    progress.setAttribute('aria-valuenow', '100');
    return;
  }

  if (!model || catalogueError) {
    status.textContent = catalogueError ?? 'Checking available models…';
    progress.hidden = true;
    action.textContent = 'Retry setup';
    action.hidden = !catalogueError;
    return;
  }

  const download = downloads.get(model.modelId);
  if (download?.state === 'error') {
    status.textContent = `Download failed: ${download.error ?? 'Unknown error'}`;
    bar.style.width = '0%';
    progress.setAttribute('aria-valuenow', '0');
    action.textContent = 'Retry download';
    action.hidden = false;
    return;
  }

  if (setupVerificationInFlight) {
    status.textContent = 'Model downloaded. Running a test grammar check…';
    bar.style.width = '100%';
    progress.setAttribute('aria-valuenow', '100');
    return;
  }

  if (setupVerificationError) {
    status.textContent = `Test grammar check failed: ${setupVerificationError}`;
    progress.hidden = true;
    action.textContent = 'Retry verification';
    action.hidden = false;
    return;
  }

  if (model.cached) {
    status.textContent = 'Model downloaded. Preparing a test grammar check…';
    bar.style.width = '100%';
    progress.setAttribute('aria-valuenow', '100');
    return;
  }

  const percent = download?.state === 'downloading' ? download.progress : 0;
  status.textContent =
    download?.state === 'downloading'
      ? `Downloading ${model.label}… ${percent}%`
      : `Preparing ${model.label} download…`;
  bar.style.width = `${percent}%`;
  progress.setAttribute('aria-valuenow', String(percent));
}

async function finishFirstRunSetup(targetRevision: number): Promise<void> {
  if (firstRunComplete || setupChangeInFlight > 0) return;
  const activation = await sendToBackground<{ ok: boolean; error?: string }>({
    type: 'setup:complete',
    target: 'background',
  });
  if (targetRevision !== setupTargetRevision) return;
  if (!activation.ok) {
    throw new Error(activation.error ?? 'Existing tabs could not be activated.');
  }
  await completeFirstRunSetup();
  if (targetRevision !== setupTargetRevision) return;
  firstRunComplete = true;
  removeFirstRunQuery();
  renderFirstRunSetup();
}

async function verifyFirstRunSetup(model: ModelInfo): Promise<void> {
  if (setupVerificationInFlight || firstRunComplete || setupChangeInFlight > 0) return;
  const targetRevision = setupTargetRevision;
  const targetKey = setupTargetKey(model);
  setupVerificationInFlight = true;
  setupVerificationError = null;
  renderFirstRunSetup();
  try {
    const response = await sendToBackground<{ ok: boolean; error?: string }>({
      type: 'setup:verify',
      target: 'background',
    });
    const currentModel = firstRunModel();
    if (
      targetRevision !== setupTargetRevision ||
      !currentModel ||
      setupTargetKey(currentModel) !== targetKey
    ) {
      return;
    }
    if (!response.ok) throw new Error(response.error ?? 'The test grammar check failed.');
    await finishFirstRunSetup(targetRevision);
  } catch (error) {
    if (targetRevision === setupTargetRevision) setupVerificationError = errorMessage(error);
  } finally {
    setupVerificationInFlight = false;
    renderFirstRunSetup();
    if (targetRevision !== setupTargetRevision) void beginFirstRunSetup();
  }
}

async function beginFirstRunSetup(): Promise<void> {
  if (
    !firstRunVisible ||
    firstRunComplete ||
    catalogueError ||
    !settings?.enabled ||
    settings.backend === 'prompt'
  )
    return;
  const model = firstRunModel();
  if (!model) {
    renderFirstRunSetup();
    return;
  }

  const targetRevision = setupTargetRevision;
  const targetKey = setupTargetKey(model);
  if (lastPropagatedSetupTarget !== targetKey) {
    let response: { ok: boolean; reset: boolean; error?: string };
    try {
      response = await propagateSetupTarget(model);
    } catch (error) {
      if (targetRevision !== setupTargetRevision) return;
      lastPropagatedSetupTarget = null;
      downloads.set(model.modelId, {
        progress: 0,
        state: 'error',
        error: errorMessage(error),
      });
      renderModels();
      return;
    }
    const currentModel = firstRunModel();
    if (
      targetRevision !== setupTargetRevision ||
      !currentModel ||
      setupTargetKey(currentModel) !== targetKey
    ) {
      return;
    }
    if (!response.ok) {
      lastPropagatedSetupTarget = null;
      downloads.set(model.modelId, {
        progress: 0,
        state: 'error',
        error: response.error ?? 'The setup target could not be selected.',
      });
      renderModels();
      return;
    }
    if (response.reset) {
      downloads.delete(model.modelId);
      for (const [modelId, download] of downloads) {
        if (download.state === 'downloading') downloads.delete(modelId);
      }
      renderModels();
    }
    lastPropagatedSetupTarget = targetKey;
  }
  // Selecting a target can abort an obsolete download before the queued
  // settings update finishes. Starting a new load must wait for that update.
  if (setupChangeInFlight > 0 || setupVerificationError) return;
  if (model.cached) {
    await verifyFirstRunSetup(model);
    return;
  }

  const current = downloads.get(model.modelId);
  if (current?.state === 'downloading' || current?.state === 'error') {
    renderFirstRunSetup();
    return;
  }
  await startModelDownload(model, 'onboarding');
}

async function retryFirstRunSetup(): Promise<void> {
  try {
    el('page-error').hidden = true;
    if (models.length === 0 || catalogueError) {
      await refreshModels();
      return;
    }
    const model = firstRunModel();
    if (!model) throw new Error('The local model catalogue is unavailable.');
    lastPropagatedSetupTarget = null;
    setupVerificationError = null;
    downloads.delete(model.modelId);
    await beginFirstRunSetup();
  } catch (error) {
    showPageError('Could not restart first-time setup.', error);
    renderFirstRunSetup();
  }
}

async function initializeFirstRunSetup(): Promise<void> {
  const url = new URL(window.location.href);
  const requested = url.searchParams.get(FIRST_RUN_QUERY_PARAM) === '1';

  if (requested) {
    firstRunVisible = true;
    try {
      await markFirstRunSetupPending();
      removeFirstRunQuery();
    } catch (error) {
      showPageError('First-time setup state could not be saved.', error);
    }
  }

  try {
    if (await isFirstRunSetupPending()) firstRunVisible = true;
  } catch (error) {
    if (!requested) showPageError('First-time setup state could not be loaded.', error);
  }
  renderFirstRunSetup();
}

function removeFirstRunQuery(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has(FIRST_RUN_QUERY_PARAM)) return;
  url.searchParams.delete(FIRST_RUN_QUERY_PARAM);
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
}

function wireFirstRunSetup(): void {
  el<HTMLButtonElement>('first-run-action').addEventListener('click', () => {
    void retryFirstRunSetup();
  });
}

// ---- Chrome built-in AI (Prompt API) setup ----

function initBuiltinAi(): void {
  const generation = ++aiCheckGeneration;
  const card = el('ai-card');
  const statusEl = el('ai-status');
  const hint = el('ai-hint');
  const setupBtn = el<HTMLButtonElement>('ai-setup');
  const progressWrap = el<HTMLDivElement>('ai-progress');
  const bar = el<HTMLDivElement>('ai-bar');
  const lm = globalThis.LanguageModel;

  card.hidden = false;
  setupBtn.hidden = true;
  progressWrap.hidden = true;

  if (!lm) {
    hint.textContent =
      'This browser does not support Chrome AI. Choose Local or Automatic to use a local model.';
    return;
  }

  const setPill = (text: string, cls = ''): void => {
    const pill = document.createElement('span');
    pill.className = `status-pill ${cls}`.trim();
    pill.textContent = text;
    statusEl.replaceChildren(pill);
  };

  const render = (availability: LanguageModelAvailability): void => {
    if (generation !== aiCheckGeneration) return;
    setupBtn.hidden = true;
    progressWrap.hidden = true;
    if (availability === 'available') {
      setPill('Ready', 'ready');
      hint.textContent = 'Gemini Nano is ready. Choose Chrome AI or Automatic to use it.';
    } else if (availability === 'downloadable') {
      setPill('Not set up');
      hint.textContent = 'Chrome can download Gemini Nano for on-device checks. This is optional.';
      setupBtn.hidden = false;
    } else if (availability === 'downloading') {
      setPill('Downloading…');
      hint.textContent = 'Chrome is downloading Gemini Nano…';
    } else {
      setPill('Unavailable', 'error');
      hint.textContent =
        'Chrome AI is unavailable for this device or language. Choose Local or Automatic instead.';
    }
  };

  void lm
    .availability(promptApiLanguageOptions(settings?.language))
    .then(render)
    .catch((error: unknown) => {
      if (generation !== aiCheckGeneration) return;
      setPill('Status unavailable', 'error');
      hint.textContent = `Chrome built-in AI status could not be checked: ${errorMessage(error)}`;
    });

  setupBtn.onclick = () => {
    void (async () => {
      setupBtn.disabled = true;
      setupBtn.hidden = true;
      progressWrap.hidden = false;
      progressWrap.setAttribute('aria-valuenow', '0');
      bar.style.width = '0%';
      try {
        const session = await lm.create({
          ...promptApiLanguageOptions(settings?.language),
          monitor(monitor) {
            monitor.addEventListener('downloadprogress', (event) => {
              if (generation !== aiCheckGeneration) return;
              const progress = progressPercentage(event as ProgressEvent);
              bar.style.width = `${progress}%`;
              progressWrap.setAttribute('aria-valuenow', String(progress));
            });
          },
        });
        session.destroy();
        render('available');
      } catch (error) {
        if (generation !== aiCheckGeneration) return;
        setPill('Set-up failed', 'error');
        hint.textContent = `Set-up failed: ${error instanceof Error ? error.message : String(error)}`;
        progressWrap.hidden = true;
        setupBtn.hidden = false;
      } finally {
        setupBtn.disabled = false;
      }
    })();
  };
}

function modelDescription(id: string): string {
  if (id === AUTO_MODEL) {
    return 'Reuses a compatible download first. Otherwise chooses Qwen3.5 for WebGPU or Qwen3 for WASM.';
  }
  const preset = getPreset(id);
  if (!preset) return '';
  return `${preset.description} (~${preset.approxDownloadMB} MB download, cached after first use).`;
}

function backendDescription(backend: Settings['backend']): string {
  if (backend === 'prompt') {
    return "Uses Chrome's built-in Gemini Nano. Chrome may download it during one-time setup. Requires a supported Chrome build.";
  }
  if (backend === 'transformers') {
    return 'Uses the on-device model prepared during setup. This is the default for reliable checking.';
  }
  return "Uses Chrome's built-in AI only when it is ready; otherwise uses the local model below.";
}

function renderModelOptions(): void {
  if (!settings) return;
  const select = el<HTMLSelectElement>('model');
  if (select.options.length === 0) {
    select.add(new Option('Recommended for this device', AUTO_MODEL));
    for (const preset of MODEL_PRESETS) select.add(new Option(preset.label, preset.id));
  }
  for (const option of select.options) {
    const model = models.find((candidate) => candidate.id === option.value);
    option.disabled =
      model?.compatible === false ||
      (settings.device === 'wasm' && getPreset(option.value)?.requiresWebGPU === true);
  }
  select.value = settings.model;
  el('model-desc').textContent = modelDescription(settings.model);
}

function renderInput(id: string, value: string): void {
  const input = el<HTMLInputElement | HTMLTextAreaElement>(id);
  // A storage event from another control must not erase unsaved or invalid input.
  if (input.dataset.editing !== 'true' && input.value !== value) input.value = value;
}

function render(): void {
  if (!settings) return;
  el<HTMLInputElement>('enabled').checked = settings.enabled;
  el<HTMLSelectElement>('backend').value = settings.backend;
  el('backend-desc').textContent = backendDescription(settings.backend);
  el<HTMLSelectElement>('device').value = settings.device;
  renderInput('language', settings.language);
  el<HTMLInputElement>('debounce').value = String(settings.debounceMs);
  el('debounce-val').textContent = String(settings.debounceMs);
  el('debounce').setAttribute('aria-valuetext', `${settings.debounceMs} milliseconds`);
  renderInput('minWords', String(settings.minWords));
  el<HTMLInputElement>('ce').checked = settings.checkContentEditable;
  el<HTMLInputElement>('ti').checked = settings.checkTextInputs;

  renderModelOptions();

  // Local model + acceleration only matter when a local model can run. Hide
  // them for the Chrome-AI-only engine so nothing implies a local model is used.
  const localUsed = settings.backend !== 'prompt';
  el('model-field').hidden = !localUsed;
  el('device-field').hidden = !localUsed;
  el('model-label').textContent = settings.backend === 'auto' ? 'Fallback model' : 'Local model';

  el<HTMLSelectElement>('siteMode').value = settings.siteMode;
  renderInput('allowlist', settings.allowlist.join('\n'));
  renderInput('denylist', settings.denylist.join('\n'));
  el('allow-wrap').hidden = settings.siteMode !== 'allowlist';
  el('deny-wrap').hidden = settings.siteMode !== 'denylist';
  el('site-hint').textContent =
    settings.siteMode === 'all'
      ? 'Toggle the current site from the toolbar. These rules only affect automatic checks.'
      : 'One URL per line, including https:// or http://. Paths are ignored. Use file:// for all local files.';
  renderFirstRunSetup();
}

function wireInput(id: string, parse: (value: string) => Partial<Settings>): void {
  const input = el<HTMLInputElement | HTMLTextAreaElement>(id);
  const error = el(`${id}-error`);
  input.addEventListener('input', () => {
    input.dataset.editing = 'true';
  });
  input.addEventListener('change', () => {
    let patch: Partial<Settings>;
    try {
      patch = parse(input.value);
    } catch (reason) {
      input.dataset.editing = 'true';
      input.setAttribute('aria-invalid', 'true');
      error.textContent = `Not saved. ${errorMessage(reason)}`;
      error.hidden = false;
      el('saved').hidden = true;
      return;
    }
    delete input.dataset.editing;
    input.removeAttribute('aria-invalid');
    error.hidden = true;
    saveFromUi(patch);
  });
}

function wire(): void {
  el<HTMLInputElement>('enabled').addEventListener('change', (e) =>
    saveFromUi({ enabled: (e.target as HTMLInputElement).checked }),
  );
  el<HTMLSelectElement>('backend').addEventListener('change', (e) =>
    saveFromUi({ backend: (e.target as HTMLSelectElement).value as Settings['backend'] }),
  );
  el<HTMLSelectElement>('model').addEventListener('change', (e) =>
    saveFromUi({ model: (e.target as HTMLSelectElement).value }),
  );
  el<HTMLSelectElement>('device').addEventListener('change', (e) => {
    const device = (e.target as HTMLSelectElement).value as Settings['device'];
    const selectedPreset = settings ? getPreset(settings.model) : undefined;
    saveFromUi({
      device,
      ...(device === 'wasm' && selectedPreset?.requiresWebGPU ? { model: AUTO_MODEL } : {}),
    });
  });
  wireInput('language', (value) => {
    const language = languageTag(value);
    if (!language) throw new Error('Enter a valid language tag, such as en-US.');
    return { language };
  });
  el<HTMLInputElement>('debounce').addEventListener('input', (e) => {
    const value = (e.target as HTMLInputElement).value;
    el('debounce-val').textContent = value;
    el('debounce').setAttribute('aria-valuetext', `${value} milliseconds`);
  });
  el<HTMLInputElement>('debounce').addEventListener('change', (e) =>
    saveFromUi({ debounceMs: Number((e.target as HTMLInputElement).value) }),
  );
  wireInput('minWords', (value) => {
    const minWords = Number(value);
    if (!Number.isInteger(minWords) || minWords < 1 || minWords > 50)
      throw new Error('Enter a whole number from 1 to 50.');
    return { minWords };
  });
  el<HTMLInputElement>('ce').addEventListener('change', (e) =>
    saveFromUi({ checkContentEditable: (e.target as HTMLInputElement).checked }),
  );
  el<HTMLInputElement>('ti').addEventListener('change', (e) =>
    saveFromUi({ checkTextInputs: (e.target as HTMLInputElement).checked }),
  );
  el<HTMLSelectElement>('siteMode').addEventListener('change', (e) =>
    saveFromUi({ siteMode: (e.target as HTMLSelectElement).value as Settings['siteMode'] }),
  );
  wireInput('allowlist', (value) => ({ allowlist: parseSiteList(value) }));
  wireInput('denylist', (value) => ({ denylist: parseSiteList(value) }));
}

function wireBroadcasts(): void {
  chrome.runtime.onMessage.addListener((message: unknown, sender) => {
    if (!isOffscreenSender(sender, chrome.runtime.id)) return;
    if (isStatusBroadcast(message)) {
      activeStatus = message.status;
      renderModelStatus();
      const localLoading =
        message.status.state === 'loading' &&
        (message.status.device === 'webgpu' ||
          message.status.device === 'wasm' ||
          models.some((candidate) => candidate.modelId === message.status.modelId));
      if (localLoading) {
        const model =
          models.find((candidate) => candidate.modelId === message.status.modelId) ??
          models.find((candidate) => candidate.active);
        if (firstRunVisible && model && !model.cached)
          updateProgress(model.modelId, message.status.progress);
      } else if (
        message.status.state === 'error' ||
        (message.status.state === 'ready' && message.status.device !== 'built-in')
      ) {
        void refreshModels().catch((error: unknown) =>
          showPageError('Local model status could not be refreshed.', error),
        );
      }
    } else if (isDownloadProgress(message)) {
      if (message.state === 'downloading') {
        updateProgress(message.modelId, message.progress);
      } else if (message.state === 'error') {
        downloads.set(message.modelId, {
          progress: 0,
          state: 'error',
          error: message.error ?? 'Download failed',
        });
        renderModels();
      } else if (message.state === 'cancelled') {
        downloads.delete(message.modelId);
        renderModels();
      } else {
        // done
        downloads.delete(message.modelId);
        void refreshModels().catch((error: unknown) => {
          downloads.set(message.modelId, {
            progress: 0,
            state: 'error',
            error: 'The download finished, but its cache could not be verified. Retry setup.',
          });
          renderModels();
          showPageError('The model downloaded, but its status could not be refreshed.', error);
        });
      }
      renderFirstRunSetup();
    }
  });
}

async function init(): Promise<void> {
  wireBroadcasts();
  wireFirstRunSetup();
  await initializeFirstRunSetup();

  const loaded = await sendToBackground<Settings | null>({
    type: 'settings:get',
    target: 'background',
  });
  if (!loaded) throw new Error('The extension did not return its settings.');
  settings = loaded;
  render();
  onSettingsChanged((next) => {
    settingsChangeGeneration++;
    const languageChanged = settings?.language !== next.language;
    const enabledChanged = settings?.enabled !== next.enabled;
    const runnerChanged =
      settings !== null && runnerSettingsKey(settings) !== runnerSettingsKey(next);
    if (firstRunVisible && (runnerChanged || enabledChanged)) {
      setupTargetRevision++;
      setupVerificationError = null;
    }
    settings = next;
    render();
    if (languageChanged) initBuiltinAi();
    if (runnerChanged || enabledChanged) {
      void refreshModels().catch((error: unknown) =>
        showPageError('The model list could not be refreshed after a settings change.', error),
      );
      void sendToBackground<ModelStatus | null>({ type: 'status', target: 'background' })
        .then((status) => {
          activeStatus = status;
          renderModelStatus();
        })
        .catch((error: unknown) =>
          showPageError('Model status could not be refreshed after a settings change.', error),
        );
    }
  });
  wire();
  initBuiltinAi();
  try {
    activeStatus = await sendToBackground<ModelStatus | null>({
      type: 'status',
      target: 'background',
    });
  } catch (error) {
    activeStatus = null;
    showPageError('Model status could not be loaded.', error);
  }
  renderModelStatus();
  await refreshModels();
}

void init().catch((error: unknown) => {
  showPageError('Settings could not be initialized.', error);
  renderFirstRunSetup();
});
