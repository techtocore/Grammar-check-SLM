import {
  DEVICE_LABEL,
  isOffscreenSender,
  isStatusBroadcast,
  sendToBackground,
  type ModelStatus,
} from '../shared/messages';
import { sendCheck } from '../shared/checks';
import {
  isSiteEnabled,
  onSettingsChanged,
  originOf,
  runnerSettingsKey,
  setSiteEnabled,
  type Settings,
} from '../shared/settings';
import { AUTO_MODEL, MODEL_PRESETS } from '../shared/models';
import { promptApiLanguageOptions } from '../shared/prompt-language';
import type { PendingCorrection } from '../shared/pending';
import type { EditorDraft } from '../shared/editor-draft';
import type { Correction } from '../core/types';
import { applyCorrections } from '../core/corrections';
import { buildEditorDiff } from './editor-diff';

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

let settings: Settings | null = null;
let settingsChangeGeneration = 0;
let origin: string | null = null;
let activeStatus: ModelStatus | null = null;

// ---- Editor state ----
let editorSeq = 0;
let editorTimer: number | null = null;
let copyTimer: number | null = null;
let activeCheck: AbortController | null = null;
let editorTouched = false;
let temporarySelection = false;
let composing = false;
let lastCorrected = '';
let lastCorrections: Correction[] | null = null;
let draftSaveSeq = 0;
let lastDraftRevision = 0;
let currentTextRevision: number | null = null;
let currentDraftSave: Promise<DraftSaveOutcome> | null = null;
const draftSourceId = crypto.randomUUID();

const pageUrl = new URL(window.location.href);
const expandedView = pageUrl.searchParams.get('view') === 'expanded';
const shortcutKey = navigator.userAgent.includes('Mac') ? '⌘' : 'Ctrl';

const STATUS_TEXT: Record<ModelStatus['state'], string> = {
  idle: 'Idle — loads on first use',
  loading: 'Loading model…',
  ready: 'Ready',
  error: 'Model failed to load',
  disabled: 'Website checks paused',
};

// ============================ Status ============================

function compactStatus(status: ModelStatus | null): string {
  const state = status?.state ?? 'idle';
  if (state === 'loading' && status) return `Loading model… ${status.progress}%`;
  if (state === 'ready' && status) {
    return status.device === 'unknown' ? 'Ready' : `Ready · ${DEVICE_LABEL[status.device]}`;
  }
  if (state === 'error') return 'Model error — see Controls';
  if (state === 'disabled') return 'Website checks paused';
  return 'Private · on-device AI';
}

function renderStatusCard(status: ModelStatus | null): void {
  const dot = el('dot');
  const text = el('status-text');
  const progressWrap = el<HTMLDivElement>('progress-wrap');
  const bar = el<HTMLDivElement>('bar');
  const meta = el('meta');
  const errorDetail = el<HTMLDivElement>('error-detail');
  const retry = el<HTMLButtonElement>('retry');

  const state = status?.state ?? 'idle';
  // The header already shows the compact status ("Ready · Chrome AI"), so only
  // surface the standalone card when it adds something: a loading progress bar
  // or an error with a Retry button. This keeps the Controls panel compact.
  el('status-card').hidden = state !== 'loading' && state !== 'error';
  dot.className = `dot ${state}`;
  text.textContent =
    state === 'loading' && status
      ? `Loading model… ${status.progress}%`
      : state === 'error' && status?.message
        ? status.message
        : STATUS_TEXT[state];

  if (state === 'loading' && status) {
    progressWrap.hidden = false;
    bar.style.width = `${status.progress}%`;
    progressWrap.setAttribute('aria-valuenow', String(status.progress));
  } else {
    progressWrap.hidden = true;
  }

  if (status && (state === 'ready' || state === 'loading')) {
    const preset = MODEL_PRESETS.find((p) => p.modelId === status.modelId);
    const name = preset?.label ?? status.modelId;
    const device = DEVICE_LABEL[status.device];
    meta.textContent =
      !device || name.includes(device) || status.device === 'built-in'
        ? name
        : [name, device].filter(Boolean).join(' · ');
  } else {
    meta.textContent = '';
  }

  const isError = state === 'error';
  retry.hidden = !isError || status?.modelId === 'popup';
  errorDetail.hidden = !(isError && status?.error);
  errorDetail.textContent = isError ? (status?.error ?? '') : '';
}

