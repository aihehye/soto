// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { COMMON_ENGLISH_WORDS } from './typoFixer.ts';
import type { FocusedTextResult } from '../platform/types';

export interface CorrectionCandidate {
  phrase: string;
  replacement: string;
}

export interface CorrectionWatchEvent extends CorrectionCandidate {
  appName: string;
}

export interface CorrectionWatchTextEvent {
  historyId?: string;
  correctedText: string;
  appName: string;
}

export interface CorrectionWatchOptions {
  pastedText: string;
  historyId?: string;
  targetAppName?: string;
  targetWindowTitle?: string;
  readFocusedText?: () => Promise<FocusedTextResult>;
  pollDelaysMs?: number[];
  onCorrectedText?: (event: CorrectionWatchTextEvent) => void;
}

export interface BeforeAfterBounds {
  beforeText: string;
  afterText: string;
}

export interface EditObservationExtraction {
  correctedText: string | null;
  candidates: CorrectionCandidate[];
}

type FocusedTextReader = () => Promise<FocusedTextResult>;

let registeredReader: FocusedTextReader | null = null;
let activeWatchCancel: (() => void) | null = null;

const DEFAULT_POLL_DELAYS_MS = [1800, 3500, 5500, 8000, 11000];
const MAX_CHANGED_WORDS = 3;
const MAX_CANDIDATES_PER_EDIT = 4;

const UI_PLACEHOLDER_PATTERNS = new Set([
  'message input',
  'type a message',
  'ask anything',
  'write a message',
  'send a message',
  'enter a message',
  'add a comment',
  'write a comment',
  'type something',
  'search',
  'search messages',
  'reply',
  'write a reply',
  'message',
  'chat input',
  'prompt input',
]);

/** Common English stopwords that should never become dictionary words on their own. */
const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'while', 'where',
  'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must',
  'i', 'me', 'my', 'mine', 'we', 'us', 'our', 'ours', 'you', 'your', 'yours',
  'he', 'him', 'his', 'she', 'her', 'hers', 'it', 'its', 'they', 'them', 'their', 'theirs',
  'this', 'that', 'these', 'those', 'who', 'whom', 'whose', 'which', 'what',
  'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'as', 'into', 'onto', 'upon',
  'about', 'above', 'after', 'before', 'between', 'down', 'during', 'off', 'out', 'over', 'under', 'up',
  'not', 'no', 'nor', 'so', 'too', 'very', 'just', 'only', 'also', 'even', 'still', 'yet',
  'here', 'there', 'now', 'today', 'then', 'well', 'really', 'quite', 'some', 'any', 'all', 'each', 'every',
  'more', 'most', 'much', 'many', 'few', 'little', 'other', 'another', 'such', 'same', 'own',
  'yes', 'yeah', 'ok', 'okay', 'hey', 'hi', 'hello', 'thanks', 'please',
]);

const correctionSightings = new Map<string, number>();

export function isUiPlaceholderNoise(text: string): boolean {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.…!?:]+$/g, '')
    .replace(/\s+/g, ' ');
  return UI_PLACEHOLDER_PATTERNS.has(normalized);
}

export function isSingleCharPrefixAccident(phrase: string, replacement: string): boolean {
  const p = phrase.trim();
  const r = replacement.trim();
  if (!p || !r) return false;
  // e.g. "For" -> "tFor", "The" -> "xThe" (lowercase char accidentally typed before capitalized word)
  if (r.length === p.length + 1 && r.slice(1) === p && /^[a-z][A-Z]/.test(r)) {
    return true;
  }
  return false;
}

/**
 * Rejects paste/DOM boundary glue artifacts like "you" -> "anything.you",
 * "carbon" -> "carbon.have", "Hey" -> "pressHey", "Compared" -> "evenCompared",
 * or accidental word doubling like "okay" -> "okayokay".
 */
