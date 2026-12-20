import type { FieldHandlers } from './fields/types';

/** Coalesce bursty events into at most one callback per frame. */
export function rafThrottle(callback: () => void) {
  let handle = 0;
  return {
    schedule(): void {
      if (handle !== 0) return;
      handle = requestAnimationFrame(() => {
        handle = 0;
        callback();
      });
    },
    cancel(): void {
      if (handle !== 0) cancelAnimationFrame(handle);
      handle = 0;
    },
  };
}

/** No geometry work is needed on scroll or resize until there are suggestions. */
export function observeField(
  element: HTMLElement,
  handlers: FieldHandlers,
  hasHighlights: () => boolean,
  refresh: () => void,
): () => void {
  const frame = rafThrottle(() => {
    if (!hasHighlights()) return;
    handlers.onReflow();
    refresh();
  });
  const onReflow = (): void => {
    if (hasHighlights()) frame.schedule();
  };
  const listeners = new AbortController();
  const { signal } = listeners;
  const passive = { passive: true, signal };
  element.addEventListener('input', () => handlers.onInput(), { signal });
  element.addEventListener('blur', () => handlers.onBlur(), { signal });
  // A scroll inside a shadow root may not reach the window.
  element.addEventListener('scroll', onReflow, passive);
  window.addEventListener('scroll', onReflow, { ...passive, capture: true });
  window.addEventListener('resize', onReflow, passive);
  window.visualViewport?.addEventListener('scroll', onReflow, passive);
  window.visualViewport?.addEventListener('resize', onReflow, passive);
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(onReflow) : null;
  resize?.observe(element);
  return () => {
    frame.cancel();
    listeners.abort();
    resize?.disconnect();
  };
}
