import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { createDefaultSettings } from '../../shared/defaults.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { runTextPipeline } from './textPipeline.ts';
import type {
  AppSettings,
  DictionaryEntry,
  RegexRuleEntry,
  SnippetEntry,
} from '../../shared/types';
import type { LlmEvalDictationRecord } from './llmEvalLogger';

export type FeedbackSeverity = 'clean' | 'minor' | 'moderate' | 'broken';

export type FaultStage =
  | 'asr_error'
  | 'pipeline_rule_bug'
  | 'llm_regression'
  | 'llm_missed_cleanup'
  | 'post_format_issue'
  | 'unknown';

export type MatchMethod = 'explicit' | 'exact' | 'fuzzy' | 'latest' | 'unmatched';

export interface FeedbackFixInput {
  heard: string;
  intended: string;
  note?: string;
}

export interface FeedbackFix {
  heard: string;
  intended: string;
  stage: FaultStage;
  source: 'explicit' | 'auto';
  note?: string;
}

export interface StageMetrics {
  asrWer: number | null;
  llmInputWer: number | null;
  llmOutputWer: number | null;
  finalWer: number;
  finalCer: number;
  /** Negative means stage reduced WER; positive means it increased WER. */
  rulesWerDelta: number | null;
  llmWerDelta: number | null;
  totalWerDelta: number | null;
}

export interface AgentFeedbackRecord {
  version: 1;
  id: string;
  timestamp: string;
  agent: string;
  sessionId: string | null;
  project: string | null;
  historyId: string | null;
  matchConfidence: number;
  matchMethod: MatchMethod;
  appName: string | null;
  windowTitle: string | null;
  modelName: string | null;
  audioPath: string | null;
  pastedText: string;
  intendedText: string;
  asrRaw: string | null;
  llmInput: string | null;
  llmOutput: string | null;
  finalPasted: string | null;
  llmStatus: string | null;
  latencyMs: number | null;
  e2eLatencyMs: number | null;
  severity: FeedbackSeverity;
  rating: number | null;
  tags: string[];
  fixes: FeedbackFix[];
  metrics: StageMetrics;
  notes: string | null;
}

export interface DictationCandidate {
  historyId: string;
  timestamp: string;
  appName: string;
  windowTitle: string;
  modelName: string | null;
  audioPath: string | null;
  correctedText: string | null;
  asrRaw: string;
  llmInput: string | null;
  llmOutput: string | null;
  finalPasted: string;
  llmStatus: string | null;
  latencyMs: number | null;
  e2eLatencyMs: number | null;
}

export interface LogFeedbackInput {
  intendedText: string;
  pastedText?: string;
  historyId?: string;
  agent?: string;
  sessionId?: string;
  project?: string;
  severity?: FeedbackSeverity;
  rating?: number | null;
  tags?: string[];
  fixes?: FeedbackFixInput[];
  notes?: string;
  now?: Date;
}

export interface FeedbackMatchResult {
  candidate: DictationCandidate | null;
  confidence: number;
  method: MatchMethod;
}

export interface FeedbackFilterOptions {
  days?: number | null;
  agent?: string | null;
  severity?: FeedbackSeverity | null;
  tag?: string | null;
  project?: string | null;
}

export interface ConfusionPairStat {
  heard: string;
  intended: string;
  count: number;
  primaryStage: FaultStage;
  stages: Record<FaultStage, number>;
}

export interface SuspectedRuleBug {
  heard: string;
  intended: string;
  count: number;
  matchingRules: Array<{
    id: string;
    phrase: string;
    replacement: string | null;
    enabled: boolean;
  }>;
}

export interface MissingVocabSuggestion {
  term: string;
  count: number;
  heardVariants: string[];
}

export interface RegressionSample {
  id: string;
  timestamp: string;
  historyId: string | null;
  appName: string | null;
  asrWer: number;
  finalWer: number;
  werDelta: number;
  asrRaw: string | null;
  llmInput: string | null;
  llmOutput: string | null;
  finalPasted: string;
  intendedText: string;
  fixes: FeedbackFix[];
}

export interface FeedbackReport {
  generatedAt: string;
  totalFeedback: number;
  matchedDictations: number;
  matchRate: number;
  averageRating: number | null;
  severityCounts: Record<FeedbackSeverity, number>;
  agentCounts: Record<string, number>;
  tagCounts: Record<string, number>;
  stageWer: {
    sampleCount: number;
    avgAsrWer: number | null;
    avgLlmInputWer: number | null;
    avgLlmOutputWer: number | null;
    avgFinalWer: number;
    avgFinalCer: number;
    rulesImprovedCount: number;
    rulesRegressedCount: number;
    llmImprovedCount: number;
    llmRegressedCount: number;
    netImprovedCount: number;
    netRegressedCount: number;
  };
  faultStageCounts: Record<FaultStage, number>;
  topConfusions: ConfusionPairStat[];
  suspectedDictionaryBugs: SuspectedRuleBug[];
  missingVocabulary: MissingVocabSuggestion[];
  worstRegressions: RegressionSample[];
  recentFeedback: Array<{
    id: string;
    historyId: string | null;
    timestamp: string;
    agent: string;
    severity: FeedbackSeverity;
    finalWer: number;
    totalWerDelta: number | null;
    matchMethod: MatchMethod;
    asrRaw: string | null;
    llmInput: string | null;
    llmOutput: string | null;
    pastedText: string;
    intendedText: string;
    audioPath: string | null;
    fixes: FeedbackFix[];
    notes: string | null;
  }>;
}

export interface ReplayItemResult {
  feedbackId: string;
  historyId: string | null;
  asrRaw: string;
  intendedText: string;
  oldRulesText: string;
  newRulesText: string;
  oldRulesWer: number;
  newRulesWer: number;
  werDelta: number;
  matchedDictionaryIds: string[];
  appliedRegexRuleIds: string[];
}

export interface ReplaySummary {
  evaluatedCount: number;
  avgOldRulesWer: number;
  avgNewRulesWer: number;
  avgWerDelta: number;
  improvedCount: number;
  regressedCount: number;
  unchangedCount: number;
  changes: ReplayItemResult[];
}

export interface ApplyCorpusResult {
  considered: number;
  updated: number;
  skippedUnmatched: number;
  skippedAlreadyCorrected: number;
  skippedIdentical: number;
  dryRun: boolean;
  updatedIds: string[];
}

