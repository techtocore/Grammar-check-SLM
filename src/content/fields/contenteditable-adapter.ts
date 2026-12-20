import type { Correction } from '../../core/types';
import type { CorrectionRect, FieldAdapter, FieldHandlers } from './types';
import {
  buildDomText,
  resolveRange,
  applyDomEdit,
  domOffsetForPoint,
  type DomText,
} from './dom-text';
import { HighlightSet, Overlay, supportsHighlightApi, visibleUnderlineRect } from '../highlighter';
import { observeField } from '../schedule';
import { isElementVisible } from './visibility';

/** Adapter for `contenteditable` elements (Gmail, chat boxes, rich editors, …). */
export class ContentEditableAdapter implements FieldAdapter {
  readonly kind = 'contenteditable';

  private dom: DomText;
  private ranges: { correction: Correction; range: Range }[] = [];
  private rects: CorrectionRect[] = [];
  private readonly highlights = new HighlightSet();
  private readonly overlay: Overlay | null;
  private stopObserving?: () => void;

  constructor(readonly element: HTMLElement) {
    this.dom = buildDomText(element);
    // Document highlight rules do not cross a shadow boundary. Use the
    // viewport overlay there so corrections remain visible.
    const useApi = supportsHighlightApi() && !(element.getRootNode() instanceof ShadowRoot);
    this.overlay = useApi ? null : new Overlay();
  }

  getText(): string {
    this.dom = buildDomText(this.element);
    return this.dom.text;
  }

  showCorrections(corrections: Correction[]): void {
    this.ranges = [];
    for (const correction of corrections) {
      const range = this.displayRange(correction.start, correction.end);
      if (range && !range.collapsed) this.ranges.push({ correction, range });
    }
    if (!this.overlay) this.highlights.set(this.ranges.map(({ range }) => range));
    this.reflow();
  }

  correctionRects(): readonly CorrectionRect[] {
    return this.rects;
  }

  /** A non-collapsed range for highlighting; zero-width insertions are widened
   * to an adjacent character so missing-word suggestions are still visible. */
  private displayRange(start: number, end: number): Range | null {
    if (start !== end) return resolveRange(this.dom, start, end);
    if (!resolveRange(this.dom, start, end)) return null;
    const len = this.dom.text.length;
    const forward = resolveRange(this.dom, start, Math.min(len, end + 1));
    if (forward && !forward.collapsed) return forward;
    const backward = resolveRange(this.dom, Math.max(0, start - 1), start);
    return backward && !backward.collapsed ? backward : null;
  }

  clear(): void {
    this.ranges = [];
    this.rects = [];
    this.highlights.clear();
    this.overlay?.clear();
  }

  rectFor(start: number, end: number): DOMRect | null {
    // Uses the cached snapshot (rebuilt on input/showCorrections); scrolling
    // does not change node offsets, only viewport coordinates.
    const range = this.displayRange(start, end);
    if (!range) return null;
    const rect = range.getBoundingClientRect();
    return rect.width === 0 && rect.height === 0 ? null : rect;
  }

  applyEdit(start: number, end: number, expectedOriginal: string, suggestion: string): boolean {
    this.dom = buildDomText(this.element);
    const selection = window.getSelection();
    const selectionOffsets =
      selection?.anchorNode &&
      selection.focusNode &&
      this.element.contains(selection.anchorNode) &&
      this.element.contains(selection.focusNode)
        ? {
            anchor: domOffsetForPoint(this.dom, selection.anchorNode, selection.anchorOffset),
            focus: domOffsetForPoint(this.dom, selection.focusNode, selection.focusOffset),
          }
        : null;
    const ok = applyDomEdit(this.dom, start, end, expectedOriginal, suggestion);
    if (ok) {
      this.dom = buildDomText(this.element);
      if (
        selection &&
        selectionOffsets?.anchor !== null &&
        selectionOffsets?.focus !== null &&
        selectionOffsets
      ) {
        const delta = suggestion.length - (end - start);
        const adjust = (position: number): number => {
          if (position < start) return position;
          if (position >= end) return position + delta;
          if (position === start) return start;
          return start + suggestion.length;
        };
        const anchor = resolveRange(
          this.dom,
          adjust(selectionOffsets.anchor),
          adjust(selectionOffsets.anchor),
        );
        const focus = resolveRange(
          this.dom,
          adjust(selectionOffsets.focus),
          adjust(selectionOffsets.focus),
        );
        if (anchor && focus) {
          selection.setBaseAndExtent(
            anchor.startContainer,
            anchor.startOffset,
            focus.startContainer,
            focus.startOffset,
          );
        }
      }
    }
    return ok;
  }

  attach(handlers: FieldHandlers): void {
    this.stopObserving = observeField(
      this.element,
      handlers,
      () => this.ranges.length > 0,
      () => this.reflow(),
    );
  }

  destroy(): void {
    this.stopObserving?.();
    this.clear();
    this.overlay?.destroy();
  }

  /** Rebuilds the hit-test rect cache and repaints the overlay (fallback path). */
  private reflow(): void {
    if (!isElementVisible(this.element)) {
      this.rects = [];
      this.overlay?.clear();
      return;
    }
    const rects: CorrectionRect[] = [];
    const bounds = this.element.getBoundingClientRect();
    for (const { correction, range } of this.ranges) {
      for (const line of range.getClientRects()) {
        if (line.width === 0) continue;
        const rect = visibleUnderlineRect(line, bounds);
        if (rect) rects.push({ correction, rect });
      }
    }
    this.rects = rects;
    if (this.overlay) this.overlay.setRects(rects.map((entry) => entry.rect));
  }
}