function renderStatus(status: ModelStatus | null): void {
  activeStatus = status;
  const state = status?.state ?? 'idle';
  el('header-dot').className = `header-dot ${state}`;
  el('header-status').textContent = compactStatus(status);
  renderStatusCard(status);
  updateEditorHint();
}

function reportPopupError(context: string, error: unknown): void {
  renderStatus({
    state: 'error',
    progress: 0,
    modelId: 'popup',
    device: 'unknown',
    message: context,
    error: errorMessage(error),
  });
}

// ============================ Editor ============================

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setHint(text: string, error = false): void {
  const hint = el('editor-hint');
  hint.textContent = text || `${shortcutKey}+Enter to check`;
  hint.dataset.state = error ? 'error' : 'normal';
}

function setDraftStatus(text: string, state: 'normal' | 'error' = 'normal', detail = ''): void {
  const status = el('editor-save-status');
  status.textContent = text;
  status.dataset.state = state;
  status.title = detail
    ? `Drafts are stored only on this device. ${detail}`
    : 'Drafts are stored only on this device.';
}

function hideResult(): void {
  el('editor-result').hidden = true;
  el('result-body').replaceChildren();
  resetCopyFeedback();
  lastCorrected = '';
  lastCorrections = null;
}

function nextDraftRevision(): number {
  lastDraftRevision = Math.max(Date.now(), lastDraftRevision + 1);
  return lastDraftRevision;
}

interface DraftSaveOutcome {
  saved: boolean;
  revision: number;
}

function persistEditorState(): void {
  if (temporarySelection) return;
  const seq = ++draftSaveSeq;
  const revision = nextDraftRevision();
  const text = el<HTMLTextAreaElement>('editor-input').value;
  currentTextRevision = revision;
  setDraftStatus('Saving…');
  const operation = (async (): Promise<DraftSaveOutcome> => {
    try {
      let response: { ok: boolean; applied?: boolean; revision?: number; error?: string };
      if (text.length === 0) {
        response = await sendToBackground({
          type: 'editor:draft:clear',
          target: 'background',
          sourceId: draftSourceId,
          sequence: seq,
          revision,
        });
      } else {
        response = await sendToBackground({
          type: 'editor:draft:save',
          target: 'background',
          sourceId: draftSourceId,
          sequence: seq,
          revision,
          draft: { text },
        });
      }
      if (!response.ok) throw new Error(response.error ?? 'The draft could not be saved.');
      if (response.revision !== undefined) {
        lastDraftRevision = Math.max(lastDraftRevision, response.revision);
      }
      if (!response.applied) {
        if (seq === draftSaveSeq) {
          currentTextRevision = null;
          currentDraftSave = null;
          setDraftStatus('Changed elsewhere', 'error', 'A newer editor draft is already saved.');
        }
        return { saved: false, revision };
      }
      if (seq === draftSaveSeq) setDraftStatus(text.length === 0 ? 'Cleared' : 'Saved');
      return { saved: true, revision };
    } catch (error) {
      if (seq === draftSaveSeq) {
        currentTextRevision = null;
        currentDraftSave = null;
        setDraftStatus('Not saved', 'error', errorMessage(error));
      }
      return { saved: false, revision };
    }
  })();
  currentDraftSave = operation;
}

async function savedRevisionFor(text: string): Promise<number | undefined> {
  const revision = currentTextRevision;
  const saving = currentDraftSave;
  if (revision === null || !saving) return undefined;
  const outcome = await saving;
  if (
    !outcome.saved ||
    currentTextRevision !== revision ||
    el<HTMLTextAreaElement>('editor-input').value !== text
  ) {
    return undefined;
  }
  return revision;
}

