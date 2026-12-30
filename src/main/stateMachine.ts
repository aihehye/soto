import crypto from 'node:crypto';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { DICTATION_DEBOUNCE_MS, DOUBLE_TAP_WINDOW_MS, MAX_RECORDING_STOP_MS, MAX_RECORDING_WARN_MS } from '../shared/defaults.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { runTextPipeline, runTextPipelineWithPostProcessing, type TextPipelineOptions } from './pipeline/textPipeline.ts';
import type { HexCleanupRequest } from './pipeline/hexCleanupRunner';
import type { LlmEvalLogger } from './pipeline/llmEvalLogger';
import type { QwenCorrectorRequest, QwenCorrectorResult } from './pipeline/qwenCorrector';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { extractCorrectionsFromObservation, recordCorrectionSighting, scheduleCorrectionWatch, shouldAutoPromoteCorrection, type CorrectionCandidate } from './pipeline/correctionWatcher.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { fixKeyboardTypos } from './pipeline/typoFixer.ts';
import type {
  AppSettings,
  DictionaryEntry,
  HistoryEntry,
  HudLearnedNotice,
  HudPayload,
  HudVisualState,
  MicProfile,
  SoundSlot,
} from '../shared/types';
import type { AsrBackend } from './asr/types';
import type { ForegroundAppInfo, NativeEditObservedEvent, PlatformBridge } from './platform/types';
import type { CorpusStore } from './storage/corpusStore';
import type { AppDatabase } from './storage/db';
import type { RecordingStore } from './storage/recordingStore';

export interface StateMachineDeps {
  getSettings: () => AppSettings;
  platform: PlatformBridge;
  asr: AsrBackend;
  db: AppDatabase;
  neuralCleanup?: (request: HexCleanupRequest) => Promise<string>;
  qwenCorrector?: (request: QwenCorrectorRequest) => Promise<string | QwenCorrectorResult>;
  llmEvalLogger?: Pick<LlmEvalLogger, 'logDictation' | 'logUserEdit'>;
  corpusStore?: Pick<CorpusStore, 'saveClip'>;
  recordingStore?: Pick<RecordingStore, 'saveWav' | 'resolveExisting'>;
  sendHudState: (payload: HudPayload) => void;
  sendRecordCommand: (cmd: {
    action: 'start' | 'stop' | 'cancel';
    sessionId: string;
    deviceId: string;
    whisperMode: boolean;
    micProfile?: MicProfile;
    skipPreflight?: boolean;
  }) => void;
  playSound: (slot: SoundSlot) => void;
  onHistoryAdded: (entry: HistoryEntry) => void;
  onLastRecordingSaved?: (filePath: string) => void;
  onSuggestionsUpdated?: () => void;
  onDictionaryChanged?: () => void;
  getExtraExcludePids?: () => number[];
  /** Invoked on dictation start so idle-unloaded AI workers pre-warm in parallel while speaking. */
  onPrewarmWorkers?: () => void;
  /** Invoked when dictation returns to idle so AI workers can unload after inactivity. */
  onDictationIdle?: () => void;
}

export interface AudioSubmitPayload {
  sessionId: string;
  wavBuffer: Buffer;
  opusBuffer?: Buffer;
  reusePreflightSeq?: number;
  speechDurationMs: number;
  totalDurationMs: number;
  isSilent?: boolean;
  error?: string;
}

export interface AudioPreflightPayload {
  sessionId: string;
  preflightSeq: number;
  wavBuffer: Buffer;
  speechDurationMs: number;
  totalDurationMs: number;
}

interface DictationInferenceResult {
  rawText: string;
  detectedLanguage?: string;
  asrUsage?: { promptTokens: number; completionTokens: number; totalTokens: number; estimated?: boolean };
  trace: ReturnType<typeof runTextPipeline>;
  useQwenCorrector: boolean;
}

interface ActivePreflight {
  sessionId: string;
  seq: number;
  abortController: AbortController;
  promise: Promise<DictationInferenceResult | null>;
}

const ERROR_RESET_DELAY_MS = 3500;
const FALLBACK_APP: ForegroundAppInfo = {
  processName: '',
  title: '',
  isTerminal: false,
};

const WINDOW_TITLE_STOPWORDS = new Set([
  'administrator', 'application', 'browser', 'chrome', 'code', 'command', 'default', 'desktop',
  'document', 'edge', 'edit', 'explorer', 'file', 'firefox', 'google', 'help', 'home', 'inbox',
  'microsoft', 'mozilla', 'new', 'open', 'page', 'personal', 'powershell', 'profile', 'prompt',
  'save', 'search', 'settings', 'studio', 'tab', 'terminal', 'untitled', 'view', 'visual',
  'window', 'windows', 'work',
]);

/**
 * Extracts up to `maxTokens` capitalized / CamelCase proper nouns (len >= 4)
 * from an active window title (e.g., "T3Code", "Antigravity", "Omarchy", "Neon").
 */
export function extractWindowContextTokens(windowTitle: string, maxTokens = 10): string[] {
  if (!windowTitle || maxTokens <= 0) return [];

  const tokens: string[] = [];
  const seen = new Set<string>();
  const matches = windowTitle.match(/\b[A-Z][A-Za-z0-9]{3,}\b/g);
  if (!matches) return [];

  for (const raw of matches) {
    const lower = raw.toLowerCase();
    if (WINDOW_TITLE_STOPWORDS.has(lower)) continue;
    // Skip pure ALL-CAPS short/generic acronyms
    if (raw.length <= 3 && raw === raw.toUpperCase()) continue;
    if (seen.has(lower)) continue;
    seen.add(lower);
    tokens.push(raw);
    if (tokens.length >= maxTokens) break;
  }

  return tokens;
}

/**
 * Builds deduplicated ASR vocabulary hints from enabled dictionary entries
 * (excluding <=3-char ALL-CAPS acronyms that over-bias the neural prompt)
 * plus up to 10 proper nouns extracted from the active window title.
 */
export function buildDictionaryContextHints(
  dictionary: ReadonlyArray<Pick<DictionaryEntry, 'enabled' | 'phrase' | 'replacement'>>,
  windowTitle?: string
): string[] {
  const seen = new Set<string>();
  const hints: string[] = [];

  for (const entry of dictionary) {
    if (!entry.enabled) continue;
    const hint = entry.replacement?.trim() || entry.phrase.trim();
    if (!hint) continue;

    // Exclude <= 3 char ALL-CAPS acronyms (UI, UX, CLI, API, CPU, GPU, SSH, SQL)
    // from the neural Vocabulary: prompt; textPipeline.ts still replaces them deterministically.
    if (hint.length <= 3 && /^[A-Z0-9]+$/.test(hint) && /[A-Z]/.test(hint)) {
      continue;
    }

    const normalized = hint.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    hints.push(hint);
  }

  if (windowTitle) {
    for (const token of extractWindowContextTokens(windowTitle, 10)) {
      const normalized = token.toLowerCase();
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      hints.push(token);
    }
  }

  return hints;
}

/**
 * Detects when an ASR model hallucinates the injected `Vocabulary: ...` system prompt
 * on silent or near-silent audio instead of transcribing real speech.
 */
export function isDictionaryHintEcho(
  rawText: string,
  contextHints: readonly string[] | undefined,
  speechDurationMs: number
): boolean {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return false;
  }

  if (/^vocabulary\s*:/i.test(trimmed)) {
    return true;
  }

  if (!contextHints || contextHints.length === 0) {
    return false;
  }

  if (speechDurationMs >= 250) {
    return false;
  }

  const hintSet = new Set(
    contextHints
      .map((h) => h.trim().toLowerCase().replace(/[.!?]+$/g, ''))
      .filter(Boolean)
  );
  if (hintSet.size === 0) return false;

  const parts = trimmed
    .split(/[,;\n]+/)
    .map((p) => p.trim().toLowerCase().replace(/[.!?]+$/g, ''))
    .filter(Boolean);

  return parts.length >= 2 && parts.every((p) => hintSet.has(p));
}

