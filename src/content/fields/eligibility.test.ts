import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../shared/settings';
import { fieldKindFor } from './eligibility';

describe('fieldKindFor', () => {
  it('rejects a field as soon as it becomes sensitive or read-only', () => {
    const input = document.createElement('input');
    input.type = 'text';
    expect(fieldKindFor(input, DEFAULT_SETTINGS)).toBe('textinput');

    input.type = 'password';
    expect(fieldKindFor(input, DEFAULT_SETTINGS)).toBeNull();

    input.type = 'text';
    input.readOnly = true;
    expect(fieldKindFor(input, DEFAULT_SETTINGS)).toBeNull();
  });

  it('honors field-type settings', () => {
    const textarea = document.createElement('textarea');
    expect(fieldKindFor(textarea, { ...DEFAULT_SETTINGS, checkTextInputs: false })).toBeNull();
  });

  it.each([
    'current-password',
    'new-password',
    'one-time-code',
    'billing cc-number',
    'section-c cc-csc',
  ])('skips sensitive text inputs marked %s', (value) => {
    const field = document.createElement('input');
    field.setAttribute('autocomplete', value);
    expect(fieldKindFor(field, DEFAULT_SETTINGS)).toBeNull();
  });

  it('recognizes a disabled parent fieldset', () => {
    const parent = document.createElement('fieldset');
    const field = document.createElement('textarea');
    parent.append(field);
    parent.disabled = true;
    expect(fieldKindFor(field, DEFAULT_SETTINGS)).toBeNull();
  });
});