export function isGluedBoundaryArtifact(phrase: string, replacement: string): boolean {
  const p = phrase.trim();
  const r = replacement.trim();
  if (!p || !r || r.includes(' ')) return false;
  const pLower = p.toLowerCase();
  const rLower = r.toLowerCase();

  // Exact word doubling ("okay" -> "okayokay")
  if (pLower.length >= 2 && rLower === pLower + pLower) {
    return true;
  }

  // Dot-glued neighbor ("anything.you", "image.So", "carbon.have")
  if (r.includes('.')) {
    const dotParts = r.split('.').filter(Boolean);
    if (dotParts.length === 2) {
      const [left, right] = dotParts;
      if (left.toLowerCase() === pLower || right.toLowerCase() === pLower) {
        return true;
      }
    }
  }

  // Lowercase neighbor glued onto capitalized original word ("pressHey", "evenCompared")
  if (r.length > p.length && r.endsWith(p) && /^[a-z]{1,16}[A-Z]/.test(r)) {
    return true;
  }

  // Capitalized neighbor glued directly onto a capitalized stopword/greeting ("YouTubeHey", "HomeSo")
  if (
    r.length > p.length &&
    r.endsWith(p) &&
    /^[A-Z]/.test(p) &&
    STOPWORDS.has(pLower) &&
    /^[A-Za-z]{2,20}$/.test(r.slice(0, r.length - p.length))
  ) {
    return true;
  }

  return false;
}

/**
 * Returns true if a stored dictionary replacement is clearly an auto-learned
 * UI/paste corruption artifact (glued boundary, UI placeholder, single-char
 * prefix typo, or URL) that should be pruned.
 */
export function isPoisonedDictionaryEntry(phrase: string, replacement: string | null): boolean {
  if (!replacement) return false;
  const p = phrase.trim();
  const r = replacement.trim();
  if (!p || !r) return false;
  return (
    isUiPlaceholderNoise(p) ||
    isUiPlaceholderNoise(r) ||
    isSingleCharPrefixAccident(p, r) ||
    isGluedBoundaryArtifact(p, r) ||
    /^https?:\/\//i.test(r)
  );
}