export class DictationStateMachine {
  private readonly deps: StateMachineDeps;
  private state: HudVisualState;
  private isHovering = false;
  private sessionId: string | null = null;
  private recordingStartedAt: number | null = null;
  private lastTapAt = 0;
  private shortTapStreak = 0;
  private popoStartedByPttDoubleTap = false;
  private lastPopoStoppedByPttAt = 0;
  private lastAudioPathTapAt = 0;
  private audioPathShortTapStreak = 0;
  private audioPathPopoStartedByPttDoubleTap = false;
  private lastAudioPathPopoStoppedByPttAt = 0;
  private activeForegroundApp: ForegroundAppInfo | null = null;
  private foregroundAppPromise: Promise<ForegroundAppInfo> | null = null;
  private warnTimer: ReturnType<typeof setTimeout> | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private errorResetTimer: ReturnType<typeof setTimeout> | null = null;
  private suggestionToastTimer: ReturnType<typeof setTimeout> | null = null;
  private learnedNoticeTimer: ReturnType<typeof setTimeout> | null = null;
  private activeLearnedNotice: HudLearnedNotice | null = null;
  private learnedNoticePaused = false;
  private activePasteWatch: {
    pasteId: string;
    historyId: string;
    pastedText: string;
    appName: string;
  } | null = null;
  private autoLearnUndoOps = new Map<string, string[]>();
  private suggestedNoticeOps = new Map<string, string[]>();
  private audioMutedByUs = false;
  private mediaPausedByUs = false;
  private muteChain: Promise<void> = Promise.resolve();
  private processingAbortController: AbortController | null = null;
  private activePreflight: ActivePreflight | null = null;
  private pendingCorpusBySession = new Map<string, Buffer>();
  private completedHistoryBySession = new Map<string, string>();
  private audioFileSessionIds = new Set<string>();
  private pendingOutputMode: 'dictation' | 'audio-file' = 'dictation';
  private recordingSaveSeq = 0;
  private latestAppliedRecordingSeq = 0;
  private handsFreeEnterHookActive = false;
  private disposed = false;

  constructor(deps: StateMachineDeps) {
    this.deps = deps;
    this.state = this.computeIdleState();
  }

  getState(): HudVisualState {
    return this.state;
  }

  getCurrentPayload(): HudPayload {
    const settings = this.deps.getSettings();
    return {
      state: this.state,
      dockPosition: settings.dockPosition,
      pushToTalkLabel: settings.shortcuts.pushToTalk,
      handsFreeLabel: settings.shortcuts.handsFree,
      outputMode: this.pendingOutputMode,
      microphoneDeviceId: settings.microphoneDeviceId,
      micProfile: settings.micProfile,
      learnedNotice: this.activeLearnedNotice ?? undefined,
      recordingStartedAt: this.recordingStartedAt ?? undefined,
    };
  }

  private computeIdleState(): HudVisualState {
    const settings = this.deps.getSettings();
    if (this.isHovering && !settings.hideFlowBarWhenIdle) {
      return 'ready';
    }
    return settings.hideFlowBarWhenIdle ? 'hidden' : 'resting';
  }

  private isIdleState(state: HudVisualState = this.state): boolean {
    return state === 'hidden' || state === 'resting' || state === 'ready';
  }

  private clearSessionTimers(): void {
    if (this.warnTimer) {
      clearTimeout(this.warnTimer);
      this.warnTimer = null;
    }
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
  }

  private clearErrorResetTimer(): void {
    if (this.errorResetTimer) {
      clearTimeout(this.errorResetTimer);
      this.errorResetTimer = null;
    }
  }

  private clearSuggestionToastTimer(): void {
    if (this.suggestionToastTimer) {
      clearTimeout(this.suggestionToastTimer);
      this.suggestionToastTimer = null;
    }
  }

  private clearLearnedNoticeTimer(): void {
    if (this.learnedNoticeTimer) {
      clearTimeout(this.learnedNoticeTimer);
      this.learnedNoticeTimer = null;
    }
  }

  private scheduleLearnedNoticeDismiss(durationMs: number): void {
    this.clearLearnedNoticeTimer();
    const noticeId = this.activeLearnedNotice?.id;
    if (!noticeId) return;
    // Slight grace buffer so the renderer progress bar reaches 100% cleanly before teardown
    this.learnedNoticeTimer = setTimeout(() => {
      this.learnedNoticeTimer = null;
      if (this.disposed || this.learnedNoticePaused) return;
      if (this.activeLearnedNotice?.id === noticeId) {
        this.activeLearnedNotice = null;
        this.emitHudState();
      }
    }, durationMs + 120);
  }

  private showLearnedNotice(notice: HudLearnedNotice): void {
    if (this.disposed) return;
    this.clearSuggestionToastTimer();
    this.activeLearnedNotice = notice;
    this.learnedNoticePaused = false;
    this.emitHudState();
    this.scheduleLearnedNoticeDismiss(notice.durationMs);
  }

  dismissLearnedNotice(operationId?: string): void {
    if (this.disposed || !this.activeLearnedNotice) return;
    if (operationId && this.activeLearnedNotice.id !== operationId) return;
    this.clearLearnedNoticeTimer();
    this.activeLearnedNotice = null;
    this.learnedNoticePaused = false;
    this.emitHudState();
  }

  setNoticeHoverPaused(paused: boolean): void {
    if (this.disposed || !this.activeLearnedNotice) return;
    this.learnedNoticePaused = paused;
    if (paused) {
      this.clearLearnedNoticeTimer();
    } else {
      this.scheduleLearnedNoticeDismiss(Math.min(this.activeLearnedNotice.durationMs, 3500));
    }
  }

  undoAutoLearned(operationId: string): number {
    if (this.disposed || !operationId) return 0;
    const entryIds = this.autoLearnUndoOps.get(operationId);
    this.autoLearnUndoOps.delete(operationId);
    let removed = 0;
    if (entryIds && entryIds.length > 0) {
      for (const id of entryIds) {
        this.deps.db.deleteDictionary(id);
        removed++;
      }
    }
    if (this.activeLearnedNotice?.id === operationId) {
      this.clearLearnedNoticeTimer();
      this.activeLearnedNotice = null;
      this.learnedNoticePaused = false;
      this.emitHudState();
    }
    if (removed > 0) {
      this.deps.onSuggestionsUpdated?.();
      this.deps.onDictionaryChanged?.();
    }
    return removed;
  }

  acceptSuggestedNotice(operationId: string): number {
    if (this.disposed || !operationId) return 0;
    const suggestionIds = this.suggestedNoticeOps.get(operationId);
    this.suggestedNoticeOps.delete(operationId);
    let accepted = 0;
    if (suggestionIds && suggestionIds.length > 0) {
      for (const id of suggestionIds) {
        if (this.deps.db.acceptDictionarySuggestion(id)) {
          accepted++;
        }
      }
    }
    if (this.activeLearnedNotice?.id === operationId) {
      this.clearLearnedNoticeTimer();
      this.activeLearnedNotice = null;
      this.learnedNoticePaused = false;
      this.emitHudState();
    }
    if (accepted > 0) {
      this.deps.playSound('success');
      this.deps.onSuggestionsUpdated?.();
      this.deps.onDictionaryChanged?.();
    }
    return accepted;
  }