async function persistEditorResult(
  text: string,
  corrections: Correction[],
  baseRevision: number,
  configKey: string,
): Promise<void> {
  try {
    const response = await sendToBackground<{
      ok: boolean;
      applied?: boolean;
      error?: string;
    }>({
      type: 'editor:draft:result',
      target: 'background',
      baseRevision,
      text,
      corrections,
      configKey,
    });
    if (!response.ok)
      throw new Error(response.error ?? 'The correction result could not be saved.');
    if (
      !response.applied &&
      currentTextRevision === baseRevision &&
      el<HTMLTextAreaElement>('editor-input').value === text
    ) {
      setDraftStatus('Changed elsewhere', 'error', 'A newer editor draft is already saved.');
    }
  } catch (error) {
    if (
      currentTextRevision === baseRevision &&
      el<HTMLTextAreaElement>('editor-input').value === text
    ) {
      setDraftStatus('Result not saved', 'error', errorMessage(error));
    }
  }
}

function updateEditorControls(): void {
  const input = el<HTMLTextAreaElement>('editor-input');
  const length = input.value.length;
  el('editor-count').textContent = `${length} character${length === 1 ? '' : 's'}`;
  const check = el<HTMLButtonElement>('editor-correct');
  check.disabled = activeCheck !== null || composing || !input.value.trim();
  check.setAttribute('aria-busy', String(activeCheck !== null));
  check.title = `Check now (${shortcutKey}+Enter)`;
  const clear = el<HTMLButtonElement>('editor-clear');
  clear.disabled = !temporarySelection && length === 0;
  clear.textContent = temporarySelection ? 'Back to draft' : 'Clear';
  el('editor-label').textContent = temporarySelection ? 'Selected text' : 'Text to check';
  el('open-editor-page').hidden = expandedView || temporarySelection;
}

function updateEditorHint(): void {
  if (!activeCheck) return;
  const state = activeStatus?.state;
  if (state === 'loading') setHint(`Loading model… ${activeStatus?.progress ?? 0}%`);
  else if (state === 'error') setHint(activeStatus?.message ?? 'Model failed to load.', true);
  else setHint('Checking…');
}

function renderResultBody(): void {
  const body = el('result-body');
  const showChanges = el<HTMLInputElement>('show-changes').checked;
  if (!showChanges || !lastCorrections?.length) {
    body.textContent = lastCorrected;
    return;
  }
  const fragment = document.createDocumentFragment();
  const source = el<HTMLTextAreaElement>('editor-input').value;
  for (const part of buildEditorDiff(source, lastCorrections)) {
    if (part.kind === 'unchanged') {
      fragment.append(part.text);
      continue;
    }
    const element = document.createElement(part.kind === 'deletion' ? 'del' : 'ins');
    element.className = part.kind === 'deletion' ? 'diff-remove' : 'diff-add';
    element.textContent = part.text;
    fragment.append(element);
  }
  body.replaceChildren(fragment);
}

function renderResult(
  text: string,
  corrections: Correction[],
  configKey?: string,
  baseRevision?: number,
): void {
  lastCorrections = corrections.map((correction) => ({ ...correction }));
  lastCorrected = applyCorrections(text, corrections);
  const count = corrections.length;

  const resultCount = el('result-count');
  resultCount.textContent =
    count === 0 ? 'No suggestions' : `${count} correction${count === 1 ? '' : 's'}`;
  resultCount.className = `result-count ${count === 0 ? 'clean' : 'changed'}`;

  el('changes-toggle').hidden = count === 0;
  renderResultBody();
  el('result-body').scrollTop = 0;
  el<HTMLButtonElement>('editor-use').hidden = count === 0;
  el('editor-result').hidden = false;
  setHint('');
  if (baseRevision !== undefined && configKey !== undefined) {
    void persistEditorResult(text, lastCorrections, baseRevision, configKey);
  }
}