function isContraction(word: string): boolean {
  // Allow Irish/Italian/French proper nouns like O'Brien, D'Angelo
  if (/^[A-Za-z]?['\u2018\u2019][A-Z]/.test(word)) return false;
  return /['\u2018\u2019](?:s|t|ll|ve|re|d|m)$/i.test(word);
}

function isUrlPathOrNumber(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (/^https?:\/\//i.test(t) || /^www\./i.test(t)) return true;
  if (/[\\/@]/.test(t)) return true;
  if (/^[\d.,:%$+-]+$/.test(t)) return true;
  return false;
}

function hasIntentionalCasing(text: string): boolean {
  return text
    .split(/\s+/u)
    .filter(Boolean)
    .some((w) => w !== w.toLowerCase());
}

function hasInternalOrAllCaps(text: string): boolean {
  return text
    .split(/\s+/u)
    .filter(Boolean)
    .some((w) => {
      if (w.length >= 2 && w === w.toUpperCase() && /[A-Z]/.test(w)) return true;
      // CamelCase / PascalCase with internal uppercase (e.g. SQLite, OpenAI, T3Code, NectarLink)
      if (/[a-z0-9][A-Z]/.test(w)) return true;
      return false;
    });
}

function isAllStopwords(text: string): boolean {
  const words = text
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter(Boolean);
  return words.length > 0 && words.every((w) => STOPWORDS.has(w));
}

function isCommonSingleWord(word: string): boolean {
  const lower = word.trim().toLowerCase();
  if (!lower) return false;
  if (STOPWORDS.has(lower) || COMMON_ENGLISH_WORDS.has(lower)) return true;
  return false;
}

function normalizePhoneticCode(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '')
    .replace(/ph/g, 'f')
    .replace(/gh/g, '')
    .replace(/wh/g, 'w')
    .replace(/th/g, 't')
    .replace(/ck/g, 'k')
    .replace(/sh/g, 's')
    .replace(/ch/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c/g, 'k')
    .replace(/q/g, 'k')
    .replace(/z/g, 's')
    .replace(/d/g, 't')
    .replace(/v/g, 'f')
    .replace(/p/g, 'b')
    .replace(/[aeiouy]/g, '')
    .replace(/([a-z0-9])\1+/g, '$1');
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

/**
 * Computes phonetic similarity in [0, 1] combining consonant-skeleton similarity
 * and character bigram similarity.
 */
export function computePhoneticSimilarity(a: string, b: string): number {
  const s1 = a.trim().toLowerCase();
  const s2 = b.trim().toLowerCase();
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;

  const sk1 = normalizePhoneticCode(s1);
  const sk2 = normalizePhoneticCode(s2);
  let skelSim = 0;
  if (sk1.length > 0 && sk2.length > 0) {
    const maxSk = Math.max(sk1.length, sk2.length);
    skelSim = 1 - levenshteinDistance(sk1, sk2) / maxSk;
  }

  const rawMax = Math.max(s1.length, s2.length);
  const rawSim = 1 - levenshteinDistance(s1, s2) / rawMax;
  const bgSim = bigramSimilarity(s1, s2);

  return Math.max(skelSim, 0.55 * skelSim + 0.45 * Math.max(rawSim, bgSim));
}

export function recordCorrectionSighting(phrase: string, replacement: string): number {
  const key = `${phrase.trim().toLowerCase()}=>${replacement.trim().toLowerCase()}`;
  const next = (correctionSightings.get(key) ?? 0) + 1;
  correctionSightings.set(key, next);
  return next;
}

export function resetCorrectionSightings(): void {
  correctionSightings.clear();
}

export function shouldAutoPromoteCorrection(
  phrase: string,
  replacement: string,
  seenCount = 1
): boolean {
  if (seenCount >= 2) return true;
  const p = phrase.trim();
  const r = replacement.trim();
  if (!p || !r) return false;
  // Casing upgrades (e.g. "soto" -> "Soto", "sqlite" -> "SQLite") auto-promote directly
  if (p.toLowerCase() === r.toLowerCase()) {
    return hasIntentionalCasing(r) && p !== r;
  }
  const sim = computePhoneticSimilarity(p, r);
  if (sim >= 0.65) return true;
  // Proper nouns / CamelCase / technical multi-word terms with decent phonetic overlap (e.g. "vespa flow" -> "Wispr Flow")
  if (sim >= 0.58 && (hasIntentionalCasing(r) || !isCommonSingleWord(r))) {
    return true;
  }
  return false;
}

/**
 * Registers the platform-specific focused-text reader (e.g. WindowsBridge).
 */
export function setFocusedTextReader(reader: FocusedTextReader | null): void {
  registeredReader = reader;
}

interface WordToken {
  word: string;
  lower: string;
  rawStart: number;
  rawEnd: number;
}

const EDGE_PUNCTUATION_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const HAS_ALNUM_RE = /[\p{L}\p{N}]/u;

function tokenizeWords(text: string): WordToken[] {
  const tokens: WordToken[] = [];
  const re = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const part = match[0];
    const stripped = part.replace(EDGE_PUNCTUATION_RE, '');
    if (!stripped || !HAS_ALNUM_RE.test(stripped)) continue;
    tokens.push({
      word: stripped,
      lower: stripped.toLowerCase(),
      rawStart: match.index,
      rawEnd: match.index + part.length,
    });
  }
  return tokens;
}

function bigramSimilarity(a: string, b: string): number {
  const s1 = a.toLowerCase();
  const s2 = b.toLowerCase();
  if (s1 === s2) return 1;
  if (s1.length < 2 || s2.length < 2) return s1 === s2 ? 1 : 0;
  const bigrams1 = new Map<string, number>();
  for (let i = 0; i < s1.length - 1; i++) {
    const bg = s1.slice(i, i + 2);
    bigrams1.set(bg, (bigrams1.get(bg) ?? 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < s2.length - 1; i++) {
    const bg = s2.slice(i, i + 2);
    const count = bigrams1.get(bg) ?? 0;
    if (count > 0) {
      intersection++;
      bigrams1.set(bg, count - 1);
    }
  }
  return (2 * intersection) / (s1.length - 1 + (s2.length - 1));
}

function normalizeBoxText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\u00A0/g, ' ');
}

/**
 * Mirrors Wispr Flow's `getBeforeAndAfterText`: locates `pastedText` inside
 * the initial post-paste textbox snapshot and returns the exact surrounding
 * `beforeText` and `afterText` boundaries.
 */
export function getBeforeAndAfterText(
  pastedText: string,
  initialTextboxContents: string
): BeforeAfterBounds | null {
  if (!pastedText || !initialTextboxContents) return null;
  const normPaste = normalizeBoxText(pastedText).trim();
  const normBox = normalizeBoxText(initialTextboxContents);
  if (!normPaste || !normBox) return null;

  // Prefer the last occurrence because dictation typically appends near the caret/end
  const idx = normBox.lastIndexOf(normPaste);
  if (idx !== -1) {
    return {
      beforeText: normBox.slice(0, idx).trimEnd(),
      afterText: normBox.slice(idx + normPaste.length).trimStart(),
    };
  }

  // Whitespace-flexible fallback (e.g. app collapsed double spaces or newlines)
  const escapedParts = normPaste
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (escapedParts.length === 0 || escapedParts.length > 120) return null;

  const flexRe = new RegExp(escapedParts.join('\\s+'), 'g');
  let lastMatch: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = flexRe.exec(normBox)) !== null) {
    lastMatch = m;
  }
  if (!lastMatch) return null;

  return {
    beforeText: normBox.slice(0, lastMatch.index).trimEnd(),
    afterText: normBox.slice(lastMatch.index + lastMatch[0].length).trimStart(),
  };
}

/**
 * Slices the edited dictation span out of `finalTextboxContents` using the
 * previously captured `beforeText` and `afterText` boundaries.
 */
export function sliceEditedSpanByBounds(
  finalTextboxContents: string,
  bounds: BeforeAfterBounds
): string | null {
  const normFinal = normalizeBoxText(finalTextboxContents);
  if (!normFinal.trim()) return null;

  let start = 0;
  if (bounds.beforeText.length > 0) {
    if (normFinal.startsWith(bounds.beforeText)) {
      start = bounds.beforeText.length;
    } else {
      // Anchor on the tail of beforeText (up to 80 chars) in case earlier text shifted
      const anchorLen = Math.min(80, bounds.beforeText.length);
      const anchor = bounds.beforeText.slice(bounds.beforeText.length - anchorLen);
      const idx = normFinal.indexOf(anchor);
      if (idx === -1) return null;
      start = idx + anchor.length;
    }
  }

  let end = normFinal.length;
  if (bounds.afterText.length > 0) {
    if (normFinal.endsWith(bounds.afterText) && normFinal.length - bounds.afterText.length >= start) {
      end = normFinal.length - bounds.afterText.length;
    } else {
      const anchorLen = Math.min(80, bounds.afterText.length);
      const anchor = bounds.afterText.slice(0, anchorLen);
      const idx = normFinal.indexOf(anchor, start);
      if (idx === -1) return null;
      end = idx;
    }
  }

  if (end <= start) return null;
  const slice = normFinal.slice(start, end).trim();
  return slice || null;
}

type AlignLabel = 'M' | 'C' | 'S' | 'I' | 'D';

interface AlignStep {
  label: AlignLabel;
  origIndex: number; // -1 for Insert
  editIndex: number; // -1 for Delete
  origWord: string;
  editWord: string;
}

/**
 * Grapheme/character-weighted word alignment modeled on Wispr Flow's `parseAlignmentSteps`.
 * Aligns misspelled/split/merged words cleanly instead of drifting on unweighted LCS.
 */
function alignWordTokens(orig: WordToken[], edited: WordToken[]): AlignStep[] {
  const m = orig.length;
  const n = edited.length;
  if (m === 0 || n === 0 || m * n > 250_000) return [];

  const stride = n + 1;
  const dp = new Float64Array((m + 1) * stride);
  for (let i = 0; i <= m; i++) dp[i * stride] = i;
  for (let j = 0; j <= n; j++) dp[j] = j;

  for (let i = 1; i <= m; i++) {
    const oTok = orig[i - 1];
    const row = i * stride;
    const prevRow = (i - 1) * stride;
    for (let j = 1; j <= n; j++) {
      const eTok = edited[j - 1];
      let subCost: number;
      if (oTok.word === eTok.word) {
        subCost = 0;
      } else if (oTok.lower === eTok.lower) {
        subCost = 0.05; // Casing-only fix strongly prefers alignment over ins+del
      } else {
        const maxLen = Math.max(oTok.lower.length, eTok.lower.length, 1);
        const dist = levenshteinDistance(oTok.lower, eTok.lower);
        // Normalized substitution cost in (0, 2.2] so similar words align as S while unrelated words can I/D
        subCost = (2.2 * dist) / maxLen;
      }
      const del = dp[prevRow + j] + 1;
      const ins = dp[row + j - 1] + 1;
      const sub = dp[prevRow + j - 1] + subCost;
      dp[row + j] = Math.min(del, ins, sub);
    }
  }

  const steps: AlignStep[] = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    const cur = dp[i * stride + j];
    if (i > 0 && j > 0) {
      const oTok = orig[i - 1];
      const eTok = edited[j - 1];
      let subCost: number;
      if (oTok.word === eTok.word) subCost = 0;
      else if (oTok.lower === eTok.lower) subCost = 0.05;
      else {
        const maxLen = Math.max(oTok.lower.length, eTok.lower.length, 1);
        subCost = (2.2 * levenshteinDistance(oTok.lower, eTok.lower)) / maxLen;
      }
      if (Math.abs(dp[(i - 1) * stride + (j - 1)] + subCost - cur) < 1e-6) {
        const label: AlignLabel =
          oTok.word === eTok.word ? 'M' : oTok.lower === eTok.lower ? 'C' : 'S';
        steps.push({
          label,
          origIndex: i - 1,
          editIndex: j - 1,
          origWord: oTok.word,
          editWord: eTok.word,
        });
        i--;
        j--;
        continue;
      }
    }
    if (i > 0 && Math.abs(dp[(i - 1) * stride + j] + 1 - cur) < 1e-6) {
      steps.push({
        label: 'D',
        origIndex: i - 1,
        editIndex: -1,
        origWord: orig[i - 1].word,
        editWord: '',
      });
      i--;
    } else {
      steps.push({
        label: 'I',
        origIndex: -1,
        editIndex: j - 1,
        origWord: '',
        editWord: edited[j - 1].word,
      });
      j--;
    }
  }

  steps.reverse();
  return steps;
}