  private processCorrectionCandidates(
    candidates: CorrectionCandidate[],
    appName: string
  ): void {
    if (this.disposed || candidates.length === 0) return;

    const existingDict = this.deps.db.listDictionary();
    const existingPhraseSet = new Set(
      existingDict.map((d) => d.phrase.trim().toLowerCase())
    );
    const existingReplacementSet = new Set(
      existingDict
        .map((d) => (d.replacement ?? d.phrase).trim().toLowerCase())
        .filter(Boolean)
    );

    const autoAddedEntries: DictionaryEntry[] = [];
    const suggestedTerms: string[] = [];
    const suggestedIds: string[] = [];

    for (const candidate of candidates) {
      const phrase = candidate.phrase.trim();
      const replacement = candidate.replacement.trim();
      if (!phrase || !replacement || phrase === replacement) continue;

      const phraseLower = phrase.toLowerCase();
      const replacementLower = replacement.toLowerCase();
      const isCasingOnly = phraseLower === replacementLower;

      const seenCount = recordCorrectionSighting(phrase, replacement);
      const autoPromote = shouldAutoPromoteCorrection(phrase, replacement, seenCount);

      if (autoPromote) {
        if (existingPhraseSet.has(phraseLower)) continue;
        if (isCasingOnly && existingReplacementSet.has(replacementLower)) continue;

        const saved = this.deps.db.upsertDictionary({
          phrase: isCasingOnly ? phraseLower : phrase,
          replacement,
          enabled: true,
        });
        existingPhraseSet.add(saved.phrase.trim().toLowerCase());
        existingReplacementSet.add((saved.replacement ?? saved.phrase).trim().toLowerCase());
        autoAddedEntries.push(saved);
        continue;
      }

      if (isCasingOnly) continue;
      const created = this.deps.db.addDictionarySuggestion({
        phrase,
        replacement,
        appName,
      });
      if (created) {
        suggestedIds.push(created.id);
        suggestedTerms.push(created.replacement);
      }
    }

    if (autoAddedEntries.length > 0) {
      const opId = crypto.randomUUID();
      this.autoLearnUndoOps.set(
        opId,
        autoAddedEntries.map((e) => e.id)
      );
      while (this.autoLearnUndoOps.size > 50) {
        const oldest = this.autoLearnUndoOps.keys().next().value;
        if (!oldest) break;
        this.autoLearnUndoOps.delete(oldest);
      }
      this.deps.playSound('achievement');
      this.deps.onSuggestionsUpdated?.();
      this.deps.onDictionaryChanged?.();
      this.showLearnedNotice({
        id: opId,
        kind: 'auto-added',
        terms: autoAddedEntries.map((e) => e.replacement || e.phrase),
        durationMs: 6000,
      });
      return;
    }

    if (suggestedIds.length > 0) {
      const opId = crypto.randomUUID();
      this.suggestedNoticeOps.set(opId, suggestedIds);
      while (this.suggestedNoticeOps.size > 50) {
        const oldest = this.suggestedNoticeOps.keys().next().value;
        if (!oldest) break;
        this.suggestedNoticeOps.delete(oldest);
      }
      this.deps.onSuggestionsUpdated?.();
      this.showLearnedNotice({
        id: opId,
        kind: 'suggested',
        terms: suggestedTerms,
        durationMs: 6500,
      });
    }
  }

  handleNativeEditObserved(event: NativeEditObservedEvent): void {
    if (this.disposed) return;
    const watch = this.activePasteWatch;
    if (!watch || (event.pasteId && watch.pasteId !== event.pasteId)) {
      return;
    }
    this.activePasteWatch = null;

    const { correctedText, candidates } = extractCorrectionsFromObservation({
      pastedText: watch.pastedText,
      initialText: event.initialText,
      finalText: event.finalText,
    });

    if (correctedText && watch.historyId) {
      this.deps.db.setHistoryCorrectedText(watch.historyId, correctedText);
      this.deps.llmEvalLogger?.logUserEdit({
        historyId: watch.historyId,
        appName: event.processName || watch.appName,
        pastedText: watch.pastedText,
        userCorrectedText: correctedText,
      });
    }

    if (candidates.length > 0) {
      this.processCorrectionCandidates(candidates, event.processName || watch.appName);
    }
  }

  private emitRecordCommand(
    action: 'start' | 'stop' | 'cancel',
    sessionId: string,
    settings: AppSettings,
    skipPreflight?: boolean
  ): void {
    const cmd: {
      action: 'start' | 'stop' | 'cancel';
      sessionId: string;
      deviceId: string;
      whisperMode: boolean;
      micProfile?: MicProfile;
      skipPreflight?: boolean;
    } = {
      action,
      sessionId,
      deviceId: settings.microphoneDeviceId,
      whisperMode: settings.micProfile === 'quiet' || settings.whisperModeBoost,
      micProfile: settings.micProfile,
    };
    if (skipPreflight) {
      cmd.skipPreflight = true;
    }
    this.deps.sendRecordCommand(cmd);
  }

  private syncHandsFreeEnterHook(): void {
    const shouldBeActive =
      !this.disposed &&
      this.state === 'active_popo' &&
      Boolean(this.deps.getSettings().enterStopsHandsFree);
    if (shouldBeActive === this.handsFreeEnterHookActive) return;
    this.handsFreeEnterHookActive = shouldBeActive;
    this.deps.platform.setHandsFreeActive?.(shouldBeActive);
  }

  syncHandsFreeEnterSetting(): void {
    if (this.disposed) return;
    this.syncHandsFreeEnterHook();
  }

  private emitHudState(toast?: { message: string; kind: 'info' | 'warning' | 'error' }): void {
    if (this.disposed) return;
    this.syncHandsFreeEnterHook();
    const payload = this.getCurrentPayload();
    if (toast) {
      payload.toastMessage = toast.message;
      payload.toastKind = toast.kind;
    }
    this.deps.sendHudState(payload);
  }

  showTransientToast(
    message: string,
    kind: 'info' | 'warning' | 'error' = 'info',
    durationMs = 2800
  ): void {
    if (this.disposed) return;
    this.clearSuggestionToastTimer();
    this.emitHudState({ message, kind });
    this.suggestionToastTimer = setTimeout(() => {
      this.suggestionToastTimer = null;
      if (this.disposed || !this.isIdleState()) return;
      this.emitHudState();
    }, durationMs);
  }

  private muteAudioIfNeeded(settings: AppSettings): Promise<void> {
    const excludePids = [
      process.pid,
      ...this.deps.platform.getHelperPids(),
      ...(this.deps.getExtraExcludePids?.() ?? []),
    ];

    if (settings.pauseMediaWhileDictating && !this.mediaPausedByUs && this.deps.platform.pauseMedia) {
      this.mediaPausedByUs = true;
      this.muteChain = this.muteChain
        .then(() => this.deps.platform.pauseMedia?.(excludePids))
        .catch(() => {});
      return this.muteChain;
    }

    if (!settings.muteAudioWhileDictating || this.audioMutedByUs) {
      return this.muteChain;
    }
    this.audioMutedByUs = true;
    this.muteChain = this.muteChain
      .then(() => this.deps.platform.muteOtherAudio(excludePids))
      .catch(() => {});
    return this.muteChain;
  }

  private unmuteAudioSafely(): Promise<void> {
    if (this.mediaPausedByUs) {
      this.mediaPausedByUs = false;
      this.muteChain = this.muteChain
        .then(() => this.deps.platform.resumeMedia?.())
        .catch(() => {});
    }
    if (!this.audioMutedByUs) {
      return this.muteChain;
    }
    this.audioMutedByUs = false;
    this.muteChain = this.muteChain
      .then(() => this.deps.platform.unmuteOtherAudio())
      .catch(() => {});
    return this.muteChain;
  }

  private abortActivePreflight(): void {
    if (this.activePreflight) {
      this.activePreflight.abortController.abort();
      this.activePreflight = null;
    }
  }

  private async runDictationInference(
    wavBuffer: Buffer,
    speechDurationMs: number,
    capturedApp: ForegroundAppInfo,
    settings: AppSettings,
    abortController: AbortController
  ): Promise<DictationInferenceResult> {
    const dictionary = this.deps.db.listDictionary();
    const windowContextTokens = extractWindowContextTokens(capturedApp.title, 10);
    const hasPreGainSpeech = speechDurationMs > 0;
    const contextHints =
      settings.useDictionaryHints && hasPreGainSpeech
        ? buildDictionaryContextHints(dictionary, capturedApp.title)
        : undefined;

    const asrResult = await this.deps.asr.transcribe({
      wavBuffer,
      language: settings.language,
      rumble: settings.rumble,
      contextHints,
      micProfile: settings.micProfile,
    });
    const rawText = isDictionaryHintEcho(asrResult.rawText, contextHints, speechDurationMs)
      ? ''
      : asrResult.rawText;
    const detectedLanguage = asrResult.detectedLanguage;
    const asrUsage = asrResult.usage;

    const snippets = this.deps.db.listSnippets();
    const regexRules = this.deps.db.listRegexRules();
    const pipelineOptions: TextPipelineOptions = {
      dictionary,
      snippets,
      regexRules,
      cleanup: settings.cleanup,
      targetAppName: capturedApp.processName,
      contextTerms: windowContextTokens,
    };
    const useHexCleanup = settings.neuralCleanupEnabled && Boolean(this.deps.neuralCleanup);
    const useQwenCorrector = settings.qwenCorrectorEnabled && Boolean(this.deps.qwenCorrector);
    const effectiveLanguage =
      settings.language.toLowerCase() === 'auto'
        ? detectedLanguage ?? settings.language
        : settings.language;

    let trace;
    if (useHexCleanup || useQwenCorrector) {
      trace = await runTextPipelineWithPostProcessing(rawText, pipelineOptions, {
        language: effectiveLanguage,
        verbatim: settings.rumble.verbatim,
        neuralCleanupStyle: settings.neuralCleanupStyle,
        hexCleanup: useHexCleanup ? this.deps.neuralCleanup : undefined,
        qwenCorrector: useQwenCorrector ? this.deps.qwenCorrector : undefined,
        signal: abortController.signal,
      });
    } else {
      trace = runTextPipeline(rawText, pipelineOptions);
    }

    return { rawText, detectedLanguage, asrUsage, trace, useQwenCorrector };
  }

