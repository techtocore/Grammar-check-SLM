import type { Edit, WordToken } from './types';
import { tokenize, tokenizeWords } from './tokenize';

function tokens(text: string, locale?: string) {
  const spaced = tokenize(text);
  const parts: WordToken[] = [];
  const words = locale === undefined ? spaced : tokenizeWords(text, locale, parts);
  return { spaced, words, parts };
}

/**
 * Keep whitespace-delimited words (including their punctuation) for prose.
 * Where spaces don't mark word boundaries, align the full sequence of native
 * segments, including punctuation and separators, without inventing spaces.
 */
export function alignWords(original: string, corrected: string, locale?: string) {
  const source = tokens(original, locale);
  const target = tokens(corrected, locale);
  const segmented =
    source.words.length > source.spaced.length || target.words.length > target.spaced.length;
  const a = segmented ? source.parts : source.spaced;
  const b = segmented ? target.parts : target.spaced;
  const edits: Edit[] = [];

  // Most corrections change only one word. Allocate the LCS table only for
  // the middle that differs and walk it directly, without an operation per word.
  let prefix = 0;
  let n = a.length;
  let m = b.length;
  while (prefix < n && prefix < m && a[prefix]!.text === b[prefix]!.text) prefix++;
  while (n > prefix && m > prefix && a[n - 1]!.text === b[m - 1]!.text) {
    n--;
    m--;
  }
  const width = m - prefix + 1;
  const dp = new Uint32Array((n - prefix + 1) * width);
  for (let i = n - 1; i >= prefix; i--) {
    for (let j = m - 1; j >= prefix; j--) {
      const k = (i - prefix) * width + j - prefix;
      dp[k] =
        a[i]!.text === b[j]!.text ? dp[k + width + 1]! + 1 : Math.max(dp[k + width]!, dp[k + 1]!);
    }
  }

  let i = prefix;
  let j = prefix;
  while (i < n || j < m) {
    if (i < n && j < m && a[i]!.text === b[j]!.text) {
      i++;
      j++;
      continue;
    }
    const firstA = i;
    const firstB = j;
    while (i < n || j < m) {
      if (i < n && j < m && a[i]!.text === b[j]!.text) break;
      const k = (i - prefix) * width + j - prefix;
      if (j === m || (i < n && dp[k + width]! >= dp[k + 1]!)) i++;
      else j++;
    }

    let suggestion = j > firstB ? corrected.slice(b[firstB]!.start, b[j - 1]!.end) : '';
    if (firstA === i && a.length) {
      const next = a[i];
      const start = next?.start ?? a[i - 1]!.end;
      if (!segmented) suggestion = next ? `${suggestion} ` : ` ${suggestion}`;
      edits.push({ kind: 'insert', start, end: start, original: '', suggestion });
      continue;
    }

    let start = a[firstA]?.start ?? 0;
    let end = a[i - 1]?.end ?? original.length;
    if (!suggestion && !segmented) {
      // Absorb one adjacent separator when deleting words.
      if (i < a.length) end = a[i]!.start;
      else if (firstA > 0) start = a[firstA - 1]!.end;
    }
    const removed = original.slice(start, end);
    if (removed === suggestion) continue;
    edits.push({
      kind: !suggestion ? 'delete' : start === end ? 'insert' : 'replace',
      start,
      end,
      original: removed,
      suggestion,
    });
  }
  return { edits, sourceWords: source.words, targetWords: target.words };
}

/** Minimal word edits with non-overlapping UTF-16 offsets into the original text. */
export function diffWords(original: string, corrected: string, locale?: string): Edit[] {
  if (original === corrected) return [];
  return alignWords(original, corrected, locale).edits;
}