async function correctNow(text: string): Promise<void> {
  const seq = ++editorSeq;
  activeCheck = new AbortController();
  const { signal } = activeCheck;
  hideResult();
  updateEditorControls();
  updateEditorHint();

  const corrections: Correction[] = [];
  let startOffset = 0;
  let configKey: string | undefined;
  let configRestarts = 0;
  try {
    const baseRevision = await savedRevisionFor(text);
    if (seq !== editorSeq || el<HTMLTextAreaElement>('editor-input').value !== text) return;
    while (true) {
      const result = await sendCheck({ type: 'correct', text, startOffset, configKey }, signal);
      if (seq !== editorSeq || el<HTMLTextAreaElement>('editor-input').value !== text) return;
      if (result.sourceText !== text)
        throw new Error('The result was for different text. Check again.');
      if (result.configurationChanged) {
        if (++configRestarts > 3) throw new Error('Grammar-check settings kept changing.');
        corrections.length = 0;
        startOffset = 0;
        configKey = result.configKey;
        setHint('Engine changed. Restarting check…');
        continue;
      }
      configKey = result.configKey ?? configKey;
      if (result.error) throw new Error(result.error);
      corrections.push(...result.corrections);
      if (result.complete) break;
      if (result.nextOffset <= startOffset) {
        throw new Error('The grammar checker did not advance through the text.');
      }
      startOffset = result.nextOffset;
      setHint(`Checking… ${Math.min(99, Math.round((startOffset / text.length) * 100))}%`);
    }
    renderResult(text, corrections, configKey, baseRevision);
  } catch (error) {
    if (seq !== editorSeq) return;
    setHint(errorMessage(error) || 'Something went wrong. Try again.', true);
  } finally {
    if (seq === editorSeq) {
      activeCheck = null;
      updateEditorControls();
    }
  }
}

function cancelEditorCheck(): void {
  if (editorTimer !== null) clearTimeout(editorTimer);
  editorTimer = null;
  editorSeq++;
  activeCheck?.abort();
  activeCheck = null;
}

function runEditorCorrect(): void {
  if (editorTimer !== null) clearTimeout(editorTimer);
  editorTimer = null;
  if (activeCheck || composing) return;
  const text = el<HTMLTextAreaElement>('editor-input').value;
  if (!text.trim()) {
    hideResult();
    setHint('');
    updateEditorControls();
    return;
  }
  void correctNow(text);
}

function scheduleEditorCorrect(delay = 700): void {
  if (editorTimer !== null) clearTimeout(editorTimer);
  if (!el<HTMLTextAreaElement>('editor-input').value.trim()) return;
  editorTimer = window.setTimeout(() => runEditorCorrect(), delay);
}

function resetCopyFeedback(): void {
  if (copyTimer !== null) clearTimeout(copyTimer);
  copyTimer = null;
  const copyBtn = el<HTMLButtonElement>('editor-copy');
  copyBtn.disabled = false;
  copyBtn.textContent = 'Copy text';
  copyBtn.classList.remove('copied');
}

async function copyResult(): Promise<void> {
  const seq = editorSeq;
  const copyBtn = el<HTMLButtonElement>('editor-copy');
  resetCopyFeedback();
  copyBtn.disabled = true;
  try {
    await navigator.clipboard.writeText(lastCorrected);
    if (seq !== editorSeq) return;
    copyBtn.textContent = 'Copied!';
    copyBtn.classList.add('copied');
    copyTimer = window.setTimeout(resetCopyFeedback, 1500);
    setHint('');
  } catch {
    if (seq !== editorSeq) return;
    // Leave only the final text selected for a real manual copy.
    el<HTMLInputElement>('show-changes').checked = false;
    renderResultBody();
    const body = el('result-body');
    body.focus();
    window.getSelection()?.selectAllChildren(body);
    setHint(`Clipboard unavailable. Press ${shortcutKey}+C to copy the selected text.`, true);
  } finally {
    if (seq === editorSeq) copyBtn.disabled = false;
  }
}

async function openExpandedEditor(): Promise<void> {
  if (temporarySelection) return;
  const button = el<HTMLButtonElement>('open-editor-page');
  button.disabled = true;
  // Expanding an untouched, potentially older popup must never overwrite a
  // newer draft in another window. Only wait for edits already in progress.
  const text = el<HTMLTextAreaElement>('editor-input').value;
  if (editorTouched && (await savedRevisionFor(text)) === undefined) {
    setHint('Draft not saved. Save your changes before opening the full-page editor.', true);
    button.disabled = false;
    return;
  }

  const url = new URL(chrome.runtime.getURL('popup.html'));
  url.searchParams.set('view', 'expanded');
  if (origin) url.searchParams.set('origin', origin);
  try {
    await chrome.tabs.create({ url: url.toString(), active: true });
  } catch (error) {
    setHint(`Could not open the full-page editor: ${errorMessage(error)}`, true);
  } finally {
    button.disabled = false;
  }
}

