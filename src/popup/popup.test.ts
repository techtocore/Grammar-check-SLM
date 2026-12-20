import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundMessage } from '../shared/messages';
import { DEFAULT_SETTINGS, runnerSettingsKey } from '../shared/settings';

const html = readFileSync(join('src', 'popup', 'popup.html'), 'utf8');
const configKey = runnerSettingsKey(DEFAULT_SETTINGS);
const draft = 'An existing draft.';
const sample = 'She go home.';
const corrected = 'She goes home.';

function input(): HTMLTextAreaElement {
  return document.querySelector<HTMLTextAreaElement>('#editor-input')!;
}

function click(id: string): void {
  document.getElementById(id)!.click();
}

async function openEditor(pending = false, expanded = false) {
  vi.resetModules();
  vi.useFakeTimers();
  document.documentElement.innerHTML = html;
  window.history.replaceState(null, '', expanded ? '/popup.html?view=expanded' : '/popup.html');
  const create = vi.fn((_options: { url: string; active: boolean }) => Promise.resolve({}));
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { userAgent: 'Chrome', clipboard: { writeText } });
  const sendMessage = vi.fn((message: BackgroundMessage): Promise<unknown> => {
    switch (message.type) {
      case 'settings:get':
        return Promise.resolve(DEFAULT_SETTINGS);
      case 'status':
        return Promise.resolve({ state: 'ready', device: 'wasm', modelId: 'demo', progress: 100 });
      case 'pending:take':
        return Promise.resolve({ ok: true, pending: pending ? { text: sample } : null });
      case 'editor:draft:get':
        return Promise.resolve({
          ok: true,
          revision: 12,
          draft: { text: draft, corrections: [], configKey },
        });
      case 'editor:draft:save':
      case 'editor:draft:clear':
      case 'editor:draft:result':
        return Promise.resolve({ ok: true, applied: true });
      case 'check:cancel':
        return Promise.resolve({ cancelled: true });
      case 'correct':
        return Promise.resolve({
          sourceText: message.text,
          corrections:
            message.text === sample
              ? [{ start: 4, end: 6, original: 'go', suggestion: 'goes', kind: 'replace' }]
              : [],
          complete: true,
          configKey,
        });
      default:
        throw new Error(`Unexpected ${message.type} message`);
    }
  });
  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage,
      getURL: (path: string) => `chrome-extension://extension/${path}`,
      onMessage: { addListener: vi.fn() },
    },
    tabs: { create, query: () => Promise.resolve([{ url: 'https://example.com/' }]) },
    storage: { onChanged: { addListener: vi.fn() } },
  });
  await import('./popup');
  await vi.advanceTimersByTimeAsync(0);
  return {
    create,
    writeText,
    sendMessage,
    messages: () => sendMessage.mock.calls.map(([message]) => message.type),
  };
}

describe('built-in editor', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it('keeps a right-click selection temporary, even when edited, and restores the prior draft', async () => {
    const { messages } = await openEditor(true);
    expect(input().value).toBe(sample);
    expect(document.querySelector('del')?.textContent).toBe('go');
    expect(document.querySelector('ins')?.textContent).toBe('goes');
    click('editor-use');
    await vi.advanceTimersByTimeAsync(800);
    expect(input().value).toBe(corrected);
    expect(messages().some((type) => type.startsWith('editor:draft:'))).toBe(false);
    click('editor-clear');
    await vi.advanceTimersByTimeAsync(0);
    expect(input().value).toBe(draft);
    expect(messages().filter((type) => type.startsWith('editor:draft:'))).toEqual([
      'editor:draft:get',
    ]);
  });

  it('never saves an untouched popup over another window when expanding', async () => {
    const { create, messages } = await openEditor();
    click('open-editor-page');
    await vi.advanceTimersByTimeAsync(0);
    expect(create.mock.calls[0]?.[0].url).toContain('view=expanded');
    expect(messages()).not.toContain('editor:draft:save');
  });

  it('keeps the full-page editor independent of pending right-click handoffs', async () => {
    const { messages } = await openEditor(true, true);
    expect(input().value).toBe(draft);
    expect(messages()).not.toContain('pending:take');
  });

  it('cancels the active pass on Clear and does not persist a late result', async () => {
    const { sendMessage, messages } = await openEditor();
    let finish: ((value: unknown) => void) | undefined;
    sendMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    click('editor-correct');
    await vi.advanceTimersByTimeAsync(0);
    const request = sendMessage.mock.calls.at(-1)?.[0];
    if (request?.type !== 'correct') throw new Error('Expected an editor request');
    click('editor-clear');
    expect(sendMessage).toHaveBeenCalledWith({
      type: 'check:cancel',
      target: 'background',
      requestId: request.requestId,
    });
    finish?.({ sourceText: draft, corrections: [], complete: true, configKey });
    await vi.advanceTimersByTimeAsync(800);
    expect(messages()).not.toContain('editor:draft:result');
    expect(document.getElementById('editor-result')?.hidden).toBe(true);
    expect(input().value).toBe('');
  });

  it('checks once, saves the matching result and copies only corrected text in either view', async () => {
    const { messages, writeText } = await openEditor();
    input().value = sample;
    input().dispatchEvent(new Event('input'));
    click('editor-correct');
    input().dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, key: 'Enter' }));
    await vi.advanceTimersByTimeAsync(900);
    expect(messages().slice(-3)).toEqual(['editor:draft:save', 'correct', 'editor:draft:result']);
    expect(messages().filter((type) => type === 'correct')).toHaveLength(1);
    click('editor-copy');
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenCalledWith(corrected);
    click('show-changes');
    expect(document.getElementById('result-body')?.textContent).toBe(corrected);
    expect(document.querySelector('del')).toBeNull();
    click('editor-copy');
    await vi.advanceTimersByTimeAsync(1600);
    expect(writeText).toHaveBeenLastCalledWith(corrected);
    expect(document.getElementById('editor-copy')?.textContent).toBe('Copy text');
  });

  it('selects the plain result without claiming success when the clipboard is unavailable', async () => {
    const { writeText } = await openEditor(true);
    writeText.mockRejectedValueOnce(new Error('Clipboard denied'));
    click('editor-copy');
    await vi.advanceTimersByTimeAsync(0);
    expect(window.getSelection()?.toString()).toBe(corrected);
    expect(document.getElementById('editor-hint')?.textContent).toContain('Ctrl+C');
    expect(document.getElementById('editor-copy')?.textContent).not.toContain('Copied');
  });
});