const FILLER_WORDS = new Set([
  'um', 'umm', 'uh', 'uhh', 'er', 'erm', 'ah', 'ahh', 'hmm',
  'like', 'basically', 'literally', 'actually', 'honestly',
  'sorta', 'kinda', 'okay', 'ok', 'well', 'so', 'yeah', 'right',
]);

const COMMON_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'while', 'where',
  'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must',
  'i', 'me', 'my', 'mine', 'we', 'us', 'our', 'ours', 'you', 'your', 'yours',
  'he', 'him', 'his', 'she', 'her', 'hers', 'it', 'its', 'they', 'them', 'their', 'theirs',
  'this', 'that', 'these', 'those', 'who', 'whom', 'whose', 'which', 'what',
  'in', 'on', 'at', 'to', 'for', 'of', 'with', 'by', 'from', 'as', 'into', 'onto', 'upon',
  'about', 'above', 'after', 'before', 'between', 'down', 'during', 'off', 'out', 'over', 'under', 'up',
  'not', 'no', 'nor', 'so', 'too', 'very', 'just', 'only', 'also', 'even', 'still', 'yet',
  'here', 'there', 'now', 'today', 'some', 'any', 'all', 'each', 'every',
  'more', 'most', 'much', 'many', 'few', 'little', 'other', 'another', 'such', 'same', 'own',
  'yes', 'yeah', 'hey', 'hi', 'hello', 'thanks', 'please', 'get', 'got', 'make', 'made',
  'want', 'need', 'think', 'know', 'see', 'look', 'use', 'using', 'used', 'work', 'working',
  'thing', 'things', 'something', 'anything', 'nothing', 'everything', 'kind', 'way', 'time',
]);

export const AGENT_FEEDBACK_FILENAME = 'agent-feedback.jsonl';
export const LLM_EVAL_FILENAME = 'llm-eval.jsonl';
export const DB_FILENAME = 'flow.sqlite';

export function resolveDefaultUserDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string {
  if (env.SOTO_USER_DATA_DIR?.trim()) {
    return path.resolve(env.SOTO_USER_DATA_DIR.trim());
  }

  let baseDir: string;
  if (platform === 'win32') {
    baseDir = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
  } else if (platform === 'darwin') {
    baseDir = path.join(homeDir, 'Library', 'Application Support');
  } else {
    baseDir = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  }

  const candidates = [
    path.join(baseDir, 'soto'),
    path.join(baseDir, 'Soto'),
    path.join(baseDir, 'wisper-flow'),
  ];

  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, DB_FILENAME)) ||
      fs.existsSync(path.join(dir, LLM_EVAL_FILENAME)) ||
      fs.existsSync(path.join(dir, AGENT_FEEDBACK_FILENAME))
    ) {
      return dir;
    }
  }

  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      return dir;
    }
  }

  return candidates[0];
}

export function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\p{L}\p{N}'-]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/^['-]+|['-]+$/g, ''))
    .filter(Boolean);
}

interface RawWordToken {
  raw: string;
  norm: string;
}

function tokenizePreserveCase(text: string): RawWordToken[] {
  const tokens: RawWordToken[] = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const cleaned = m[0].replace(/^[^\p{L}\p{N}'-]+|[^\p{L}\p{N}'-]+$/gu, '');
    if (!cleaned) continue;
    const norm = cleaned
      .toLowerCase()
      .normalize('NFKC')
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/^['-]+|['-]+$/g, '');
    if (!norm) continue;
    tokens.push({ raw: cleaned, norm });
  }
  return tokens;
}

function editDistanceArray(a: string[], b: string[]): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ai = a[i - 1];
    for (let j = 1; j <= n; j++) {
      const cost = ai === b[j - 1] ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function editDistanceString(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function roundMetric(value: number): number {
  return Math.round(value * 10000) / 10000;
}

/**
 * Word Error Rate between `reference` (intended) and `hypothesis` (actual transcript).
 * Normalized lowercase word comparison; 0 = exact word match, >1 possible with heavy insertions.
 */
export function computeWer(reference: string, hypothesis: string): number {
  const refWords = normalizeWords(reference);
  const hypWords = normalizeWords(hypothesis);
  if (refWords.length === 0) {
    return hypWords.length === 0 ? 0 : 1;
  }
  return roundMetric(editDistanceArray(refWords, hypWords) / refWords.length);
}

/**
 * Character Error Rate between `reference` (intended) and `hypothesis` (actual transcript).
 */
export function computeCer(reference: string, hypothesis: string): number {
  const ref = reference.trim().replace(/\s+/g, ' ');
  const hyp = hypothesis.trim().replace(/\s+/g, ' ');
  if (ref.length === 0) {
    return hyp.length === 0 ? 0 : 1;
  }
  return roundMetric(editDistanceString(ref, hyp) / ref.length);
}

function bigramDice(a: string, b: string): number {
  const s1 = a.toLowerCase().replace(/\s+/g, ' ').trim();
  const s2 = b.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  if (s1.length < 2 || s2.length < 2) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < s1.length - 1; i++) {
    const bg = s1.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  let shared = 0;
  for (let i = 0; i < s2.length - 1; i++) {
    const bg = s2.slice(i, i + 2);
    const c = counts.get(bg) ?? 0;
    if (c > 0) {
      shared++;
      counts.set(bg, c - 1);
    }
  }
  return (2 * shared) / (s1.length - 1 + (s2.length - 1));
}

function wordJaccard(a: string, b: string): number {
  const setA = new Set(normalizeWords(a));
  const setB = new Set(normalizeWords(b));
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const w of setA) {
    if (setB.has(w)) inter++;
  }
  return inter / (setA.size + setB.size - inter);
}

export function textSimilarity(a: string, b: string): number {
  const normA = normalizeWords(a).join(' ');
  const normB = normalizeWords(b).join(' ');
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const dice = bigramDice(normA, normB);
  const jaccard = wordJaccard(normA, normB);
  return roundMetric(0.6 * dice + 0.4 * jaccard);
}

interface WordAlignOp {
  op: 'M' | 'S' | 'D' | 'I';
  heard?: RawWordToken;
  intended?: RawWordToken;
}

/**
 * Aligns `heardText` against `intendedText` and extracts contiguous changed spans.
 */
export function extractWordDiffs(
  heardText: string,
  intendedText: string,
  maxSpanWords = 5
): Array<{ heard: string; intended: string }> {
  const hToks = tokenizePreserveCase(heardText);
  const iToks = tokenizePreserveCase(intendedText);
  const m = hToks.length;
  const n = iToks.length;
  if (m === 0 && n === 0) return [];
  if (m * n > 400_000) return [];

  const stride = n + 1;
  const dp = new Float64Array((m + 1) * stride);
  for (let i = 0; i <= m; i++) dp[i * stride] = i;
  for (let j = 0; j <= n; j++) dp[j] = j;

  for (let i = 1; i <= m; i++) {
    const h = hToks[i - 1];
    const row = i * stride;
    const prev = (i - 1) * stride;
    for (let j = 1; j <= n; j++) {
      const t = iToks[j - 1];
      let subCost: number;
      if (h.norm === t.norm) {
        subCost = 0;
      } else {
        const maxLen = Math.max(h.norm.length, t.norm.length, 1);
        const dist = editDistanceString(h.norm, t.norm);
        // Prefer substituting phonetically/orthographically closer words over ins+del
        subCost = Math.min(1.6, 0.35 + (1.4 * dist) / maxLen);
      }
      const del = dp[prev + j] + 1;
      const ins = dp[row + j - 1] + 1;
      const sub = dp[prev + j - 1] + subCost;
      dp[row + j] = Math.min(del, ins, sub);
    }
  }

  const ops: WordAlignOp[] = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    const cur = dp[i * stride + j];
    if (i > 0 && j > 0) {
      const h = hToks[i - 1];
      const t = iToks[j - 1];
      const subCost =
        h.norm === t.norm
          ? 0
          : Math.min(1.6, 0.35 + (1.4 * editDistanceString(h.norm, t.norm)) / Math.max(h.norm.length, t.norm.length, 1));
      if (Math.abs(dp[(i - 1) * stride + (j - 1)] + subCost - cur) < 1e-6) {
        ops.push({ op: h.norm === t.norm ? 'M' : 'S', heard: h, intended: t });
        i--;
        j--;
        continue;
      }
    }
    if (i > 0 && Math.abs(dp[(i - 1) * stride + j] + 1 - cur) < 1e-6) {
      ops.push({ op: 'D', heard: hToks[i - 1] });
      i--;
    } else {
      ops.push({ op: 'I', intended: iToks[j - 1] });
      j--;
    }
  }
  ops.reverse();

  const spans: Array<{ heard: string; intended: string }> = [];
  let hBuf: string[] = [];
  let iBuf: string[] = [];

  const flush = () => {
    if (hBuf.length === 0 && iBuf.length === 0) return;
    if (hBuf.length <= maxSpanWords && iBuf.length <= maxSpanWords) {
      spans.push({
        heard: hBuf.join(' ').trim(),
        intended: iBuf.join(' ').trim(),
      });
    }
    hBuf = [];
    iBuf = [];
  };

  for (const step of ops) {
    if (step.op === 'M') {
      flush();
    } else {
      if (step.heard) hBuf.push(step.heard.raw);
      if (step.intended) iBuf.push(step.intended.raw);
    }
  }
  flush();

  return spans;
}