  handleAudioPreflight(payload: AudioPreflightPayload): void {
    if (
      this.disposed ||
      !this.sessionId ||
      this.pendingOutputMode === 'audio-file' ||
      payload.sessionId !== this.sessionId ||
      (this.state !== 'active_ptt' && this.state !== 'active_popo') ||
      payload.wavBuffer.length === 0
    ) {
      return;
    }

    this.abortActivePreflight();
    const activeSessionId = this.sessionId;
    const settings = this.deps.getSettings();
    const abortController = new AbortController();

    const promise = (async (): Promise<DictationInferenceResult | null> => {
      try {
        const capturedApp =
          this.activeForegroundApp ??
          (this.foregroundAppPromise ? await this.foregroundAppPromise : null) ??
          FALLBACK_APP;
        if (this.disposed || abortController.signal.aborted || this.sessionId !== activeSessionId) {
          return null;
        }
        const result = await this.runDictationInference(
          payload.wavBuffer,
          payload.speechDurationMs,
          capturedApp,
          settings,
          abortController
        );
        if (this.disposed || abortController.signal.aborted || this.sessionId !== activeSessionId) {
          return null;
        }
        return result;
      } catch {
        return null;
      }
    })();

    this.activePreflight = {
      sessionId: activeSessionId,
      seq: payload.preflightSeq,
      abortController,
      promise,
    };
  }

  invalidateAudioPreflight(sessionId: string): void {
    if (this.activePreflight && this.activePreflight.sessionId === sessionId) {
      this.abortActivePreflight();
    }
  }

  private async startRecordingSession(
    mode: 'active_ptt' | 'active_popo',
    opts?: { outputMode?: 'dictation' | 'audio-file' }
  ): Promise<void> {
    const outputMode = opts?.outputMode ?? 'dictation';
    if (outputMode !== 'audio-file') {
      this.deps.onPrewarmWorkers?.();
    }
    // Flush any pending manual correction from the previous dictation before starting a new one
    if (this.activePasteWatch && this.deps.platform.stopEditWatch) {
      void this.deps.platform.stopEditWatch(true, 'new-dictation').catch(() => {});
    }
    this.abortActivePreflight();
    this.clearErrorResetTimer();
    this.clearSuggestionToastTimer();
    this.clearLearnedNoticeTimer();
    this.activeLearnedNotice = null;
    this.learnedNoticePaused = false;
    this.clearSessionTimers();

    const settings = this.deps.getSettings();
    const sessionId = crypto.randomUUID();
    const startedAt = Date.now();

    this.pendingOutputMode = outputMode;
    this.state = mode;
    this.sessionId = sessionId;
    this.recordingStartedAt = startedAt;
    this.activeForegroundApp = null;
    this.lastPopoStoppedByPttAt = 0;

    this.foregroundAppPromise = this.deps.platform
      .getForegroundApp()
      .then((app) => {
        if (this.sessionId === sessionId) {
          this.activeForegroundApp = app;
        }
        return app;
      })
      .catch(() => FALLBACK_APP);

    this.deps.playSound(mode === 'active_popo' ? 'popoLock' : 'start');
    this.emitRecordCommand('start', sessionId, settings, outputMode === 'audio-file');
    this.emitHudState(
      outputMode === 'audio-file'
        ? { message: 'Recording audio file…', kind: 'info' }
        : undefined
    );

    this.warnTimer = setTimeout(() => {
      if (this.disposed || this.sessionId !== sessionId) return;
      if (this.state !== 'active_ptt' && this.state !== 'active_popo') return;
      this.deps.playSound('alert');
      this.emitHudState({
        message: '1 minute remaining before automatic stop',
        kind: 'warning',
      });
    }, MAX_RECORDING_WARN_MS);

    this.stopTimer = setTimeout(() => {
      if (this.disposed || this.sessionId !== sessionId) return;
      if (this.state !== 'active_ptt' && this.state !== 'active_popo') return;
      void this.stopRecordingForProcessing();
    }, MAX_RECORDING_STOP_MS);

    await Promise.all([this.muteAudioIfNeeded(settings), this.foregroundAppPromise]);
  }

  private async stopRecordingForProcessing(opts?: { skipPreflight?: boolean }): Promise<void> {
    if (this.disposed || !this.sessionId) return;
    if (this.state !== 'active_ptt' && this.state !== 'active_popo') return;

    this.clearSessionTimers();
    const settings = this.deps.getSettings();
    const activeSessionId = this.sessionId;
    const skipPreflight = Boolean(opts?.skipPreflight || this.pendingOutputMode === 'audio-file');

    this.state = 'processing';
    this.syncHandsFreeEnterHook();
    this.deps.playSound('stop');
    this.emitRecordCommand('stop', activeSessionId, settings, skipPreflight);
    this.emitHudState();

    // Unmute in background so COM/pactl round-trips never delay stop-command delivery or ASR.
    void this.unmuteAudioSafely();
  }

  private enterErrorState(message: string): void {
    this.clearSessionTimers();
    this.clearErrorResetTimer();
    this.pendingOutputMode = 'dictation';
    this.sessionId = null;
    this.recordingStartedAt = null;
    this.state = 'error';
    this.deps.playSound('error');
    this.emitHudState({ message, kind: 'error' });
    this.deps.onDictationIdle?.();

    this.errorResetTimer = setTimeout(() => {
      this.errorResetTimer = null;
      if (this.disposed || this.state !== 'error') return;
      this.state = this.computeIdleState();
      this.emitHudState();
    }, ERROR_RESET_DELAY_MS);
  }

  async handlePttDown(): Promise<void> {
    if (this.disposed) return;
    if (this.state === 'active_ptt' || this.state === 'processing') return;

    if (this.state === 'active_popo') {
      this.lastPopoStoppedByPttAt = Date.now();
      this.popoStartedByPttDoubleTap = false;
      await this.stopRecordingForProcessing();
      return;
    }

    const now = Date.now();
    const isDoubleTap =
      this.lastTapAt > 0 && now - this.lastTapAt <= DOUBLE_TAP_WINDOW_MS;

    if (isDoubleTap) {
      this.lastTapAt = 0;
      this.shortTapStreak = 0;
      this.popoStartedByPttDoubleTap = true;
      await this.startRecordingSession('active_popo');
      return;
    }

    this.popoStartedByPttDoubleTap = false;
    await this.startRecordingSession('active_ptt');
  }

  async handlePttUp(): Promise<void> {
    if (this.disposed) return;
    if (this.state !== 'active_ptt' || this.pendingOutputMode !== 'dictation') {
      this.popoStartedByPttDoubleTap = false;
      return;
    }

    const now = Date.now();
    const elapsed = now - (this.recordingStartedAt ?? now);

    if (elapsed < DICTATION_DEBOUNCE_MS) {
      this.clearSessionTimers();
      this.abortActivePreflight();
      const cancelledSessionId = this.sessionId;
      const settings = this.deps.getSettings();

      this.lastTapAt = now;
      this.shortTapStreak += 1;
      this.pendingOutputMode = 'dictation';
      this.sessionId = null;
      this.recordingStartedAt = null;
      this.activeForegroundApp = null;
      this.state = this.computeIdleState();

      if (cancelledSessionId) {
        this.emitRecordCommand('cancel', cancelledSessionId, settings);
      }

      if (this.shortTapStreak >= 2) {
        this.shortTapStreak = 0;
        this.emitHudState({
          message: 'Hold key to dictate, or double-tap for hands-free',
          kind: 'info',
        });
      } else {
        this.emitHudState();
      }

      await this.unmuteAudioSafely();
      this.deps.onDictationIdle?.();
      return;
    }

    this.lastTapAt = 0;
    this.shortTapStreak = 0;
    await this.stopRecordingForProcessing();
  }