function wireEditor(): void {
  const input = el<HTMLTextAreaElement>('editor-input');
  window.addEventListener('pagehide', (event) => {
    if (!activeCheck && editorTimer === null) return;
    cancelEditorCheck();
    if (event.persisted) {
      setHint('');
      updateEditorControls();
      window.addEventListener('pageshow', () => scheduleEditorCorrect(), { once: true });
    }
  });
  const edited = (): void => {
    editorTouched = true;
    cancelEditorCheck();
    hideResult();
    setHint('');
    updateEditorControls();
    if (composing) return;
    persistEditorState();
    scheduleEditorCorrect();
  };
  input.addEventListener('compositionstart', () => {
    composing = true;
    edited();
  });
  input.addEventListener('compositionend', () => {
    composing = false;
    edited();
  });
  input.addEventListener('input', edited);
  el('show-changes').addEventListener('change', renderResultBody);
  el<HTMLButtonElement>('editor-correct').addEventListener('click', () => runEditorCorrect());
  el<HTMLButtonElement>('editor-clear').addEventListener('click', () => {
    input.value = '';
    edited();
    if (temporarySelection) {
      temporarySelection = false;
      editorTouched = false;
      setDraftStatus('Autosaves');
      updateEditorControls();
      void resumeDraft();
    }
    input.focus();
  });
  el<HTMLButtonElement>('editor-copy').addEventListener('click', () => void copyResult());
  el<HTMLButtonElement>('editor-use').addEventListener('click', () => {
    input.value = lastCorrected;
    edited();
    input.focus();
    runEditorCorrect();
  });
  el<HTMLButtonElement>('open-editor-page').addEventListener('click', () => {
    void openExpandedEditor();
  });
  // Ctrl/Cmd+Enter to correct immediately.
  input.addEventListener('keydown', (e) => {
    if (!e.isComposing && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      runEditorCorrect();
    }
  });
  updateEditorControls();
}

// ============================ Tabs ============================

function activateTab(name: string): void {
  document.querySelectorAll<HTMLElement>('.tab').forEach((tab) => {
    const active = tab.dataset.tab === name;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
  });
  el('panel-editor').hidden = name !== 'editor';
  el('panel-controls').hidden = name !== 'controls';
  if (name === 'editor') el<HTMLTextAreaElement>('editor-input').focus();
}

function wireTabs(): void {
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('.tab')];
  tabs.forEach((tab, index) => {
    tab.addEventListener('click', () => activateTab(tab.dataset.tab ?? 'editor'));
    tab.addEventListener('keydown', (event) => {
      let next: number;
      if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
      else if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
      else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = tabs.length - 1;
      else return;
      event.preventDefault();
      const nextTab = tabs[next];
      if (!nextTab) return;
      activateTab(nextTab.dataset.tab ?? 'editor');
      nextTab.focus();
    });
  });
}

// ============================ Controls ============================

function renderControls(): void {
  if (!settings) return;
  el<HTMLInputElement>('toggle-enabled').checked = settings.enabled;

  const siteToggle = el<HTMLInputElement>('toggle-site');
  const siteLabel = el('site-label');
  if (origin) {
    siteLabel.textContent = origin === 'file://' ? 'All local files' : new URL(origin).host;
    siteLabel.title = origin;
    siteToggle.checked = isSiteEnabled(settings, origin);
    siteToggle.disabled = !settings.enabled;
  } else {
    siteLabel.textContent = 'Unsupported page';
    siteToggle.checked = false;
    siteToggle.disabled = true;
  }

  const modelSelect = el<HTMLSelectElement>('model-select');
  if (modelSelect.options.length === 0) {
    modelSelect.add(new Option('Recommended for this device', AUTO_MODEL));
    for (const preset of MODEL_PRESETS) modelSelect.add(new Option(preset.label, preset.id));
  }
  for (const option of modelSelect.options) {
    option.disabled =
      settings.device === 'wasm' &&
      MODEL_PRESETS.some((preset) => preset.id === option.value && preset.requiresWebGPU);
  }
  modelSelect.value = settings.model;

  renderEngine();
}

