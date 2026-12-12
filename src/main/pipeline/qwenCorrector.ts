import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { ARTIFACTS_META, getLlamaServerBinaryPath, getQwenCorrectorModelPath } from '../asr/modelManager.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { findFreePort, killProcessTree, parseDeviceListOutput, pickBestGpuDevice, withGpuRuntimeEnv } from '../asr/llamaServerBackend.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { isHexCleanupEnglish } from './hexCleanupRunner.ts';
import type { QwenCorrectorStatus, QwenCorrectorWorkerState } from '../../shared/types';

const execFileAsync = promisify(execFile);

export const DEFAULT_QWEN_CORRECTOR_TIMEOUT_MS = 2500;
const HEALTH_POLL_INTERVAL_MS = 50;
const STARTUP_TIMEOUT_MS = 60_000;

export type QwenCorrectorStatusKind =
  | 'applied'
  | 'unchanged'
  | 'skipped'
  | 'empty'
  | 'timed_out'
  | 'aborted'
  | 'http_error'
  | 'error'
  | 'rejected_by_filter';

export interface QwenCorrectorResult {
  text: string;
  rawOutput: string | null;
  status: QwenCorrectorStatusKind;
  latencyMs: number;
  bootWaitMs: number;
  modelName: string;
  /** Diagnostic: what the legacy safety filter WOULD have flagged (or null if it would pass). */
  shadowFilterReason: string | null;
  errorMessage?: string;
}