function lcsMatches(
  a: WordToken[],
  b: WordToken[],
  caseInsensitive: boolean
): Array<[number, number]> {
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0 || m * n > 2_000_000) return [];

  const dp = new Uint16Array((m + 1) * (n + 1));
  const stride = n + 1;

  for (let i = m - 1; i >= 0; i--) {
    const ai = caseInsensitive ? a[i].lower : a[i].word;
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      const bj = caseInsensitive ? b[j].lower : b[j].word;
      if (ai === bj) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    const ai = caseInsensitive ? a[i].lower : a[i].word;
    const bj = caseInsensitive ? b[j].lower : b[j].word;
    if (ai === bj) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

function locateRegion(pTokens: WordToken[], eTokens: WordToken[]): WordToken[] | null {
  const m = pTokens.length;
  const n = eTokens.length;
  if (m === 0 || n === 0) return null;

  // Short paste into short field: compare directly if lengths are compatible
  if (m <= 3 && n <= m + 2) {
    const pairs = lcsMatches(pTokens, eTokens, true);
    if (pairs.length >= 1) return eTokens;
    const pJoined = pTokens.map((t) => t.lower).join('');
    const eJoined = eTokens.map((t) => t.lower).join('');
    if (bigramSimilarity(pJoined, eJoined) >= 0.45) {
      return eTokens;
    }
    return null;
  }

  const candidateStarts = new Set<number>();
  if (n <= m + 4) {
    candidateStarts.add(0);
  }

  const indexByWord = new Map<string, number[]>();
  for (let j = 0; j < n; j++) {
    const key = eTokens[j].lower;
    let list = indexByWord.get(key);
    if (!list) {
      list = [];
      indexByWord.set(key, list);
    }
    if (list.length < 32) list.push(j);
  }

  const offsets = new Set<number>([0, Math.max(0, m - 1), Math.max(0, m - 2), Math.floor(m / 2)]);
  for (const pIdx of offsets) {
    const hits = indexByWord.get(pTokens[pIdx].lower);
    if (!hits) continue;
    for (const eIdx of hits) {
      candidateStarts.add(Math.max(0, eIdx - pIdx));
      if (pIdx > 0) {
        candidateStarts.add(Math.max(0, eIdx - pIdx - 1));
      }
    }
  }

  let bestScore = -1;
  let bestWindow: WordToken[] | null = null;
  let bestPairs: Array<[number, number]> = [];

  for (const start of candidateStarts) {
    const end = Math.min(n, start + m + 4);
    if (end <= start) continue;
    const window = eTokens.slice(start, end);
    const pairs = lcsMatches(pTokens, window, true);
    if (pairs.length > bestScore) {
      bestScore = pairs.length;
      bestWindow = window;
      bestPairs = pairs;
    }
  }

  if (!bestWindow || bestPairs.length === 0) return null;

  const minRequired = m <= 3 ? 1 : Math.max(2, Math.ceil(m * 0.45));
  if (bestScore < minRequired) return null;

  const [firstP, firstE] = bestPairs[0];
  const [lastP, lastE] = bestPairs[bestPairs.length - 1];

  const trimStart = firstP === 0 ? firstE : Math.max(0, firstE - firstP);
  const remainingTail = m - 1 - lastP;
  const trimEnd =
    remainingTail === 0 ? lastE + 1 : Math.min(bestWindow.length, lastE + 1 + remainingTail);

  if (trimEnd <= trimStart) return null;
  return bestWindow.slice(trimStart, trimEnd);
}

function isValidCandidate(
  phrase: string,
  replacement: string,
  atSentenceStart: boolean
): boolean {
  const p = phrase.trim();
  const r = replacement.trim();
  if (!p || !r || p === r) return false;
  if (isUiPlaceholderNoise(p) || isUiPlaceholderNoise(r)) return false;
  if (isSingleCharPrefixAccident(p, r)) return false;
  if (isGluedBoundaryArtifact(p, r)) return false;
  if (isUrlPathOrNumber(p) || isUrlPathOrNumber(r)) return false;

  const rWords = r.split(/\s+/u).filter(Boolean);
  const pWords = p.split(/\s+/u).filter(Boolean);

  // Reject contractions (e.g. "don't", "it's") just like Wispr Flow
  if (rWords.some(isContraction)) return false;

  // Never learn pure English stopwords (e.g. "is" -> "was", "the" -> "a", "in" -> "on")
  if (isAllStopwords(r)) return false;

  // Reject pure single-word downgrade to lowercase (e.g. "Soto" -> "soto" or "Hello" -> "hello")
  if (p.toLowerCase() === r.toLowerCase()) {
    if (!hasIntentionalCasing(r)) return false;
    // Reject trivial sentence-start capitalization of a common English word (e.g. "please" -> "Please")
    if (
      atSentenceStart &&
      rWords.length === 1 &&
      isCommonSingleWord(rWords[0]) &&
      !hasInternalOrAllCaps(rWords[0])
    ) {
      return false;
    }
    // Reject mid-sentence Title-case on a pure stopword (e.g. "the" -> "The")
    if (rWords.length === 1 && STOPWORDS.has(rWords[0].toLowerCase()) && !hasInternalOrAllCaps(rWords[0])) {
      return false;
    }
    return true;
  }

  // Reject phrasing rewrites between two common everyday lowercase words (e.g. "big" -> "large", "start" -> "begin")
  if (
    pWords.length === 1 &&
    rWords.length === 1 &&
    isCommonSingleWord(pWords[0]) &&
    isCommonSingleWord(rWords[0]) &&
    !hasIntentionalCasing(rWords[0]) &&
    computePhoneticSimilarity(p, r) < 0.65
  ) {
    return false;
  }

  // Reject overly long fragments (>48 chars)
  if (p.length > 48 || r.length > 48) return false;

  return true;
}

/**
 * Extracts high-signal 1-to-3 word correction candidates by aligning `pastedText`
 * against `editedText` with grapheme-weighted alignment and quality filters.
 */
export function extractCorrectionCandidates(
  pastedText: string,
  editedText: string
): CorrectionCandidate[] {
  if (!pastedText || !editedText || pastedText === editedText) return [];
  if (isUiPlaceholderNoise(editedText)) return [];

  const pTokens = tokenizeWords(pastedText);
  const eTokens = tokenizeWords(editedText);
  if (pTokens.length === 0 || eTokens.length === 0) return [];

  const region = locateRegion(pTokens, eTokens);
  if (!region || region.length === 0) {
    if (
      pTokens.length >= 1 &&
      pTokens.length <= MAX_CHANGED_WORDS &&
      eTokens.length >= 1 &&
      eTokens.length <= MAX_CHANGED_WORDS
    ) {
      const phrase = pTokens.map((t) => t.word).join(' ');
      const replacement = eTokens.map((t) => t.word).join(' ');
      if (isValidCandidate(phrase, replacement, true)) {
        return [{ phrase, replacement }];
      }
    }
    return [];
  }

  const steps = alignWordTokens(pTokens, region);
  if (steps.length === 0) return [];

  // Guard against user completely rewriting a dictation (not fixing misheard words)
  if (pTokens.length >= 4) {
    let substantiveChanges = 0;
    for (const s of steps) {
      if (s.label === 'S' || s.label === 'D') {
        substantiveChanges++;
      }
    }
    if (substantiveChanges / pTokens.length > 0.45) {
      return [];
    }
  }

  const rawCandidates: CorrectionCandidate[] = [];
  const seenKeys = new Set<string>();
  let run: AlignStep[] = [];

  const flushRun = () => {
    if (run.length === 0) return;
    const origWords = run.filter((s) => s.origWord).map((s) => s.origWord);
    const editWords = run.filter((s) => s.editWord).map((s) => s.editWord);
    const firstOrigIdx = run.find((s) => s.origIndex >= 0)?.origIndex ?? -1;
    const atSentenceStart = firstOrigIdx === 0;
    run = [];

    if (
      origWords.length < 1 ||
      origWords.length > MAX_CHANGED_WORDS ||
      editWords.length < 1 ||
      editWords.length > MAX_CHANGED_WORDS
    ) {
      return;
    }

    const phrase = origWords.join(' ');
    const replacement = editWords.join(' ');
    if (!isValidCandidate(phrase, replacement, atSentenceStart)) return;

    const dedupKey = `${phrase.toLowerCase()}=>${replacement.toLowerCase()}`;
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);
    rawCandidates.push({ phrase, replacement });
  };

  for (const step of steps) {
    if (step.label === 'M') {
      flushRun();
    } else {
      run.push(step);
    }
  }
  flushRun();

  // Prioritize capitalized / proper / technical terms and cap at MAX_CANDIDATES_PER_EDIT
  if (rawCandidates.length > MAX_CANDIDATES_PER_EDIT) {
    rawCandidates.sort(
      (a, b) => Number(hasIntentionalCasing(b.replacement)) - Number(hasIntentionalCasing(a.replacement))
    );
    return rawCandidates.slice(0, MAX_CANDIDATES_PER_EDIT);
  }

  return rawCandidates;
}