function containsNormalizedPhrase(haystack: string | null, needle: string): boolean {
  if (!haystack) return false;
  const hWords = normalizeWords(haystack);
  const nWords = normalizeWords(needle);
  if (nWords.length === 0 || hWords.length < nWords.length) return false;
  outer: for (let i = 0; i <= hWords.length - nWords.length; i++) {
    for (let k = 0; k < nWords.length; k++) {
      if (hWords[i + k] !== nWords[k]) continue outer;
    }
    return true;
  }
  return false;
}

function containsExactPhrase(haystack: string | null, needle: string): boolean {
  if (!haystack || !needle.trim()) return false;
  return haystack.includes(needle.trim());
}

function isFillerOrStutterSpan(heard: string, intended: string): boolean {
  const hWords = normalizeWords(heard);
  const iWords = normalizeWords(intended);
  if (hWords.length === 0) return false;
  // Pure deletion of filler words (e.g. "basically" -> "", "like um" -> "")
  if (iWords.length === 0 && hWords.every((w) => FILLER_WORDS.has(w))) {
    return true;
  }
  // Adjacent repetition / stutter collapsed (e.g. "the the" -> "the", "improve the improve the" -> "improve the")
  if (hWords.length >= 2) {
    const unique = new Set(hWords);
    if (unique.size < hWords.length) {
      if (iWords.length === 0 || iWords.every((w) => unique.has(w))) {
        return true;
      }
    }
  }
  return false;
}

export interface PipelineTraceSnapshot {
  asrRaw: string | null;
  llmInput: string | null;
  llmOutput: string | null;
  finalPasted: string | null;
}

/**
 * Attributes a specific `(heard -> intended)` error to the exact Soto pipeline stage
 * responsible for introducing or failing to fix it.
 */
export function attributeFixStage(
  fix: { heard: string; intended: string },
  trace: PipelineTraceSnapshot
): FaultStage {
  const { asrRaw, llmInput, llmOutput, finalPasted } = trace;
  if (!asrRaw && !llmInput && !llmOutput) {
    return 'unknown';
  }

  const heard = fix.heard.trim();
  const intended = fix.intended.trim();

  // Case-only or formatting-only change between llmOutput and finalPasted
  if (
    heard &&
    intended &&
    normalizeWords(heard).join(' ') === normalizeWords(intended).join(' ') &&
    heard !== intended
  ) {
    if (llmOutput && containsExactPhrase(llmOutput, intended) && finalPasted && !containsExactPhrase(finalPasted, intended)) {
      return 'post_format_issue';
    }
    if (llmInput && containsExactPhrase(llmInput, intended) && llmOutput && !containsExactPhrase(llmOutput, intended)) {
      return 'llm_regression';
    }
    return 'llm_missed_cleanup';
  }

  const inAsrIntended = intended ? containsNormalizedPhrase(asrRaw, intended) : false;
  const inAsrHeard = heard ? containsNormalizedPhrase(asrRaw, heard) : false;
  const inLlmInputIntended = intended ? containsNormalizedPhrase(llmInput, intended) : false;
  const inLlmInputHeard = heard ? containsNormalizedPhrase(llmInput, heard) : false;
  const inLlmOutputIntended = intended ? containsNormalizedPhrase(llmOutput, intended) : false;
  const inLlmOutputHeard = heard ? containsNormalizedPhrase(llmOutput, heard) : false;

  // 1. Dictionary / snippet / regex rule corrupted a word that ASR originally got right!
  // Example: asrRaw="actual", llmInput="astra" (via bad phonetic dictionary match).
  if (asrRaw && llmInput && llmInput !== asrRaw) {
    if (intended && inAsrIntended && !inLlmInputIntended) {
      return 'pipeline_rule_bug';
    }
    if (heard && !inAsrHeard && inLlmInputHeard) {
      return 'pipeline_rule_bug';
    }
  }

  // 2. Local LLM (Qwen / Hex) corrupted a word that was right in llmInput or hallucinated/stuttered `heard`!
  if (llmInput && llmOutput && llmOutput !== llmInput) {
    if (intended && inLlmInputIntended && !inLlmOutputIntended) {
      return 'llm_regression';
    }
    if (heard && !inLlmInputHeard && inLlmOutputHeard) {
      return 'llm_regression';
    }
  }

  // 3. Post-LLM deterministic formatter / lowercase rule broke what llmOutput got right.
  if (llmOutput && finalPasted && llmOutput !== finalPasted) {
    if (intended && inLlmOutputIntended && !containsNormalizedPhrase(finalPasted, intended)) {
      return 'post_format_issue';
    }
    if (heard && !inLlmOutputHeard && containsNormalizedPhrase(finalPasted, heard)) {
      return 'post_format_issue';
    }
  }

  // 4. Filler, stutter, or spoken disfluency deletion that ASR heard literally and LLM left behind.
  if (isFillerOrStutterSpan(heard, intended)) {
    return 'llm_missed_cleanup';
  }
  if (!intended && heard && inAsrHeard) {
    return 'llm_missed_cleanup';
  }

  // 5. ASR originally misheard or dropped it and downstream stages never fixed it.
  if (asrRaw) {
    return 'asr_error';
  }

  return 'unknown';
}

