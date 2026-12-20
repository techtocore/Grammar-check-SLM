import type { Sentence } from './types';

type Granularity = 'sentence' | 'word' | 'grapheme';
const segmenters = new Map<Granularity, { locale: string; segmenter: Intl.Segmenter }>();

/** Keep only the most recent locale per granularity, never the segmented text. */
export function segmenterFor(locale: string, granularity: Granularity): Intl.Segmenter | null {
  if (typeof Intl === 'undefined' || typeof Intl.Segmenter !== 'function') return null;
  const cached = segmenters.get(granularity);
  if (cached?.locale === locale) return cached.segmenter;
  let segmenter: Intl.Segmenter;
  try {
    segmenter = new Intl.Segmenter(locale.replaceAll('_', '-'), { granularity });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    segmenter = new Intl.Segmenter('en', { granularity });
  }
  segmenters.set(granularity, { locale, segmenter });
  return segmenter;
}

function trimmedSentence(raw: string, offset: number): Sentence | null {
  const text = raw.trim();
  if (!text) return null;
  const start = offset + raw.length - raw.trimStart().length;
  return { text, start, end: start + text.length };
}

function* sentences(text: string, locale: string, offset: number): Generator<Sentence> {
  const segmenter = segmenterFor(locale, 'sentence');
  if (segmenter) {
    for (const { segment, index } of segmenter.segment(text)) {
      const sentence = trimmedSentence(segment, offset + index);
      if (sentence) yield sentence;
    }
    return;
  }

  for (const match of text.matchAll(/[^.!?\n]+[.!?]*|[.!?]+/g)) {
    const sentence = trimmedSentence(match[0], offset + match.index);
    if (sentence) yield sentence;
  }
}

/** Trim sentence boundaries without losing the original UTF-16 offsets. */
export function segmentSentences(text: string, locale = 'en'): Sentence[] {
  return [...sentences(text, locale, 0)];
}

function* chunks(sentence: Sentence, maxLen: number): Generator<Sentence> {
  if (!Number.isInteger(maxLen) || maxLen < 1) {
    throw new RangeError('maxLen must be a positive integer');
  }
  const text = sentence.text;
  if (text.length <= maxLen) {
    yield sentence;
    return;
  }

  let graphemes: ReturnType<Intl.Segmenter['segment']> | undefined;
  let start = 0;
  while (start < text.length) {
    while (start < text.length && /\s/.test(text[start]!)) start++;
    if (start === text.length) return;
    const limit = Math.min(start + maxLen, text.length);
    let end = limit;
    if (limit < text.length) {
      while (end > start && !/\s/.test(text[end]!)) end--;
      if (end === start) {
        // Ask only about the split point. Never re-segment the entire remaining suffix.
        graphemes ??= segmenterFor('en', 'grapheme')?.segment(text);
        const part = graphemes?.containing(limit);
        if (part) {
          end = part.index > start ? part.index : part.index + part.segment.length;
        } else {
          const pair =
            /[\uD800-\uDBFF]/.test(text[limit - 1]!) && /[\uDC00-\uDFFF]/.test(text[limit]!);
          end = pair ? (maxLen === 1 ? limit + 1 : limit - 1) : limit;
        }
      }
    }
    const chunk = trimmedSentence(text.slice(start, end), sentence.start + start);
    if (chunk) yield chunk;
    start = end;
  }
}

/** Prefer word boundaries; a single oversized grapheme stays intact. */
export function splitLongSentence(sentence: Sentence, maxLen: number): Sentence[] {
  return [...chunks(sentence, maxLen)];
}

/** A bounded pass can stop iterating without allocating all later sentences and chunks. */
export function* sentenceChunks(
  text: string,
  locale: string,
  maxLen: number,
  offset: number,
): Generator<Sentence> {
  for (const sentence of sentences(text.slice(offset), locale, offset)) {
    yield* chunks(sentence, maxLen);
  }
}
