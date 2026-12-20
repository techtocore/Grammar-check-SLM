import { ContentEditableAdapter } from './fields/contenteditable-adapter';
import { TextInputAdapter } from './fields/text-input-adapter';
import { FieldController } from './controller';
import type { Tooltip } from './tooltip';
import { deepActiveElement, fieldKindFor, isTextInput } from './fields/eligibility';
import type { Settings } from '../shared/settings';
import { requestCachedWarmup } from './warmup';

/**
 * Discovers editable fields lazily (on focus), attaches controllers, and cleans
 * them up when elements are removed or settings disable a field kind.
 */
export class FieldRegistry {
  private readonly controllers = new Map<HTMLElement, FieldController>();
  private observer: MutationObserver | null = null;
  private started = false;

  constructor(
    private settings: Settings,
    private readonly tooltip: Tooltip,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    document.addEventListener('focusin', this.onFocusIn, true);
    const active = deepActiveElement();
    if (active instanceof HTMLElement) this.maybeAttach(active);
  }

  /**
   * Runs the page-wide MutationObserver only while we actually have fields to
   * watch for removal. On the vast majority of pages nothing is being checked at
   * any given moment, so this keeps our DOM-observation cost at exactly zero
   * until the user focuses an editable field.
   */
  private syncObserver(): void {
    this.observer?.disconnect();
    if (!this.controllers.size) {
      this.observer = null;
      return;
    }
    this.observer ??= new MutationObserver((mutations) => this.onMutations(mutations));
    const roots = new Set<Node>([document]);
    for (const element of this.controllers.keys()) {
      let root = element.getRootNode();
      while (root instanceof ShadowRoot && !roots.has(root)) {
        roots.add(root);
        root = root.host.getRootNode();
      }
    }
    for (const root of roots) {
      this.observer.observe(root, {
        childList: true,
        subtree: true,
        attributeFilter: [
          'contenteditable',
          'type',
          'readonly',
          'disabled',
          'autocomplete',
          'aria-readonly',
          'aria-disabled',
        ],
      });
    }
  }

  stop(): void {
    this.started = false;
    document.removeEventListener('focusin', this.onFocusIn, true);
    this.observer?.disconnect();
    this.observer = null;
    for (const controller of this.controllers.values()) controller.destroy();
    this.controllers.clear();
    this.tooltip.hide();
  }

  updateSettings(settings: Settings, enabled: boolean): void {
    this.settings = settings;
    if (!enabled) {
      this.stop();
      return;
    }
    if (!this.started) {
      this.start();
      return;
    }
    this.pruneIneligible();
    for (const controller of this.controllers.values()) controller.updateSettings(settings);
    const active = deepActiveElement();
    if (active instanceof HTMLElement) this.maybeAttach(active);
    this.syncObserver();
  }

  private readonly onFocusIn = (event: FocusEvent): void => {
    if (this.pruneIneligible()) this.syncObserver();
    // composedPath()[0] is the real focused node even inside an open shadow root
    // (event.target is retargeted to the shadow host). This lets us check fields
    // rendered by web components without walking every shadow tree.
    const target = event.composedPath()[0] ?? event.target;
    if (target instanceof HTMLElement) this.maybeAttach(target);
  };

  private pruneIneligible(): boolean {
    let pruned = false;
    for (const [element, controller] of this.controllers) {
      if (!element.isConnected || !fieldKindFor(element, this.settings)) {
        controller.destroy();
        this.controllers.delete(element);
        pruned = true;
      }
    }
    return pruned;
  }

  private onMutations(mutations: MutationRecord[]): void {
    // Check tracked fields once per batch, not once per removed descendant.
    if (!mutations.some((entry) => entry.type === 'attributes' || entry.removedNodes.length))
      return;
    if (this.pruneIneligible()) this.syncObserver();
  }

  private maybeAttach(element: HTMLElement): void {
    if (this.controllers.has(element)) return;
    if (!fieldKindFor(element, this.settings)) return;
    const adapter = isTextInput(element)
      ? new TextInputAdapter(element)
      : new ContentEditableAdapter(element);
    this.controllers.set(element, new FieldController(adapter, this.settings, this.tooltip));
    this.syncObserver();
    requestCachedWarmup();
  }
}