export function inferSeverity(finalWer: number, fixes: FeedbackFix[]): FeedbackSeverity {
  if (finalWer === 0 && fixes.length === 0) return 'clean';
  if (finalWer <= 0.08 && fixes.length <= 2) return 'minor';
  if (finalWer <= 0.25) return 'moderate';
  return 'broken';
}

export function computeStageMetrics(
  intendedText: string,
  pastedText: string,
  trace: PipelineTraceSnapshot
): StageMetrics {
  const finalText = pastedText || trace.finalPasted || '';
  const finalWer = computeWer(intendedText, finalText);
  const finalCer = computeCer(intendedText, finalText);

  const asrWer = trace.asrRaw !== null ? computeWer(intendedText, trace.asrRaw) : null;
  const llmInputWer = trace.llmInput !== null ? computeWer(intendedText, trace.llmInput) : null;
  const llmOutputWer = trace.llmOutput !== null ? computeWer(intendedText, trace.llmOutput) : null;

  const rulesWerDelta =
    asrWer !== null && llmInputWer !== null ? roundMetric(llmInputWer - asrWer) : null;
  const llmWerDelta =
    llmInputWer !== null && llmOutputWer !== null ? roundMetric(llmOutputWer - llmInputWer) : null;
  const totalWerDelta = asrWer !== null ? roundMetric(finalWer - asrWer) : null;

  return {
    asrWer,
    llmInputWer,
    llmOutputWer,
    finalWer,
    finalCer,
    rulesWerDelta,
    llmWerDelta,
    totalWerDelta,
  };
}

export function loadLlmEvalDictations(filePath: string): Map<string, LlmEvalDictationRecord> {
  const byId = new Map<string, LlmEvalDictationRecord>();
  if (!fs.existsSync(filePath)) return byId;

  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    try {
      const rec = JSON.parse(line) as LlmEvalDictationRecord | { type?: string };
      if (rec.type === 'dictation' && 'historyId' in rec && rec.historyId) {
        byId.set(rec.historyId, rec);
      }
    } catch {
      // Skip malformed line
    }
  }
  return byId;
}

interface SqliteHistoryRow {
  id: string;
  timestamp: string;
  asr_text: string;
  formatted_text: string;
  pasted_text: string;
  app_name: string;
  window_title: string;
  e2e_latency_ms: number;
  audio_path?: string | null;
  corrected_text?: string | null;
  model_used?: string | null;
}

/**
 * Loads the most recent dictations from Soto's `flow.sqlite` joined with `llm-eval.jsonl`,
 * falling back gracefully if either file is absent.
 */
