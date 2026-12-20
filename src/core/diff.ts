import type { Edit, WordToken } from './types';
import { tokenize, tokenizeWords } from './tokenize';

function tokens(text: string, locale?: string) {
  const spaced = tokenize(text);
  const parts: WordToken[] = [];
  const words = locale === undefined ? spaced : tokenizeWords(text, locale, parts);
  return { spaced, words, parts };
}

function wordStem(token: WordToken): string {
  return token.text.replace(/[\p{Terminal_Punctuation}\u2026]+$/u, '').toLowerCase();
}

function sameWord(a: WordToken, b: WordToken): boolean {
  const left = wordStem(a);
  return left !== '' && left === wordStem(b);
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
  const replace = (aStart: number, aEnd: number, bStart: number, bEnd: number): void => {
    const start = a[aStart]!.start;
    const end = a[aEnd - 1]!.end;
    edits.push({
      kind: 'replace',
      start,
      end,
      original: original.slice(start, end),
      suggestion: corrected.slice(b[bStart]!.start, b[bEnd - 1]!.end),
    });
  };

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
    let firstA = i;
    let firstB = j;
    while (i < n || j < m) {
      if (i < n && j < m && a[i]!.text === b[j]!.text) break;
      const k = (i - prefix) * width + j - prefix;
      if (j === m || (i < n && dp[k + width]! >= dp[k + 1]!)) i++;
      else j++;
    }

    if (i > firstA && j > firstB) {
      // Keep cosmetic changes at the edges independent so a verb replacement
      // doesn't consume the sentence's spacing or surrounding rich text.
      if (!segmented && i - firstA > 1 && j - firstB > 1 && sameWord(a[firstA]!, b[firstB]!)) {
        replace(firstA, firstA + 1, firstB, firstB + 1);
        firstA++;
        firstB++;
      }
      if (!segmented && i - firstA > 1 && j - firstB > 1 && sameWord(a[i - 1]!, b[j - 1]!)) {
        replace(firstA, i - 1, firstB, j - 1);
        replace(i - 1, i, j - 1, j);
      } else {
        replace(firstA, i, firstB, j);
      }
      continue;
    }

    if (firstA === i) {
      let suggestion = corrected.slice(b[firstB]!.start, b[j - 1]!.end);
      if (!a.length) {
        edits.push({
          kind: original ? 'replace' : 'insert',
          start: 0,
          end: original.length,
          original,
          suggestion,
        });
        continue;
      }
      const next = a[i];
      const start = next?.start ?? a[i - 1]!.end;
      if (!segmented) suggestion = next ? `${suggestion} ` : ` ${suggestion}`;
      edits.push({ kind: 'insert', start, end: start, original: '', suggestion });
      continue;
    }

    let start = a[firstA]!.start;
    let end = a[i - 1]!.end;
    if (!segmented) {
      // Absorb one adjacent separator when deleting words.
      if (i < a.length) end = a[i]!.start;
      else if (firstA > 0) start = a[firstA - 1]!.end;
    }
    edits.push({
      kind: 'delete',
      start,
      end,
      original: original.slice(start, end),
      suggestion: '',
    });
  }
  return { edits, sourceWords: source.words, targetWords: target.words };
}

/** Word edits with non-overlapping UTF-16 offsets into the original text. */
export function diffWords(original: string, corrected: string, locale?: string): Edit[] {
  if (original === corrected) return [];
  return alignWords(original, corrected, locale).edits;
}
