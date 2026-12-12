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
  'You are a surgical English ASR transcript corrector.',
  'Fix ONLY clear speech-recognition errors: misheard words, homophones, split or merged technical terms, capitalization of known vocabulary or proper nouns, and obvious missing punctuation.',
  'Use the exact spelling from Vocabulary when it clearly matches a misheard word or phrase.',
  'Preserve the speaker\'s exact wording, sentence order, tone, questions, names, numbers, dates, units, URLs, file paths, CLI commands, and code identifiers.',
  'NEVER answer questions, paraphrase, expand, summarize, explain, duplicate words, or add commentary.',
  'Do NOT add markdown formatting, backticks, or quotes.',
  'If the transcript is already accurate or you are unsure, return it unchanged.',
  'Output ONLY the corrected transcript text.',
].join(' ');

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
): Array<{ role: 'system' | 'user'; content: string }> {
  const allStable = normalizeVocabTerms(vocabularyTerms);
  const stableSorted = [...allStable].sort((a, b) =>
    a.localeCompare(b, 'en', { sensitivity: 'base' })
  );
  const cachedVocab = stableSorted.slice(0, MAX_CACHED_SYSTEM_VOCAB);
  const cachedKeys = new Set(cachedVocab.map((t) => t.toLowerCase()));

  // Overflow dictionary terms (>80) + active window title terms stay in the user turn
  // so the system prompt + core dictionary prefix remains 100% KV-cache hot.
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

export function validateQwenCorrectionOutput(
  input: string,
  rawOutput: string,
  protectedTerms?: readonly string[]
): string | null {
  const inputTrimmed = input.trim();
  if (!inputTrimmed) return null;

  let out = rawOutput.trim();
  if (!out) return null;

  // Reject any thinking tag leakage.
  if (/<\/?think>/i.test(out)) return null;

  // Strip special end-of-turn markers if leaked.
  out = out.replace(/(?:<\|im_end\|>|<\|endoftext\|>)+$/g, '').trim();
  if (!out) return null;

  // Strip a single outer pair of wrapping quotes ONLY if the input wasn't wrapped in them.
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
  if (!out) return null;

  // Fast-path: identical output is always valid.
  if (out === inputTrimmed) return out;

  // Reject assistant meta-chatter / refusals unless input started the same way.
  if (ASSISTANT_CHATTER_RE.test(out) && !ASSISTANT_CHATTER_RE.test(inputTrimmed)) {
    return null;
  }

  // Reject added markdown backticks / code fences if input had none.
  if (!inputTrimmed.includes('`') && out.includes('`')) {
    return null;
  }

  // Reject multi-line expansion if input was single-line.
  if (!inputTrimmed.includes('\n') && out.includes('\n')) {
    return null;
  }

  // Protect questions from being answered or turned into statements.
  if (inputTrimmed.endsWith('?')) {
    if (!out.endsWith('?')) return null;
    const lastQ = out.lastIndexOf('?');
    if (lastQ < out.length - 1) return null;
  }

  // Length ratio sanity bounds.
  const maxAllowedLen = Math.max(Math.ceil(inputTrimmed.length * 1.45) + 20, 64);
  if (out.length > maxAllowedLen) return null;
  if (inputTrimmed.length >= 12 && out.length < Math.floor(inputTrimmed.length * 0.55)) {
    return null;
  }

  // Protect all numeric tokens present in input.
  const inputNumbers = extractMatches(inputTrimmed, NUMBER_TOKEN_RE);
  for (const num of inputNumbers) {
    if (!out.includes(num)) return null;
  }

  // Protect URLs, file paths, snake_case, camelCase code identifiers, and CLI flags.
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
      return null;
    }
  }

  // Protect terms that already appeared verbatim (case-insensitive) in input (e.g. inline snippet triggers, canonical dictionary terms).
  if (protectedTerms && protectedTerms.length > 0) {
    const outLower = out.toLowerCase();
    for (const rawTerm of protectedTerms) {
      const term = rawTerm.trim();
      if (term.length < 3) continue;
      const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(term)}(?![\\p{L}\\p{N}_])`, 'iu');
      if (re.test(inputTrimmed) && !outLower.includes(term.toLowerCase())) {
        return null;
      }
    }
  }

  // Word-level retention check to prevent paraphrasing or answering questions.
  const inWords = inputTrimmed.split(/\s+/).map(normalizeWord).filter(Boolean);
  const outWords = out.split(/\s+/).map(normalizeWord).filter(Boolean);
  if (outWords.length === 0) return null;

  if (inWords.length >= 4) {
    const outSet = new Set(outWords);
    let retained = 0;
    for (const w of inWords) {
      if (outSet.has(w)) {
        retained++;
        continue;
      }
      // Allow surgical fixes (e.g., "sooto" -> "Soto", "pie"+"test" -> "pytest") where a similar or containing token exists.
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
      return null;
    }
  }

  return out;
}

export class QwenCorrectorRunner {
  private readonly resourcesDir?: string;
  private readonly defaultTimeoutMs: number;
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
  private status: QwenCorrectorStatus;

  constructor(options?: QwenCorrectorRunnerOptions) {
    this.resourcesDir = options?.resourcesDir;
    this.defaultTimeoutMs = options?.defaultTimeoutMs ?? DEFAULT_QWEN_CORRECTOR_TIMEOUT_MS;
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
      modelName: ARTIFACTS_META.qwenCorrector.modelName,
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
      '1024',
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
      '1',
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

  private async warmPrefix(baseUrl: string, vocabularyTerms: readonly string[]): Promise<void> {
    try {
      const messages = buildQwenCorrectorMessages('hello', vocabularyTerms);
      await this.fetchImpl(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({
          messages,
          temperature: 0,
          max_tokens: 4,
          cache_prompt: true,
          chat_template_kwargs: { enable_thinking: false },
        }),
      });
    } catch {
      // Non-fatal: next real dictation will populate KV cache normally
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
    if (!isQwenCorrectorEligible(request) || request.signal?.aborted) {
      return request.text;
    }

    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
    const deadlineAt = Date.now() + timeoutMs;

    if ((this.status.worker !== 'ready' || !this.baseUrl) && !this.baseUrlOverride) {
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
        if (!booted || request.signal?.aborted) {
          return request.text;
        }
      }
    }

    const baseUrl = this.baseUrl;
    if (this.status.worker !== 'ready' || !baseUrl) {
      return request.text;
    }

    const remainingTimeoutMs = Math.max(250, deadlineAt - Date.now());
    const localAbort = new AbortController();
    this.activeRequestAborts.add(localAbort);

    const signals: AbortSignal[] = [localAbort.signal, AbortSignal.timeout(remainingTimeoutMs)];
    if (request.signal) {
      signals.push(request.signal);
    }
    const combinedSignal = AbortSignal.any(signals);

    const messages = buildQwenCorrectorMessages(
      request.text,
      request.vocabularyTerms,
      request.dynamicVocabularyTerms
    );
    const maxTokens = Math.min(512, Math.max(32, Math.ceil(request.text.length / 2.2) + 24));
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
        return request.text;
      }

      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
      };
      const rawContent = data.choices?.[0]?.message?.content;
      if (typeof rawContent !== 'string') {
        return request.text;
      }

      const validated = validateQwenCorrectionOutput(
        request.text,
        rawContent,
        request.protectedTerms
      );
      return validated ?? request.text;
    } catch {
      return request.text;
    } finally {
      this.activeRequestAborts.delete(localAbort);
    }
  }
}