export function loadRecentDictations(userDataDir: string, limit = 30): DictationCandidate[] {
  const evalMap = loadLlmEvalDictations(path.join(userDataDir, LLM_EVAL_FILENAME));
  const dbPath = path.join(userDataDir, DB_FILENAME);
  const candidates: DictationCandidate[] = [];
  const seenIds = new Set<string>();

  if (fs.existsSync(dbPath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT id, timestamp, asr_text, formatted_text, pasted_text, app_name, window_title,
                  e2e_latency_ms, audio_path, corrected_text, model_used
           FROM history
           WHERE archived = 0
           ORDER BY timestamp DESC, rowid DESC
           LIMIT ?`
        )
        .all(Math.max(1, limit)) as unknown as SqliteHistoryRow[];

      for (const row of rows) {
        const trace = evalMap.get(row.id);
        seenIds.add(row.id);
        candidates.push({
          historyId: row.id,
          timestamp: row.timestamp,
          appName: trace?.appName || row.app_name || '',
          windowTitle: trace?.windowTitle || row.window_title || '',
          modelName: trace?.modelName || row.model_used || null,
          audioPath: row.audio_path ?? null,
          correctedText: row.corrected_text ?? null,
          asrRaw: trace?.asrRaw ?? row.asr_text,
          llmInput: trace?.llmInput ?? null,
          llmOutput: trace?.llmOutput ?? (row.formatted_text || null),
          finalPasted: trace?.finalPasted ?? row.pasted_text,
          llmStatus: trace?.status ?? null,
          latencyMs: trace?.latencyMs ?? null,
          e2eLatencyMs: trace?.e2eLatencyMs ?? row.e2e_latency_ms ?? null,
        });
      }
    } catch {
      // Fallback to llm-eval.jsonl below
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error
      }
    }
  }

  // Include any llm-eval records not present in SQLite (or when SQLite is absent)
  if (candidates.length < limit && evalMap.size > 0) {
    const evalRecords = [...evalMap.values()].sort((a, b) =>
      b.timestamp.localeCompare(a.timestamp)
    );
    for (const rec of evalRecords) {
      if (seenIds.has(rec.historyId)) continue;
      seenIds.add(rec.historyId);
      candidates.push({
        historyId: rec.historyId,
        timestamp: rec.timestamp,
        appName: rec.appName || '',
        windowTitle: rec.windowTitle || '',
        modelName: rec.modelName || null,
        audioPath: null,
        correctedText: null,
        asrRaw: rec.asrRaw,
        llmInput: rec.llmInput,
        llmOutput: rec.llmOutput,
        finalPasted: rec.finalPasted,
        llmStatus: rec.status,
        latencyMs: rec.latencyMs,
        e2eLatencyMs: rec.e2eLatencyMs,
      });
      if (candidates.length >= limit) break;
    }
  }

  return candidates.slice(0, limit);
}

/**
 * Matches an agent feedback submission against recent Soto dictations.
 */
export function matchDictation(
  candidates: DictationCandidate[],
  opts: { historyId?: string; pastedText?: string; intendedText?: string; now?: Date }
): FeedbackMatchResult {
  if (candidates.length === 0) {
    return { candidate: null, confidence: 0, method: 'unmatched' };
  }

  if (opts.historyId?.trim()) {
    const target = opts.historyId.trim();
    const exact = candidates.find(
      (c) => c.historyId === target || c.historyId.startsWith(target)
    );
    if (exact) {
      return { candidate: exact, confidence: 1, method: 'explicit' };
    }
  }

  const pasted = opts.pastedText?.trim() || '';
  if (pasted) {
    const normPasted = normalizeWords(pasted).join(' ');
    for (const c of candidates) {
      if (
        normalizeWords(c.finalPasted).join(' ') === normPasted ||
        normalizeWords(c.asrRaw).join(' ') === normPasted
      ) {
        return { candidate: c, confidence: 1, method: 'exact' };
      }
    }

    let best: DictationCandidate | null = null;
    let bestScore = 0;
    for (let idx = 0; idx < candidates.length; idx++) {
      const c = candidates[idx];
      const simFinal = textSimilarity(pasted, c.finalPasted);
      const simAsr = textSimilarity(pasted, c.asrRaw);
      const simOut = c.llmOutput ? textSimilarity(pasted, c.llmOutput) : 0;
      const baseSim = Math.max(simFinal, simAsr, simOut);
      // Slight recency tie-breaker (up to +0.03)
      const recencyBonus = Math.max(0, 0.03 - idx * 0.002);
      const score = Math.min(1, baseSim + recencyBonus);
      if (baseSim >= 0.45 && score > bestScore) {
        bestScore = score;
        best = c;
      }
    }

    if (best) {
      return {
        candidate: best,
        confidence: roundMetric(bestScore),
        method: 'fuzzy',
      };
    }
    return { candidate: null, confidence: 0, method: 'unmatched' };
  }

  // No pastedText provided: match against intendedText if close, otherwise latest within 15 min
  const intended = opts.intendedText?.trim() || '';
  if (intended) {
    let best: DictationCandidate | null = null;
    let bestSim = 0;
    for (const c of candidates.slice(0, 10)) {
      const sim = Math.max(textSimilarity(intended, c.finalPasted), textSimilarity(intended, c.asrRaw));
      if (sim > bestSim) {
        bestSim = sim;
        best = c;
      }
    }
    if (best && bestSim >= 0.35) {
      return { candidate: best, confidence: roundMetric(bestSim), method: 'fuzzy' };
    }
  }

  const latest = candidates[0];
  const nowMs = (opts.now ?? new Date()).getTime();
  const latestMs = Date.parse(latest.timestamp);
  if (Number.isFinite(latestMs) && nowMs - latestMs <= 15 * 60_000) {
    return { candidate: latest, confidence: 0.6, method: 'latest' };
  }

  return { candidate: null, confidence: 0, method: 'unmatched' };
}

/**
 * Builds a complete, stage-attributed `AgentFeedbackRecord`.
 */
export function buildFeedbackRecord(
  input: LogFeedbackInput,
  match: FeedbackMatchResult
): AgentFeedbackRecord {
  const now = input.now ?? new Date();
  const candidate = match.candidate;

  const pastedText = (input.pastedText?.trim() || candidate?.finalPasted || '').trim();
  const intendedText = input.intendedText.trim();

  const trace: PipelineTraceSnapshot = {
    asrRaw: candidate?.asrRaw ?? null,
    llmInput: candidate?.llmInput ?? null,
    llmOutput: candidate?.llmOutput ?? null,
    finalPasted: candidate?.finalPasted ?? (pastedText || null),
  };

  const metrics = computeStageMetrics(intendedText, pastedText, trace);

  // Merge explicit fixes + auto-extracted word diffs (deduped by normalized heard=>intended)
  const fixes: FeedbackFix[] = [];
  const seenKeys = new Set<string>();

  for (const rawFix of input.fixes ?? []) {
    const heard = rawFix.heard.trim();
    const intended = rawFix.intended.trim();
    if (!heard && !intended) continue;
    const key = `${normalizeWords(heard).join(' ')}=>${normalizeWords(intended).join(' ')}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    fixes.push({
      heard,
      intended,
      stage: attributeFixStage({ heard, intended }, trace),
      source: 'explicit',
      ...(rawFix.note?.trim() ? { note: rawFix.note.trim() } : {}),
    });
  }

  if (pastedText && intendedText) {
    const autoDiffs = extractWordDiffs(pastedText, intendedText);
    for (const diff of autoDiffs) {
      const key = `${normalizeWords(diff.heard).join(' ')}=>${normalizeWords(diff.intended).join(' ')}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      fixes.push({
        heard: diff.heard,
        intended: diff.intended,
        stage: attributeFixStage(diff, trace),
        source: 'auto',
      });
    }
  }

  const severity = input.severity ?? inferSeverity(metrics.finalWer, fixes);

  const autoTags = new Set<string>(
    (input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)
  );
  for (const fix of fixes) {
    if (fix.stage === 'pipeline_rule_bug') autoTags.add('dict-false-positive');
    if (fix.stage === 'llm_regression') autoTags.add('llm-regression');
    if (fix.stage === 'llm_missed_cleanup') autoTags.add('missed-cleanup');
  }
  if (metrics.totalWerDelta !== null && metrics.totalWerDelta > 0.001) {
    autoTags.add('pipeline-regression');
  }

  const rating =
    typeof input.rating === 'number' && Number.isFinite(input.rating)
      ? Math.min(5, Math.max(1, Math.round(input.rating)))
      : null;

  return {
    version: 1,
    id: crypto.randomUUID(),
    timestamp: now.toISOString(),
    agent: input.agent?.trim() || 'agent',
    sessionId: input.sessionId?.trim() || null,
    project: input.project?.trim() || null,
    historyId: candidate?.historyId ?? input.historyId?.trim() ?? null,
    matchConfidence: match.confidence,
    matchMethod: match.method,
    appName: candidate?.appName || null,
    windowTitle: candidate?.windowTitle || null,
    modelName: candidate?.modelName || null,
    audioPath: candidate?.audioPath || null,
    pastedText,
    intendedText,
    asrRaw: trace.asrRaw,
    llmInput: trace.llmInput,
    llmOutput: trace.llmOutput,
    finalPasted: trace.finalPasted,
    llmStatus: candidate?.llmStatus ?? null,
    latencyMs: candidate?.latencyMs ?? null,
    e2eLatencyMs: candidate?.e2eLatencyMs ?? null,
    severity,
    rating,
    tags: [...autoTags],
    fixes,
    metrics,
    notes: input.notes?.trim() || null,
  };
}

export function appendFeedbackRecord(filePath: string, record: AgentFeedbackRecord): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8');
}

export function loadFeedbackRecords(
  filePath: string,
  filter?: FeedbackFilterOptions
): AgentFeedbackRecord[] {
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
  const cutoffMs =
    filter?.days && Number.isFinite(filter.days) && filter.days > 0
      ? Date.now() - filter.days * 86_400_000
      : null;
  const agentFilter = filter?.agent?.trim().toLowerCase() || null;
  const severityFilter = filter?.severity || null;
  const tagFilter = filter?.tag?.trim().toLowerCase() || null;
  const projectFilter = filter?.project?.trim().toLowerCase() || null;

  const records: AgentFeedbackRecord[] = [];
  for (const line of lines) {
    try {
      const rec = JSON.parse(line) as AgentFeedbackRecord;
      if (!rec || rec.version !== 1) continue;
      if (cutoffMs && rec.timestamp && Date.parse(rec.timestamp) < cutoffMs) continue;
      if (agentFilter && rec.agent.toLowerCase() !== agentFilter) continue;
      if (severityFilter && rec.severity !== severityFilter) continue;
      if (tagFilter && !rec.tags.some((t) => t.toLowerCase() === tagFilter)) continue;
      if (projectFilter && (rec.project || '').toLowerCase() !== projectFilter) continue;
      records.push(rec);
    } catch {
      // Skip malformed line
    }
  }
  return records;
}

export interface PipelineConfigSnapshot {
  settings: AppSettings;
  dictionary: DictionaryEntry[];
  snippets: SnippetEntry[];
  regexRules: RegexRuleEntry[];
}

export function loadPipelineConfigFromDb(userDataDir: string): PipelineConfigSnapshot {
  const defaults = createDefaultSettings();
  const dbPath = path.join(userDataDir, DB_FILENAME);
  if (!fs.existsSync(dbPath)) {
    return { settings: defaults, dictionary: [], snippets: [], regexRules: [] };
  }

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });

    let settings = defaults;
    const settingsRow = db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get('app_settings') as { value: string } | undefined;
    if (settingsRow?.value) {
      try {
        const parsed = JSON.parse(settingsRow.value) as Partial<AppSettings>;
        settings = {
          ...defaults,
          ...parsed,
          cleanup: {
            ...defaults.cleanup,
            ...(parsed.cleanup ?? {}),
            allLowercaseApps: Array.isArray(parsed.cleanup?.allLowercaseApps)
              ? [...parsed.cleanup.allLowercaseApps]
              : [...defaults.cleanup.allLowercaseApps],
          },
        };
      } catch {
        // Use defaults
      }
    }

    const dictRows = db.prepare('SELECT * FROM dictionary').all() as Array<{
      id: string;
      phrase: string;
      replacement: string | null;
      enabled: number;
      frequency_used: number;
      last_used: string | null;
      created_at: string;
      modified_at: string;
    }>;
    const dictionary: DictionaryEntry[] = dictRows.map((r) => ({
      id: r.id,
      phrase: r.phrase,
      replacement: r.replacement,
      enabled: Boolean(r.enabled),
      frequencyUsed: r.frequency_used,
      lastUsed: r.last_used,
      createdAt: r.created_at,
      modifiedAt: r.modified_at,
    }));

    const snippetRows = db.prepare('SELECT * FROM snippets').all() as Array<{
      id: string;
      trigger: string;
      expansion: string;
      exact_only: number;
      enabled: number;
      frequency_used: number;
      last_used: string | null;
      created_at: string;
      modified_at: string;
    }>;
    const snippets: SnippetEntry[] = snippetRows.map((r) => ({
      id: r.id,
      trigger: r.trigger,
      expansion: r.expansion,
      exactOnly: Boolean(r.exact_only),
      enabled: Boolean(r.enabled),
      frequencyUsed: r.frequency_used,
      lastUsed: r.last_used,
      createdAt: r.created_at,
      modifiedAt: r.modified_at,
    }));

    const regexRows = db.prepare('SELECT * FROM regex_rules ORDER BY sort_order ASC').all() as Array<{
      id: string;
      name: string;
      pattern: string;
      flags: string;
      replacement: string;
      enabled: number;
      sort_order: number;
      created_at: string;
      modified_at: string;
    }>;
    const regexRules: RegexRuleEntry[] = regexRows.map((r) => ({
      id: r.id,
      name: r.name,
      pattern: r.pattern,
      flags: r.flags,
      replacement: r.replacement,
      enabled: Boolean(r.enabled),
      sortOrder: r.sort_order,
      createdAt: r.created_at,
      modifiedAt: r.modified_at,
    }));

    return { settings, dictionary, snippets, regexRules };
  } catch {
    return { settings: defaults, dictionary: [], snippets: [], regexRules: [] };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore
    }
  }
}

function avg(nums: number[]): number | null {
  if (nums.length === 0) return null;
  return roundMetric(nums.reduce((a, b) => a + b, 0) / nums.length);
}

function emptyFaultCounts(): Record<FaultStage, number> {
  return {
    asr_error: 0,
    pipeline_rule_bug: 0,
    llm_regression: 0,
    llm_missed_cleanup: 0,
    post_format_issue: 0,
    unknown: 0,
  };
}

export function generateFeedbackReport(
  records: AgentFeedbackRecord[],
  dictionary: DictionaryEntry[] = []
): FeedbackReport {
  const severityCounts: Record<FeedbackSeverity, number> = {
    clean: 0,
    minor: 0,
    moderate: 0,
    broken: 0,
  };
  const agentCounts: Record<string, number> = {};
  const tagCounts: Record<string, number> = {};
  const faultStageCounts = emptyFaultCounts();

  const ratings: number[] = [];
  const asrWers: number[] = [];
  const llmInputWers: number[] = [];
  const llmOutputWers: number[] = [];
  const finalWers: number[] = [];
  const finalCers: number[] = [];

  let matchedDictations = 0;
  let rulesImprovedCount = 0;
  let rulesRegressedCount = 0;
  let llmImprovedCount = 0;
  let llmRegressedCount = 0;
  let netImprovedCount = 0;
  let netRegressedCount = 0;

  const confusionMap = new Map<
    string,
    { heard: string; intended: string; count: number; stages: Record<FaultStage, number> }
  >();
  const ruleBugMap = new Map<string, { heard: string; intended: string; count: number }>();
  const missingVocabMap = new Map<string, { term: string; count: number; heardVariants: Set<string> }>();
  const regressions: RegressionSample[] = [];

  const existingDictTerms = new Set(
    dictionary
      .filter((d) => d.enabled)
      .flatMap((d) => [d.phrase.trim().toLowerCase(), (d.replacement || '').trim().toLowerCase()])
      .filter(Boolean)
  );

  for (const r of records) {
    severityCounts[r.severity] = (severityCounts[r.severity] ?? 0) + 1;
    agentCounts[r.agent] = (agentCounts[r.agent] ?? 0) + 1;
    for (const tag of r.tags) {
      tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
    }
    if (r.historyId && r.matchMethod !== 'unmatched') {
      matchedDictations++;
    }
    if (typeof r.rating === 'number') {
      ratings.push(r.rating);
    }

    finalWers.push(r.metrics.finalWer);
    finalCers.push(r.metrics.finalCer);
    if (r.metrics.asrWer !== null) asrWers.push(r.metrics.asrWer);
    if (r.metrics.llmInputWer !== null) llmInputWers.push(r.metrics.llmInputWer);
    if (r.metrics.llmOutputWer !== null) llmOutputWers.push(r.metrics.llmOutputWer);

    if (r.metrics.rulesWerDelta !== null) {
      if (r.metrics.rulesWerDelta < -0.0001) rulesImprovedCount++;
      else if (r.metrics.rulesWerDelta > 0.0001) rulesRegressedCount++;
    }
    if (r.metrics.llmWerDelta !== null) {
      if (r.metrics.llmWerDelta < -0.0001) llmImprovedCount++;
      else if (r.metrics.llmWerDelta > 0.0001) llmRegressedCount++;
    }
    if (r.metrics.totalWerDelta !== null) {
      if (r.metrics.totalWerDelta < -0.0001) netImprovedCount++;
      else if (r.metrics.totalWerDelta > 0.0001) {
        netRegressedCount++;
        regressions.push({
          id: r.id,
          timestamp: r.timestamp,
          historyId: r.historyId,
          appName: r.appName,
          asrWer: r.metrics.asrWer ?? 0,
          finalWer: r.metrics.finalWer,
          werDelta: r.metrics.totalWerDelta,
          asrRaw: r.asrRaw,
          llmInput: r.llmInput,
          llmOutput: r.llmOutput,
          finalPasted: r.pastedText,
          intendedText: r.intendedText,
          fixes: r.fixes,
        });
      }
    }

    for (const fix of r.fixes) {
      faultStageCounts[fix.stage] = (faultStageCounts[fix.stage] ?? 0) + 1;

      const cKey = `${fix.heard.toLowerCase()}=>${fix.intended.toLowerCase()}`;
      let cEntry = confusionMap.get(cKey);
      if (!cEntry) {
        cEntry = {
          heard: fix.heard,
          intended: fix.intended,
          count: 0,
          stages: emptyFaultCounts(),
        };
        confusionMap.set(cKey, cEntry);
      }
      cEntry.count++;
      cEntry.stages[fix.stage]++;

      if (fix.stage === 'pipeline_rule_bug' && fix.heard && fix.intended) {
        const bKey = `${fix.heard.toLowerCase()}=>${fix.intended.toLowerCase()}`;
        const existing = ruleBugMap.get(bKey);
        if (existing) {
          existing.count++;
        } else {
          ruleBugMap.set(bKey, { heard: fix.heard, intended: fix.intended, count: 1 });
        }
      }

      if (fix.stage === 'asr_error' && fix.intended) {
        const words = fix.intended.trim().split(/\s+/).filter(Boolean);
        const normIntended = fix.intended.trim().toLowerCase();
        const isInteresting =
          words.length <= 3 &&
          normIntended.length >= 3 &&
          !COMMON_STOPWORDS.has(normIntended) &&
          !existingDictTerms.has(normIntended);
        if (isInteresting) {
          let vEntry = missingVocabMap.get(normIntended);
          if (!vEntry) {
            vEntry = { term: fix.intended.trim(), count: 0, heardVariants: new Set() };
            missingVocabMap.set(normIntended, vEntry);
          }
          vEntry.count++;
          if (fix.heard) vEntry.heardVariants.add(fix.heard);
        }
      }
    }
  }

  const topConfusions: ConfusionPairStat[] = [...confusionMap.values()]
    .map((entry) => {
      let primaryStage: FaultStage = 'unknown';
      let maxCount = -1;
      for (const [st, cnt] of Object.entries(entry.stages) as Array<[FaultStage, number]>) {
        if (cnt > maxCount) {
          maxCount = cnt;
          primaryStage = st;
        }
      }
      return {
        heard: entry.heard,
        intended: entry.intended,
        count: entry.count,
        primaryStage,
        stages: entry.stages,
      };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  const suspectedDictionaryBugs: SuspectedRuleBug[] = [...ruleBugMap.values()]
    .map((bug) => {
      const hLower = bug.heard.toLowerCase();
      const iLower = bug.intended.toLowerCase();
      const matchingRules = dictionary
        .filter((d) => {
          const p = d.phrase.trim().toLowerCase();
          const rep = (d.replacement || '').trim().toLowerCase();
          return rep === hLower || p === hLower || p === iLower || rep.includes(hLower);
        })
        .map((d) => ({
          id: d.id,
          phrase: d.phrase,
          replacement: d.replacement,
          enabled: d.enabled,
        }));
      return {
        heard: bug.heard,
        intended: bug.intended,
        count: bug.count,
        matchingRules,
      };
    })
    .sort((a, b) => b.count - a.count)
    .slice(0, 15);

  const missingVocabulary: MissingVocabSuggestion[] = [...missingVocabMap.values()]
    .map((v) => ({
      term: v.term,
      count: v.count,
      heardVariants: [...v.heardVariants],
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  regressions.sort((a, b) => b.werDelta - a.werDelta);

  return {
    generatedAt: new Date().toISOString(),
    totalFeedback: records.length,
    matchedDictations,
    matchRate: records.length > 0 ? roundMetric(matchedDictations / records.length) : 0,
    averageRating: avg(ratings),
    severityCounts,
    agentCounts,
    tagCounts,
    stageWer: {
      sampleCount: asrWers.length,
      avgAsrWer: avg(asrWers),
      avgLlmInputWer: avg(llmInputWers),
      avgLlmOutputWer: avg(llmOutputWers),
      avgFinalWer: avg(finalWers) ?? 0,
      avgFinalCer: avg(finalCers) ?? 0,
      rulesImprovedCount,
      rulesRegressedCount,
      llmImprovedCount,
      llmRegressedCount,
      netImprovedCount,
      netRegressedCount,
    },
    faultStageCounts,
    topConfusions,
    suspectedDictionaryBugs,
    missingVocabulary,
    worstRegressions: regressions.slice(0, 10),
    recentFeedback: records.slice(-15).reverse().map((r) => ({
      id: r.id,
      historyId: r.historyId,
      timestamp: r.timestamp,
      agent: r.agent,
      severity: r.severity,
      finalWer: r.metrics.finalWer,
      totalWerDelta: r.metrics.totalWerDelta,
      matchMethod: r.matchMethod,
      asrRaw: r.asrRaw,
      llmInput: r.llmInput,
      llmOutput: r.llmOutput,
      pastedText: r.pastedText,
      intendedText: r.intendedText,
      audioPath: r.audioPath,
      fixes: r.fixes,
      notes: r.notes,
    })),
  };
}

/**
 * Replays recorded `asrRaw` transcripts through Soto's CURRENT deterministic text pipeline
 * (dictionary, phonetic matching, snippets, regex rules) and measures WER delta vs the
 * historical `llmInput` (or `asrRaw` if `llmInput` was unavailable).
 */
export function replayPipelineOnFeedback(
  records: AgentFeedbackRecord[],
  config: PipelineConfigSnapshot
): ReplaySummary {
  const evaluated: ReplayItemResult[] = [];
  let improvedCount = 0;
  let regressedCount = 0;
  let unchangedCount = 0;

  for (const rec of records) {
    if (!rec.asrRaw || !rec.intendedText) continue;
    const oldRulesText = rec.llmInput ?? rec.asrRaw;
    const trace = runTextPipeline(rec.asrRaw, {
      dictionary: config.dictionary,
      snippets: config.snippets,
      regexRules: config.regexRules,
      cleanup: config.settings.cleanup,
      targetAppName: rec.appName ?? undefined,
    });
    const newRulesText = trace.afterRegexRules;
    const oldRulesWer = computeWer(rec.intendedText, oldRulesText);
    const newRulesWer = computeWer(rec.intendedText, newRulesText);
    const werDelta = roundMetric(newRulesWer - oldRulesWer);

    if (werDelta < -0.0001) improvedCount++;
    else if (werDelta > 0.0001) regressedCount++;
    else unchangedCount++;

    evaluated.push({
      feedbackId: rec.id,
      historyId: rec.historyId,
      asrRaw: rec.asrRaw,
      intendedText: rec.intendedText,
      oldRulesText,
      newRulesText,
      oldRulesWer,
      newRulesWer,
      werDelta,
      matchedDictionaryIds: trace.matchedDictionaryIds,
      appliedRegexRuleIds: trace.appliedRegexRuleIds,
    });
  }

  return {
    evaluatedCount: evaluated.length,
    avgOldRulesWer: avg(evaluated.map((e) => e.oldRulesWer)) ?? 0,
    avgNewRulesWer: avg(evaluated.map((e) => e.newRulesWer)) ?? 0,
    avgWerDelta: avg(evaluated.map((e) => e.werDelta)) ?? 0,
    improvedCount,
    regressedCount,
    unchangedCount,
    changes: evaluated.filter((e) => e.oldRulesText !== e.newRulesText),
  };
}

/**
 * Explicitly writes verified agent `intendedText` back into `flow.sqlite` `history.corrected_text`
 * so Soto's LoRA corpus exporter (`CorpusStore.exportColabDataset`) can train on verified ground truth.
 */
export function applyFeedbackToCorpus(
  userDataDir: string,
  records: AgentFeedbackRecord[],
  opts?: { dryRun?: boolean; overwrite?: boolean; minConfidence?: number }
): ApplyCorpusResult {
  const dryRun = Boolean(opts?.dryRun);
  const overwrite = Boolean(opts?.overwrite);
  const minConfidence = opts?.minConfidence ?? 0.7;

  const result: ApplyCorpusResult = {
    considered: 0,
    updated: 0,
    skippedUnmatched: 0,
    skippedAlreadyCorrected: 0,
    skippedIdentical: 0,
    dryRun,
    updatedIds: [],
  };

  const dbPath = path.join(userDataDir, DB_FILENAME);
  if (!fs.existsSync(dbPath)) {
    result.skippedUnmatched = records.length;
    return result;
  }

  // Keep latest feedback per historyId
  const latestByHistoryId = new Map<string, AgentFeedbackRecord>();
  for (const r of records) {
    if (!r.historyId || r.matchMethod === 'unmatched' || r.matchConfidence < minConfidence) {
      result.skippedUnmatched++;
      continue;
    }
    latestByHistoryId.set(r.historyId, r);
  }

  const db = new DatabaseSync(dbPath, { readOnly: dryRun });
  try {
    const selectStmt = db.prepare(
      'SELECT id, pasted_text, corrected_text FROM history WHERE id = ?'
    );
    const updateStmt = dryRun
      ? null
      : db.prepare('UPDATE history SET corrected_text = ? WHERE id = ?');

    for (const [historyId, rec] of latestByHistoryId.entries()) {
      result.considered++;
      const row = selectStmt.get(historyId) as
        | { id: string; pasted_text: string; corrected_text: string | null }
        | undefined;
      if (!row) {
        result.skippedUnmatched++;
        continue;
      }
      if (!overwrite && row.corrected_text && row.corrected_text.trim().length > 0) {
        result.skippedAlreadyCorrected++;
        continue;
      }
      if (rec.intendedText.trim() === row.pasted_text.trim()) {
        result.skippedIdentical++;
        continue;
      }
      if (!dryRun && updateStmt) {
        updateStmt.run(rec.intendedText.trim(), historyId);
      }
      result.updated++;
      result.updatedIds.push(historyId);
    }
  } finally {
    db.close();
  }

  return result;
}