  async handleDirectPttStart(): Promise<void> {
    await this.handlePttDown();
  }

  async handleDirectPttStop(): Promise<void> {
    if (this.state !== 'active_ptt') return;
    await this.handlePttUp();
  }

  async handleHandsFreeToggle(): Promise<void> {
    if (this.disposed || this.state === 'processing') return;

    if (this.state === 'active_ptt') {
      // Pressing Hands-Free while holding PTT (e.g. Ctrl+Win then Space) always locks the
      // active recording into Hands-Free mode, whether tapped right away or mid-sentence.
      this.state = 'active_popo';
      this.popoStartedByPttDoubleTap = false;
      this.lastTapAt = 0;
      this.shortTapStreak = 0;
      this.deps.playSound('popoLock');
      this.emitHudState();
      return;
    }

    if (this.state === 'active_popo') {
      const elapsed = Date.now() - (this.recordingStartedAt ?? Date.now());
      if (this.popoStartedByPttDoubleTap && elapsed < DICTATION_DEBOUNCE_MS) {
        // Ctrl+Win just entered Hands-Free via double-tap moments before Space in Ctrl+Win+Space;
        // keep Hands-Free locked instead of immediately stopping an empty recording.
        this.popoStartedByPttDoubleTap = false;
        return;
      }
      this.popoStartedByPttDoubleTap = false;
      this.lastTapAt = 0;
      this.shortTapStreak = 0;
      await this.stopRecordingForProcessing();
      return;
    }

    if (
      this.lastPopoStoppedByPttAt > 0 &&
      Date.now() - this.lastPopoStoppedByPttAt < DICTATION_DEBOUNCE_MS
    ) {
      // Ignore the trailing Space of a Ctrl+Win+Space chord whose Ctrl+Win just stopped Hands-Free.
      this.lastPopoStoppedByPttAt = 0;
      return;
    }

    this.lastPopoStoppedByPttAt = 0;
    this.popoStartedByPttDoubleTap = false;
    this.lastTapAt = 0;
    this.shortTapStreak = 0;
    await this.startRecordingSession('active_popo');
  }

  async handleAudioPathPttDown(): Promise<void> {
    if (this.disposed) return;
    if (this.state === 'active_ptt' || this.state === 'processing') return;

    if (this.state === 'active_popo') {
      if (this.pendingOutputMode !== 'audio-file') {
        // Ignore bare Win+Alt during normal hands-free dictation so Win+Alt+R (Game Bar) etc. never misfire.
        return;
      }
      this.lastAudioPathPopoStoppedByPttAt = Date.now();
      this.audioPathPopoStartedByPttDoubleTap = false;
      this.abortActivePreflight();
      await this.stopRecordingForProcessing({ skipPreflight: true });
      return;
    }

    const now = Date.now();
    const isDoubleTap =
      this.lastAudioPathTapAt > 0 && now - this.lastAudioPathTapAt <= DOUBLE_TAP_WINDOW_MS;

    if (isDoubleTap) {
      this.lastAudioPathTapAt = 0;
      this.audioPathShortTapStreak = 0;
      this.audioPathPopoStartedByPttDoubleTap = true;
      await this.startRecordingSession('active_popo', { outputMode: 'audio-file' });
      return;
    }

    this.audioPathPopoStartedByPttDoubleTap = false;
    await this.startRecordingSession('active_ptt', { outputMode: 'audio-file' });
  }

  async handleAudioPathPttUp(): Promise<void> {
    if (this.disposed) return;
    if (this.state !== 'active_ptt' || this.pendingOutputMode !== 'audio-file') {
      this.audioPathPopoStartedByPttDoubleTap = false;
      return;
    }

    const now = Date.now();
    const elapsed = now - (this.recordingStartedAt ?? now);

    if (elapsed < DICTATION_DEBOUNCE_MS) {
      this.clearSessionTimers();
      this.abortActivePreflight();
      const cancelledSessionId = this.sessionId;
      const settings = this.deps.getSettings();

      this.lastAudioPathTapAt = now;
      this.audioPathShortTapStreak += 1;
      this.pendingOutputMode = 'dictation';
      this.sessionId = null;
      this.recordingStartedAt = null;
      this.activeForegroundApp = null;
      this.state = this.computeIdleState();

      if (cancelledSessionId) {
        this.emitRecordCommand('cancel', cancelledSessionId, settings);
      }

      if (this.audioPathShortTapStreak >= 2) {
        this.audioPathShortTapStreak = 0;
        const pttLabel = settings.shortcuts.audioPathPtt || 'Win+Alt';
        const hfLabel = settings.shortcuts.saveAudioPath || 'Win+Alt+Space';
        this.emitHudState({
          message: `Hold ${pttLabel} for audio path, or press ${hfLabel} for hands-free`,
          kind: 'info',
        });
      } else {
        this.emitHudState();
      }

      await this.unmuteAudioSafely();
      this.deps.onDictationIdle?.();
      return;
    }

    this.lastAudioPathTapAt = 0;
    this.audioPathShortTapStreak = 0;
    await this.stopRecordingForProcessing({ skipPreflight: true });
  }

  async handleAudioPathPttOtherKey(): Promise<void> {
    if (this.disposed || this.state !== 'active_ptt' || this.pendingOutputMode !== 'audio-file') {
      return;
    }

    this.clearSessionTimers();
    this.abortActivePreflight();
    const cancelledSessionId = this.sessionId;
    const settings = this.deps.getSettings();

    this.lastAudioPathTapAt = 0;
    this.audioPathShortTapStreak = 0;
    this.audioPathPopoStartedByPttDoubleTap = false;
    this.lastAudioPathPopoStoppedByPttAt = 0;
    this.pendingOutputMode = 'dictation';
    this.sessionId = null;
    this.recordingStartedAt = null;
    this.activeForegroundApp = null;
    this.state = this.computeIdleState();
    this.deps.onDictationIdle?.();

    if (cancelledSessionId) {
      this.emitRecordCommand('cancel', cancelledSessionId, settings);
    }

    this.emitHudState();
    await this.unmuteAudioSafely();
    this.deps.onDictationIdle?.();
  }

  async handleHandsFreeEnter(): Promise<void> {
    if (this.disposed || this.state !== 'active_popo') return;
    this.handsFreeEnterHookActive = false;
    this.deps.platform.setHandsFreeActive?.(false);
    this.popoStartedByPttDoubleTap = false;
    this.audioPathPopoStartedByPttDoubleTap = false;
    this.lastTapAt = 0;
    this.shortTapStreak = 0;
    this.lastAudioPathTapAt = 0;
    this.audioPathShortTapStreak = 0;
    await this.stopRecordingForProcessing({
      skipPreflight: this.pendingOutputMode === 'audio-file',
    });
  }

  async handleSaveAudioPath(): Promise<void> {
    if (this.disposed || this.state === 'processing') return;

    if (this.state === 'active_ptt' && this.pendingOutputMode === 'audio-file') {
      // Pressing Win+Alt+Space while holding Win+Alt upgrades seamlessly to hands-free audio-file mode.
      this.state = 'active_popo';
      this.audioPathPopoStartedByPttDoubleTap = false;
      this.lastAudioPathTapAt = 0;
      this.audioPathShortTapStreak = 0;
      this.deps.playSound('popoLock');
      this.emitHudState({ message: 'Hands-free audio recording…', kind: 'info' });
      return;
    }

    if (this.state === 'active_ptt') {
      // Active normal dictation PTT -> stop immediately, skip ASR, save WAV & paste path.
      this.pendingOutputMode = 'audio-file';
      this.popoStartedByPttDoubleTap = false;
      this.lastTapAt = 0;
      this.shortTapStreak = 0;
      this.abortActivePreflight();
      await this.stopRecordingForProcessing({ skipPreflight: true });
      return;
    }

    if (this.state === 'active_popo') {
      if (this.pendingOutputMode === 'audio-file') {
        const elapsed = Date.now() - (this.recordingStartedAt ?? Date.now());
        if (this.audioPathPopoStartedByPttDoubleTap && elapsed < DICTATION_DEBOUNCE_MS) {
          this.audioPathPopoStartedByPttDoubleTap = false;
          return;
        }
        this.audioPathPopoStartedByPttDoubleTap = false;
        this.lastAudioPathTapAt = 0;
        this.audioPathShortTapStreak = 0;
        await this.stopRecordingForProcessing({ skipPreflight: true });
        return;
      }

      // Active normal dictation hands-free -> stop immediately, skip ASR, save WAV & paste path.
      this.pendingOutputMode = 'audio-file';
      this.popoStartedByPttDoubleTap = false;
      this.lastTapAt = 0;
      this.shortTapStreak = 0;
      this.abortActivePreflight();
      await this.stopRecordingForProcessing({ skipPreflight: true });
      return;
    }

    if (
      this.lastAudioPathPopoStoppedByPttAt > 0 &&
      Date.now() - this.lastAudioPathPopoStoppedByPttAt < DICTATION_DEBOUNCE_MS
    ) {
      // Ignore the trailing Space of a Win+Alt+Space chord whose Win+Alt just stopped hands-free audio-file mode.
      this.lastAudioPathPopoStoppedByPttAt = 0;
      return;
    }

    this.lastAudioPathPopoStoppedByPttAt = 0;
    this.audioPathPopoStartedByPttDoubleTap = false;
    this.lastAudioPathTapAt = 0;
    this.audioPathShortTapStreak = 0;
    this.lastPopoStoppedByPttAt = 0;
    this.popoStartedByPttDoubleTap = false;
    this.lastTapAt = 0;
    this.shortTapStreak = 0;
    await this.startRecordingSession('active_popo', { outputMode: 'audio-file' });
  }

