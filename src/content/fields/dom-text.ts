// Maps between the plain-text view of a contenteditable element and its DOM,
// so word-level correction offsets can be turned into DOM Ranges and applied
// without destroying the element's markup or the caret position.

import { replaceContentEditableRange } from './contenteditable-edit';

interface TextRun {
  node: Text;
  start: number;
  end: number;
  readonly: boolean;
}

export interface DomText {
  root: HTMLElement;
  text: string;
  /** One span per text node. Gaps between spans are synthetic separators. */
  runs: TextRun[];
  /** Projected offsets occupied by skipped DOM-only content. */
  barriers: number[];
}

const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TR',
  'UL',
]);

const NON_RENDERED_TAGS = new Set(['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT']);

function isProtected(node: Node, root: HTMLElement): boolean {
  let element = node.parentElement;
  while (element && element !== root) {
    if (NON_RENDERED_TAGS.has(element.tagName) || element.hidden) return true;
    const editable = element.getAttribute('contenteditable')?.toLowerCase();
    if (editable === 'false') return true;
    element = element.parentElement;
  }
  return false;
}

function shouldRejectSubtree(element: Element, root: HTMLElement): boolean {
  if (element === root) return false;
  if (
    NON_RENDERED_TAGS.has(element.tagName) ||
    (element instanceof HTMLElement && element.hidden)
  ) {
    return true;
  }
  return false;
}

function nearestBlock(node: Node, root: HTMLElement): Element {
  let current: Node | null = node.parentNode;
  while (current && current !== root) {
    if (current instanceof HTMLElement && BLOCK_TAGS.has(current.tagName)) return current;
    current = current.parentNode;
  }
  return root;
}

/** Builds the plain-text projection of a contenteditable element with a char→DOM map. */
export function buildDomText(root: HTMLElement): DomText {
  const runs: TextRun[] = [];
  const barriers: number[] = [];
  let text = '';
  let lastBlock: Element | null = null;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode(node): number {
      if (node instanceof Element) {
        const readonly = node.getAttribute('contenteditable')?.toLowerCase() === 'false';
        const skip = shouldRejectSubtree(node, root);
        if (readonly || skip) barriers.push(text.length);
        if (skip) return NodeFilter.FILTER_REJECT;
      }
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      if (node.nodeName === 'BR') return NodeFilter.FILTER_ACCEPT;
      return NodeFilter.FILTER_SKIP;
    },
  });

  let node: Node | null;
  while ((node = walker.nextNode()) !== null) {
    if (node.nodeName === 'BR') {
      barriers.push(text.length);
      text += '\n';
      lastBlock = null;
      continue;
    }
    if (!(node instanceof Text) || !node.length) continue;
    const block = nearestBlock(node, root);
    if (lastBlock !== null && block !== lastBlock) {
      barriers.push(text.length);
      text += '\n';
    }
    lastBlock = block;
    const start = text.length;
    text += node.data;
    runs.push({ node, start, end: text.length, readonly: isProtected(node, root) });
  }

  return { root, text, runs, barriers };
}

/** First index satisfying a monotonic condition in a list sorted by document order. */
function lowerBound<T>(items: readonly T[], matches: (item: T) => boolean): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (matches(items[mid]!)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function runAt(dom: DomText, index: number): TextRun | undefined {
  const run = dom.runs[lowerBound(dom.runs, (span) => span.end > index)];
  return run && run.start <= index ? run : undefined;
}

/** Maps a live DOM selection point back to an offset in the plain-text projection. */
export function domOffsetForPoint(dom: DomText, node: Node, offset: number): number | null {
  if (!dom.root.contains(node) || !Number.isInteger(offset) || offset < 0) return null;
  if (node instanceof Text) {
    const run = dom.runs.find((span) => span.node === node);
    return run && offset <= node.length ? run.start + offset : null;
  }
  if (offset > node.childNodes.length) return null;
  const point = dom.root.ownerDocument.createRange();
  point.setStart(node, offset);
  point.collapse(true);
  const next = lowerBound(dom.runs, (span) => point.comparePoint(span.node, 0) >= 0);
  return dom.runs[next]?.start ?? dom.text.length;
}

/** Resolves a [start, end) character range into a DOM Range (collapsed if start === end). */
export function resolveRange(dom: DomText, start: number, end: number): Range | null {
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end > dom.text.length ||
    start > end
  )
    return null;
  const barrier = dom.barriers[lowerBound(dom.barriers, (offset) => offset > start)];
  if (barrier !== undefined && barrier < end) return null;
  const collapsed = start === end;
  const right = runAt(dom, start);
  const left = collapsed ? runAt(dom, start - 1) : undefined;
  if (left?.readonly || right?.readonly) return null;
  const first = right ?? left;
  const last = collapsed ? first : runAt(dom, end - 1);
  if (
    !first ||
    !last ||
    last.readonly ||
    !dom.root.contains(first.node) ||
    !dom.root.contains(last.node)
  )
    return null;
  if (start - first.start > first.node.length || end - last.start > last.node.length) return null;
  const range = dom.root.ownerDocument.createRange();
  range.setStart(first.node, start - first.start);
  range.setEnd(last.node, end - last.start);
  return range;
}

/**
 * Applies an edit replacing [start, end) with `suggestion`, preserving markup
 * and caret where possible. Validates the current text against `expectedOriginal`
 * to avoid acting on stale offsets. Returns true on success.
 */
export function applyDomEdit(
  dom: DomText,
  start: number,
  end: number,
  expectedOriginal: string,
  suggestion: string,
): boolean {
  if (dom.text.slice(start, end) !== expectedOriginal) return false;
  const range = resolveRange(dom, start, end);
  if (!range || range.toString() !== expectedOriginal) return false;
  return replaceContentEditableRange(dom.root, range, suggestion);
}