/**
 * Extracts the corrected span corresponding to `pastedText` inside `editedText`
 * with original punctuation and casing preserved.
 */
export function extractCorrectedFullText(pastedText: string, editedText: string): string | null {
  if (!pastedText || !editedText || pastedText === editedText) return null;
  if (isUiPlaceholderNoise(editedText)) return null;
  const pTokens = tokenizeWords(pastedText);
  const eTokens = tokenizeWords(editedText);
  if (pTokens.length === 0 || eTokens.length === 0) return null;

  const region = locateRegion(pTokens, eTokens);
  if (!region || region.length === 0) {
    if (pTokens.length <= MAX_CHANGED_WORDS && eTokens.length <= MAX_CHANGED_WORDS) {
      return editedText.trim() || null;
    }
    return null;
  }

  const start = region[0].rawStart;
  const end = region[region.length - 1].rawEnd;
  const slice = editedText.slice(start, end).trim();
  return slice || null;
}

/**
 * Full Wispr-Flow-style extraction from a before/after edit observation:
 * uses exact `beforeText`/`afterText` bounds computed from `initialText` to isolate
 * the dictated span inside `finalText`, then runs weighted word alignment + filters.
 */
export function extractCorrectionsFromObservation(opts: {
  pastedText: string;
  initialText?: string;
  finalText: string;
}): EditObservationExtraction {
  const { pastedText, initialText, finalText } = opts;
  if (!pastedText.trim() || !finalText.trim()) {
    return { correctedText: null, candidates: [] };
  }
  if (isUiPlaceholderNoise(finalText)) {
    return { correctedText: null, candidates: [] };
  }

  let boundedSpan: string | null = null;
  if (initialText && initialText.trim()) {
    const bounds = getBeforeAndAfterText(pastedText, initialText);
    if (bounds) {
      boundedSpan = sliceEditedSpanByBounds(finalText, bounds);
    }
  }

  const targetEdited = boundedSpan ?? finalText;
  if (normalizeBoxText(targetEdited).trim() === normalizeBoxText(pastedText).trim()) {
    return { correctedText: null, candidates: [] };
  }

  const candidates = extractCorrectionCandidates(pastedText, targetEdited);
  const correctedText =
    boundedSpan ?? extractCorrectedFullText(pastedText, finalText);

  return { correctedText, candidates };
}

