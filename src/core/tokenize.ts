import type { WordToken } from './types';
import { segmenterFor } from './segment';

const WORD_RE = /\S+/g;

/**
 * Splits text into whitespace-delimited tokens, preserving the exact character
 * offsets of each token in the source string. Offsets make it possible to map
 * word-level diffs back to precise character ranges for highlighting/applying.
 */
export function tokenize(text: string): WordToken[] {
  const tokens: WordToken[] = [];
  WORD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WORD_RE.exec(text)) !== null) {
    tokens.push({ text: match[0], start: match.index, end: match.index + match[0].length });
  }
  return tokens;
}

/** Locale-aware word tokens used for thresholds and rewrite detection. */
export function tokenizeWords(text: string, locale = 'en', parts?: WordToken[]): WordToken[] {
  const segmenter = segmenterFor(locale, 'word');
  if (!segmenter) return tokenize(text);
  const tokens: WordToken[] = [];
  for (const part of segmenter.segment(text)) {
    if (!part.isWordLike && !parts) continue;
    const token = { text: part.segment, start: part.index, end: part.index + part.segment.length };
    parts?.push(token);
    if (part.isWordLike) tokens.push(token);
  }
  return tokens;
}

/** Stop as soon as a field meets its minimum, even for a very long document. */
export function countWords(text: string, locale = 'en', limit = Infinity): number {
  const segmenter = segmenterFor(locale, 'word');
  let count = 0;
  if (segmenter) {
    for (const part of segmenter.segment(text)) {
      if (part.isWordLike && ++count >= limit) break;
    }
  } else {
    for (const _match of text.matchAll(WORD_RE)) {
      if (++count >= limit) break;
    }
  }
  return count;
}