// ---- Engine picker ----

type AiAvailability = LanguageModelAvailability | 'unsupported';
let aiAvailability: AiAvailability | null = null;

const BACKEND_DESC: Record<Settings['backend'], string> = {
  auto: "Uses Chrome's built-in AI only when ready, otherwise the local model.",
  prompt: "Uses Chrome's built-in Gemini Nano, which Chrome may download during setup.",
  transformers: 'Runs a downloaded local model in supported Chromium browsers.',
};

function engineDescription(backend: Settings['backend']): string {
  if (backend === 'prompt') {
    if (aiAvailability === 'unavailable' || aiAvailability === 'unsupported') {
      return "Chrome built-in AI isn't available here. Pick Automatic or Local instead.";
    }
    if (aiAvailability === 'downloadable' || aiAvailability === 'downloading') {
      return 'Chrome built-in Gemini Nano — tap the badge above to set it up once.';
    }
  }
  return BACKEND_DESC[backend];
}

function renderEngineBadge(backend: Settings['backend']): void {
  const badge = el<HTMLButtonElement>('engine-badge');
  // Only relevant when Chrome AI can actually be used.
  if (backend === 'transformers' || aiAvailability === null) {
    badge.hidden = true;
    return;
  }
  const map: Record<AiAvailability, { text: string; cls: string }> = {
    available: { text: 'Chrome AI ready', cls: 'ok' },
    downloadable: { text: 'Set up Chrome AI →', cls: 'warn' },
    downloading: { text: 'Downloading Chrome AI…', cls: 'warn' },
    unavailable: { text: 'Chrome AI unavailable', cls: 'muted' },
    unsupported: { text: 'Chrome AI unavailable', cls: 'muted' },
  };
  const { text, cls } = map[aiAvailability];
  badge.textContent = text;
  badge.className = `engine-badge ${cls}`;
  badge.disabled = cls !== 'warn';
  badge.hidden = false;
}

function renderEngine(): void {
  if (!settings) return;
  const backend = settings.backend;

  document.querySelectorAll<HTMLButtonElement>('.seg').forEach((seg) => {
    const active = seg.dataset.backend === backend;
    seg.classList.toggle('active', active);
    seg.setAttribute('aria-checked', String(active));
    seg.tabIndex = active ? 0 : -1;
  });

  el('engine-desc').textContent = engineDescription(backend);

  // Hide the local model picker for Chrome AI (it isn't used there); show it for
  // Automatic (as the fallback model) and Local. This now actually takes effect
  // thanks to the global `[hidden]` rule overriding `.engine-model{display:flex}`.
  el('engine-model').hidden = backend === 'prompt';
  el('model-label').textContent = backend === 'auto' ? 'Fallback model' : 'Local model';

  renderEngineBadge(backend);
}

async function loadAiAvailability(): Promise<void> {
  const lm = globalThis.LanguageModel;
  const language = settings?.language;
  if (!lm) {
    aiAvailability = 'unsupported';
  } else {
    try {
      const availability = await lm.availability(promptApiLanguageOptions(language));
      if (language !== settings?.language) return;
      aiAvailability = availability;
    } catch {
      if (language !== settings?.language) return;
      aiAvailability = 'unsupported';
    }
  }
  renderEngine();
}

async function updateSettings(patch: Partial<Settings>): Promise<void> {
  const generation = settingsChangeGeneration;
  const next = await sendToBackground<Settings | null>({
    type: 'settings:set',
    target: 'background',
    patch,
  });
  if (!next) throw new Error('The extension did not return updated settings.');
  if (generation === settingsChangeGeneration) acceptSettings(next);
  try {
    renderStatus(
      await sendToBackground<ModelStatus | null>({ type: 'status', target: 'background' }),
    );
  } catch (error) {
    reportPopupError('Settings were saved, but model status could not be refreshed.', error);
  }
}