export interface QwenCorrectorRequest {
  text: string;
  language: string;
  verbatim: boolean;
  vocabularyTerms: string[];
  dynamicVocabularyTerms?: string[];
  protectedTerms?: string[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface QwenCorrectorRunnerOptions {
  resourcesDir?: string;
  defaultTimeoutMs?: number;
  /**
   * When true (default for unfiltered evaluation), bypasses the legacy safety filter
   * and only strips raw model control tokens while logging shadow filter diagnostics.
   */
  bypassSafetyFilter?: boolean;
  onStatusChange?: (status: QwenCorrectorStatus) => void;
  /** Optional provider for stable dictionary vocabulary to pre-warm KV prefix cache on boot. */
  getInitialVocabulary?: () => string[];
  /** Test seam: override binary/model path resolution. */
  resolvePaths?: () => { binaryPath: string | null; modelPath: string | null };
  /** Test seam: override fetch implementation. */
  fetchImpl?: typeof fetch;
  /** Test seam: pre-bound loopback server URL (skips spawning llama-server). */
  baseUrlOverride?: string;
}

const SYSTEM_PROMPT = [
  'You clean raw speech-to-text transcripts.',
  'Do TWO things:',
  '1) Fix clear speech-recognition and phonetic word errors using context and Vocabulary (e.g. misheard homophones, split or merged terms, proper-noun casing, obvious punctuation).',
  '2) Remove spoken fillers (um, uh, like, basically), stutters, repeated words, false starts, and self-corrections (e.g. "wait no", "actually no", "scratch that"), keeping only what the speaker actually meant to say.',
  'Preserve the speaker\'s tone, meaning, questions, names, numbers, dates, units, URLs, file paths, CLI commands, and code identifiers.',
  'NEVER answer questions, add new facts, explain, or add commentary.',
  'Do NOT add markdown formatting, backticks, or quotes.',
  'Output ONLY the cleaned transcript text.',
].join(' ');

const FEW_SHOT_TURNS: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }> = [
  {
    role: 'user',
    content: 'Transcript: Check the pie test results on port 8080.',
  },
  {
    role: 'assistant',
    content: 'Check the pytest results on port 8080.',
  },
  {
    role: 'user',
    content: 'Transcript: The ideal time limit is fine, I just want words collections.',
  },
  {
    role: 'assistant',
    content: 'The idle time limit is fine, I just want word corrections.',
  },
  {
    role: 'user',
    content: 'Transcript: Um send it to Rahul, wait no scratch that, send it to Hemanth tomorrow.',
  },
  {
    role: 'assistant',
    content: 'Send it to Hemanth tomorrow.',
  },
  {
    role: 'user',
    content: 'Transcript: Like I basically um want to remove the safety filter for a few days.',
  },
  {
    role: 'assistant',
    content: 'I want to remove the safety filter for a few days.',
  },
  {
    role: 'user',
    content: 'Transcript: Should we bump the context window to 4096?',
  },
  {
    role: 'assistant',
    content: 'Should we bump the context window to 4096?',
  },
];

const ASSISTANT_CHATTER_RE =
  /^(?:here(?:'s| is)\s+(?:the\s+)?(?:corrected|revised|cleaned|updated)|corrected(?:\s+transcript)?\s*:|transcript\s*:|output\s*:|sure[,!:\s]|certainly[,!:\s]|of course[,!:\s]|i(?:'m| am)\s+sorry|i\s+can(?:not|'t)\b|as\s+an\s+ai\b)/i;

const URL_RE = /https?:\/\/[^\s"'<>]+/gi;
const WIN_PATH_RE = /\b[A-Za-z]:\\[^\s"'<>]+/g;
const REL_OR_UNIX_PATH_RE = /(?:^|[\s(])((?:\.{0,2}\/|[A-Za-z0-9._-]+\/)[A-Za-z0-9._/-]+)/g;
const SNAKE_CASE_RE = /\b[A-Za-z0-9]+_[A-Za-z0-9_]+\b/g;
const CAMEL_CASE_RE = /\b[a-z]+[A-Z][A-Za-z0-9]*\b/g;
const CLI_FLAG_RE = /(?:^|\s)(--[A-Za-z0-9][A-Za-z0-9-]*)/g;
const NUMBER_TOKEN_RE = /\b\d+(?:[.,:/-]\d+)*\b/g;

export function isQwenCorrectorEnglish(language: string): boolean {
  return isHexCleanupEnglish(language);
}

export function isQwenCorrectorEligible(input: Pick<QwenCorrectorRequest, 'text' | 'language' | 'verbatim'>): boolean {
  if (input.verbatim) return false;
  if (!isQwenCorrectorEnglish(input.language)) return false;

  const trimmed = input.text.trim();
  if (!trimmed) return false;

  // Must contain at least one alphabetic word outside pure URLs/paths/code tokens.
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;

  const hasProseWord = tokens.some((token) => {
    if (/^https?:\/\//i.test(token)) return false;
    if (/^[A-Za-z]:\\/.test(token) || token.includes('/')) return false;
    if (token.startsWith('--') || token.includes('_')) return false;
    const core = token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    return /[A-Za-z]{2,}/.test(core);
  });

  return hasProseWord;
}

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

function charBigramSet(str: string): Set<string> {
  const s = str.toLowerCase().replace(/[^a-z0-9]/g, '');
  const set = new Set<string>();
  if (s.length < 2) {
    if (s) set.add(s);
    return set;
  }
  for (let i = 0; i < s.length - 1; i++) {
    set.add(s.slice(i, i + 2));
  }
  return set;
}

function bigramSimilarity(a: string, b: string): number {
  const sa = charBigramSet(a);
  const sb = charBigramSet(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let overlap = 0;
  for (const bg of sa) {
    if (sb.has(bg)) overlap++;
  }
  return (2 * overlap) / (sa.size + sb.size);
}

export function selectRelevantVocabulary(
  text: string,
  vocabularyTerms: readonly string[],
  maxTerms = 40
): string[] {
  if (!vocabularyTerms || vocabularyTerms.length === 0 || maxTerms <= 0) return [];

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of vocabularyTerms) {
    const term = raw.trim();
    if (!term || term.length < 2) continue;
    // Skip tiny <=2-char all-caps tokens that add prompt noise.
    if (term.length <= 2 && /^[A-Z0-9]+$/.test(term)) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(term);
  }

  if (deduped.length <= maxTerms) {
    return deduped;
  }

  const words = text.split(/\s+/).map(normalizeWord).filter((w) => w.length >= 2);
  const wordPairs: string[] = [];
  for (let i = 0; i + 1 < words.length; i++) {
    wordPairs.push(`${words[i]} ${words[i + 1]}`);
  }
  const spans = [...words, ...wordPairs];

  const scored = deduped.map((term, index) => {
    let bestSim = 0;
    const lowerTerm = term.toLowerCase();
    for (const span of spans) {
      if (span === lowerTerm) {
        bestSim = 1;
        break;
      }
      const sim = bigramSimilarity(span, lowerTerm);
      if (sim > bestSim) bestSim = sim;
    }
    return { term, bestSim, index };
  });

  scored.sort((a, b) => (b.bestSim !== a.bestSim ? b.bestSim - a.bestSim : a.index - b.index));
  return scored.slice(0, maxTerms).map((s) => s.term);
}

const MAX_CACHED_SYSTEM_VOCAB = 80;

function normalizeVocabTerms(vocabularyTerms: readonly string[]): string[] {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of vocabularyTerms) {
    const term = raw.trim();
    if (!term || term.length < 2) continue;
    // Skip tiny <=2-char all-caps tokens that add prompt noise.
    if (term.length <= 2 && /^[A-Z0-9]+$/.test(term)) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(term);
  }
  return deduped;
}

export function buildStableVocabularyPrefix(vocabularyTerms: readonly string[]): string[] {
  const deduped = normalizeVocabTerms(vocabularyTerms);
  // Deterministic alphabetical order guarantees 100% KV prompt-cache hits across dictations.
  deduped.sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
  return deduped.slice(0, MAX_CACHED_SYSTEM_VOCAB);
}

export function buildQwenCorrectorMessages(
  text: string,
  vocabularyTerms: readonly string[],
  dynamicVocabularyTerms?: readonly string[]
): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const allStable = normalizeVocabTerms(vocabularyTerms);
  const stableSorted = [...allStable].sort((a, b) =>
    a.localeCompare(b, 'en', { sensitivity: 'base' })
  );
  const cachedVocab = stableSorted.slice(0, MAX_CACHED_SYSTEM_VOCAB);
  const cachedKeys = new Set(cachedVocab.map((t) => t.toLowerCase()));

  // Overflow dictionary terms (>80) + active window title terms stay in the user turn
  // so the system prompt + core dictionary + few-shot prefix remains 100% KV-cache hot.
  const overflowPool = [
    ...stableSorted.slice(MAX_CACHED_SYSTEM_VOCAB),
    ...(dynamicVocabularyTerms ?? []),
  ].filter((t) => !cachedKeys.has(t.trim().toLowerCase()));
  const dynamicRelevant =
    overflowPool.length > 0 ? selectRelevantVocabulary(text, overflowPool, 12) : [];

  const systemContent =
    cachedVocab.length > 0
      ? `${SYSTEM_PROMPT}\nVocabulary: ${cachedVocab.join(', ')}`
      : SYSTEM_PROMPT;

  const userContent =
    dynamicRelevant.length > 0
      ? `Context vocabulary: ${dynamicRelevant.join(', ')}\nTranscript: ${text}`
      : `Transcript: ${text}`;

  return [
    { role: 'system', content: systemContent },
    ...FEW_SHOT_TURNS,
    { role: 'user', content: userContent },
  ];
}

function extractMatches(text: string, regex: RegExp, captureGroup = 0): string[] {
  const out: string[] = [];
  const re = new RegExp(regex.source, regex.flags);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const val = (captureGroup > 0 ? m[captureGroup] : m[0])?.trim();
    if (val) out.push(val);
  }
  return out;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripTrailingPunct(token: string): string {
  return token.replace(/[.,!?;:)\]]+$/g, '');
}

/**
 * Minimal technical cleanup applied even when the safety filter is bypassed:
 * strips control tokens / think blocks and outer wrapping quotes if input was unquoted.
 */
export function sanitizeRawLlmOutput(input: string, rawOutput: string): string | null {
  const inputTrimmed = input.trim();
  if (!inputTrimmed) return null;

  let out = rawOutput
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\/?think>/gi, '')
    .replace(/(?:<\|im_end\|>|<\|endoftext\|>)+$/g, '')
    .trim();
  if (!out) return null;

  const inputDoubleQuoted = inputTrimmed.startsWith('"') && inputTrimmed.endsWith('"');
  const inputSingleQuoted = inputTrimmed.startsWith("'") && inputTrimmed.endsWith("'");
  if (
    !inputDoubleQuoted &&
    out.startsWith('"') &&
    out.endsWith('"') &&
    out.length >= 2 &&
    !out.slice(1, -1).includes('"')
  ) {
    out = out.slice(1, -1).trim();
  } else if (
    !inputSingleQuoted &&
    out.startsWith("'") &&
    out.endsWith("'") &&
    out.length >= 2 &&
    !out.slice(1, -1).includes("'")
  ) {
    out = out.slice(1, -1).trim();
  }
  return out || null;
}

/**
 * Runs the legacy strict safety filter and returns the rejection reason string,
 * or null if the output would have passed. Used both by validateQwenCorrectionOutput
 * and as a shadow diagnostic during unfiltered evaluation.
 */
export function diagnoseSafetyFilter(
  input: string,
  rawOutput: string,
  protectedTerms?: readonly string[]
): { sanitized: string | null; reason: string | null } {
  const inputTrimmed = input.trim();
  if (!inputTrimmed) return { sanitized: null, reason: 'empty_input' };

  let out = rawOutput.trim();
  if (!out) return { sanitized: null, reason: 'empty_output' };

  if (/<\/?think>/i.test(out)) return { sanitized: null, reason: 'think_tag_leak' };

  out = out.replace(/(?:<\|im_end\|>|<\|endoftext\|>)+$/g, '').trim();
  if (!out) return { sanitized: null, reason: 'empty_after_strip' };

  const inputDoubleQuoted = inputTrimmed.startsWith('"') && inputTrimmed.endsWith('"');
  const inputSingleQuoted = inputTrimmed.startsWith("'") && inputTrimmed.endsWith("'");
  if (
    !inputDoubleQuoted &&
    out.startsWith('"') &&
    out.endsWith('"') &&
    out.length >= 2 &&
    !out.slice(1, -1).includes('"')
  ) {
    out = out.slice(1, -1).trim();
  } else if (
    !inputSingleQuoted &&
    out.startsWith("'") &&
    out.endsWith("'") &&
    out.length >= 2 &&
    !out.slice(1, -1).includes("'")
  ) {
    out = out.slice(1, -1).trim();
  }
  if (!out) return { sanitized: null, reason: 'empty_after_unquote' };

  if (out === inputTrimmed) return { sanitized: out, reason: null };

  if (ASSISTANT_CHATTER_RE.test(out) && !ASSISTANT_CHATTER_RE.test(inputTrimmed)) {
    return { sanitized: out, reason: 'assistant_chatter' };
  }

  if (!inputTrimmed.includes('`') && out.includes('`')) {
    return { sanitized: out, reason: 'markdown_backticks' };
  }

  if (!inputTrimmed.includes('\n') && out.includes('\n')) {
    return { sanitized: out, reason: 'newline_added' };
  }

  if (inputTrimmed.endsWith('?')) {
    if (!out.endsWith('?')) return { sanitized: out, reason: 'question_mark_dropped' };
    const lastQ = out.lastIndexOf('?');
    if (lastQ < out.length - 1) return { sanitized: out, reason: 'question_answered' };
  }

  const maxAllowedLen = Math.max(Math.ceil(inputTrimmed.length * 1.45) + 20, 64);
  if (out.length > maxAllowedLen) return { sanitized: out, reason: 'too_long' };
  if (inputTrimmed.length >= 12 && out.length < Math.floor(inputTrimmed.length * 0.55)) {
    return { sanitized: out, reason: 'too_short_55pct' };
  }

  const inputNumbers = extractMatches(inputTrimmed, NUMBER_TOKEN_RE);
  for (const num of inputNumbers) {
    if (!out.includes(num)) return { sanitized: out, reason: `number_changed:${num}` };
  }

  const protectedCodeTokens = [
    ...extractMatches(inputTrimmed, URL_RE).map(stripTrailingPunct),
    ...extractMatches(inputTrimmed, WIN_PATH_RE).map(stripTrailingPunct),
    ...extractMatches(inputTrimmed, REL_OR_UNIX_PATH_RE, 1).map(stripTrailingPunct),
    ...extractMatches(inputTrimmed, SNAKE_CASE_RE),
    ...extractMatches(inputTrimmed, CAMEL_CASE_RE),
    ...extractMatches(inputTrimmed, CLI_FLAG_RE, 1),
  ];
  for (const tok of protectedCodeTokens) {
    if (tok && !out.includes(tok)) {
      return { sanitized: out, reason: `code_token_changed:${tok}` };
    }
  }

  if (protectedTerms && protectedTerms.length > 0) {
    const outLower = out.toLowerCase();
    for (const rawTerm of protectedTerms) {
      const term = rawTerm.trim();
      if (term.length < 3) continue;
      const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(term)}(?![\\p{L}\\p{N}_])`, 'iu');
      if (re.test(inputTrimmed) && !outLower.includes(term.toLowerCase())) {
        return { sanitized: out, reason: `protected_term_dropped:${term}` };
      }
    }
  }

  const inWords = inputTrimmed.split(/\s+/).map(normalizeWord).filter(Boolean);
  const outWords = out.split(/\s+/).map(normalizeWord).filter(Boolean);
  if (outWords.length === 0) return { sanitized: out, reason: 'no_words' };

  if (inWords.length >= 4) {
    const outSet = new Set(outWords);
    let retained = 0;
    for (const w of inWords) {
      if (outSet.has(w)) {
        retained++;
        continue;
      }
      const hasCloseMatch = outWords.some(
        (ow) =>
          (w.length >= 3 && (ow.includes(w) || w.includes(ow))) ||
          bigramSimilarity(w, ow) >= 0.45
      );
      if (hasCloseMatch) {
        retained++;
      }
    }
    if (retained / inWords.length < 0.55) {
      return { sanitized: out, reason: 'word_retention_below_55pct' };
    }
  }

  return { sanitized: out, reason: null };
}

export function validateQwenCorrectionOutput(
  input: string,
  rawOutput: string,
  protectedTerms?: readonly string[]
): string | null {
  const { sanitized, reason } = diagnoseSafetyFilter(input, rawOutput, protectedTerms);
  return reason === null ? sanitized : null;
}

export function computeCorrectorTimeoutMs(text: string, baseTimeoutMs = DEFAULT_QWEN_CORRECTOR_TIMEOUT_MS): number {
  const extraChars = Math.max(0, text.trim().length - 250);
  if (extraChars === 0) return baseTimeoutMs;
  const scaled = baseTimeoutMs + Math.ceil(extraChars / 100) * 500;
  return Math.min(8000, scaled);
}

export class QwenCorrectorRunner {
  private readonly resourcesDir?: string;
  private readonly defaultTimeoutMs: number;
  private readonly bypassSafetyFilter: boolean;
  private readonly onStatusChange: (status: QwenCorrectorStatus) => void;
  private readonly getInitialVocabulary?: () => string[];
  private readonly resolvePathsFn: () => { binaryPath: string | null; modelPath: string | null };
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrlOverride?: string;

  private proc: ChildProcess | null = null;
  private baseUrl: string | null = null;
  private startPromise: Promise<boolean> | null = null;
  private stopGeneration = 0;
  private isStopping = false;
  private retryAfter = 0;
  private failures = 0;
  private lastGpuDeviceId = 'auto';
  private cachedDevice: {
    key: string;
    activeDeviceId: string;
    activeDeviceName: string;
    chosenDeviceId: string | null;
  } | null = null;
  private activeRequestAborts = new Set<AbortController>();
  private warmAbortController: AbortController | null = null;
  private status: QwenCorrectorStatus;

  constructor(options?: QwenCorrectorRunnerOptions) {
    this.resourcesDir = options?.resourcesDir;
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_QWEN_CORRECTOR_TIMEOUT_MS;
    this.bypassSafetyFilter = options?.bypassSafetyFilter ?? true;
    this.onStatusChange = options?.onStatusChange ?? (() => {});
    this.getInitialVocabulary = options?.getInitialVocabulary;
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.baseUrlOverride = options?.baseUrlOverride;
    this.resolvePathsFn =
      options?.resolvePaths ??
      (() => ({
        binaryPath: getLlamaServerBinaryPath(this.resourcesDir),
        modelPath: getQwenCorrectorModelPath(this.resourcesDir),
      }));

    const { binaryPath, modelPath } = this.resolvePathsFn();
    this.status = {
      modelName: modelPath
        ? path.basename(modelPath, path.extname(modelPath))
        : ARTIFACTS_META.qwenCorrector.modelName,
      modelPresent: modelPath !== null,
      runtimePresent: binaryPath !== null,
      worker: this.baseUrlOverride ? 'ready' : 'idle',
      activeDeviceId: 'auto',
      activeDeviceName: this.baseUrlOverride ? 'External Loopback' : 'Unselected',
    };
    if (this.baseUrlOverride) {
      this.baseUrl = this.baseUrlOverride;
    }
  }

  getStatus(): QwenCorrectorStatus {
    if (this.status.worker === 'idle' || this.status.worker === 'unhealthy') {
      const { binaryPath, modelPath } = this.resolvePathsFn();
      this.status = {
        ...this.status,
        modelName: modelPath
          ? path.basename(modelPath, path.extname(modelPath))
          : ARTIFACTS_META.qwenCorrector.modelName,
        runtimePresent: binaryPath !== null,
        modelPresent: modelPath !== null,
      };
    }
    return { ...this.status };
  }

  private updateStatus(patch: Partial<QwenCorrectorStatus>): void {
    this.status = { ...this.status, ...patch };
    try {
      this.onStatusChange(this.getStatus());
    } catch {
      // Never let status listener break runner
    }
  }

  private setWorkerState(worker: QwenCorrectorWorkerState, errorMessage?: string): void {
    this.updateStatus({ worker, errorMessage });
  }

  async startIfReady(gpuDeviceId = this.lastGpuDeviceId): Promise<boolean> {
    this.lastGpuDeviceId = gpuDeviceId || 'auto';

    if (this.baseUrlOverride) {
      this.baseUrl = this.baseUrlOverride;
      this.setWorkerState('ready', undefined);
      return true;
    }

    if (this.proc && this.proc.exitCode === null && this.baseUrl && this.status.worker === 'ready') {
      return true;
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    if (Date.now() < this.retryAfter) {
      return false;
    }

    const { binaryPath, modelPath } = this.resolvePathsFn();
    this.updateStatus({
      modelName: modelPath
        ? path.basename(modelPath, path.extname(modelPath))
        : ARTIFACTS_META.qwenCorrector.modelName,
      runtimePresent: binaryPath !== null,
      modelPresent: modelPath !== null,
    });
    if (!binaryPath || !modelPath) {
      this.setWorkerState(
        'idle',
        !binaryPath
          ? 'Local llama-server binary is missing.'
          : `Original ${ARTIFACTS_META.qwenCorrector.name} model file is missing.`
      );
      return false;
    }

    const generation = this.stopGeneration;
    this.startPromise = this.startInternal(binaryPath, modelPath, this.lastGpuDeviceId, generation)
      .finally(() => {
        this.startPromise = null;
      });
    return this.startPromise;
  }

  private async startInternal(
    binaryPath: string,
    modelPath: string,
    gpuDeviceId: string,
    generation: number
  ): Promise<boolean> {
    this.isStopping = false;
    this.setWorkerState('starting', undefined);

    const deviceCacheKey = `${binaryPath}::${gpuDeviceId || 'auto'}`;
    let activeDeviceId = gpuDeviceId || 'auto';
    let activeDeviceName = 'Default Device';
    let chosenDeviceId: string | null = null;
    if (this.cachedDevice && this.cachedDevice.key === deviceCacheKey) {
      activeDeviceId = this.cachedDevice.activeDeviceId;
      activeDeviceName = this.cachedDevice.activeDeviceName;
      chosenDeviceId = this.cachedDevice.chosenDeviceId;
    } else {
      try {
        const { stdout, stderr } = await execFileAsync(binaryPath, ['--list-devices'], {
          encoding: 'utf8',
          timeout: 10_000,
          windowsHide: true,
          env: withGpuRuntimeEnv(binaryPath),
        });
        const devices = parseDeviceListOutput(`${stdout ?? ''}\n${stderr ?? ''}`);
        const chosen = pickBestGpuDevice(devices, gpuDeviceId);
        if (chosen) {
          activeDeviceId = chosen.id;
          activeDeviceName = chosen.description;
          if (chosen.id !== 'auto') {
            chosenDeviceId = chosen.id;
          }
          this.cachedDevice = {
            key: deviceCacheKey,
            activeDeviceId,
            activeDeviceName,
            chosenDeviceId,
          };
        }
      } catch {
        // Fall back to default device
      }
    }

    if (generation !== this.stopGeneration) {
      return false;
    }

    this.updateStatus({ activeDeviceId, activeDeviceName });

    let port: number;
    try {
      port = await findFreePort('127.0.0.1');
    } catch (err) {
      this.backOff(err instanceof Error ? err.message : 'Failed to bind loopback port');
      return false;
    }

    if (generation !== this.stopGeneration) {
      return false;
    }

    const baseUrl = `http://127.0.0.1:${port}`;
    const args = [
      '-m',
      modelPath,
      '-ngl',
      '99',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--no-webui',
      '-c',
      '4096',
      '-ctk',
      'q8_0',
      '-ctv',
      'q8_0',
      '-b',
      '512',
      '-ub',
      '256',
      '-t',
      '2',
      '--parallel',
      '1',
      '--reasoning-budget',
      '0',
      '-fa',
      'on',
      '--no-cache-idle-slots',
      '--cache-ram',
      '0',
      '--no-warmup',
      '--spec-type',
      'ngram-simple',
      '--spec-ngram-simple-size-n',
      '3',
      '--spec-ngram-simple-size-m',
      '64',
      '--spec-ngram-simple-min-hits',
      '1',
    ];
    if (chosenDeviceId) {
      args.push('--device', chosenDeviceId);
    }

    let stderrTail = '';
    let proc: ChildProcess;
    try {
      proc = spawn(binaryPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: withGpuRuntimeEnv(binaryPath),
      });
    } catch (err) {
      this.backOff(err instanceof Error ? err.message : 'Failed to spawn llama-server');
      return false;
    }

    proc.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-3000);
    });
    proc.stdout?.on('data', (chunk: Buffer | string) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-3000);
    });

    this.proc = proc;
    this.baseUrl = baseUrl;

    let earlyExitError: Error | null = null;
    proc.once('exit', (code, signal) => {
      if (this.proc === proc) {
        this.proc = null;
        this.baseUrl = null;
      }
      if (!this.isStopping && generation === this.stopGeneration) {
        const msg = `Qwen corrector llama-server exited (code=${code}, signal=${signal})${stderrTail ? `: ${stderrTail.slice(-240)}` : ''}`;
        earlyExitError = new Error(msg);
        if (this.status.worker === 'ready' || this.status.worker === 'starting') {
          this.backOff(msg);
        }
      }
    });

    try {
      await this.waitForHealth(baseUrl, () => earlyExitError, generation);
      if (generation !== this.stopGeneration) {
        await killProcessTree(proc);
        return false;
      }
      this.failures = 0;
      this.retryAfter = 0;
      this.setWorkerState('ready', undefined);
      // Pre-warm KV prefix asynchronously only if no real request is already queued.
      if (this.activeRequestAborts.size === 0) {
        void this.warmPrefix(baseUrl, this.getInitialVocabulary?.() ?? []);
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.proc === proc) {
        this.proc = null;
        this.baseUrl = null;
      }
      await killProcessTree(proc);
      if (generation === this.stopGeneration && !this.isStopping) {
        this.backOff(msg);
      }
      return false;
    }
  }

  private async waitForHealth(
    baseUrl: string,
    getExitError: () => Error | null,
    generation: number,
    timeoutMs = STARTUP_TIMEOUT_MS
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (generation !== this.stopGeneration) {
        throw new Error('Cancelled');
      }
      const exitErr = getExitError();
      if (exitErr) throw exitErr;

      try {
        const res = await this.fetchImpl(`${baseUrl}/health`, {
          signal: AbortSignal.timeout(2000),
        });
        if (res.ok) {
          const data = (await res.json()) as { status?: string };
          if (data?.status === 'ok') return;
        }
      } catch {
        // Still booting
      }

      await new Promise((r) => setTimeout(r, HEALTH_POLL_INTERVAL_MS));
    }
    throw new Error('Timed out waiting for Qwen corrector llama-server /health');
  }

  private cancelWarmup(): void {
    if (this.warmAbortController) {
      try {
        this.warmAbortController.abort();
      } catch {
        // Ignore
      }
      this.warmAbortController = null;
    }
  }

  private async warmPrefix(baseUrl: string, vocabularyTerms: readonly string[]): Promise<void> {
    this.cancelWarmup();
    const ac = new AbortController();
    this.warmAbortController = ac;
    try {
      const messages = buildQwenCorrectorMessages('hello', vocabularyTerms);
      await this.fetchImpl(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.any([ac.signal, AbortSignal.timeout(10_000)]),
        body: JSON.stringify({
          messages,
          temperature: 0,
          max_tokens: 2,
          cache_prompt: true,
          chat_template_kwargs: { enable_thinking: false },
        }),
      });
    } catch {
      // Non-fatal: aborted by real dictation or timed out; next dictation populates KV cache.
    } finally {
      if (this.warmAbortController === ac) {
        this.warmAbortController = null;
      }
    }
  }

  /** Pre-warms the KV prompt cache after dictionary updates so the next dictation hits 100% cache. */
  async warmVocabulary(vocabularyTerms: readonly string[]): Promise<void> {
    if (this.status.worker !== 'ready' || !this.baseUrl) return;
    await this.warmPrefix(this.baseUrl, vocabularyTerms);
  }

  private backOff(errorMessage: string): void {
    this.retryAfter = Date.now() + Math.min(5000, 250 * 2 ** this.failures++);
    this.setWorkerState('unhealthy', errorMessage);
  }

  async restart(gpuDeviceId = this.lastGpuDeviceId): Promise<boolean> {
    await this.stop();
    return this.startIfReady(gpuDeviceId);
  }

  async stop(): Promise<void> {
    this.stopGeneration++;
    this.isStopping = true;
    this.retryAfter = 0;
    this.failures = 0;

    this.cancelWarmup();
    for (const ac of this.activeRequestAborts) {
      try {
        ac.abort();
      } catch {
        // Ignore
      }
    }
    this.activeRequestAborts.clear();

    const proc = this.proc;
    this.proc = null;
    if (!this.baseUrlOverride) {
      this.baseUrl = null;
    }

    if (proc) {
      await killProcessTree(proc);
    }

    const { binaryPath, modelPath } = this.resolvePathsFn();
    this.updateStatus({
      runtimePresent: binaryPath !== null,
      modelPresent: modelPath !== null,
      worker: this.baseUrlOverride ? 'ready' : 'idle',
      errorMessage: undefined,
    });
  }

  async correct(request: QwenCorrectorRequest): Promise<string> {
    const detailed = await this.correctDetailed(request);
    return detailed.text;
  }

  async correctDetailed(request: QwenCorrectorRequest): Promise<QwenCorrectorResult> {
    const startedAt = Date.now();
    const modelName = this.status.modelName;

    if (!isQwenCorrectorEligible(request)) {
      return {
        text: request.text,
        rawOutput: null,
        status: 'skipped',
        latencyMs: 0,
        bootWaitMs: 0,
        modelName,
        shadowFilterReason: null,
      };
    }

    if (request.signal?.aborted) {
      return {
        text: request.text,
        rawOutput: null,
        status: 'aborted',
        latencyMs: 0,
        bootWaitMs: 0,
        modelName,
        shadowFilterReason: null,
      };
    }

    // Never let a background dummy warmup block a real dictation on --parallel 1.
    this.cancelWarmup();

    const timeoutMs =
      request.timeoutMs ?? computeCorrectorTimeoutMs(request.text, this.defaultTimeoutMs);
    const deadlineAt = Date.now() + timeoutMs;
    let bootWaitMs = 0;

    if ((this.status.worker !== 'ready' || !this.baseUrl) && !this.baseUrlOverride) {
      const bootStart = Date.now();
      const startPromise = this.startIfReady(this.lastGpuDeviceId);
      const waitBudget = Math.max(0, deadlineAt - Date.now());
      if (waitBudget > 0) {
        const booted = await new Promise<boolean>((resolve) => {
          let settled = false;
          const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            request.signal?.removeEventListener('abort', onAbort);
            resolve(ok);
          };
          const onAbort = () => finish(false);
          const timer = setTimeout(() => finish(false), waitBudget);
          request.signal?.addEventListener('abort', onAbort, { once: true });
          startPromise.then(finish, () => finish(false));
        });
        bootWaitMs = Date.now() - bootStart;
        // Cancel any warmup that startInternal might have kicked off right as it became ready.
        this.cancelWarmup();
        if (!booted || request.signal?.aborted) {
          return {
            text: request.text,
            rawOutput: null,
            status: request.signal?.aborted ? 'aborted' : 'timed_out',
            latencyMs: Date.now() - startedAt,
            bootWaitMs,
            modelName: this.status.modelName,
            shadowFilterReason: null,
            errorMessage: request.signal?.aborted ? 'aborted' : 'worker boot wait timed out',
          };
        }
      }
    }

    const baseUrl = this.baseUrl;
    if (this.status.worker !== 'ready' || !baseUrl) {
      return {
        text: request.text,
        rawOutput: null,
        status: 'error',
        latencyMs: Date.now() - startedAt,
        bootWaitMs,
        modelName: this.status.modelName,
        shadowFilterReason: null,
        errorMessage: this.status.errorMessage ?? 'worker not ready',
      };
    }

    const remainingTimeoutMs = Math.max(250, deadlineAt - Date.now());
    const localAbort = new AbortController();
    this.activeRequestAborts.add(localAbort);

    const timeoutSignal = AbortSignal.timeout(remainingTimeoutMs);
    const signals: AbortSignal[] = [localAbort.signal, timeoutSignal];
    if (request.signal) {
      signals.push(request.signal);
    }
    const combinedSignal = AbortSignal.any(signals);

    const messages = buildQwenCorrectorMessages(
      request.text,
      request.vocabularyTerms,
      request.dynamicVocabularyTerms
    );
    const maxTokens = Math.min(1024, Math.max(32, Math.ceil(request.text.length / 2.0) + 32));
    const body: Record<string, unknown> = {
      messages,
      temperature: 0,
      max_tokens: maxTokens,
      cache_prompt: true,
      chat_template_kwargs: { enable_thinking: false },
    };
    if (!request.text.includes('\n')) {
      body.stop = ['\n'];
    }

    try {
      const res = await this.fetchImpl(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: combinedSignal,
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        return {
          text: request.text,
          rawOutput: null,
          status: 'http_error',
          latencyMs: Date.now() - startedAt,
          bootWaitMs,
          modelName: this.status.modelName,
          shadowFilterReason: null,
          errorMessage: `HTTP ${res.status}`,
        };
      }

      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      const rawContent = data.choices?.[0]?.message?.content;
      if (typeof rawContent !== 'string') {
        return {
          text: request.text,
          rawOutput: null,
          status: 'empty',
          latencyMs: Date.now() - startedAt,
          bootWaitMs,
          modelName: this.status.modelName,
          shadowFilterReason: null,
        };
      }

      const shadow = diagnoseSafetyFilter(request.text, rawContent, request.protectedTerms);
      const sanitized = sanitizeRawLlmOutput(request.text, rawContent);
      if (!sanitized) {
        return {
          text: request.text,
          rawOutput: rawContent,
          status: 'empty',
          latencyMs: Date.now() - startedAt,
          bootWaitMs,
          modelName: this.status.modelName,
          shadowFilterReason: shadow.reason,
        };
      }

      if (!this.bypassSafetyFilter && shadow.reason !== null) {
        return {
          text: request.text,
          rawOutput: rawContent,
          status: 'rejected_by_filter',
          latencyMs: Date.now() - startedAt,
          bootWaitMs,
          modelName: this.status.modelName,
          shadowFilterReason: shadow.reason,
        };
      }

      const unchanged = sanitized === request.text.trim();
      return {
        text: sanitized,
        rawOutput: rawContent,
        status: unchanged ? 'unchanged' : 'applied',
        latencyMs: Date.now() - startedAt,
        bootWaitMs,
        modelName: this.status.modelName,
        shadowFilterReason: shadow.reason,
      };
    } catch (err) {
      const timedOut = timeoutSignal.aborted && !request.signal?.aborted;
      const aborted = Boolean(request.signal?.aborted || localAbort.signal.aborted);
      return {
        text: request.text,
        rawOutput: null,
        status: timedOut ? 'timed_out' : aborted ? 'aborted' : 'error',
        latencyMs: Date.now() - startedAt,
        bootWaitMs,
        modelName: this.status.modelName,
        shadowFilterReason: null,
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.activeRequestAborts.delete(localAbort);
    }
  }
}
