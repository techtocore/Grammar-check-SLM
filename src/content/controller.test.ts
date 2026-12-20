import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Correction } from '../core/types';
import type { BackgroundMessage } from '../shared/messages';
import { DEFAULT_SETTINGS } from '../shared/settings';
import type { FieldAdapter, FieldHandlers } from './fields/types';
import { Tooltip, type TooltipCallbacks } from './tooltip';
import { FieldController } from './controller';
import { TextInputAdapter } from './fields/text-input-adapter';
import { FieldRegistry } from './registry';

describe('FieldController', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it.each(['password', 'readonly', 'disabled', 'detached'])(
    'discards an in-flight result without reading the field after it becomes %s',
    async (state) => {
      vi.useFakeTimers();
      const field = document.createElement('input');
      field.value = 'I has a cat.';
      document.body.append(field);
      let complete: ((result: unknown) => void) | undefined;
      const sendMessage = vi.fn(
        () =>
          new Promise((resolve) => {
            complete = resolve;
          }),
      );
      vi.stubGlobal('chrome', { runtime: { id: 'extension', sendMessage } });
      const getText = vi.fn(() => field.value);
      const showCorrections = vi.fn();
      const clear = vi.fn();
      const adapter: FieldAdapter = {
        element: field,
        kind: 'textinput',
        getText,
        showCorrections,
        clear,
        rectFor: vi.fn(() => null),
        correctionRects: () => [],
        applyEdit: vi.fn(() => true),
        attach: vi.fn(),
        destroy: vi.fn(),
      };
      const tooltip = { hide: vi.fn() } as unknown as Tooltip;
      const controller = new FieldController(adapter, DEFAULT_SETTINGS, tooltip);
      await vi.advanceTimersByTimeAsync(400);
      expect(sendMessage).toHaveBeenCalledOnce();
      getText.mockClear();
      if (state === 'password') field.type = 'password';
      if (state === 'readonly') field.readOnly = true;
      if (state === 'disabled') field.disabled = true;
      if (state === 'detached') field.remove();
      complete?.({
        requestId: 'finished',
        sourceText: 'I has a cat.',
        corrections: [{ start: 2, end: 5, original: 'has', suggestion: 'have', kind: 'replace' }],
        nextOffset: 12,
        complete: true,
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(getText).not.toHaveBeenCalled();
      expect(showCorrections).not.toHaveBeenCalled();
      expect(clear).toHaveBeenCalled();
      controller.destroy();
    },
  );

  it('does not apply a displayed suggestion after a field becomes sensitive', () => {
    vi.useFakeTimers();
    const field = document.createElement('input');
    field.type = 'text';
    field.value = 'I has a cat.';
    document.body.append(field);

    const correction: Correction = {
      start: 2,
      end: 5,
      original: 'has',
      suggestion: 'have',
      kind: 'replace',
    };
    let handlers: FieldHandlers | undefined;
    const applyEdit = vi.fn(() => true);
    const adapter: FieldAdapter = {
      element: field,
      kind: 'textinput',
      getText: () => field.value,
      showCorrections: vi.fn(),
      clear: vi.fn(),
      rectFor: vi.fn(() => null),
      correctionRects: () => [{ correction, rect: new DOMRect(0, 0, 20, 10) }],
      applyEdit,
      attach: (next) => {
        handlers = next;
      },
      destroy: vi.fn(),
    };

    let callbacks: TooltipCallbacks | undefined;
    const tooltip = {
      hide: vi.fn(),
      cancelHide: vi.fn(),
      scheduleHide: vi.fn(),
      contains: vi.fn(() => false),
      isShowing: vi.fn(() => false),
      show: vi.fn((_rect: DOMRect, _correction: Correction, next: TooltipCallbacks) => {
        callbacks = next;
      }),
    } as unknown as Tooltip;

    const controller = new FieldController(adapter, DEFAULT_SETTINGS, tooltip);
    expect(handlers).toBeDefined();
    field.dispatchEvent(new MouseEvent('mousemove', { clientX: 5, clientY: 5 }));
    vi.advanceTimersByTime(20);
    expect(callbacks).toBeDefined();

    field.type = 'password';
    callbacks?.onAccept(correction);
    expect(applyEdit).not.toHaveBeenCalled();
    controller.destroy();
  });

  it('cancels pending checks when settings change instead of loading a model', () => {
    vi.useFakeTimers();
    const sendMessage = vi.fn(() => Promise.resolve());
    vi.stubGlobal('chrome', { runtime: { id: 'extension', sendMessage } });
    const field = document.createElement('textarea');
    field.value = 'This sentence has enough words.';
    document.body.append(field);
    const adapter: FieldAdapter = {
      element: field,
      kind: 'textinput',
      getText: () => field.value,
      showCorrections: vi.fn(),
      clear: vi.fn(),
      rectFor: vi.fn(() => null),
      correctionRects: () => [],
      applyEdit: vi.fn(() => true),
      attach: vi.fn(),
      destroy: vi.fn(),
    };
    const tooltip = {
      hide: vi.fn(),
    } as unknown as Tooltip;
    const controller = new FieldController(adapter, DEFAULT_SETTINGS, tooltip);
    expect(vi.getTimerCount()).toBe(1);

    controller.updateSettings({ ...DEFAULT_SETTINGS, model: 'qwen3.5-0.8b' });
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();
    expect(sendMessage).not.toHaveBeenCalled();
    controller.destroy();
  });

  it('waits for IME composition to end and coalesces the final input', async () => {
    vi.useFakeTimers();
    const field = document.createElement('textarea');
    field.value = 'I has a cat.';
    document.body.append(field);
    const sendMessage = vi.fn((_message: { type: string }) =>
      Promise.resolve({ sourceText: field.value, corrections: [], complete: true }),
    );
    vi.stubGlobal('chrome', { runtime: { id: 'extension', sendMessage } });
    const controller = new FieldController(
      new TextInputAdapter(field),
      DEFAULT_SETTINGS,
      new Tooltip(),
    );
    field.dispatchEvent(new CompositionEvent('compositionstart'));
    field.dispatchEvent(new InputEvent('input', { isComposing: true }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(sendMessage).not.toHaveBeenCalled();
    field.dispatchEvent(new CompositionEvent('compositionend'));
    field.dispatchEvent(new InputEvent('input'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(sendMessage.mock.calls.filter(([message]) => message.type === 'check')).toHaveLength(1);
    controller.destroy();
  });

  it('cancels only the edited field immediately, even if it is now below the word threshold', async () => {
    vi.useFakeTimers();
    const requests = new Map<string, string>();
    const cancelled: string[] = [];
    const finishes: Array<() => void> = [];
    const sendMessage = vi.fn((message: BackgroundMessage) => {
      if (message.type === 'check') {
        requests.set(message.text, message.requestId);
        return new Promise((resolve) =>
          finishes.push(() =>
            resolve({ sourceText: message.text, complete: true, corrections: [] }),
          ),
        );
      }
      if (message.type === 'check:cancel') cancelled.push(message.requestId);
      return Promise.resolve({});
    });
    vi.stubGlobal('chrome', { runtime: { id: 'extension', sendMessage } });
    const fields = ['She go to school.', 'He go to school.'].map((text) => {
      const field = document.createElement('textarea');
      field.value = text;
      document.body.append(field);
      const controller = new FieldController(
        new TextInputAdapter(field),
        DEFAULT_SETTINGS,
        new Tooltip(),
      );
      return { field, controller };
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(requests.size).toBe(2);
    const field = fields[0]!.field;
    field.value = '';
    field.dispatchEvent(new Event('input'));
    field.dispatchEvent(new Event('input'));
    expect(cancelled).toEqual([requests.get('She go to school.')]);
    for (const finish of finishes) finish();
    await vi.advanceTimersByTimeAsync(1000);
    for (const entry of fields) entry.controller.destroy();
    expect(cancelled).toHaveLength(1);
  });

  it('resumes a focused field after re-enabling, then removes it when a shadow field becomes sensitive', async () => {
    vi.useFakeTimers();
    const host = document.createElement('div');
    document.body.append(host);
    const field = document.createElement('input');
    field.value = 'I has a cat.';
    host.attachShadow({ mode: 'open' }).append(field);
    field.focus();
    const sendMessage = vi
      .fn()
      .mockResolvedValue({ sourceText: field.value, corrections: [], complete: true });
    vi.stubGlobal('chrome', { runtime: { id: 'extension', sendMessage } });
    const registry = new FieldRegistry(DEFAULT_SETTINGS, new Tooltip());
    try {
      registry.updateSettings(DEFAULT_SETTINGS, true);
      await vi.advanceTimersByTimeAsync(400);
      expect(sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'check', text: field.value }),
      );
      registry.updateSettings({ ...DEFAULT_SETTINGS, checkTextInputs: false }, true);
      expect(document.querySelector('.gcslm-overlay')).toBeNull();
      registry.updateSettings(DEFAULT_SETTINGS, true);
      expect(document.querySelector('.gcslm-overlay')).not.toBeNull();
      field.setAttribute('autocomplete', 'one-time-code');
      await vi.advanceTimersByTimeAsync(500);
      expect(document.querySelector('.gcslm-overlay')).toBeNull();
    } finally {
      registry.stop();
    }
  });

  it.each([false, true])(
    'supports keyboard acceptance without a duplicate check or a stale insertion (changed: %s)',
    async (changed) => {
      vi.useFakeTimers();
      const field = document.createElement('textarea');
      field.value = 'I a student.';
      document.body.append(field);
      field.focus();
      const correction: Correction = {
        kind: 'insert',
        start: 2,
        end: 2,
        original: '',
        suggestion: 'am ',
      };
      const check = vi.fn((text: string) => ({
        sourceText: text,
        corrections: text === 'I a student.' ? [correction] : [],
        complete: true,
      }));
      const sendMessage = vi.fn((message: { type: string; text: string }) =>
        Promise.resolve(message.type === 'check' ? check(message.text) : {}),
      );
      vi.stubGlobal('chrome', { runtime: { id: 'extension', sendMessage } });
      const adapter = new TextInputAdapter(field);
      vi.spyOn(adapter, 'correctionRects').mockReturnValue([
        { correction, rect: new DOMRect(5, 5, 4, 16) },
      ]);
      const tooltip = new Tooltip();
      const controller = new FieldController(adapter, DEFAULT_SETTINGS, tooltip);
      await vi.advanceTimersByTimeAsync(400);
      const open = () =>
        field.dispatchEvent(
          new KeyboardEvent('keydown', { code: 'KeyG', altKey: true, shiftKey: true }),
        );
      open();
      const button = document.querySelector<HTMLButtonElement>('.gcslm-btn-accept')!;
      expect(document.activeElement).toBe(button);
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(document.activeElement).toBe(field);
      open();
      if (changed) field.value = 'A fresh draft.';
      button.click();
      expect(field.value).toBe(changed ? 'A fresh draft.' : 'I am a student.');
      expect(document.activeElement).toBe(field);
      await vi.advanceTimersByTimeAsync(1200);
      expect(check).toHaveBeenCalledTimes(changed ? 1 : 2);
      controller.destroy();
      tooltip.destroy();
    },
  );

  it('checks subsequent bounded passes and merges their corrections', async () => {
    vi.useFakeTimers();
    const field = document.createElement('textarea');
    field.value = 'This sentence has enough words for another sentence.';
    document.body.append(field);
    const firstCorrection: Correction = {
      start: 5,
      end: 13,
      original: 'sentence',
      suggestion: 'statement',
      kind: 'replace',
    };
    const secondCorrection: Correction = {
      start: 36,
      end: 44,
      original: 'sentence',
      suggestion: 'statement',
      kind: 'replace',
    };
    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce({
        requestId: 'first',
        sourceText: field.value,
        corrections: [firstCorrection],
        nextOffset: 30,
        complete: false,
      })
      .mockResolvedValueOnce({
        requestId: 'second',
        sourceText: field.value,
        corrections: [secondCorrection],
        nextOffset: field.value.length,
        complete: true,
      });
    vi.stubGlobal('chrome', { runtime: { id: 'extension', sendMessage } });
    const showCorrections = vi.fn();
    const adapter: FieldAdapter = {
      element: field,
      kind: 'textinput',
      getText: () => field.value,
      showCorrections,
      clear: vi.fn(),
      rectFor: vi.fn(() => null),
      correctionRects: () => [],
      applyEdit: vi.fn(() => true),
      attach: vi.fn(),
      destroy: vi.fn(),
    };
    const tooltip = { hide: vi.fn() } as unknown as Tooltip;
    const controller = new FieldController(adapter, DEFAULT_SETTINGS, tooltip);

    await vi.advanceTimersByTimeAsync(400);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));

    expect(sendMessage.mock.calls[0]?.[0]).toMatchObject({ startOffset: 0 });
    expect(sendMessage.mock.calls[1]?.[0]).toMatchObject({ startOffset: 30 });
    expect(showCorrections).toHaveBeenLastCalledWith([firstCorrection, secondCorrection]);
    controller.destroy();
  });

  it('restarts a multi-pass check instead of mixing runner configurations', async () => {
    vi.useFakeTimers();
    const field = document.createElement('textarea');
    field.value = 'This sentence has enough words for another sentence.';
    document.body.append(field);
    const oldCorrection: Correction = {
      start: 5,
      end: 13,
      original: 'sentence',
      suggestion: 'statement',
      kind: 'replace',
    };
    const newCorrection: Correction = {
      start: 36,
      end: 44,
      original: 'sentence',
      suggestion: 'statement',
      kind: 'replace',
    };
    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce({
        requestId: 'old',
        sourceText: field.value,
        corrections: [oldCorrection],
        nextOffset: 30,
        complete: false,
        configKey: 'old-config',
      })
      .mockResolvedValueOnce({
        requestId: 'changed',
        sourceText: field.value,
        corrections: [],
        nextOffset: 0,
        complete: true,
        configKey: 'new-config',
        configurationChanged: true,
      })
      .mockResolvedValueOnce({
        requestId: 'new',
        sourceText: field.value,
        corrections: [newCorrection],
        nextOffset: field.value.length,
        complete: true,
        configKey: 'new-config',
      });
    vi.stubGlobal('chrome', { runtime: { id: 'extension', sendMessage } });
    const showCorrections = vi.fn();
    const adapter: FieldAdapter = {
      element: field,
      kind: 'textinput',
      getText: () => field.value,
      showCorrections,
      clear: vi.fn(),
      rectFor: vi.fn(() => null),
      correctionRects: () => [],
      applyEdit: vi.fn(() => true),
      attach: vi.fn(),
      destroy: vi.fn(),
    };
    const tooltip = { hide: vi.fn() } as unknown as Tooltip;
    const controller = new FieldController(adapter, DEFAULT_SETTINGS, tooltip);

    await vi.advanceTimersByTimeAsync(400);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(3));

    expect(sendMessage.mock.calls[1]?.[0]).toMatchObject({
      startOffset: 30,
      configKey: 'old-config',
    });
    expect(sendMessage.mock.calls[2]?.[0]).toMatchObject({
      startOffset: 0,
      configKey: 'new-config',
    });
    expect(showCorrections).toHaveBeenLastCalledWith([newCorrection]);
    controller.destroy();
  });
});
