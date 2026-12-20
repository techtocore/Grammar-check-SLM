import type { Settings } from '../../shared/settings';
import type { FieldKind } from './types';

const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'email', 'tel', '']);
const CONTENTEDITABLE_VALUES = new Set(['', 'true', 'plaintext-only']);
const SENSITIVE_AUTOCOMPLETE =
  /(?:^|\s)(?:current-password|new-password|one-time-code|cc-\S+)(?:\s|$)/i;

/** Focus can be retargeted to the host of an open shadow tree. */
export function deepActiveElement(): Element | null {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

export function isTextInput(
  element: HTMLElement,
): element is HTMLInputElement | HTMLTextAreaElement {
  return (
    !SENSITIVE_AUTOCOMPLETE.test(element.getAttribute('autocomplete') ?? '') &&
    (element instanceof HTMLTextAreaElement ||
      (element instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(element.type)))
  );
}

export function isEditableTextInput(
  element: HTMLElement,
): element is HTMLInputElement | HTMLTextAreaElement {
  return isTextInput(element) && !element.readOnly && !element.matches(':disabled');
}

/** Returns the adapter kind an element is currently safe and eligible to use. */
export function fieldKindFor(element: HTMLElement, settings: Settings): FieldKind | null {
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    return settings.checkTextInputs && isEditableTextInput(element) ? 'textinput' : null;
  }
  if (settings.checkContentEditable) {
    const editable = element.getAttribute('contenteditable')?.trim().toLowerCase();
    if (
      editable !== undefined &&
      CONTENTEDITABLE_VALUES.has(editable) &&
      element.isContentEditable &&
      !element.matches('[aria-readonly="true" i], [aria-disabled="true" i]')
    ) {
      return 'contenteditable';
    }
  }
  return null;
}