  async handlePttOtherKey(): Promise<void> {
    if (this.disposed || this.state !== 'active_ptt' || this.pendingOutputMode !== 'dictation') return;

    this.clearSessionTimers();
    this.abortActivePreflight();
    const cancelledSessionId = this.sessionId;
    const settings = this.deps.getSettings();

    this.lastTapAt = 0;
    this.shortTapStreak = 0;
    this.popoStartedByPttDoubleTap = false;
    this.lastPopoStoppedByPttAt = 0;
    this.lastAudioPathTapAt = 0;
    this.audioPathShortTapStreak = 0;
    this.audioPathPopoStartedByPttDoubleTap = false;
    this.lastAudioPathPopoStoppedByPttAt = 0;
    this.pendingOutputMode = 'dictation';
    this.sessionId = null;
    this.recordingStartedAt = null;
    this.activeForegroundApp = null;
    this.state = this.computeIdleState();
    this.deps.onDictationIdle?.();

    if (cancelledSessionId) {
      this.emitRecordCommand('cancel', cancelledSessionId, settings);
    }

    this.emitHudState();
    await this.unmuteAudioSafely();
    this.deps.onDictationIdle?.();
  }

  async handleCancel(): Promise<void> {
    if (this.disposed) return;
    if (
      this.state !== 'active_ptt' &&
      this.state !== 'active_popo' &&
      this.state !== 'processing'
    ) {
      return;
    }

    const wasRecording = this.state === 'active_ptt' || this.state === 'active_popo';
    const cancelledSessionId = this.sessionId;
    const settings = this.deps.getSettings();

    this.clearSessionTimers();
    this.clearErrorResetTimer();
    this.abortActivePreflight();
    this.processingAbortController?.abort();
    this.processingAbortController = null;
    this.lastTapAt = 0;
    this.shortTapStreak = 0;
    this.popoStartedByPttDoubleTap = false;
    this.lastPopoStoppedByPttAt = 0;
    this.lastAudioPathTapAt = 0;
    this.audioPathShortTapStreak = 0;
    this.audioPathPopoStartedByPttDoubleTap = false;
    this.lastAudioPathPopoStoppedByPttAt = 0;
    this.pendingOutputMode = 'dictation';
    this.sessionId = null;
    this.recordingStartedAt = null;
    this.activeForegroundApp = null;
    this.state = this.computeIdleState();
    this.deps.onDictationIdle?.();

    if (wasRecording && cancelledSessionId) {
      this.emitRecordCommand('cancel', cancelledSessionId, settings);
    }

    this.emitHudState();
    await this.unmuteAudioSafely();
    this.deps.onDictationIdle?.();
  }

