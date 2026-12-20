import type { Correction, Edit, Sentence, WordToken } from './types';
import { alignWords } from './diff';
import { countWords } from './tokenize';

export interface AssembleOptions {
  /**
   * Skip a sentence when this fraction (or more) of its words were changed —
   * a strong signal the model rewrote rather than corrected it. Only applied to
   * sentences with at least a few words.
   */
  maxWordRatio?: number;
  /** Skip when the correction is more than this many times longer than the source. */
  maxLengthRatio?: number;
  /** Skip when the correction is shorter than this fraction of the source (truncation). */
  minLengthRatio?: number;
  /** Skip low-similarity output that is more likely a response or paraphrase than a correction. */
  minCharacterSimilarity?: number;
  /** Minimum sentence length (chars) to bother checking. */
  minSentenceLength?: number;
  /** Locale used for word segmentation and diff alignment. */
  locale?: string;
}

const DEFAULTS: Required<AssembleOptions> = {
  maxWordRatio: 0.85,
  maxLengthRatio: 2.2,
  minLengthRatio: 0.4,
  minCharacterSimilarity: 0.55,
  minSentenceLength: 2,
  locale: 'en',
};

const FIRST_PERSON_WORDS = new Set([
  'i',
  "i'm",
  'im',
  'me',
  'my',
  'mine',
  'myself',
  'we',
  "we're",
  'us',
  'our',
  'ours',
  'ourselves',
]);
const WH_QUESTION_WORDS = new Set(['who', 'what', 'when', 'where', 'why', 'which', 'whose', 'how']);
const QUESTION_AUXILIARIES = new Set([
  'am',
  'is',
  'are',
  'was',
  'were',
  'do',
  'does',
  'did',
  'can',
  'could',
  'will',
  'would',
  'shall',
  'should',
  'have',
  'has',
  'had',
  'may',
  'might',
  'must',
]);
const AUXILIARY_CONTRACTIONS: Readonly<Record<string, string>> = {
  "isn't": 'is',
  "aren't": 'are',
  "wasn't": 'was',
  "weren't": 'were',
  "don't": 'do',
  "doesn't": 'does',
  "didn't": 'did',
  "can't": 'can',
  "couldn't": 'could',
  "won't": 'will',
  "wouldn't": 'would',
  "shan't": 'shall',
  "shouldn't": 'should',
  "haven't": 'have',
  "hasn't": 'has',
  "hadn't": 'had',
  "mayn't": 'may',
  "mightn't": 'might',
  "mustn't": 'must',
};
const NOT_FORMS = new Set([
  'not',
  'cannot',
  'aint',
  ...Object.keys(AUXILIARY_CONTRACTIONS).map(compactWord),
]);
const NEGATIVE_WORDS = new Set([
  'no',
  'never',
  'none',
  'neither',
  'nor',
  'nothing',
  'nobody',
  'nowhere',
  'without',
]);
const ARTICLES = new Set(['a', 'an', 'the']);
const AUXILIARY_GROUPS: readonly ReadonlySet<string>[] = [
  new Set(['am', 'is', 'are']),
  new Set(['was', 'were']),
  new Set(['do', 'does', 'did']),
  new Set(['have', 'has', 'had']),
  new Set(['can']),
  new Set(['could']),
  new Set(['will']),
  new Set(['would']),
  new Set(['shall']),
  new Set(['should']),
  new Set(['may']),
  new Set(['might']),
  new Set(['must']),
];