function acceptSettings(next: Settings): void {
  const runnerChanged =
    settings !== null && runnerSettingsKey(settings) !== runnerSettingsKey(next);
  settings = next;
  renderControls();
  if (!runnerChanged) return;
  void loadAiAvailability();
  const input = el<HTMLTextAreaElement>('editor-input');
  cancelEditorCheck();
  hideResult();
  updateEditorControls();
  setHint(input.value.trim() ? 'Engine changed. Restarting check…' : '');
  scheduleEditorCorrect(150);
}

function updateSettingsFromUi(patch: Partial<Settings>): void {
  void updateSettings(patch).catch((error: unknown) => {
    renderControls();
    reportPopupError('Settings could not be saved.', error);
  });
}

function openOptionsPage(): void {
  void chrome.runtime
    .openOptionsPage()
    .catch((error: unknown) => reportPopupError('Settings could not be opened.', error));
}

function wireControls(): void {
  el<HTMLInputElement>('toggle-enabled').addEventListener('change', (e) => {
    updateSettingsFromUi({ enabled: (e.target as HTMLInputElement).checked });
  });
  el<HTMLInputElement>('toggle-site').addEventListener('change', (e) => {
    if (!settings || !origin) return;
    updateSettingsFromUi(setSiteEnabled(settings, origin, (e.target as HTMLInputElement).checked));
  });
  el<HTMLSelectElement>('model-select').addEventListener('change', (e) => {
    updateSettingsFromUi({ model: (e.target as HTMLSelectElement).value });
  });
  const segments = [...document.querySelectorAll<HTMLButtonElement>('.seg')];
  const chooseSegment = (seg: HTMLButtonElement): void => {
    const backend = seg.dataset.backend as Settings['backend'] | undefined;
    if (backend && backend !== settings?.backend) updateSettingsFromUi({ backend });
  };
  segments.forEach((seg, index) => {
    seg.addEventListener('click', () => {
      chooseSegment(seg);
    });
    seg.addEventListener('keydown', (event) => {
      let next: number;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        next = (index - 1 + segments.length) % segments.length;
      } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        next = (index + 1) % segments.length;
      } else if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = segments.length - 1;
      else return;
      event.preventDefault();
      const nextSegment = segments[next];
      if (!nextSegment) return;
      chooseSegment(nextSegment);
      nextSegment.focus();
    });
  });
  el<HTMLButtonElement>('engine-badge').addEventListener('click', () => {
    // The badge only acts as a shortcut to set up Chrome AI in Settings.
    if (aiAvailability === 'downloadable' || aiAvailability === 'downloading') {
      openOptionsPage();
    }
  });
  el<HTMLButtonElement>('open-options').addEventListener('click', openOptionsPage);
  el<HTMLButtonElement>('open-options-2').addEventListener('click', openOptionsPage);
  el<HTMLButtonElement>('retry').addEventListener('click', () => {
    renderStatus({ state: 'loading', progress: 0, modelId: '', device: 'unknown' });
    void sendToBackground<ModelStatus>({ type: 'retry', target: 'background' })
      .then(renderStatus)
      .catch((error: unknown) => reportPopupError('The model retry could not be started.', error));
  });
}

// ============================ Init ============================

/**
 * If the popup was opened from the "Correct grammar of…" context menu on
 * non-editable text, pick up that selection, drop it into the editor, and
 * correct it right away. Returns true when a pending selection was handled.
 */
async function consumePendingCorrection(): Promise<boolean> {
  let pending: PendingCorrection | null;
  try {
    const response = await sendToBackground<{
      ok: boolean;
      pending?: PendingCorrection | null;
      error?: string;
    }>({
      type: 'pending:take',
      target: 'background',
    });
    if (!response.ok) throw new Error(response.error ?? 'The selected text could not be loaded.');
    pending = response.pending ?? null;
  } catch (error) {
    setHint(errorMessage(error), true);
    return false;
  }
  const text = pending?.text;
  if (!text?.trim()) return false;
  if (editorTouched) return false;

  // The right-click handoff is session-only. Do not replace a durable draft
  // or attach a temporary result to a previous draft's revision.
  temporarySelection = true;
  editorTouched = true;
  activateTab('editor');
  const input = el<HTMLTextAreaElement>('editor-input');
  input.value = text;
  setDraftStatus('Temporary');
  el('editor-save-status').title = 'This selection is not saved. Your draft is unchanged.';
  updateEditorControls();
  input.focus();
  runEditorCorrect();
  return true;
}