  async handleAudioSubmitted(payload: AudioSubmitPayload): Promise<void> {
    if (this.disposed || !this.sessionId || payload.sessionId !== this.sessionId) {
      return;
    }

    const activeSessionId = this.sessionId;
    const outputMode = this.pendingOutputMode;
    this.clearSessionTimers();
    this.shortTapStreak = 0;
    this.lastTapAt = 0;

    // Fire unmute in the background — do not block ASR transcription on WASAPI/pactl I/O.
    void this.unmuteAudioSafely();
    if (this.disposed || this.sessionId !== activeSessionId) return;

    if (outputMode === 'audio-file') {
      this.markAudioFileSession(activeSessionId);
      this.abortActivePreflight();
      if (payload.error || payload.isSilent || payload.wavBuffer.length <= 44) {
        const msg = payload.error?.trim() || 'No audio detected — nothing saved';
        this.enterErrorState(msg);
        return;
      }

      this.state = 'processing';
      this.emitHudState();

      const e2eStart = Date.now();
      const settings = this.deps.getSettings();
      const capturedApp =
        this.activeForegroundApp ??
        (this.foregroundAppPromise ? await this.foregroundAppPromise : null) ??
        FALLBACK_APP;

      if (this.disposed || this.sessionId !== activeSessionId) return;

      if (!this.deps.recordingStore) {
        this.enterErrorState('Recording storage unavailable');
        return;
      }

      const saveSeq = ++this.recordingSaveSeq;
      const saved = await this.deps.recordingStore.saveWav(payload.wavBuffer);
      if (this.disposed || this.sessionId !== activeSessionId) return;
      if (!saved) {
        this.enterErrorState('Failed to save audio recording');
        return;
      }

      this.recordLatestSavedPath(saveSeq, saved.filePath);

      const pasteResult = await this.deps.platform.pasteText({
        text: saved.filePath,
        restoreClipboard: settings.restoreClipboardAfterPaste,
        isTerminal: capturedApp.isTerminal,
        terminalMode: settings.terminalPasteMode,
        linuxPasteBackend: settings.linuxPasteBackend,
      });

      if (this.disposed || this.sessionId !== activeSessionId) return;

      const e2eLatencyMs = Date.now() - e2eStart;
      const historyEntry = this.deps.db.addHistory({
        timestamp: new Date().toISOString(),
        asrText: '',
        formattedText: saved.filePath,
        pastedText: saved.filePath,
        appName: capturedApp.processName,
        windowTitle: capturedApp.title,
        durationSec: Math.max(0, payload.totalDurationMs / 1000),
        speechDurationSec: Math.max(0, payload.speechDurationMs / 1000),
        numWords: 0,
        e2eLatencyMs,
        language: settings.language,
        micDevice: settings.microphoneDeviceId,
        archived: false,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        tokensEstimated: false,
        mode: 'audio-file',
        modelUsed: 'wav-recorder',
      });
      this.deps.onHistoryAdded(historyEntry);

      this.pendingOutputMode = 'dictation';
      this.sessionId = null;
      this.recordingStartedAt = null;
      this.activeForegroundApp = null;
      this.state = this.computeIdleState();
      this.deps.onDictationIdle?.();

      if (!pasteResult.ok) {
        await this.deps.platform.copyText(saved.filePath);
        this.deps.playSound('alert');
        const shortcut = settings.shortcuts.pasteLastAudioPath || 'Alt+Shift+W';
        this.showTransientToast(
          `Audio path copied — press ${shortcut} to paste`,
          'warning',
          3200
        );
        return;
      }

      this.deps.playSound('paste');
      this.showTransientToast('Audio path pasted', 'info', 2400);
      return;
    }

    if (payload.error || payload.isSilent || (payload.wavBuffer.length === 0 && !payload.reusePreflightSeq)) {
      this.abortActivePreflight();
      const msg = payload.error?.trim() || 'No audio detected — check your microphone';
      this.enterErrorState(msg);
      return;
    }

    // Best-effort background save so "Paste Last Recording Path" also works after normal dictation.
    if (this.deps.recordingStore && payload.wavBuffer.length > 44) {
      const saveSeq = ++this.recordingSaveSeq;
      void this.deps.recordingStore
        .saveWav(payload.wavBuffer)
        .then((saved) => {
          if (saved && !this.disposed) {
            this.recordLatestSavedPath(saveSeq, saved.filePath);
          }
        })
        .catch(() => {});
    }

    this.state = 'processing';
    this.emitHudState();

    const e2eStart = Date.now();
    const settings = this.deps.getSettings();
    const capturedApp =
      this.activeForegroundApp ??
      (this.foregroundAppPromise ? await this.foregroundAppPromise : null) ??
      FALLBACK_APP;

    if (this.disposed || this.sessionId !== activeSessionId) return;

    let inference: DictationInferenceResult | null = null;
    if (
      payload.reusePreflightSeq &&
      this.activePreflight &&
      this.activePreflight.sessionId === activeSessionId &&
      this.activePreflight.seq === payload.reusePreflightSeq
    ) {
      const pf = this.activePreflight;
      this.activePreflight = null;
      this.processingAbortController = pf.abortController;
      try {
        inference = await pf.promise;
      } finally {
        if (this.processingAbortController === pf.abortController) {
          this.processingAbortController = null;
        }
      }
      if (this.disposed || this.sessionId !== activeSessionId) return;
    } else {
      this.abortActivePreflight();
    }

    if (!inference) {
      if (payload.wavBuffer.length === 0) {
        this.enterErrorState('No audio detected — check your microphone');
        return;
      }
      const abortController = new AbortController();
      this.processingAbortController = abortController;
      try {
        inference = await this.runDictationInference(
          payload.wavBuffer,
          payload.speechDurationMs,
          capturedApp,
          settings,
          abortController
        );
      } catch (err) {
        if (this.disposed || this.sessionId !== activeSessionId) return;
        const msg = err instanceof Error ? err.message : 'Transcription failed';
        this.enterErrorState(msg);
        return;
      } finally {
        if (this.processingAbortController === abortController) {
          this.processingAbortController = null;
        }
      }
    }

    if (this.disposed || this.sessionId !== activeSessionId) return;

    const { rawText, detectedLanguage, asrUsage, trace, useQwenCorrector } = inference;

    if (trace.matchedDictionaryIds.length > 0) {
      this.deps.db.incrementDictionaryUsage(trace.matchedDictionaryIds);
    }
    if (trace.matchedSnippetIds.length > 0) {
      this.deps.db.incrementSnippetUsage(trace.matchedSnippetIds);
    }

    const textToPaste = trace.finalOutput;
    if (!textToPaste.trim()) {
      this.pendingOutputMode = 'dictation';
      this.sessionId = null;
      this.recordingStartedAt = null;
      this.activeForegroundApp = null;
      this.state = this.computeIdleState();
      this.emitHudState();
      this.deps.onDictationIdle?.();
      return;
    }

    let switchedAppsBeforePaste = false;
    if (useQwenCorrector && capturedApp.processName) {
      const currentApp = await this.deps.platform.getForegroundApp().catch(() => null);
      if (this.disposed || this.sessionId !== activeSessionId) return;
      if (
        currentApp?.processName &&
        currentApp.processName.toLowerCase() !== capturedApp.processName.toLowerCase()
      ) {
        switchedAppsBeforePaste = true;
      }
    }

    const pasteResult = switchedAppsBeforePaste
      ? { ok: false, error: 'Target app changed before paste' }
      : await this.deps.platform.pasteText({
          text: textToPaste,
          restoreClipboard: settings.restoreClipboardAfterPaste,
          isTerminal: capturedApp.isTerminal,
          terminalMode: settings.terminalPasteMode,
          linuxPasteBackend: settings.linuxPasteBackend,
        });

    if (this.disposed || this.sessionId !== activeSessionId) return;

    const e2eLatencyMs = Date.now() - e2eStart;
    const numWords = textToPaste.trim().split(/\s+/).filter(Boolean).length;
    const historyEntry = this.deps.db.addHistory({
      timestamp: new Date().toISOString(),
      asrText: rawText,
      formattedText: textToPaste,
      pastedText: textToPaste,
      appName: capturedApp.processName,
      windowTitle: capturedApp.title,
      durationSec: Math.max(0, payload.totalDurationMs / 1000),
      speechDurationSec: Math.max(0, payload.speechDurationMs / 1000),
      numWords,
      e2eLatencyMs,
      language: detectedLanguage || settings.language,
      micDevice: settings.microphoneDeviceId,
      archived: false,
      promptTokens: asrUsage?.promptTokens ?? 0,
      completionTokens: asrUsage?.completionTokens ?? 0,
      totalTokens: asrUsage?.totalTokens ?? 0,
      tokensEstimated: asrUsage?.estimated ?? false,
      mode: 'dictation',
    });
    this.deps.onHistoryAdded(historyEntry);
    if (trace.llmTrace && this.deps.llmEvalLogger) {
      this.deps.llmEvalLogger.logDictation({
        historyId: historyEntry.id,
        appName: capturedApp.processName,
        windowTitle: capturedApp.title,
        asrRaw: rawText,
        finalPasted: textToPaste,
        e2eLatencyMs,
        llmTrace: trace.llmTrace,
      });
    }
    const deferredOpus = this.pendingCorpusBySession.get(activeSessionId);
    if (deferredOpus) {
      this.pendingCorpusBySession.delete(activeSessionId);
    }
    const opusToSave =
      payload.opusBuffer && payload.opusBuffer.length > 0 ? payload.opusBuffer : deferredOpus;
    if (opusToSave && opusToSave.length > 0 && this.deps.corpusStore) {
      void this.deps.corpusStore.saveClip(historyEntry.id, opusToSave).catch(() => {});
    } else if (this.deps.corpusStore) {
      this.completedHistoryBySession.set(activeSessionId, historyEntry.id);
      if (this.completedHistoryBySession.size > 16) {
        const oldest = this.completedHistoryBySession.keys().next().value;
        if (oldest) this.completedHistoryBySession.delete(oldest);
      }
    }

    this.pendingOutputMode = 'dictation';
    this.sessionId = null;
    this.recordingStartedAt = null;
    this.activeForegroundApp = null;
    this.state = this.computeIdleState();
    this.deps.onDictationIdle?.();

    if (!pasteResult.ok) {
      await this.deps.platform.copyText(textToPaste);
      this.deps.playSound('alert');
      const pasteShortcut = settings.shortcuts.pasteLast || 'Alt+Shift+Z';
      this.emitHudState({
        message: switchedAppsBeforePaste
          ? `Copied — target app changed before paste (press ${pasteShortcut} to paste)`
          : `Copied — press ${pasteShortcut} to paste`,
        kind: 'warning',
      });
      return;
    }

    this.deps.playSound('paste');
    this.emitHudState();

    if (this.deps.platform.startEditWatch) {
      const pasteId = crypto.randomUUID();
      this.activePasteWatch = {
        pasteId,
        historyId: historyEntry.id,
        pastedText: textToPaste,
        appName: capturedApp.processName,
      };
      void this.deps.platform
        .startEditWatch({
          pasteId,
          pastedText: textToPaste,
          targetProcessName: capturedApp.processName,
        })
        .catch(() => {});
    } else {
      const pendingBatch: CorrectionCandidate[] = [];
      let batchTimer: ReturnType<typeof setTimeout> | null = null;
      let batchAppName = capturedApp.processName;
      scheduleCorrectionWatch(
        {
          pastedText: textToPaste,
          historyId: historyEntry.id,
          targetAppName: capturedApp.processName,
          targetWindowTitle: capturedApp.title,
          readFocusedText: this.deps.platform.readFocusedText
            ? () => this.deps.platform.readFocusedText!()
            : undefined,
          onCorrectedText: ({ historyId, correctedText }) => {
            if (this.disposed || !historyId) return;
            this.deps.db.setHistoryCorrectedText(historyId, correctedText);
            this.deps.llmEvalLogger?.logUserEdit({
              historyId,
              appName: capturedApp.processName,
              pastedText: textToPaste,
              userCorrectedText: correctedText,
            });
          },
        },
        (candidate) => {
          if (this.disposed) return;
          batchAppName = candidate.appName || batchAppName;
          pendingBatch.push({
            phrase: candidate.phrase,
            replacement: candidate.replacement,
          });
          if (!batchTimer) {
            batchTimer = setTimeout(() => {
              batchTimer = null;
              const batch = pendingBatch.splice(0, pendingBatch.length);
              this.processCorrectionCandidates(batch, batchAppName);
            }, 0);
          }
        }
      );
    }
  }