/**
 * Polls the focused UI control after pasting to detect manual user corrections
 * and emit candidate dictionary entries (used as fallback when native event-driven
 * edit watching is unavailable, and in unit tests).
 * Cancels any prior active watch when called again.
 */
export function scheduleCorrectionWatch(
  opts: CorrectionWatchOptions,
  onCandidate: (c: CorrectionWatchEvent) => void
): () => void {
  if (activeWatchCancel) {
    activeWatchCancel();
    activeWatchCancel = null;
  }

  const reader = opts.readFocusedText ?? registeredReader;
  if (!opts.readFocusedText && process.platform !== 'win32') {
    return () => {};
  }
  if (!reader || !opts.pastedText.trim()) {
    return () => {};
  }

  const delays = opts.pollDelaysMs?.length ? opts.pollDelaysMs : DEFAULT_POLL_DELAYS_MS;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let initialText: string | null = null;
  let lastText: string | null = null;
  const startedAt = Date.now();

  const cancel = () => {
    cancelled = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (activeWatchCancel === cancel) {
      activeWatchCancel = null;
    }
  };

  activeWatchCancel = cancel;

  const targetApp = opts.targetAppName?.trim().toLowerCase() || '';

  const scheduleStep = (stepIndex: number) => {
    if (cancelled || stepIndex >= delays.length) {
      cancel();
      return;
    }

    const elapsed = Date.now() - startedAt;
    const waitMs = Math.max(0, delays[stepIndex] - elapsed);

    timer = setTimeout(async () => {
      timer = null;
      if (cancelled) return;

      let res: FocusedTextResult;
      try {
        res = await reader();
      } catch {
        scheduleStep(stepIndex + 1);
        return;
      }

      if (cancelled) return;

      if (res.reason === 'password') {
        cancel();
        return;
      }

      const currentApp = res.processName?.trim().toLowerCase() || '';
      if (targetApp && currentApp && currentApp !== targetApp) {
        cancel();
        return;
      }

      if (res.ok && typeof res.text === 'string') {
        if (initialText === null && getBeforeAndAfterText(opts.pastedText, res.text)) {
          initialText = res.text;
        }
        if (lastText === null || res.text !== lastText) {
          lastText = res.text;
        } else {
          const { correctedText, candidates } = extractCorrectionsFromObservation({
            pastedText: opts.pastedText,
            initialText: initialText ?? undefined,
            finalText: res.text,
          });
          if (candidates.length > 0) {
            const appName = res.processName || opts.targetAppName || '';
            cancel();
            if (correctedText) {
              opts.onCorrectedText?.({
                historyId: opts.historyId,
                correctedText,
                appName,
              });
            }
            for (const c of candidates) {
              onCandidate({
                phrase: c.phrase,
                replacement: c.replacement,
                appName,
              });
            }
            return;
          }
        }
      }

      scheduleStep(stepIndex + 1);
    }, waitMs);

    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
  };

  scheduleStep(0);
  return cancel;
}
