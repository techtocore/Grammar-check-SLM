import type { Correction } from '../../core/types';
import type { CorrectionRect, FieldAdapter, FieldHandlers } from './types';
import { Overlay, visibleUnderlineRect } from '../highlighter';
import { observeField } from '../schedule';
import { isEditableTextInput } from './eligibility';
import { isElementVisible } from './visibility';
import { replaceTextInputRange } from './text-input-edit';

type TextField = HTMLInputElement | HTMLTextAreaElement;

const MIRROR_STYLE_PROPS = [
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fontStretch',
  'fontVariant',
  'fontKerning',
  'fontFeatureSettings',
  'fontVariationSettings',
  'letterSpacing',
  'wordSpacing',
  'textTransform',
  'textIndent',
  'textAlign',
  'direction',
  'lineHeight',
  'tabSize',
  'wordBreak',
] as const;

function createMirror() {
  // Keep the temporary copy of the field out of the page's text and mutation stream.
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText =
    'all:initial;position:fixed;inset:0 auto auto 0;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none;contain:strict';
  const box = document.createElement('div');
  box.style.boxSizing = 'border-box';
  const text = document.createTextNode('');
  box.append(text);
  host.attachShadow({ mode: 'closed' }).append(box);
  return { host, box, text, range: document.createRange() };
}

interface MeasureContext {
  bounds: DOMRect;
  x: number;
  y: number;
  range: Range;
  text: Text;
}

/** Lay out the value once, then read as many ranges as necessary without rewriting it. */
export class TextInputAdapter implements FieldAdapter {
  readonly kind = 'textinput';
  private readonly overlay = new Overlay();
  private mirror: ReturnType<typeof createMirror> | null = null;
  private corrections: Correction[] = [];
  private rects: CorrectionRect[] = [];
  private stopObserving?: () => void;

  constructor(readonly element: TextField) {}

  getText(): string {
    return this.element.value;
  }

  showCorrections(corrections: Correction[]): void {
    this.corrections = corrections;
    this.reposition();
  }

  clear(): void {
    this.corrections = [];
    this.rects = [];
    this.overlay.clear();
    if (this.mirror) this.mirror.text.data = '';
  }

  correctionRects(): readonly CorrectionRect[] {
    return this.rects;
  }

  rectFor(start: number, end: number): DOMRect | null {
    const context = this.measure();
    return context ? (this.locate(start, end, context)[0] ?? null) : null;
  }

  applyEdit(start: number, end: number, expectedOriginal: string, suggestion: string): boolean {
    return replaceTextInputRange(this.element, start, end, expectedOriginal, suggestion);
  }

  attach(handlers: FieldHandlers): void {
    this.stopObserving = observeField(
      this.element,
      handlers,
      () => this.corrections.length > 0,
      () => this.reposition(),
    );
  }

  destroy(): void {
    this.stopObserving?.();
    this.clear();
    this.overlay.destroy();
    this.mirror?.host.remove();
    this.mirror = null;
  }

  private reposition(): void {
    const ctx = this.measure();
    const rects: CorrectionRect[] = [];
    if (ctx) {
      for (const correction of this.corrections) {
        for (const rect of this.locate(correction.start, correction.end, ctx)) {
          rects.push({ correction, rect });
        }
      }
    }
    this.rects = rects;
    this.overlay.setRects(rects.map((entry) => entry.rect));
  }

  private measure(): MeasureContext | null {
    const field = this.element;
    if (!field.isConnected || !isEditableTextInput(field)) {
      this.clear();
      return null;
    }
    if (!isElementVisible(field)) return null;
    const rect = field.getBoundingClientRect();
    const bounds = new DOMRect(
      rect.left + field.clientLeft,
      rect.top + field.clientTop,
      field.clientWidth,
      field.clientHeight,
    );
    if (!bounds.width || !bounds.height) return null;

    const { host, box, text, range } = (this.mirror ??= createMirror());
    if (!host.isConnected) document.body.append(host);
    const computed = getComputedStyle(field);
    const multiline = field instanceof HTMLTextAreaElement;
    const wrap = multiline && field.wrap !== 'off';
    box.style.whiteSpace = wrap ? 'pre-wrap' : 'pre';
    box.style.overflowWrap = wrap ? 'break-word' : 'normal';
    box.style.width = `${bounds.width}px`;
    for (const prop of MIRROR_STYLE_PROPS) box.style[prop] = computed[prop];
    if (text.data !== field.value) text.data = field.value;
    const mirror = box.getBoundingClientRect();
    const center = multiline ? 0 : (bounds.height - mirror.height) / 2;
    return {
      bounds,
      x: bounds.left - mirror.left - field.scrollLeft,
      y: bounds.top - mirror.top - field.scrollTop + center,
      range,
      text,
    };
  }

  private locate(start: number, end: number, ctx: MeasureContext): DOMRect[] {
    if (start < 0 || end < start || end > ctx.text.length) return [];
    ctx.range.setStart(ctx.text, start);
    ctx.range.setEnd(ctx.text, end);
    const visible: DOMRect[] = [];
    for (const line of ctx.range.getClientRects()) {
      const rect = visibleUnderlineRect(
        new DOMRect(line.left + ctx.x, line.top + ctx.y, line.width, line.height),
        ctx.bounds,
      );
      if (rect) visible.push(rect);
    }
    return visible;
  }
}