function normalizedCharacters(text: string): string {
  return text.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

// A one-character substitution can change a payment, meeting time or recipient
// while still passing every similarity threshold. Preserve order and duplicates.
const LINK = /(?:https?:\/\/|www\.|\b(?:[\w-]+\.)+[a-z]{2,63}[/?#])[^\s<>"`]+/giu;
const EMAIL = /[\p{L}\p{N}._%+'-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const NUMBER = /[+\-\u2212]?\p{Nd}+(?:[.,:/-]\p{Nd}+)*(?:\s*[ap]\.?m\b)?|[\p{Sc}%\u2030]/giu;

function sameValues(source: readonly string[], candidate: readonly string[]): boolean {
  return source.length === candidate.length && source.every((value, i) => value === candidate[i]);
}

function links(text: string): string[] {
  return (text.match(LINK) ?? []).map((url) => url.replace(/[.,;:!?'"’”)\]}。！？]+$/u, ''));
}

function numbers(text: string): string[] {
  return (text.match(NUMBER) ?? []).map((value) =>
    value.replace(/\s*([ap])\.?m$/i, '$1m').toLowerCase(),
  );
}

function preservesLiterals(source: string, candidate: string): boolean {
  if (
    (source.includes('@') || candidate.includes('@')) &&
    !sameValues(source.match(EMAIL) ?? [], candidate.match(EMAIL) ?? [])
  )
    return false;
  return (
    sameValues(links(source), links(candidate)) && sameValues(numbers(source), numbers(candidate))
  );
}

/** Levenshtein distance only needs one row and the changed middle of each string. */
function characterSimilarity(source: string, candidate: string): number {
  let left = normalizedCharacters(source);
  let right = normalizedCharacters(candidate);
  if (left === right) return 1;
  if (!left || !right) return 0;
  if (right.length > left.length) [left, right] = [right, left];
  let start = 0;
  let end = right.length;
  const delta = left.length - right.length;
  while (start < end && left[start] === right[start]) start++;
  while (end > start && left[end + delta - 1] === right[end - 1]) end--;
  const width = end - start;
  if (!width) return 1 - delta / left.length;

  const row = new Uint32Array(width + 1);
  for (let j = 0; j <= width; j++) row[j] = j;
  for (let i = 1; i <= width + delta; i++) {
    let diagonal = row[0]!;
    row[0] = i;
    for (let j = 1; j <= width; j++) {
      const above = row[j]!;
      const cost = left[start + i - 1] === right[start + j - 1] ? 0 : 1;
      row[j] = Math.min(above + 1, row[j - 1]! + 1, diagonal + cost);
      diagonal = above;
    }
  }
  return 1 - row[width]! / left.length;
}

function normalizedWord(token: WordToken): string {
  return token.text.toLowerCase().replaceAll('\u2018', "'").replaceAll('\u2019', "'");
}

function questionStarter(words: readonly string[]): string | undefined {
  const raw = words[0];
  const first =
    raw && Object.hasOwn(AUXILIARY_CONTRACTIONS, raw) ? AUXILIARY_CONTRACTIONS[raw] : raw;
  return first && (WH_QUESTION_WORDS.has(first) || QUESTION_AUXILIARIES.has(first))
    ? first
    : undefined;
}

function negations(words: readonly string[]): string[] {
  const markers: string[] = [];
  for (const word of words) {
    // Allow both expansion and apostrophe repairs: "don't", "dont", "do not".
    if (NOT_FORMS.has(compactWord(word))) markers.push('not');
    else if (NEGATIVE_WORDS.has(word)) markers.push(word);
  }
  return markers;
}

function hasQuestionMarker(text: string, locale: string): boolean {
  const trimmed = text.trim();
  if (/[?？][\s"'’”)\]}]*$/u.test(trimmed) || trimmed.startsWith('¿')) return true;
  if (!locale.toLocaleLowerCase().startsWith('ja')) return false;
  return /(?:か|の)(?:[。．…!！])?[\s"'’”)\]}]*$/u.test(trimmed);
}

function compatibleAuxiliary(source: string, candidate: string | undefined): boolean {
  if (!candidate) return false;
  const group = AUXILIARY_GROUPS.find((auxiliaries) => auxiliaries.has(source));
  return group?.has(candidate) ?? false;
}

function isAuxiliaryLedDeclarativeRepair(
  sourceWords: readonly string[],
  candidateWords: readonly string[],
): boolean {
  const sourceFirst = sourceWords[0];
  if (!sourceFirst || !QUESTION_AUXILIARIES.has(sourceFirst)) return false;

  if (ARTICLES.has(candidateWords[0] ?? '') && candidateWords[1] === sourceFirst) {
    return true;
  }
  const sourceSecond = sourceWords[1];
  return sourceSecond !== undefined && candidateWords[0] === `${sourceFirst}${sourceSecond}`;
}

function preservesQuestionIntent(
  source: string,
  candidate: string,
  locale: string,
  sourceWords: readonly string[],
  candidateWords: readonly string[],
): boolean {
  const sourceHasQuestionMarker = hasQuestionMarker(source, locale);
  if (!sourceHasQuestionMarker && /[.。][\s"'’”)\]}]*$/u.test(source.trim())) {
    return true;
  }
  const sourceStarter = questionStarter(sourceWords);
  if (!sourceHasQuestionMarker && !sourceStarter) return true;
  if (!sourceHasQuestionMarker && isAuxiliaryLedDeclarativeRepair(sourceWords, candidateWords)) {
    return true;
  }

  const candidateHasQuestionMarker = hasQuestionMarker(candidate, locale);
  const candidateStarter = questionStarter(candidateWords);
  if (sourceHasQuestionMarker && !candidateHasQuestionMarker) return false;
  if (!candidateHasQuestionMarker && /[.!。！][\s"'’”)\]}]*$/u.test(candidate.trim())) {
    return false;
  }
  // A model can keep the same number of negatives but move one from the
  // question to a later clause, changing which part is being negated.
  if (
    sourceStarter &&
    !sameValues(negations(sourceWords.slice(0, 4)), negations(candidateWords.slice(0, 4)))
  ) {
    return false;
  }
  if (sourceStarter && WH_QUESTION_WORDS.has(sourceStarter)) {
    return candidateStarter === sourceStarter;
  }
  if (sourceStarter) return compatibleAuxiliary(sourceStarter, candidateStarter);
  return candidateHasQuestionMarker;
}

function compactWord(word: string): string {
  return word.replaceAll("'", '');
}

function isFirstPerson(word: string): boolean {
  return FIRST_PERSON_WORDS.has(word) || word.startsWith("i'") || word.startsWith("we'");
}

function introducesFirstPerson(source: readonly string[], candidate: readonly string[]): boolean {
  if (source.some(isFirstPerson) || !candidate.some(isFirstPerson)) return false;
  const existing = new Set(source.map(compactWord));
  return candidate.some((word) => isFirstPerson(word) && !existing.has(compactWord(word)));
}

/** Both lists are in source order, so each word need only be visited once. */
function changedWordCount(
  words: readonly WordToken[],
  edits: readonly Edit[],
  locale: string,
): number {
  let changed = 0;
  let index = 0;
  for (const edit of edits) {
    if (edit.kind === 'insert') {
      changed += countWords(edit.suggestion, locale);
      continue;
    }
    while (index < words.length && words[index]!.end <= edit.start) index++;
    while (index < words.length && words[index]!.start < edit.end) {
      changed++;
      index++;
    }
  }
  return changed;
}

/** Return sentence-relative edits so repeated sentences can reuse the entire analysis. */
export function sentenceEdits(
  source: string,
  corrected: string,
  options: AssembleOptions = {},
): Edit[] {
  const {
    maxWordRatio,
    maxLengthRatio,
    minLengthRatio,
    minCharacterSimilarity,
    minSentenceLength,
    locale,
  } = {
    ...DEFAULTS,
    ...options,
  };
  const candidate = corrected.trim();
  if (source.length < minSentenceLength || !candidate || candidate === source.trim()) return [];
  const lengthRatio = candidate.length / source.length;
  if (lengthRatio > maxLengthRatio || lengthRatio < minLengthRatio) return [];
  if (!preservesLiterals(source, candidate)) return [];
  if (characterSimilarity(source, candidate) < minCharacterSimilarity) return [];

  const { edits, sourceWords, targetWords } = alignWords(source, candidate, locale);
  if (!edits.length) return [];
  if (
    sourceWords.length >= 3 &&
    changedWordCount(sourceWords, edits, locale) / sourceWords.length >= maxWordRatio
  ) {
    return [];
  }
  const from = sourceWords.map(normalizedWord);
  const to = targetWords.map(normalizedWord);
  if (!sameValues(negations(from), negations(to))) return [];
  if (!preservesQuestionIntent(source, candidate, locale, from, to)) return [];
  if (introducesFirstPerson(from, to)) return [];
  return edits;
}

export function offsetEdits(edits: readonly Edit[], offset: number): Correction[] {
  return edits.map((edit) => ({ ...edit, start: offset + edit.start, end: offset + edit.end }));
}

/** Map per-sentence model output to offsets in the exact field snapshot. */
export function assembleCorrections(
  text: string,
  sentences: readonly Sentence[],
  correctedSentences: readonly string[],
  options: AssembleOptions = {},
): Correction[] {
  const corrections: Correction[] = [];
  for (const [i, sentence] of sentences.entries()) {
    const corrected = correctedSentences[i];
    if (corrected === undefined || text.slice(sentence.start, sentence.end) !== sentence.text)
      continue;
    const edits = sentenceEdits(sentence.text, corrected, options);
    corrections.push(...offsetEdits(edits, sentence.start));
  }
  return corrections;
}

/** Build the result in one pass rather than copying the document for each edit. */
export function applyCorrections(text: string, corrections: readonly Correction[]): string {
  if (!corrections.length) return text;
  const sorted = [...corrections].sort((a, b) => a.start - b.start || a.end - b.end);
  const parts: string[] = [];
  let cursor = 0;
  for (const correction of sorted) {
    if (correction.start < cursor) continue;
    parts.push(text.slice(cursor, correction.start), correction.suggestion);
    cursor = correction.end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

/** Applies a single correction to text. */
export function applyCorrection(text: string, correction: Correction): string {
  return text.slice(0, correction.start) + correction.suggestion + text.slice(correction.end);
}
