import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundMessage, ModelInfo } from '../shared/messages';
import { MODEL_PRESETS } from '../shared/models';
import { normalizeSettings, type Settings } from '../shared/settings';

const html = readFileSync(join('src', 'options', 'options.html'), 'utf8');

function change(id: string, value: string): void {
  const input = document.querySelector<HTMLInputElement>(`#${id}`)!;
  input.value = value;
  input.dispatchEvent(new Event('input'));
  input.dispatchEvent(new Event('change'));
}

async function openSettings(initial: Partial<Settings>, firstRun = false, cached = false) {
  vi.resetModules();
  vi.useFakeTimers();
  document.documentElement.innerHTML = html;
  let settings = normalizeSettings(initial);
  const remove = vi.fn().mockResolvedValue(undefined);
  const sendMessage = vi.fn((message: BackgroundMessage): Promise<unknown> => {
    switch (message.type) {
      case 'settings:get':
        return Promise.resolve(settings);
      case 'settings:set':
        settings = normalizeSettings(message.patch, settings);
        return Promise.resolve(settings);
      case 'status':
        return Promise.resolve({ state: 'idle', device: 'unknown', modelId: '', progress: 0 });
      case 'models:list':
        return Promise.resolve(
          MODEL_PRESETS.map((preset, index): ModelInfo => ({
            ...preset,
            requiresWebGPU: !!preset.requiresWebGPU,
            compatible: !preset.requiresWebGPU || settings.device !== 'wasm',
            active: index === 1 && settings.backend !== 'prompt',
            cached,
            partial: false,
            updateAvailable: false,
          })),
        );
      case 'models:onboarding:select':
        return Promise.resolve({ ok: true, reset: false });
      case 'models:download':
      case 'setup:verify':
      case 'setup:complete':
        return Promise.resolve({ ok: true });
      default:
        throw new Error(`Unexpected ${message.type} message`);
    }
  });
  vi.stubGlobal('chrome', {
    runtime: { sendMessage, onMessage: { addListener: vi.fn() } },
    storage: {
      local: { get: () => Promise.resolve({ firstRunSetupPending: firstRun }), remove },
      onChanged: { addListener: vi.fn() },
    },
  });
  await import('./options');
  await vi.advanceTimersByTimeAsync(0);
  return {
    settings: () => settings,
    remove,
    messages: () => sendMessage.mock.calls.map(([message]) => message.type),
  };
}

describe('Settings page', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it('keeps invalid restrictions visible without saving or losing them on another control change', async () => {
    const { settings, messages } = await openSettings({
      siteMode: 'denylist',
      denylist: ['https://one.example'],
    });
    change('denylist', 'https://one.example\nbad URL');
    change('language', 'not a tag');
    change('minWords', '1.5');
    expect(messages()).not.toContain('settings:set');
    expect(document.querySelectorAll('[aria-invalid=true]')).toHaveLength(3);
    change('language', 'fr_CA');
    await vi.advanceTimersByTimeAsync(0);
    expect(settings().language).toBe('fr-CA');
    expect(settings().denylist).toEqual(['https://one.example']);
    expect(document.querySelector<HTMLTextAreaElement>('#denylist')?.value).toContain('bad URL');
    change('denylist', 'https://two.example/path');
    await vi.advanceTimersByTimeAsync(0);
    expect(settings().denylist).toEqual(['https://two.example']);
    expect(document.getElementById('denylist-error')?.hidden).toBe(true);
  });

  it('does not offer a WebGPU-only download on WASM', async () => {
    await openSettings({ device: 'wasm' });
    const downloads = [...document.querySelectorAll('.model-row .download')];
    expect(downloads).toHaveLength(1);
    expect(downloads[0]?.getAttribute('aria-label')).toContain('Qwen3 0.6B');
    expect(
      document.querySelector<HTMLOptionElement>('#model option[value="qwen3.5-0.8b"]')?.disabled,
    ).toBe(true);
  });

  it('starts one setup download and only verifies once weights are ready', async () => {
    const { messages, remove } = await openSettings({ device: 'wasm' }, true);
    expect(messages().filter((type) => type === 'models:onboarding:select')).toHaveLength(1);
    expect(messages().filter((type) => type === 'models:download')).toHaveLength(1);
    expect(messages()).not.toContain('setup:verify');
    expect(remove).not.toHaveBeenCalled();
  });

  it('verifies a completed cache and activates tabs before clearing first-run state', async () => {
    const { messages, remove } = await openSettings({ device: 'wasm' }, true, true);
    expect(messages().slice(-2)).toEqual(['setup:verify', 'setup:complete']);
    expect(messages()).not.toContain('models:download');
    expect(remove).toHaveBeenCalledWith('firstRunSetupPending');
    expect(document.getElementById('first-run-title')?.textContent).toBe('Setup complete');
  });

  it.each([{ enabled: false }, { backend: 'prompt' as const }])(
    'does not start a local setup download when paused or using Chrome AI (%o)',
    async (initial) => {
      const { messages } = await openSettings(initial, true);
      expect(messages()).not.toContain('models:download');
    },
  );
});