  async handlePasteLast(): Promise<void> {
    if (this.disposed) return;
    const latest = this.deps.db.getLatestHistory({ excludeModes: ['audio-file'] });
    if (!latest) {
      this.deps.playSound('alert');
      this.emitHudState({ message: 'No recent dictation to paste', kind: 'info' });
      return;
    }

    const settings = this.deps.getSettings();
    const app = await this.deps.platform.getForegroundApp().catch(() => FALLBACK_APP);
    const pasteResult = await this.deps.platform.pasteText({
      text: latest.pastedText,
      restoreClipboard: settings.restoreClipboardAfterPaste,
      isTerminal: app.isTerminal,
      terminalMode: settings.terminalPasteMode,
      linuxPasteBackend: settings.linuxPasteBackend,
    });

    if (pasteResult.ok) {
      this.deps.playSound('paste');
      return;
    }

    await this.deps.platform.copyText(latest.pastedText);
    this.deps.playSound('alert');
    const pasteShortcut = settings.shortcuts.pasteLast || 'Alt+Shift+Z';
    this.emitHudState({
      message: `Copied — press ${pasteShortcut} to paste`,
      kind: 'warning',
    });
  }

  async handlePasteLastRecordingPath(): Promise<void> {
    if (this.disposed) return;
    const storedPath = this.deps.db.getLastRecordingPath();
    const existingPath = this.deps.recordingStore
      ? this.deps.recordingStore.resolveExisting(storedPath)
      : storedPath;
    if (!existingPath) {
      this.deps.playSound('alert');
      this.showTransientToast('No saved voice recording found', 'info', 2400);
      return;
    }

    const settings = this.deps.getSettings();
    const app = await this.deps.platform.getForegroundApp().catch(() => FALLBACK_APP);
    const pasteResult = await this.deps.platform.pasteText({
      text: existingPath,
      restoreClipboard: settings.restoreClipboardAfterPaste,
      isTerminal: app.isTerminal,
      terminalMode: settings.terminalPasteMode,
      linuxPasteBackend: settings.linuxPasteBackend,
    });

    if (pasteResult.ok) {
      this.deps.playSound('paste');
      this.showTransientToast('Audio path pasted', 'info', 2000);
      return;
    }

    await this.deps.platform.copyText(existingPath);
    this.deps.playSound('alert');
    const shortcut = settings.shortcuts.pasteLastAudioPath || 'Alt+Shift+W';
    this.showTransientToast(
      `Audio path copied — press ${shortcut} to paste`,
      'warning',
      3000
    );
  }

  async handleCopyLast(): Promise<void> {
    if (this.disposed) return;
    const latest = this.deps.db.getLatestHistory({ excludeModes: ['audio-file'] });
    if (!latest) {
      this.deps.playSound('alert');
      this.emitHudState({ message: 'No recent dictation to copy', kind: 'info' });
      return;
    }

    await this.deps.platform.copyText(latest.pastedText);
    this.deps.playSound('success');
    this.emitHudState({ message: 'Copied last dictation to clipboard', kind: 'info' });
  }

  async handleFixInputBox(): Promise<void> {
    if (this.disposed) return;
    if (!this.deps.platform.selectAllAndCopy) {
      this.deps.playSound('alert');
      this.showTransientToast('Fix Input Box not supported on this platform', 'warning');
      return;
    }

    const copied = await this.deps.platform.selectAllAndCopy();
    if (!copied.ok || !copied.text || !copied.text.trim()) {
      this.deps.playSound('alert');
      this.showTransientToast('No text found in active input box', 'info');
      return;
    }

    const dictionary = this.deps.db.listDictionary();
    const fixStart = performance.now();
    const fixed = fixKeyboardTypos(copied.text, dictionary);
    const fixDurationMs = Math.max(0, Math.round(performance.now() - fixStart));

    if (fixed === copied.text) {
      if (typeof copied.previousClipboard === 'string') {
        await this.deps.platform.copyText(copied.previousClipboard);
      }
      this.showTransientToast('No typos found', 'info', 2000);
      return;
    }

    const settings = this.deps.getSettings();
    const app = await this.deps.platform.getForegroundApp().catch(() => FALLBACK_APP);
    const pasteResult = await this.deps.platform.pasteText({
      text: fixed,
      restoreClipboard: false,
      isTerminal: app.isTerminal,
      terminalMode: settings.terminalPasteMode,
      linuxPasteBackend: settings.linuxPasteBackend,
    });

    if (settings.restoreClipboardAfterPaste && typeof copied.previousClipboard === 'string') {
      const prev = copied.previousClipboard;
      setTimeout(() => {
        if (!this.disposed) {
          void this.deps.platform.copyText(prev).catch(() => {});
        }
      }, 240);
    }

    const numWords = fixed.trim().split(/\s+/).filter(Boolean).length;
    const historyEntry = this.deps.db.addHistory({
      timestamp: new Date().toISOString(),
      asrText: copied.text,
      formattedText: fixed,
      pastedText: fixed,
      appName: app.processName,
      windowTitle: app.title,
      durationSec: 0,
      speechDurationSec: 0,
      numWords,
      e2eLatencyMs: fixDurationMs,
      language: 'English',
      micDevice: 'keyboard',
      archived: false,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      tokensEstimated: false,
      mode: 'typo-fix',
      modelUsed: 'typo-fixer',
    });
    this.deps.onHistoryAdded(historyEntry);

    if (pasteResult.ok) {
      this.deps.playSound('paste');
      this.showTransientToast('Fixed typos in input box', 'info', 2200);
    } else {
      await this.deps.platform.copyText(fixed);
      this.deps.playSound('alert');
      this.showTransientToast('Fixed text copied — press Ctrl+V to paste', 'warning', 3000);
    }
  }

  private markAudioFileSession(sessionId: string): void {
    this.audioFileSessionIds.add(sessionId);
    this.pendingCorpusBySession.delete(sessionId);
    if (this.audioFileSessionIds.size > 32) {
      const oldest = this.audioFileSessionIds.values().next().value;
      if (oldest) this.audioFileSessionIds.delete(oldest);
    }
  }

  private recordLatestSavedPath(seq: number, filePath: string): void {
    if (seq < this.latestAppliedRecordingSeq) {
      return;
    }
    this.latestAppliedRecordingSeq = seq;
    this.deps.db.setLastRecordingPath(filePath);
    this.deps.onLastRecordingSaved?.(filePath);
  }

  attachCorpusClip(sessionId: string, opusBuffer: Buffer): void {
    if (
      this.disposed ||
      !sessionId ||
      opusBuffer.length === 0 ||
      !this.deps.corpusStore ||
      this.audioFileSessionIds.has(sessionId)
    ) {
      return;
    }
    const completedHistoryId = this.completedHistoryBySession.get(sessionId);
    if (completedHistoryId) {
      this.completedHistoryBySession.delete(sessionId);
      void this.deps.corpusStore.saveClip(completedHistoryId, opusBuffer).catch(() => {});
      return;
    }
    this.pendingCorpusBySession.set(sessionId, opusBuffer);
    if (this.pendingCorpusBySession.size > 8) {
      const oldest = this.pendingCorpusBySession.keys().next().value;
      if (oldest) this.pendingCorpusBySession.delete(oldest);
    }
  }

  setHovering(hovering: boolean): void {
    if (this.disposed) return;
    this.isHovering = hovering;
    if (this.isIdleState()) {
      const next = this.computeIdleState();
      if (next !== this.state) {
        this.state = next;
        this.emitHudState();
      }
    }
  }

  refreshIdleVisibility(): void {
    if (this.disposed) return;
    if (this.isIdleState()) {
      this.state = this.computeIdleState();
      this.emitHudState();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.abortActivePreflight();
    this.processingAbortController?.abort();
    this.processingAbortController = null;
    this.clearSessionTimers();
    this.clearErrorResetTimer();
    this.clearSuggestionToastTimer();
    this.clearLearnedNoticeTimer();
    this.activeLearnedNotice = null;
    this.activePasteWatch = null;
    if (this.handsFreeEnterHookActive) {
      this.handsFreeEnterHookActive = false;
      this.deps.platform.setHandsFreeActive?.(false);
    }
    void this.deps.platform.stopEditWatch?.(false, 'dispose').catch(() => {});
    this.sessionId = null;
    if (this.audioMutedByUs) {
      this.audioMutedByUs = false;
      void this.deps.platform.unmuteOtherAudio().catch(() => {});
    }
  }
}
