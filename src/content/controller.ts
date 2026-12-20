import type { Correction } from '../core/types';
import type { CorrectionRect, FieldAdapter } from './fields/types';
import { runnerSettingsKey, type Settings } from '../shared/settings';
import { newRequestId, sendToBackground, type CheckResult } from '../shared/messages';
import { createLogger } from '../shared/logger';
import { extensionContextValid, invalidateContext, isContextInvalidationError } from './lifecycle';
import type { Tooltip } from './tooltip';
import { fieldKindFor } from './fields/eligibility';
import { countWords } from '../core/tokenize';
import { requestCachedWarmup } from './warmup';
import { rafThrottle } from './schedule';

const log = createLogger('content');

function ignoreKey(correction: Correction): string {
  return `${correction.original}\u0000${correction.suggestion}`;
}

/**
 * Drives grammar checking for a single field: debounced checks, stale-response
 * rejection, highlight rendering, hover→tooltip, and applying/ignoring edits.
 */
export class FieldController {
  private corrections: Correction[] = [];
  private readonly ignored = new Set<string>();
  private debounceTimer: number | null = null;
  private checkedText: string | null = null;
  private composing = false;
  private requestSeq = 0;
  private hovered: Correction | null = null;
  private lastPointer: { x: number; y: number } | null = null;
  private readonly pointerFrame = rafThrottle(() => this.processPointer());
  private destroyed = false;

  constructor(
    private readonly adapter: FieldAdapter,
    private settings: Settings,
    private readonly tooltip: Tooltip,
  ) {
    this.adapter.attach({
      onInput: () => this.onEdited(),
      onReflow: () => this.tooltip.hide(),
      onBlur: () => undefined,
    });
    this.adapter.element.addEventListener('mousemove', this.onPointerMove, { passive: true });
    this.adapter.element.addEventListener('mouseleave', this.onPointerLeave, { passive: true });
    // Touch/pen devices have no hover, so a tap reveals the suggestion instead.
    this.adapter.element.addEventListener('pointerup', this.onPointerTap, { passive: true });
    this.adapter.element.addEventListener('compositionstart', this.onCompositionStart);
    this.adapter.element.addEventListener('compositionend', this.onCompositionEnd);
    this.adapter.element.addEventListener('keydown', this.onShortcut);
    // Check any pre-existing content shortly after attach.
    this.scheduleCheck(400);
  }

  private readonly onCompositionStart = (): void => {
    this.composing = true;
    this.onEdited();
  };

  private readonly onCompositionEnd = (): void => {
    this.composing = false;
    this.onEdited();
  };

  private onEdited(): void {
    this.requestSeq++; // invalidate any in-flight response
    this.cancelCheck();
    this.tooltip.hide();
    if (this.corrections.length > 0) this.setCorrections([]);
    if (this.composing || !this.eligible()) return;
    requestCachedWarmup();
    this.scheduleCheck();
  }

  updateSettings(settings: Settings): void {
    const previous = this.settings;
    this.settings = settings;
    if (
      runnerSettingsKey(previous) === runnerSettingsKey(settings) &&
      previous.minWords === settings.minWords &&
      previous.debounceMs === settings.debounceMs
    )
      return;
    this.requestSeq++;
    this.cancelCheck();
    this.tooltip.hide();
    if (this.corrections.length > 0) this.setCorrections([]);
  }

  destroy(): void {
    this.destroyed = true;
    this.tooltip.hide();
    this.cancelCheck();
    this.pointerFrame.cancel();
    this.adapter.element.removeEventListener('mousemove', this.onPointerMove);
    this.adapter.element.removeEventListener('mouseleave', this.onPointerLeave);
    this.adapter.element.removeEventListener('pointerup', this.onPointerTap);
    this.adapter.element.removeEventListener('compositionstart', this.onCompositionStart);
    this.adapter.element.removeEventListener('compositionend', this.onCompositionEnd);
    this.adapter.element.removeEventListener('keydown', this.onShortcut);
    this.adapter.destroy();
  }

  private eligible(): boolean {
    return (
      !this.destroyed &&
      this.adapter.element.isConnected &&
      fieldKindFor(this.adapter.element, this.settings) === this.adapter.kind
    );
  }

  private cancelCheck(): void {
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
  }