async function restoreEditorDraft(): Promise<{ restored: boolean; hasResult: boolean }> {
  if (editorTouched) return { restored: false, hasResult: false };
  let draft: EditorDraft | null;
  try {
    const response = await sendToBackground<{
      ok: boolean;
      draft?: EditorDraft | null;
      revision?: number | null;
      error?: string;
    }>({
      type: 'editor:draft:get',
      target: 'background',
    });
    if (!response.ok) throw new Error(response.error ?? 'The draft could not be loaded.');
    if (editorTouched) return { restored: false, hasResult: false };
    draft = response.draft ?? null;
    if (response.revision !== undefined && response.revision !== null) {
      lastDraftRevision = Math.max(lastDraftRevision, response.revision);
    }
    currentTextRevision = response.revision ?? null;
    currentDraftSave =
      currentTextRevision === null
        ? null
        : Promise.resolve({ saved: true, revision: currentTextRevision });
  } catch (error) {
    setDraftStatus('Unavailable', 'error', errorMessage(error));
    return { restored: false, hasResult: false };
  }
  if (!draft) return { restored: false, hasResult: false };

  const input = el<HTMLTextAreaElement>('editor-input');
  input.value = draft.text;
  hideResult();
  updateEditorControls();
  const currentConfigKey = settings ? runnerSettingsKey(settings) : null;
  const hasResult =
    draft.corrections !== undefined &&
    draft.configKey !== undefined &&
    draft.configKey === currentConfigKey;
  if (hasResult && draft.corrections && draft.configKey) {
    renderResult(draft.text, draft.corrections, draft.configKey);
  }
  setDraftStatus('Restored');
  return { restored: true, hasResult };
}

async function resumeDraft(): Promise<void> {
  const expand = el<HTMLButtonElement>('open-editor-page');
  expand.disabled = true;
  const restored = await restoreEditorDraft();
  expand.disabled = false;
  if (editorTouched) return;
  const input = el<HTMLTextAreaElement>('editor-input');
  if (!el('panel-editor').hidden) {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
  if (restored.restored && !restored.hasResult) scheduleEditorCorrect(expandedView ? 250 : 700);
}

async function init(): Promise<void> {
  document.body.classList.toggle('expanded-view', expandedView);
  el<HTMLButtonElement>('open-editor-page').hidden = expandedView;
  if (expandedView) {
    document.title = 'Grammar Check Editor';
    el('app-title').textContent = 'Grammar Check Editor';
  }

  wireTabs();
  wireEditor();
  wireControls();

  const requestedOrigin = expandedView
    ? originOf(pageUrl.searchParams.get('origin') ?? undefined)
    : null;
  if (requestedOrigin) {
    origin = requestedOrigin;
  } else {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    origin = originOf(tab?.url);
  }
  settings = await sendToBackground<Settings | null>({
    type: 'settings:get',
    target: 'background',
  });
  if (!settings) throw new Error('The extension did not return its settings.');

  renderControls();
  void loadAiAvailability();
  onSettingsChanged((next) => {
    settingsChangeGeneration++;
    acceptSettings(next);
  });

  chrome.runtime.onMessage.addListener((message: unknown, sender) => {
    if (isOffscreenSender(sender, chrome.runtime.id) && isStatusBroadcast(message)) {
      renderStatus(message.status);
    }
  });

  // Opening the popup should not initiate a potentially large model download.
  // The first actual correction (or focused page field) loads it on demand.
  renderStatus(
    await sendToBackground<ModelStatus | null>({ type: 'status', target: 'background' }),
  );

  if (expandedView || !(await consumePendingCorrection())) await resumeDraft();
}

void init().catch((error: unknown) =>
  reportPopupError('The popup could not be initialized.', error),
);
