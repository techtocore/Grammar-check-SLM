import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundMessage, OffscreenMessage } from '../shared/messages';
import { DEFAULT_SETTINGS, runnerSettingsKey } from '../shared/settings';

const id = 'abcdefghijklmnopabcdefghijklmnop';
const site = { id, tab: { id: 1, url: 'https://example.com/' }, url: 'about:blank' };
const popup = { id, url: `chrome-extension://${id}/popup.html` };
type Listener = (
  message: BackgroundMessage,
  sender: typeof site | typeof popup,
  respond: (response: unknown) => void,
) => boolean | undefined;

async function worker() {
  vi.resetModules();
  const store: Record<string, unknown> = { settings: DEFAULT_SETTINGS };
  let receive: Listener;
  const sendMessage = vi.fn((message: OffscreenMessage): Promise<unknown> => {
    if (message.type === 'config') return Promise.resolve({ ok: true });
    if (message.type === 'check') {
      return Promise.resolve({
        requestId: message.requestId,
        sourceText: message.text,
        corrections: [],
        complete: true,
        nextOffset: message.text.length,
      });
    }
    throw new Error(`Unexpected runner message ${message.type}`);
  });
  const event = { addListener: vi.fn() };
  vi.stubGlobal('chrome', {
    runtime: {
      id,
      getURL: (path: string) => `chrome-extension://${id}/${path}`,
      getContexts: () => Promise.resolve([{}]),
      ContextType: { OFFSCREEN_DOCUMENT: 'offscreen' },
      onInstalled: event,
      onStartup: event,
      onMessage: {
        addListener: (listener: Listener) => {
          receive = listener;
        },
      },
      sendMessage,
    },
    storage: {
      local: {
        get: (key: string) => Promise.resolve({ [key]: store[key] }),
        set: (value: Record<string, unknown>) => {
          Object.assign(store, value);
          return Promise.resolve();
        },
      },
    },
    alarms: { create: vi.fn(), onAlarm: event },
    contextMenus: { onClicked: event },
  });
  await import('./service-worker');
  const dispatch = (message: BackgroundMessage, sender: typeof site | typeof popup) =>
    new Promise<unknown>((resolve, reject) => {
      if (!receive(message, sender, resolve)) reject(new Error('Not accepted'));
    });
  return { store, sendMessage, dispatch };
}

describe('service worker routing', () => {
  afterEach(() => vi.unstubAllGlobals());

  const request = { target: 'background', requestId: 'demo', text: 'She go to school.' } as const;

  it('gates both hints and automatic checks in inherited frames without blocking the editor', async () => {
    const { store, sendMessage, dispatch } = await worker();
    store.settings = {
      ...DEFAULT_SETTINGS,
      siteMode: 'denylist',
      denylist: ['https://example.com'],
    };
    await expect(dispatch({ type: 'warmup', target: 'background' }, site)).resolves.toMatchObject({
      state: 'disabled',
    });
    await expect(dispatch({ ...request, type: 'check' }, site)).resolves.toMatchObject({
      complete: true,
      corrections: [],
    });
    expect(sendMessage).not.toHaveBeenCalled();
    await expect(dispatch({ ...request, type: 'correct' }, popup)).resolves.toMatchObject({
      configKey: runnerSettingsKey(DEFAULT_SETTINGS),
      sourceText: request.text,
    });
    expect(sendMessage.mock.calls.map(([message]) => message.type)).toEqual(['config', 'check']);
  });

  it('discards an automatic result if the site is disabled during inference', async () => {
    const { dispatch, sendMessage, store } = await worker();
    sendMessage.mockResolvedValueOnce({ ok: true }).mockImplementationOnce(() => {
      store.settings = { ...DEFAULT_SETTINGS, enabled: false };
      return Promise.resolve({
        ...request,
        corrections: [{ start: 4, end: 6, original: 'go', suggestion: 'goes', kind: 'replace' }],
      });
    });
    await expect(dispatch({ ...request, type: 'check' }, site)).resolves.toMatchObject({
      configurationChanged: true,
      nextOffset: 0,
      corrections: [],
    });
  });

  it('restarts an editor batch with stale model settings before sending text to the runner', async () => {
    const { dispatch, sendMessage } = await worker();
    await expect(
      dispatch({ ...request, type: 'correct', startOffset: 5, configKey: 'old' }, popup),
    ).resolves.toMatchObject({
      configurationChanged: true,
      nextOffset: 0,
      corrections: [],
    });
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