  private scheduleCheck(delay = this.settings.debounceMs): void {
    this.cancelCheck();
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      void this.check();
    }, delay);
  }

  private async check(): Promise<void> {
    if (this.destroyed || this.composing) return;
    // Revalidate before any read, including before mutation observers run.
    if (!this.eligible()) {
      this.setCorrections([]);
      return;
    }
    // The extension may have been reloaded/updated while this page stayed open,
    // leaving this content script orphaned. Detect that and shut down cleanly
    // instead of repeatedly failing to message a gone service worker.
    if (!extensionContextValid()) {
      invalidateContext();
      return;
    }
    const text = this.adapter.getText();
    if (countWords(text, this.settings.language, this.settings.minWords) < this.settings.minWords) {
      this.setCorrections([]);
      return;
    }

    const seq = ++this.requestSeq;
    const corrections: Correction[] = [];
    let startOffset = 0;
    let configKey: string | undefined;
    let configRestarts = 0;
    while (true) {
      let result: CheckResult;
      try {
        result = await sendToBackground<CheckResult>({
          type: 'check',
          target: 'background',
          requestId: newRequestId(),
          text,
          startOffset,
          configKey,
        });
      } catch (error) {
        if (isContextInvalidationError(error)) {
          invalidateContext();
          return;
        }
        log.warn('Grammar check request failed.', error);
        return;
      }

      if (this.destroyed || seq !== this.requestSeq) return;
      if (!this.eligible()) {
        this.tooltip.hide();
        this.setCorrections([]);
        return;
      }
      // Discard if the field changed while we were waiting.
      if (result.sourceText !== text || this.adapter.getText() !== text) {
        this.tooltip.hide();
        this.setCorrections([]);
        return;
      }

      if (result.configurationChanged) {
        if (++configRestarts > 3) {
          log.warn('Grammar check stopped because settings kept changing.');
          return;
        }
        corrections.length = 0;
        startOffset = 0;
        configKey = result.configKey;
        this.setCorrections([]);
        continue;
      }
      configKey = result.configKey ?? configKey;
      if (result.error) {
        log.warn('Grammar check returned an error:', result.error);
        return;
      }
      corrections.push(...result.corrections);
      const filtered = corrections.filter((correction) => !this.ignored.has(ignoreKey(correction)));
      this.setCorrections(filtered, text);
      if (result.complete) {
        log.debug(`Checked ${text.length} chars → ${filtered.length} suggestion(s).`);
        return;
      }
      if (result.nextOffset <= startOffset) {
        log.warn('Grammar check stopped because its text cursor did not advance.');
        return;
      }
      startOffset = result.nextOffset;
    }
  }

  private setCorrections(corrections: Correction[], text = this.checkedText): void {
    this.corrections = corrections;
    this.checkedText = corrections.length ? text : null;
    if (corrections.length === 0) this.adapter.clear();
    else this.adapter.showCorrections(corrections);
  }

  private readonly onPointerMove = (event: MouseEvent): void => {
    // Record the position and coalesce hit-testing into one rAF, so moving the
    // mouse never reads layout more than once per frame regardless of event rate.
    this.lastPointer = { x: event.clientX, y: event.clientY };
    this.pointerFrame.schedule();
  };

  private processPointer(): void {
    if (this.destroyed) return;
    const pointer = this.lastPointer;
    if (!pointer) return;
    const hit = this.hitTest(pointer.x, pointer.y);
    if (hit) {
      this.hovered = hit.correction;
      // Cancel any pending hide so pointing at the word keeps the card up even
      // after a momentary move off it (or off the card and back).
      this.tooltip.cancelHide();
      if (!this.tooltip.isShowing(hit.correction)) {
        this.showSuggestion(hit);
      }
    } else if (this.hovered) {
      this.hovered = null;
      this.tooltip.scheduleHide();
    }
  }

  private readonly onPointerLeave = (event: MouseEvent): void => {
    // Drop any queued hit-test so leaving the field can't re-show the tooltip
    // from a stale, inside-the-field pointer position.
    this.pointerFrame.cancel();
    this.lastPointer = null;
    if (!this.tooltip.contains(event.relatedTarget)) this.tooltip.scheduleHide();
  };

  private readonly onPointerTap = (event: PointerEvent): void => {
    // Mouse uses hover (mousemove); this is only for touch/pen taps.
    if (event.pointerType === 'mouse') return;
    const hit = this.hitTest(event.clientX, event.clientY);
    if (hit) {
      this.hovered = hit.correction;
      this.showSuggestion(hit);
    } else {
      this.hovered = null;
      this.tooltip.hide();
    }
  };

  private readonly onShortcut = (event: KeyboardEvent): void => {
    if (
      event.defaultPrevented ||
      event.isComposing ||
      !event.altKey ||
      !event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.code !== 'KeyG'
    )
      return;
    const first = this.adapter.correctionRects()[0];
    if (!first || !this.eligible()) return;
    event.preventDefault();
    this.showSuggestion(first, this.adapter.element);
  };

  private showSuggestion(hit: CorrectionRect, returnFocus?: HTMLElement): void {
    this.tooltip.show(
      hit.rect,
      hit.correction,
      {
        onAccept: (c) => this.apply(c),
        onIgnore: (c) => this.ignore(c),
      },
      returnFocus,
    );
  }

  /**
   * Finds the correction under the pointer using the adapter's cached rects.
   * Pure arithmetic — no layout is read on the pointer path at all.
   */
  private hitTest(x: number, y: number): CorrectionRect | null {
    for (const entry of this.adapter.correctionRects()) {
      const r = entry.rect;
      if (x >= r.left - 2 && x <= r.right + 2 && y >= r.top - 2 && y <= r.bottom + 2) {
        return entry;
      }
    }
    return null;
  }

  private apply(correction: Correction): void {
    // A page can replace a value without firing input. An empty insertion
    // span alone cannot tell us if the surrounding text still matches.
    if (
      !this.eligible() ||
      !this.corrections.includes(correction) ||
      this.adapter.getText() !== this.checkedText
    ) {
      this.tooltip.hide();
      this.setCorrections([]);
      return;
    }
    const ok = this.adapter.applyEdit(
      correction.start,
      correction.end,
      correction.original,
      correction.suggestion,
    );
    if (!ok) return;
    this.requestSeq++;
    this.setCorrections([]);
    this.scheduleCheck(300);
  }

  private ignore(correction: Correction): void {
    this.ignored.add(ignoreKey(correction));
    this.setCorrections(this.corrections.filter((c) => c !== correction));
  }
}
