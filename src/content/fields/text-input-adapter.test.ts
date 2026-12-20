import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TextInputAdapter } from './text-input-adapter';

describe('TextInputAdapter.applyEdit', () => {
  beforeEach(() => document.body.replaceChildren());

  it('clips wrapped marks to the scrollport without copying text into the page DOM', () => {
    vi.useFakeTimers();
    const field = document.createElement('textarea');
    field.value = 'These are the three lines of a wrapped suggestion.';
    document.body.append(field);
    Object.defineProperties(field, {
      clientWidth: { value: 100 },
      clientHeight: { value: 40 },
      checkVisibility: { value: () => true },
    });
    vi.spyOn(field, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 12, 100, 40));
    const previous = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
    const lines = vi.fn(() => [
      new DOMRect(-15, 1, 40, 16),
      new DOMRect(75, 21, 50, 16),
      new DOMRect(0, 41, 50, 16),
    ]);
    Object.defineProperty(Range.prototype, 'getClientRects', { value: lines, configurable: true });
    const adapter = new TextInputAdapter(field);
    adapter.attach({ onBlur: vi.fn(), onReflow: vi.fn(), onInput: vi.fn() });
    try {
      adapter.showCorrections([
        {
          start: 0,
          end: field.value.length,
          kind: 'replace',
          original: field.value,
          suggestion: 'A correction.',
        },
      ]);
      const visible = () =>
        adapter.correctionRects().map(({ rect }) => [rect.x, rect.y, rect.width]);
      expect(visible()).toEqual([
        [10, 13, 25],
        [85, 33, 25],
      ]);
      expect(document.body.textContent).not.toContain(field.value);
      field.scrollTop = 20;
      field.dispatchEvent(new Event('scroll'));
      window.dispatchEvent(new Event('resize'));
      vi.advanceTimersByTime(20);
      expect(visible()).toEqual([
        [85, 13, 25],
        [10, 33, 50],
      ]);
      expect(lines).toHaveBeenCalledTimes(2);
      adapter.clear();
      window.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(20);
      expect(lines).toHaveBeenCalledTimes(2);
    } finally {
      adapter.destroy();
      if (previous) Object.defineProperty(Range.prototype, 'getClientRects', previous);
      else Reflect.deleteProperty(Range.prototype, 'getClientRects');
      vi.useRealTimers();
    }
  });

  it('preserves and adjusts a selection after an earlier replacement', () => {
    const field = document.createElement('textarea');
    field.value = 'I has a cat at home.';
    document.body.append(field);
    field.setSelectionRange(15, 19, 'forward');
    const adapter = new TextInputAdapter(field);
    const events: string[] = [];
    field.addEventListener('beforeinput', () => events.push('beforeinput'));
    field.addEventListener('input', (event) => {
      events.push(event.inputType);
    });

    expect(adapter.applyEdit(2, 5, 'has', 'have')).toBe(true);
    expect(field.value).toBe('I have a cat at home.');
    expect([field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual([
      16,
      20,
      'forward',
    ]);
    expect(events).toEqual(['beforeinput', 'insertReplacementText']);
    adapter.destroy();
  });

  it('honors a cancelled beforeinput event', () => {
    const field = document.createElement('input');
    field.value = 'I has a cat.';
    document.body.append(field);
    field.addEventListener('beforeinput', (event) => event.preventDefault());
    const onInput = vi.fn();
    field.addEventListener('input', onInput);
    const adapter = new TextInputAdapter(field);

    expect(adapter.applyEdit(2, 5, 'has', 'have')).toBe(false);
    expect(field.value).toBe('I has a cat.');
    expect(onInput).not.toHaveBeenCalled();
    adapter.destroy();
  });

  it('does not overwrite changes made by a beforeinput handler', () => {
    const field = document.createElement('textarea');
    field.value = 'I has a cat.';
    document.body.append(field);
    field.addEventListener('beforeinput', () => {
      field.value = 'The page replaced this draft.';
    });
    const onInput = vi.fn();
    field.addEventListener('input', onInput);
    const adapter = new TextInputAdapter(field);

    expect(adapter.applyEdit(2, 5, 'has', 'have')).toBe(false);
    expect(field.value).toBe('The page replaced this draft.');
    expect(onInput).not.toHaveBeenCalled();
    adapter.destroy();
  });

  it.each(['readonly', 'disabled', 'detached', 'password'])(
    'does not apply a suggestion when a beforeinput handler makes the field %s',
    (state) => {
      const field = document.createElement('input');
      field.value = 'I has a cat.';
      document.body.append(field);
      field.addEventListener('beforeinput', () => {
        if (state === 'readonly') field.readOnly = true;
        if (state === 'disabled') field.disabled = true;
        if (state === 'detached') field.remove();
        if (state === 'password') field.type = 'password';
      });
      const adapter = new TextInputAdapter(field);
      const onInput = vi.fn();
      field.addEventListener('input', onInput);

      expect(adapter.applyEdit(2, 5, 'has', 'have')).toBe(false);
      expect(field.value).toBe('I has a cat.');
      expect(onInput).not.toHaveBeenCalled();
      adapter.destroy();
    },
  );

  it('uses the native setter for controlled inputs', () => {
    const field = document.createElement('textarea');
    field.value = 'I has a cat.';
    document.body.append(field);
    const instanceSetter = vi.fn();
    Object.defineProperty(field, 'value', {
      get: (): unknown => Reflect.get(HTMLTextAreaElement.prototype, 'value', field),
      set: instanceSetter,
    });
    const adapter = new TextInputAdapter(field);

    expect(adapter.applyEdit(2, 5, 'has', 'have')).toBe(true);
    expect(field.value).toBe('I have a cat.');
    expect(instanceSetter).not.toHaveBeenCalled();
    adapter.destroy();
  });
});
