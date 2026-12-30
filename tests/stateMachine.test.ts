import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { AppDatabase } from '../src/main/storage/db.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { RecordingStore } from '../src/main/storage/recordingStore.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { computeUsageStats, getTokenUsageStats } from '../src/main/storage/stats.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { buildDictionaryContextHints, DictationStateMachine, extractWindowContextTokens, isDictionaryHintEcho } from '../src/main/stateMachine.ts';
import type { HexCleanupRequest } from '../src/main/pipeline/hexCleanupRunner';
import type { AsrBackend, TranscribeRequest, TranscribeResult } from '../src/main/asr/types';
import type {
  ForegroundAppInfo,
  PlatformBridge,
  PlatformPasteOptions,
} from '../src/main/platform/types';
import type {
  AppSettings,
  HistoryEntry,
  HudPayload,
  ModelStatus,
  OmarchyEnvironment,
  SoundSlot,
} from '../src/shared/types';

function createTempDbPath(): { dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soto-test-'));
  return { dir, dbPath: path.join(dir, 'flow.sqlite') };
}

function createHarness(opts?: {
  foregroundApp?: ForegroundAppInfo;
  pasteOk?: boolean;
  asrText?: string;
  asrError?: Error;
  neuralCleanup?: (request: HexCleanupRequest) => Promise<string>;
  selectAllResult?: { ok: boolean; text?: string; previousClipboard?: string; error?: string };
  enableNativeEditWatch?: boolean;
}) {
  const { dir, dbPath } = createTempDbPath();
  const db = new AppDatabase(dbPath, 'win32');

  const hudEvents: HudPayload[] = [];
  const recordCommands: Array<{
    action: 'start' | 'stop' | 'cancel';
    sessionId: string;
    deviceId: string;
    whisperMode: boolean;
    micProfile?: string;
    skipPreflight?: boolean;
  }> = [];
  let prewarmCalls = 0;
  const recordingStore = new RecordingStore(dir);
  const sounds: SoundSlot[] = [];
  const historyAdded: HistoryEntry[] = [];
  const pasteCalls: PlatformPasteOptions[] = [];
  const copyCalls: string[] = [];
  const muteCalls: number[][] = [];
  const editWatchStarts: Array<{ pasteId: string; pastedText: string; targetProcessName?: string }> = [];
  const lastRecordingSavedPaths: string[] = [];
  const savedCorpusClips: Array<{ historyId: string; bytes: number }> = [];
  const handsFreeActiveCalls: boolean[] = [];
  let unmuteCount = 0;
  const transcribeCalls: TranscribeRequest[] = [];

  const platform: PlatformBridge = {
    kind: 'win32',
    async start() {},
    async stop() {},
    async updateShortcuts() {},
    setHandsFreeActive(active) {
      handsFreeActiveCalls.push(active);
    },
    async startShortcutCapture() {},
    async stopShortcutCapture() {},
    async getForegroundApp() {
      return (
        opts?.foregroundApp ?? {
          processName: 'notepad.exe',
          title: 'Untitled - Notepad',
          isTerminal: false,
        }
      );
    },
    async pasteText(pasteOpts) {
      pasteCalls.push(pasteOpts);
      if (opts?.pasteOk === false) {
        return { ok: false, error: 'Elevated target window' };
      }
      return { ok: true };
    },
    async copyText(text) {
      copyCalls.push(text);
      return { ok: true };
    },
    ...(opts?.selectAllResult
      ? {
          async selectAllAndCopy() {
            return opts.selectAllResult!;
          },
        }
      : {}),
    ...(opts?.enableNativeEditWatch
      ? {
          async startEditWatch(watchOpts: {
            pasteId: string;
            pastedText: string;
            targetProcessName?: string;
          }) {
            editWatchStarts.push(watchOpts);
          },
          async stopEditWatch() {},
        }
      : {}),
    async muteOtherAudio(excludePids) {
      muteCalls.push(excludePids);
    },
    async unmuteOtherAudio() {
      unmuteCount += 1;
    },
    async getOmarchyEnvironment() {
      return {} as OmarchyEnvironment;
    },
    getHelperPids() {
      return [4242];
    },
  };

  const asr: AsrBackend = {
    id: 'llama-server',
    async start() {},
    async stop() {},
    async restart() {},
    async listDevices() {
      return [];
    },
    getStatus(): ModelStatus {
      return {
        state: 'ready',
        engine: 'llama-server',
        modelName: 'rumble-2-flash',
        modelPresent: true,
        mmprojPresent: true,
        runtimePresent: true,
        activeDeviceId: 'Vulkan0',
        activeDeviceName: 'Mock GPU',
        availableDevices: [],
      };
    },
    async transcribe(req): Promise<TranscribeResult> {
      transcribeCalls.push(req);
      if (opts?.asrError) {
        throw opts.asrError;
      }
      return {
        rawText: opts?.asrText ?? 'language English<asr_text>hello world',
        detectedLanguage: 'English',
        asrLatencyMs: 85,
      };
    },
    onStatusChange() {
      return () => {};
    },
  };

  const sm = new DictationStateMachine({
    getSettings: (): AppSettings => db.getSettings(),
    neuralCleanup: opts?.neuralCleanup,
    platform,
    asr,
    db,
    corpusStore: {
      async saveClip(historyId, buf) {
        savedCorpusClips.push({ historyId, bytes: buf.byteLength });
        return null;
      },
    },
    recordingStore,
    onPrewarmWorkers: () => {
      prewarmCalls += 1;
    },
    onLastRecordingSaved: (filePath) => {
      lastRecordingSavedPaths.push(filePath);
    },
    sendHudState: (payload) => hudEvents.push(payload),
    sendRecordCommand: (cmd) => recordCommands.push(cmd),
    playSound: (slot) => sounds.push(slot),
    onHistoryAdded: (entry) => historyAdded.push(entry),
    getExtraExcludePids: () => [9999],
  });

  const cleanup = () => {
    sm.dispose();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return {
    dir,
    db,
    sm,
    recordingStore,
    hudEvents,
    recordCommands,
    sounds,
    historyAdded,
    pasteCalls,
    copyCalls,
    muteCalls,
    editWatchStarts,
    lastRecordingSavedPaths,
    savedCorpusClips,
    handsFreeActiveCalls,
    getUnmuteCount: () => unmuteCount,
    getPrewarmCalls: () => prewarmCalls,
    transcribeCalls,
    cleanup,
  };
}

describe('DictationStateMachine', () => {
  it('cancels cleanly on short tap < 500ms without invoking ASR or error sound', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const h = createHarness();
    try {
      await h.sm.handlePttDown();
      assert.equal(h.sm.getState(), 'active_ptt');
      assert.equal(h.muteCalls.length, 1);
      assert.ok(h.muteCalls[0].includes(4242));
      assert.ok(h.muteCalls[0].includes(9999));

      t.mock.timers.tick(150);
      await h.sm.handlePttUp();

      assert.equal(h.sm.getState(), 'resting');
      assert.equal(h.transcribeCalls.length, 0);
      assert.equal(h.getUnmuteCount(), 1);
      assert.equal(h.recordCommands.at(-1)?.action, 'cancel');
      assert.equal(h.sounds.includes('error'), false);

      // Second short tap outside the double-tap window shows gentle guidance toast
      t.mock.timers.tick(700);
      await h.sm.handlePttDown();
      t.mock.timers.tick(100);
      await h.sm.handlePttUp();

      assert.equal(h.hudEvents.at(-1)?.toastMessage, 'Hold key to dictate, or double-tap for hands-free');
      assert.equal(h.sounds.includes('error'), false);
    } finally {
      h.cleanup();
    }
  });

  it('promotes double tap within 450ms to active_popo and stays recording on key release', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const h = createHarness();
    try {
      // First short tap
      await h.sm.handlePttDown();
      t.mock.timers.tick(80);
      await h.sm.handlePttUp();
      assert.equal(h.sm.getState(), 'resting');

      // Second tap within 450ms -> promotes to active_popo
      t.mock.timers.tick(150);
      await h.sm.handlePttDown();
      assert.equal(h.sm.getState(), 'active_popo');
      assert.equal(h.sounds.at(-1), 'popoLock');

      // Releasing PTT key must NOT stop hands-free recording
      t.mock.timers.tick(200);
      await h.sm.handlePttUp();
      assert.equal(h.sm.getState(), 'active_popo');

      // Stopping hands-free transitions to processing and unmutes
      await h.sm.handleHandsFreeToggle();
      assert.equal(h.sm.getState(), 'processing');
      assert.equal(h.recordCommands.at(-1)?.action, 'stop');
      assert.equal(h.sounds.at(-1), 'stop');
      assert.equal(h.getUnmuteCount(), 2);
    } finally {
      h.cleanup();
    }
  });

  it('silently cancels active_ptt on handlePttOtherKey with zero sound, toast, or ASR call', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const h = createHarness();
    try {
      await h.sm.handlePttDown();
      assert.equal(h.sm.getState(), 'active_ptt');
      const soundsBefore = h.sounds.length;

      t.mock.timers.tick(120);
      await h.sm.handlePttOtherKey();

      assert.equal(h.sm.getState(), 'resting');
      assert.equal(h.sounds.length, soundsBefore);
      assert.equal(h.hudEvents.at(-1)?.toastMessage, undefined);
      assert.equal(h.transcribeCalls.length, 0);
      assert.equal(h.recordCommands.at(-1)?.action, 'cancel');
      assert.equal(h.getUnmuteCount(), 1);
    } finally {
      h.cleanup();
    }
  });

  it('runs full PTT flow: mute -> transcribe -> pipeline -> paste -> unmute -> history', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const h = createHarness({
      foregroundApp: {
        processName: 'wezterm-gui.exe',
        title: 'bash',
        isTerminal: true,
      },
      asrText: 'language English<asr_text>Um, open my kube cluster ticket 77!',
    });

    try {
      const dictHint = h.db.upsertDictionary({ phrase: 'kubectl', replacement: null });
      const dictReplace = h.db.upsertDictionary({
        phrase: 'kube cluster',
        replacement: 'Kubernetes cluster',
      });
      const snippet = h.db.upsertSnippet({
        trigger: 'my',
        expansion: 'our',
        exactOnly: false,
      });
      h.db.upsertRegexRule({
        name: 'Ticket Link',
        pattern: 'ticket (\\d+)',
        replacement: 'ISSUE-$1',
        flags: 'giu',
      });

      await h.sm.handlePttDown();
      assert.equal(h.sm.getState(), 'active_ptt');
      assert.equal(h.muteCalls.length, 1);

      const startCmd = h.recordCommands.find((c) => c.action === 'start');
      assert.ok(startCmd?.sessionId);
      assert.equal(startCmd.micProfile, 'quiet');
      assert.equal(startCmd.whisperMode, true);

      t.mock.timers.tick(650);
      await h.sm.handlePttUp();

      assert.equal(h.sm.getState(), 'processing');
      assert.equal(h.getUnmuteCount(), 1);

      await h.sm.handleAudioSubmitted({
        sessionId: startCmd.sessionId,
        wavBuffer: Buffer.from([1, 2, 3, 4]),
        speechDurationMs: 1500,
        totalDurationMs: 2000,
        isSilent: false,
      });

      assert.equal(h.sm.getState(), 'resting');
      assert.equal(h.transcribeCalls.length, 1);
      assert.equal(h.transcribeCalls[0].micProfile, 'quiet');
      assert.deepEqual(h.transcribeCalls[0].contextHints, ['kubectl', 'Kubernetes cluster']);

      assert.equal(h.pasteCalls.length, 1);
      assert.equal(h.pasteCalls[0].text, 'Open our Kubernetes cluster ISSUE-77!');
      assert.equal(h.pasteCalls[0].isTerminal, true);
      assert.equal(h.sounds.at(-1), 'paste');

      const history = h.db.listHistory();
      assert.equal(history.length, 1);
      assert.equal(history[0].pastedText, 'Open our Kubernetes cluster ISSUE-77!');
      assert.equal(history[0].appName, 'wezterm-gui.exe');
      assert.equal(history[0].numWords, 5);
      assert.equal(h.historyAdded.length, 1);

      const updatedDict = h.db.listDictionary();
      assert.equal(updatedDict.find((d) => d.id === dictReplace.id)?.frequencyUsed, 1);
      assert.equal(updatedDict.find((d) => d.id === dictHint.id)?.frequencyUsed, 0);
      const updatedSnippets = h.db.listSnippets();
      assert.equal(updatedSnippets.find((s) => s.id === snippet.id)?.frequencyUsed, 1);
    } finally {
      h.cleanup();
    }
  });

  it('aborts active dictation cleanly on handleCancel, unmutes audio, and ignores stale submission', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const h = createHarness();
    try {
      await h.sm.handleHandsFreeToggle();
      assert.equal(h.sm.getState(), 'active_popo');
      const sessionId = h.recordCommands.at(-1)!.sessionId;

      await h.sm.handleCancel();
      assert.equal(h.sm.getState(), 'resting');
      assert.equal(h.recordCommands.at(-1)?.action, 'cancel');
      assert.equal(h.getUnmuteCount(), 1);

      // Late audio submission for the cancelled session must be ignored
      await h.sm.handleAudioSubmitted({
        sessionId,
        wavBuffer: Buffer.from([1, 2, 3]),
        speechDurationMs: 1000,
        totalDurationMs: 1000,
      });
      assert.equal(h.transcribeCalls.length, 0);
      assert.equal(h.db.listHistory().length, 0);
    } finally {
      h.cleanup();
    }
  });

  it('handles silent audio error toast with auto-reset and clipboard fallback on paste failure', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const h = createHarness({ pasteOk: false, asrText: 'Test fallback text' });
    try {
      // Silent mic path
      await h.sm.handleDirectPttStart();
      const s1 = h.recordCommands.at(-1)!.sessionId;
      t.mock.timers.tick(600);
      await h.sm.handleDirectPttStop();
      // Idempotent second call must be a no-op
      await h.sm.handleDirectPttStop();

      await h.sm.handleAudioSubmitted({
        sessionId: s1,
        wavBuffer: Buffer.alloc(0),
        speechDurationMs: 0,
        totalDurationMs: 600,
        isSilent: true,
      });

      assert.equal(h.sm.getState(), 'error');
      assert.equal(h.sounds.at(-1), 'error');
      assert.equal(h.hudEvents.at(-1)?.toastMessage, 'No audio detected — check your microphone');

      t.mock.timers.tick(3500);
      assert.equal(h.sm.getState(), 'resting');

      // Paste failure clipboard fallback
      await h.sm.handleDirectPttStart();
      const s2 = h.recordCommands.at(-1)!.sessionId;
      t.mock.timers.tick(600);
      await h.sm.handleDirectPttStop();
      await h.sm.handleAudioSubmitted({
        sessionId: s2,
        wavBuffer: Buffer.from([1, 2, 3]),
        speechDurationMs: 800,
        totalDurationMs: 1000,
      });

      assert.deepEqual(h.copyCalls, ['Test fallback text']);
      assert.equal(h.sounds.at(-1), 'alert');
      assert.equal(h.hudEvents.at(-1)?.toastMessage, 'Copied — press Alt+Shift+Z to paste');

      await h.sm.handleCopyLast();
      assert.deepEqual(h.copyCalls, ['Test fallback text', 'Test fallback text']);
    } finally {
      h.cleanup();
    }
  });

  it('logs Alt+F keyboard typo fixes into history with mode typo-fix and notifies hub without skewing voice stats', async () => {
    const h = createHarness({
      foregroundApp: {
        processName: 'Antigravity.exe',
        title: 'soto - Antigravity',
        isTerminal: false,
      },
      selectAllResult: {
        ok: true,
        text: 'i snet teh msg becuase i want to explsin htat',
        previousClipboard: 'keep-me',
      },
    });

    try {
      await h.sm.handleFixInputBox();

      assert.equal(h.pasteCalls.length, 1);
      assert.equal(h.pasteCalls[0].text, 'I sent the msg because I want to explain that');

      const history = h.db.listHistory();
      assert.equal(history.length, 1);
      assert.equal(history[0].asrText, 'i snet teh msg becuase i want to explsin htat');
      assert.equal(history[0].pastedText, 'I sent the msg because I want to explain that');
      assert.equal(history[0].mode, 'typo-fix');
      assert.equal(history[0].modelUsed, 'typo-fixer');
      assert.equal(history[0].appName, 'Antigravity.exe');
      assert.equal(history[0].windowTitle, 'soto - Antigravity');
      assert.equal(history[0].language, 'English');
      assert.equal(history[0].durationSec, 0);
      assert.ok(history[0].e2eLatencyMs >= 0 && history[0].e2eLatencyMs < 100);
      assert.equal(h.historyAdded.length, 1);
      assert.equal(h.historyAdded[0].id, history[0].id);

      // Typo-fix entries must not distort voice dictation WPM / dictation / token counters
      const usageStats = computeUsageStats(history);
      assert.equal(usageStats.totalDictations, 0);
      assert.equal(usageStats.totalWords, 0);
      const tokenStats = getTokenUsageStats(history);
      assert.equal(tokenStats.allTime.dictations, 0);
      assert.equal(tokenStats.allTime.totalTokens, 0);
    } finally {
      h.cleanup();
    }
  });

  it('does not log history when Alt+F finds no typos to change', async () => {
    const h = createHarness({
      selectAllResult: {
        ok: true,
        text: 'Already clean sentence.',
        previousClipboard: 'orig-clip',
      },
    });

    try {
      await h.sm.handleFixInputBox();
      assert.equal(h.pasteCalls.length, 0);
      assert.equal(h.db.listHistory().length, 0);
      assert.equal(h.historyAdded.length, 0);
      assert.deepEqual(h.copyCalls, ['orig-clip']);
    } finally {
      h.cleanup();
    }
  });
});

describe('AppDatabase & computeUsageStats', () => {
  it('deep-merges settings, reorders regex rules, searches history, and computes stats', () => {
    const { dir, dbPath } = createTempDbPath();
    const db = new AppDatabase(dbPath, 'linux');
    try {
      const updated = db.updateSettings({
        shortcuts: { pushToTalk: 'F13' } as AppSettings['shortcuts'],
        cleanup: { allLowercaseApps: ['discord'] } as AppSettings['cleanup'],
      });
      assert.equal(updated.shortcuts.pushToTalk, 'F13');
      assert.equal(updated.shortcuts.handsFree, 'Alt+Space');
      assert.deepEqual(updated.cleanup.allLowercaseApps, ['discord']);
      assert.equal(updated.cleanup.stripExtraFillers, true);

      const r1 = db.upsertRegexRule({ name: 'First', pattern: 'a', replacement: 'b' });
      const r2 = db.upsertRegexRule({ name: 'Second', pattern: 'c', replacement: 'd' });
      const reordered = db.reorderRegexRules([r2.id, r1.id]);
      assert.deepEqual(
        reordered.map((r) => r.name),
        ['Second', 'First']
      );

      const now = new Date();
      const yesterday = new Date(now);
      yesterday.setDate(yesterday.getDate() - 1);
      const twoDaysAgo = new Date(now);
      twoDaysAgo.setDate(twoDaysAgo.getDate() - 2);

      db.addHistory({
        timestamp: twoDaysAgo.toISOString(),
        asrText: 'alpha',
        formattedText: 'alpha',
        pastedText: 'alpha',
        appName: 'code',
        windowTitle: 'editor',
        durationSec: 15,
        speechDurationSec: 15,
        numWords: 20,
        e2eLatencyMs: 100,
        language: 'English',
        micDevice: 'default',
        archived: false,
      });
      db.addHistory({
        timestamp: yesterday.toISOString(),
        asrText: 'beta',
        formattedText: 'beta',
        pastedText: 'beta',
        appName: 'slack',
        windowTitle: 'chat',
        durationSec: 15,
        speechDurationSec: 15,
        numWords: 20,
        e2eLatencyMs: 100,
        language: 'English',
        micDevice: 'default',
        archived: false,
      });
      db.addHistory({
        timestamp: now.toISOString(),
        asrText: 'gamma searchme',
        formattedText: 'gamma searchme',
        pastedText: 'gamma searchme',
        appName: 'ghostty',
        windowTitle: 'term',
        durationSec: 30,
        speechDurationSec: 30,
        numWords: 40,
        e2eLatencyMs: 120,
        language: 'English',
        micDevice: 'default',
        archived: false,
      });

      assert.equal(db.listHistory({ search: 'searchme' }).length, 1);
      assert.equal(db.getLatestHistory()?.pastedText, 'gamma searchme');

      const stats = computeUsageStats(db.listHistory());
      assert.equal(stats.totalWords, 80);
      assert.equal(stats.totalDictations, 3);
      assert.equal(stats.averageWpm, 80);
      assert.equal(stats.todayWords, 40);
      assert.equal(stats.streakDays, 3);
      assert.equal(stats.timeSavedMinutes, 1);

      // Backward compatibility: legacy settings without micProfile default to 'quiet'
      assert.equal(db.getSettings().micProfile, 'quiet');
      assert.equal(db.updateSettings({ micProfile: 'noisy' }).micProfile, 'noisy');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('buildDictionaryContextHints', () => {
  it('uses target replacement spellings, trims, drops empties/disabled, and deduplicates case-insensitively', () => {
    const hints = buildDictionaryContextHints([
      { enabled: true, phrase: '  baller plate  ', replacement: '  Boilerplate  ' },
      { enabled: true, phrase: 'so toe', replacement: 'Soto App' },
      { enabled: true, phrase: 'soto app', replacement: 'soto app' },
      { enabled: true, phrase: 'kubectl', replacement: null },
      { enabled: true, phrase: 'Kubectl', replacement: '   ' },
      { enabled: false, phrase: 'disabled phrase', replacement: 'DisabledTarget' },
      { enabled: true, phrase: '   ', replacement: null },
      { enabled: true, phrase: '   ', replacement: '   ' },
      { enabled: true, phrase: 'doshin', replacement: 'Notion' },
    ]);

    assert.deepEqual(hints, ['Boilerplate', 'Soto App', 'kubectl', 'Notion']);
  });

  it('excludes <=3-char ALL-CAPS acronyms from neural Vocabulary prompt and includes active window proper nouns', () => {
    const hints = buildDictionaryContextHints(
      [
        { enabled: true, phrase: 'ui', replacement: 'UI' },
        { enabled: true, phrase: 'ux', replacement: 'UX' },
        { enabled: true, phrase: 'cli', replacement: 'CLI' },
        { enabled: true, phrase: 'api', replacement: 'API' },
        { enabled: true, phrase: 'cpu', replacement: 'CPU' },
        { enabled: true, phrase: 'gpu', replacement: 'GPU' },
        { enabled: true, phrase: 'ssh', replacement: 'SSH' },
        { enabled: true, phrase: 'sql', replacement: 'SQL' },
        { enabled: true, phrase: 'soto app', replacement: 'Soto App' },
      ],
      'T3Code - Antigravity on Omarchy (Neon) - Google Chrome'
    );

    assert.deepEqual(hints, ['Soto App', 'T3Code', 'Antigravity', 'Omarchy', 'Neon']);
    assert.deepEqual(
      extractWindowContextTokens('T3Code - Antigravity on Omarchy (Neon) - Visual Studio Code'),
      ['T3Code', 'Antigravity', 'Omarchy', 'Neon']
    );
  });
});

describe('isDictionaryHintEcho & zero-speech hint suppression', () => {
  it('flags Vocabulary: prefix and multi-hint hallucinations on near-silent audio without dropping real speech', () => {
    const hints = ['Soto App', 'Kubernetes', 'Poco X7 Pro'];
    assert.equal(isDictionaryHintEcho('Vocabulary: Soto App, Kubernetes', hints, 500), true);
    assert.equal(isDictionaryHintEcho('Soto App, Kubernetes.', hints, 0), true);
    assert.equal(isDictionaryHintEcho('Soto App, Kubernetes.', hints, 120), true);
    assert.equal(isDictionaryHintEcho('Soto App', hints, 120), false);
    assert.equal(isDictionaryHintEcho('Soto App, Kubernetes.', hints, 400), false);
    assert.equal(isDictionaryHintEcho('Check my Kubernetes cluster.', hints, 0), false);
  });

  it('omits contextHints when speechDurationMs is 0 and does not paste dictionary echoes', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const h = createHarness({
      asrText: 'Vocabulary: kubectl, Soto App',
    });

    try {
      h.db.upsertDictionary({ phrase: 'kubectl', replacement: null });
      h.db.upsertDictionary({ phrase: 'soto app', replacement: 'Soto App' });

      await h.sm.handlePttDown();
      const startCmd = h.recordCommands.find((c) => c.action === 'start');
      assert.ok(startCmd?.sessionId);

      t.mock.timers.tick(650);
      await h.sm.handlePttUp();

      await h.sm.handleAudioSubmitted({
        sessionId: startCmd.sessionId,
        wavBuffer: Buffer.from([1, 2, 3, 4]),
        speechDurationMs: 0,
        totalDurationMs: 650,
        isSilent: false,
      });

      assert.equal(h.transcribeCalls.length, 1);
      assert.equal(h.transcribeCalls[0].contextHints, undefined);
      assert.equal(h.pasteCalls.length, 0);
    } finally {
      h.cleanup();
    }
  });
});

describe('Hex neural cleanup during dictation', () => {
  async function submit(h: ReturnType<typeof createHarness>, tick: () => void) {
    await h.sm.handlePttDown();
    tick();
    await h.sm.handlePttUp();
    await h.sm.handleAudioSubmitted({
      sessionId: h.recordCommands[0].sessionId,
      wavBuffer: Buffer.from([1, 2, 3, 4]),
      speechDurationMs: 1500,
      totalDurationMs: 2000,
    });
  }

  for (const scenario of ['disabled', 'exact snippet', 'verbatim', 'non-English'] as const) {
    it('bypasses the worker for ' + scenario, async (t) => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
      let calls = 0;
      const h = createHarness({
        asrText: 'language English<asr_text>hello world<|im_end|>',
        neuralCleanup: async () => { calls++; return 'rewritten'; },
      });
      try {
        const defaults = h.db.getSettings();
        assert.equal(defaults.neuralCleanupEnabled, false);
        assert.equal(defaults.neuralCleanupStyle, 'prose');
        h.db.updateSettings({
          neuralCleanupEnabled: scenario !== 'disabled',
          language: scenario === 'non-English' ? 'Spanish' : 'English',
          rumble: { ...defaults.rumble, verbatim: scenario === 'verbatim' },
        });
        if (scenario === 'exact snippet') {
          h.db.upsertSnippet({ trigger: 'Hello world!', expansion: 'https://example.com/', exactOnly: true });
        }
        await submit(h, () => t.mock.timers.tick(650));
        assert.equal(calls, 0);
        assert.equal(h.pasteCalls[0]?.text, scenario === 'exact snippet' ? 'https://example.com/' : 'hello world');
      } finally {
        h.cleanup();
      }
    });
  }

  it('protects dictionary and window terms, runs rules after cleanup, and preserves ASR history', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const requests: HexCleanupRequest[] = [];
    const rawText = 'language English<asr_text>um open ticket seven<|endoftext|>';
    const h = createHarness({
      foregroundApp: { processName: 'code.exe', title: 'Antigravity - Visual Studio Code', isTerminal: false },
      asrText: rawText,
      neuralCleanup: async (request) => {
        requests.push(request);
        return 'open my ticket 7';
      },
    });
    try {
      h.db.updateSettings({ neuralCleanupEnabled: true, neuralCleanupStyle: 'casual', language: 'auto' });
      h.db.upsertDictionary({ phrase: 'cohere', replacement: 'Cohere' });
      h.db.upsertDictionary({ phrase: 'omitted', replacement: 'Omitted', enabled: false });
      h.db.upsertSnippet({ trigger: 'my', expansion: 'our', exactOnly: false });
      h.db.upsertRegexRule({ name: 'Ticket', pattern: 'ticket (\\d+)', replacement: 'ISSUE-$1', flags: 'g' });
      await submit(h, () => t.mock.timers.tick(650));

      assert.deepEqual(requests, [{
        text: 'um open ticket seven', language: 'en', asrFamily: 'qwen3', style: 'casual',
        protectedTerms: ['Cohere', 'Antigravity'], verbatim: false,
      }]);
      assert.equal(h.pasteCalls[0]?.text, 'open our ISSUE-7');
      assert.equal(h.historyAdded[0]?.asrText, rawText);
    } finally {
      h.cleanup();
    }
  });

  it('applies exact dictionary replacements before Hex cleanup so Hex sees canonical protected terms', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const requests: HexCleanupRequest[] = [];
    const h = createHarness({
      asrText: 'um open anti-gravity in soto app',
      neuralCleanup: async (request) => {
        requests.push(request);
        return request.text.replace(/^um\s+/i, '');
      },
    });
    try {
      h.db.updateSettings({ neuralCleanupEnabled: true, language: 'English' });
      const d1 = h.db.upsertDictionary({ phrase: 'anti-gravity', replacement: 'Antigravity' });
      const d2 = h.db.upsertDictionary({ phrase: 'soto app', replacement: 'Soto App' });
      await submit(h, () => t.mock.timers.tick(650));

      assert.equal(requests.length, 1);
      assert.equal(requests[0].text, 'um open Antigravity in Soto App');
      assert.ok(requests[0].protectedTerms.includes('Antigravity'));
      assert.ok(requests[0].protectedTerms.includes('Soto App'));
      assert.equal(h.pasteCalls[0]?.text, 'open Antigravity in Soto App');

      const dictAfter = h.db.listDictionary();
      assert.equal(dictAfter.find((d) => d.id === d1.id)?.frequencyUsed, 1);
      assert.equal(dictAfter.find((d) => d.id === d2.id)?.frequencyUsed, 1);
    } finally {
      h.cleanup();
    }
  });

  for (const fallback of ['original', 'empty', 'error'] as const) {
    it('runs existing rules on fallback from ' + fallback, async (t) => {
      t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
      const h = createHarness({
        asrText: 'hello world',
        neuralCleanup: async ({ text }) => {
          if (fallback === 'error') throw new Error('worker exited');
          return fallback === 'empty' ? '  ' : text;
        },
      });
      try {
        h.db.updateSettings({ neuralCleanupEnabled: true });
        h.db.upsertRegexRule({ name: 'Example', pattern: 'world', replacement: 'there', flags: 'g' });
        await submit(h, () => t.mock.timers.tick(650));
        assert.equal(h.pasteCalls[0]?.text, 'hello there');
      } finally {
        h.cleanup();
      }
    });
  }

  it('never pastes or records history when cancelled during cleanup', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    let resolveCleanup!: (text: string) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const h = createHarness({
      neuralCleanup: () => new Promise((resolve) => {
        resolveCleanup = resolve;
        markStarted();
      }),
    });
    try {
      h.db.updateSettings({ neuralCleanupEnabled: true });
      const submitted = submit(h, () => t.mock.timers.tick(650));
      await started;
      await h.sm.handleCancel();
      resolveCleanup('stale result');
      await submitted;
      assert.equal(h.pasteCalls.length, 0);
      assert.equal(h.historyAdded.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it('reuses speculative end-of-speech preflight without re-transcribing and invalidates when speech resumes', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const h = createHarness({ asrText: 'preflight fast result' });
    try {
      // 1. Preflight hit: transcribe runs ONCE during recording, then submit reuses it
      await h.sm.handlePttDown();
      const s1 = h.recordCommands.at(-1)!.sessionId;
      h.sm.handleAudioPreflight({
        sessionId: s1,
        preflightSeq: 1,
        wavBuffer: Buffer.from([1, 2, 3, 4]),
        speechDurationMs: 900,
        totalDurationMs: 1200,
      });
      // Let preflight settle while user is still releasing PTT
      await Promise.resolve();
      await Promise.resolve();
      t.mock.timers.tick(650);
      await h.sm.handlePttUp();
      await h.sm.handleAudioSubmitted({
        sessionId: s1,
        wavBuffer: Buffer.from([1, 2, 3, 4]),
        reusePreflightSeq: 1,
        speechDurationMs: 900,
        totalDurationMs: 1200,
      });
      assert.equal(h.transcribeCalls.length, 1);
      assert.equal(h.pasteCalls.at(-1)?.text, 'preflight fast result');

      // 2. Preflight invalidated when speaker resumes -> falls back to full submit
      await h.sm.handlePttDown();
      const s2 = h.recordCommands.at(-1)!.sessionId;
      h.sm.handleAudioPreflight({
        sessionId: s2,
        preflightSeq: 1,
        wavBuffer: Buffer.from([1, 2, 3, 4]),
        speechDurationMs: 600,
        totalDurationMs: 800,
      });
      h.sm.invalidateAudioPreflight(s2);
      t.mock.timers.tick(700);
      await h.sm.handlePttUp();
      await h.sm.handleAudioSubmitted({
        sessionId: s2,
        wavBuffer: Buffer.from([5, 6, 7, 8]),
        speechDurationMs: 1200,
        totalDurationMs: 1500,
      });
      assert.equal(h.transcribeCalls.length, 3);
      assert.equal(h.pasteCalls.at(-1)?.text, 'preflight fast result');
    } finally {
      h.cleanup();
    }
  });

  it('auto-learns from native before/after edit observation, pops Flow Bar learnedNotice, and supports 1-click Undo', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const h = createHarness({
      asrText: 'check how vespa flow handles this',
      enableNativeEditWatch: true,
    });
    try {
      await submit(h, () => t.mock.timers.tick(650));
      assert.equal(h.editWatchStarts.length, 1);
      const watch = h.editWatchStarts[0];
      assert.equal(watch.pastedText, 'check how vespa flow handles this');

      h.sm.handleNativeEditObserved({
        pasteId: watch.pasteId,
        pastedText: watch.pastedText,
        initialText: 'Header.\ncheck how vespa flow handles this\nFooter.',
        finalText: 'Header.\ncheck how Wispr Flow handles this\nFooter.',
        processName: 'notepad.exe',
        title: 'Untitled - Notepad',
        endReason: 'enter',
        keystrokes: 12,
      });

      const learned = h.db.listDictionary().find((d) => d.replacement === 'Wispr Flow');
      assert.ok(learned, 'expected Wispr Flow to be auto-added to dictionary');
      assert.equal(learned.phrase, 'vespa flow');

      const notice = h.hudEvents.at(-1)?.learnedNotice;
      assert.ok(notice);
      assert.equal(notice.kind, 'auto-added');
      assert.deepEqual(notice.terms, ['Wispr Flow']);
      assert.equal(h.sounds.at(-1), 'achievement');

      const removed = h.sm.undoAutoLearned(notice.id);
      assert.equal(removed, 1);
      assert.equal(h.db.listDictionary().find((d) => d.id === learned.id), undefined);
      assert.equal(h.hudEvents.at(-1)?.learnedNotice, undefined);
    } finally {
      h.cleanup();
    }
  });

  it('shows compact Flow Bar suggestion notice for low-phonetic edits and promotes on Add', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const h = createHarness({
      asrText: 'post this on Twitter today',
      enableNativeEditWatch: true,
    });
    try {
      await submit(h, () => t.mock.timers.tick(650));
      const watch = h.editWatchStarts[0];

      h.sm.handleNativeEditObserved({
        pasteId: watch.pasteId,
        pastedText: watch.pastedText,
        initialText: 'post this on Twitter today',
        finalText: 'post this on X today',
        processName: 'notepad.exe',
        title: 'Untitled - Notepad',
        endReason: 'idle',
        keystrokes: 4,
      });

      const notice = h.hudEvents.at(-1)?.learnedNotice;
      assert.ok(notice);
      assert.equal(notice.kind, 'suggested');
      assert.deepEqual(notice.terms, ['X']);
      assert.equal(h.db.listDictionarySuggestions().length, 1);

      const accepted = h.sm.acceptSuggestedNotice(notice.id);
      assert.equal(accepted, 1);
      assert.equal(h.db.listDictionarySuggestions().length, 0);
      assert.ok(h.db.listDictionary().some((d) => d.phrase === 'Twitter' && d.replacement === 'X'));
      assert.equal(h.hudEvents.at(-1)?.learnedNotice, undefined);
      assert.equal(h.sounds.at(-1), 'success');
    } finally {
      h.cleanup();
    }
  });
});

describe('Hands-Free Ctrl+Win+Space transitions', () => {
  it('locks active_ptt into active_popo on Ctrl+Win+Space even after holding Ctrl+Win > 500ms', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const h = createHarness();
    try {
      await h.sm.handlePttDown();
      assert.equal(h.sm.getState(), 'active_ptt');

      // Hold Ctrl+Win for > 500ms while speaking, then tap Space to lock hands-free
      t.mock.timers.tick(1200);
      await h.sm.handleHandsFreeToggle();
      assert.equal(h.sm.getState(), 'active_popo');
      assert.equal(h.sounds.at(-1), 'popoLock');
      assert.equal(h.recordCommands.at(-1)?.action, 'start');

      // Pressing Ctrl+Win+Space again stops hands-free cleanly
      t.mock.timers.tick(800);
      await h.sm.handlePttDown();
      assert.equal(h.sm.getState(), 'processing');
      // Trailing Space from the same Ctrl+Win+Space chord is ignored even if processing ends immediately
      await h.sm.handleAudioSubmitted({
        sessionId: h.recordCommands[0].sessionId,
        wavBuffer: Buffer.from([1, 2, 3, 4]),
        speechDurationMs: 1200,
        totalDurationMs: 2000,
      });
      assert.equal(h.sm.getState(), 'resting');
      t.mock.timers.tick(25);
      await h.sm.handleHandsFreeToggle();
      assert.equal(h.sm.getState(), 'resting');
    } finally {
      h.cleanup();
    }
  });

  it('keeps active_popo locked when Ctrl+Win+Space follows a short Ctrl+Win tap within double-tap window', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const h = createHarness();
    try {
      // Initial short Ctrl+Win tap
      await h.sm.handlePttDown();
      t.mock.timers.tick(90);
      await h.sm.handlePttUp();
      assert.equal(h.sm.getState(), 'resting');

      // User presses Ctrl+Win+Space 150ms later: Ctrl+Win enters active_popo via double-tap,
      // and trailing Space 25ms later must NOT immediately stop the new hands-free session.
      t.mock.timers.tick(150);
      await h.sm.handlePttDown();
      assert.equal(h.sm.getState(), 'active_popo');

      t.mock.timers.tick(25);
      await h.sm.handleHandsFreeToggle();
      assert.equal(h.sm.getState(), 'active_popo');

      // Stopping hands-free later works normally
      t.mock.timers.tick(700);
      await h.sm.handleHandsFreeToggle();
      assert.equal(h.sm.getState(), 'processing');
    } finally {
      h.cleanup();
    }
  });
});

describe('Save audio file path workflow', () => {
  it('starts hands-free in audio-file mode from idle without prewarming ASR, skips transcription, saves WAV, and pastes path', async () => {
    const h = createHarness();
    try {
      await h.sm.handleSaveAudioPath();
      assert.equal(h.sm.getState(), 'active_popo');
      assert.equal(h.getPrewarmCalls(), 0);
      assert.equal(h.recordCommands[0].action, 'start');
      assert.equal(h.recordCommands[0].skipPreflight, true);
      assert.equal(h.hudEvents.at(-1)?.outputMode, 'audio-file');

      await h.sm.handleSaveAudioPath();
      assert.equal(h.sm.getState(), 'processing');
      assert.equal(h.recordCommands[1].action, 'stop');
      assert.equal(h.recordCommands[1].skipPreflight, true);

      const wav = Buffer.alloc(44 + 256, 7);
      await h.sm.handleAudioSubmitted({
        sessionId: h.recordCommands[0].sessionId,
        wavBuffer: wav,
        speechDurationMs: 1200,
        totalDurationMs: 1800,
      });

      assert.equal(h.transcribeCalls.length, 0);
      assert.equal(h.pasteCalls.length, 1);
      const pastedPath = h.pasteCalls[0].text;
      assert.ok(pastedPath.endsWith('.wav'));
      assert.ok(fs.existsSync(pastedPath));
      assert.equal(h.db.getLastRecordingPath(), pastedPath);
      assert.equal(h.sounds.at(-1), 'paste');
      assert.equal(h.hudEvents.at(-1)?.toastMessage, 'Audio path pasted');
      assert.equal(h.hudEvents.at(-1)?.outputMode, 'dictation');
      assert.equal(h.historyAdded.length, 1);
      assert.equal(h.historyAdded[0].mode, 'audio-file');
      assert.equal(h.historyAdded[0].modelUsed, 'wav-recorder');

      const usage = computeUsageStats(h.db.listHistory());
      const tokenStats = getTokenUsageStats(h.db.listHistory());
      assert.equal(usage.totalDictations, 0);
      assert.equal(tokenStats.allTime.dictations, 0);
    } finally {
      h.cleanup();
    }
  });

  it('switches active PTT recording into audio-file mode with skipPreflight and skips ASR', async () => {
    const h = createHarness();
    try {
      await h.sm.handlePttDown();
      assert.equal(h.sm.getState(), 'active_ptt');
      const sid = h.recordCommands[0].sessionId;

      await h.sm.handleSaveAudioPath();
      assert.equal(h.sm.getState(), 'processing');
      assert.equal(h.recordCommands[1].action, 'stop');
      assert.equal(h.recordCommands[1].skipPreflight, true);

      await h.sm.handleAudioSubmitted({
        sessionId: sid,
        wavBuffer: Buffer.alloc(44 + 128, 3),
        speechDurationMs: 900,
        totalDurationMs: 1100,
      });

      assert.equal(h.transcribeCalls.length, 0);
      assert.equal(h.pasteCalls.length, 1);
      assert.ok(fs.existsSync(h.pasteCalls[0].text));
      assert.equal(h.sm.getState(), 'resting');
    } finally {
      h.cleanup();
    }
  });

  it('persists WAV in background during normal dictation and separates Paste Last Transcript from Paste Last Recording Path', async () => {
    const h = createHarness({ asrText: 'language English<asr_text>hello transcript' });
    try {
      await h.sm.handleHandsFreeToggle();
      const sid = h.recordCommands[0].sessionId;
      await h.sm.handleHandsFreeToggle();
      await h.sm.handleAudioSubmitted({
        sessionId: sid,
        wavBuffer: Buffer.alloc(44 + 320, 5),
        speechDurationMs: 1000,
        totalDurationMs: 1500,
      });

      // Wait briefly for fire-and-forget WAV write
      await new Promise((r) => setTimeout(r, 40));

      const savedPath = h.db.getLastRecordingPath();
      assert.ok(savedPath && fs.existsSync(savedPath));
      assert.equal(h.lastRecordingSavedPaths.at(-1), savedPath);

      // Also record an audio-file entry so it becomes the newest history row
      await h.sm.handleSaveAudioPath();
      const sid2 = h.recordCommands[2].sessionId;
      await h.sm.handleSaveAudioPath();
      await h.sm.handleAudioSubmitted({
        sessionId: sid2,
        wavBuffer: Buffer.alloc(44 + 200, 9),
        speechDurationMs: 800,
        totalDurationMs: 1000,
      });

      const audioPath = h.db.getLastRecordingPath()!;
      assert.notEqual(audioPath, savedPath);

      h.pasteCalls.length = 0;
      await h.sm.handlePasteLast();
      assert.equal(h.pasteCalls.at(-1)?.text, 'hello transcript');

      await h.sm.handlePasteLastRecordingPath();
      assert.equal(h.pasteCalls.at(-1)?.text, audioPath);
      assert.equal(h.hudEvents.at(-1)?.toastMessage, 'Audio path pasted');

      // Deleted recording shows friendly alert instead of pasting dead path
      fs.unlinkSync(audioPath);
      h.pasteCalls.length = 0;
      await h.sm.handlePasteLastRecordingPath();
      assert.equal(h.pasteCalls.length, 0);
      assert.equal(h.sounds.at(-1), 'alert');
      assert.equal(h.hudEvents.at(-1)?.toastMessage, 'No saved voice recording found');
    } finally {
      h.cleanup();
    }
  });

  it('supports Win+Alt audio-file PTT hold/release, quick-tap debounce, other-key abort, and seamless upgrade to Win+Alt+Space hands-free', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const h = createHarness();
    try {
      // Quick tap < 500ms cancels cleanly without ASR or error
      await h.sm.handleAudioPathPttDown();
      assert.equal(h.sm.getState(), 'active_ptt');
      assert.equal(h.getPrewarmCalls(), 0);
      assert.equal(h.hudEvents.at(-1)?.outputMode, 'audio-file');
      t.mock.timers.tick(150);
      await h.sm.handleAudioPathPttUp();
      assert.equal(h.sm.getState(), 'resting');
      assert.equal(h.recordCommands.at(-1)?.action, 'cancel');
      assert.equal(h.transcribeCalls.length, 0);

      // Hold Win+Alt > 500ms and release -> saves WAV & pastes path
      t.mock.timers.tick(700);
      await h.sm.handleAudioPathPttDown();
      const sid1 = h.recordCommands.at(-1)!.sessionId;
      assert.equal(h.recordCommands.at(-1)?.skipPreflight, true);
      t.mock.timers.tick(800);
      await h.sm.handleAudioPathPttUp();
      assert.equal(h.sm.getState(), 'processing');
      assert.equal(h.recordCommands.at(-1)?.action, 'stop');
      assert.equal(h.recordCommands.at(-1)?.skipPreflight, true);
      await h.sm.handleAudioSubmitted({
        sessionId: sid1,
        wavBuffer: Buffer.alloc(44 + 160, 4),
        speechDurationMs: 600,
        totalDurationMs: 800,
      });
      assert.equal(h.transcribeCalls.length, 0);
      assert.equal(h.pasteCalls.length, 1);
      assert.ok(fs.existsSync(h.pasteCalls[0].text));
      assert.equal(h.sounds.at(-1), 'paste');
      assert.equal(h.hudEvents.at(-1)?.toastMessage, 'Audio path pasted');

      // Other-key abort (e.g. Win+Alt+R Game Bar) cancels cleanly
      await h.sm.handleAudioPathPttDown();
      assert.equal(h.sm.getState(), 'active_ptt');
      await h.sm.handleAudioPathPttOtherKey();
      assert.equal(h.sm.getState(), 'resting');
      assert.equal(h.recordCommands.at(-1)?.action, 'cancel');
      assert.equal(h.hudEvents.at(-1)?.outputMode, 'dictation');

      // Win+Alt held + Win+Alt+Space upgrades seamlessly into hands-free audio-file mode
      await h.sm.handleAudioPathPttDown();
      const sid2 = h.recordCommands.at(-1)!.sessionId;
      t.mock.timers.tick(250);
      await h.sm.handleSaveAudioPath();
      assert.equal(h.sm.getState(), 'active_popo');
      assert.equal(h.sounds.at(-1), 'popoLock');
      assert.equal(h.hudEvents.at(-1)?.outputMode, 'audio-file');

      // Stray audio-path PTT release does not stop the upgraded hands-free session
      await h.sm.handleAudioPathPttUp();
      assert.equal(h.sm.getState(), 'active_popo');

      // Tapping Win+Alt+Space again stops and saves WAV path
      t.mock.timers.tick(700);
      await h.sm.handleSaveAudioPath();
      assert.equal(h.sm.getState(), 'processing');
      await h.sm.handleAudioSubmitted({
        sessionId: sid2,
        wavBuffer: Buffer.alloc(44 + 220, 6),
        speechDurationMs: 700,
        totalDurationMs: 950,
      });
      assert.equal(h.transcribeCalls.length, 0);
      assert.equal(h.pasteCalls.length, 2);
      assert.ok(fs.existsSync(h.pasteCalls[1].text));
    } finally {
      h.cleanup();
    }
  });

  it('stops active hands-free normal dictation on Win+Alt+Space, skips ASR, and pastes WAV path', async () => {
    const h = createHarness();
    try {
      await h.sm.handleHandsFreeToggle();
      assert.equal(h.sm.getState(), 'active_popo');
      assert.equal(h.hudEvents.at(-1)?.outputMode, 'dictation');
      const sid = h.recordCommands[0].sessionId;

      await h.sm.handleSaveAudioPath();
      assert.equal(h.sm.getState(), 'processing');
      assert.equal(h.recordCommands[1].action, 'stop');
      assert.equal(h.recordCommands[1].skipPreflight, true);

      await h.sm.handleAudioSubmitted({
        sessionId: sid,
        wavBuffer: Buffer.alloc(44 + 190, 8),
        speechDurationMs: 650,
        totalDurationMs: 900,
      });

      assert.equal(h.transcribeCalls.length, 0);
      assert.equal(h.pasteCalls.length, 1);
      assert.ok(fs.existsSync(h.pasteCalls[0].text));
      assert.equal(h.historyAdded[0].mode, 'audio-file');
    } finally {
      h.cleanup();
    }
  });

  it('ignores bare Win+Alt down during normal hands-free dictation and skips corpus clips for audio-file sessions', async () => {
    const h = createHarness();
    try {
      await h.sm.handleHandsFreeToggle();
      assert.equal(h.sm.getState(), 'active_popo');
      assert.equal(h.hudEvents.at(-1)?.outputMode, 'dictation');

      // Bare Win+Alt down (e.g. start of Win+Alt+R Game Bar) must NOT stop dictation
      await h.sm.handleAudioPathPttDown();
      assert.equal(h.sm.getState(), 'active_popo');
      assert.equal(h.hudEvents.at(-1)?.outputMode, 'dictation');
      assert.equal(h.recordCommands.length, 1);

      await h.sm.handleCancel();

      // Audio-file session ignores late corpus clip attachment
      await h.sm.handleSaveAudioPath();
      const audioSid = h.recordCommands.at(-1)!.sessionId;
      await h.sm.handleSaveAudioPath();
      await h.sm.handleAudioSubmitted({
        sessionId: audioSid,
        wavBuffer: Buffer.alloc(44 + 128, 7),
        speechDurationMs: 500,
        totalDurationMs: 700,
      });
      h.sm.attachCorpusClip(audioSid, Buffer.from([1, 2, 3, 4]));
      assert.equal(h.savedCorpusClips.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it('prevents out-of-order background saveWav completions from overwriting a newer lastRecordingPath', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soto-ooo-'));
    const db = new AppDatabase(path.join(dir, 'flow.sqlite'), 'win32');
    const savedEvents: string[] = [];
    const sids: string[] = [];
    const resolvers: Array<() => void> = [];
    const fileA = path.join(dir, 'a.wav');
    const fileB = path.join(dir, 'b.wav');
    let callIdx = 0;

    const sm = new DictationStateMachine({
      getSettings: (): AppSettings => db.getSettings(),
      platform: {
        kind: 'win32',
        async start() {},
        async stop() {},
        async updateShortcuts() {},
        async startShortcutCapture() {},
        async stopShortcutCapture() {},
        async getForegroundApp() {
          return { processName: 'notepad.exe', title: 'Untitled', isTerminal: false };
        },
        async pasteText() {
          return { ok: true };
        },
        async copyText() {
          return { ok: true };
        },
        async muteOtherAudio() {},
        async unmuteOtherAudio() {},
        async getOmarchyEnvironment() {
          return {} as OmarchyEnvironment;
        },
        getHelperPids() {
          return [];
        },
      },
      asr: {
        id: 'llama-server',
        async start() {},
        async stop() {},
        async restart() {},
        async listDevices() {
          return [];
        },
        getStatus(): ModelStatus {
          return {
            state: 'ready',
            engine: 'llama-server',
            modelName: 'mock',
            modelPresent: true,
            mmprojPresent: true,
            runtimePresent: true,
            activeDeviceId: 'Vulkan0',
            activeDeviceName: 'Mock GPU',
            availableDevices: [],
          };
        },
        async transcribe(): Promise<TranscribeResult> {
          return { rawText: 'hello', detectedLanguage: 'English', asrLatencyMs: 10 };
        },
        onStatusChange() {
          return () => {};
        },
      },
      db,
      recordingStore: {
        resolveExisting: (p) => p ?? null,
        saveWav() {
          const target = callIdx++ === 0 ? fileA : fileB;
          return new Promise((resolve) => {
            resolvers.push(() =>
              resolve({ filePath: target, fileName: path.basename(target), bytes: 100 })
            );
          });
        },
      },
      sendHudState() {},
      sendRecordCommand(cmd) {
        if (cmd.action === 'start') sids.push(cmd.sessionId);
      },
      playSound() {},
      onHistoryAdded() {},
      onLastRecordingSaved: (p) => savedEvents.push(p),
    });

    try {
      // Dictation A kicks off background save A
      await sm.handleHandsFreeToggle();
      await sm.handleHandsFreeToggle();
      await sm.handleAudioSubmitted({
        sessionId: sids[0],
        wavBuffer: Buffer.alloc(44 + 100, 1),
        speechDurationMs: 500,
        totalDurationMs: 700,
      });

      // Dictation B kicks off background save B before A completes
      await sm.handleHandsFreeToggle();
      await sm.handleHandsFreeToggle();
      await sm.handleAudioSubmitted({
        sessionId: sids[1],
        wavBuffer: Buffer.alloc(44 + 100, 2),
        speechDurationMs: 500,
        totalDurationMs: 700,
      });

      assert.equal(resolvers.length, 2);

      // Resolve B BEFORE A
      resolvers[1]();
      await new Promise((r) => setTimeout(r, 10));
      resolvers[0]();
      await new Promise((r) => setTimeout(r, 10));

      assert.equal(db.getLastRecordingPath(), fileB);
      assert.deepEqual(savedEvents, [fileB]);
    } finally {
      sm.dispose();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('errors cleanly on silent audio-file recording without overwriting previous lastRecordingPath', async () => {
    const h = createHarness();
    try {
      const existing = await h.recordingStore.saveWav(Buffer.alloc(44 + 64, 2));
      assert.ok(existing);
      h.db.setLastRecordingPath(existing.filePath);

      await h.sm.handleSaveAudioPath();
      const sid = h.recordCommands[0].sessionId;
      await h.sm.handleSaveAudioPath();
      await h.sm.handleAudioSubmitted({
        sessionId: sid,
        wavBuffer: Buffer.alloc(44),
        speechDurationMs: 0,
        totalDurationMs: 400,
        isSilent: true,
      });

      assert.equal(h.sm.getState(), 'error');
      assert.equal(h.db.getLastRecordingPath(), existing.filePath);
      assert.equal(h.pasteCalls.length, 0);
      assert.equal(h.transcribeCalls.length, 0);
    } finally {
      h.cleanup();
    }
  });
});

describe('Enter stops hands-free mode', () => {
  it('activates Enter hook in normal hands-free dictation and stops, transcribes, and pastes on Enter', async () => {
    const h = createHarness({ asrText: 'language English<asr_text>stopped with enter' });
    try {
      await h.sm.handleHandsFreeToggle();
      const sid = h.recordCommands[0].sessionId;
      assert.equal(h.sm.getState(), 'active_popo');
      assert.deepEqual(h.handsFreeActiveCalls, [true]);

      await h.sm.handleHandsFreeEnter();
      assert.equal(h.sm.getState(), 'processing');
      assert.deepEqual(h.handsFreeActiveCalls, [true, false]);
      assert.equal(h.recordCommands[1].action, 'stop');

      await h.sm.handleAudioSubmitted({
        sessionId: sid,
        wavBuffer: Buffer.alloc(44 + 200, 3),
        speechDurationMs: 600,
        totalDurationMs: 900,
      });

      assert.equal(h.transcribeCalls.length, 1);
      assert.equal(h.pasteCalls.at(-1)?.text, 'stopped with enter');
    } finally {
      h.cleanup();
    }
  });

  it('stops hands-free audio-file recording on Enter, skips ASR, saves WAV, and pastes path', async () => {
    const h = createHarness();
    try {
      await h.sm.handleSaveAudioPath();
      const sid = h.recordCommands[0].sessionId;
      assert.equal(h.sm.getState(), 'active_popo');
      assert.deepEqual(h.handsFreeActiveCalls, [true]);

      await h.sm.handleHandsFreeEnter();
      assert.equal(h.sm.getState(), 'processing');
      assert.deepEqual(h.handsFreeActiveCalls, [true, false]);
      assert.equal(h.recordCommands[1].skipPreflight, true);

      await h.sm.handleAudioSubmitted({
        sessionId: sid,
        wavBuffer: Buffer.alloc(44 + 180, 9),
        speechDurationMs: 500,
        totalDurationMs: 800,
      });

      assert.equal(h.transcribeCalls.length, 0);
      assert.equal(h.pasteCalls.length, 1);
      assert.ok(fs.existsSync(h.pasteCalls[0].text));
      assert.equal(h.historyAdded[0].mode, 'audio-file');
    } finally {
      h.cleanup();
    }
  });

  it('never activates Enter hook when enterStopsHandsFree is false', async () => {
    const h = createHarness();
    try {
      h.db.updateSettings({ enterStopsHandsFree: false });
      await h.sm.handleHandsFreeToggle();
      assert.equal(h.sm.getState(), 'active_popo');
      assert.deepEqual(h.handsFreeActiveCalls, []);
      await h.sm.handleCancel();
      assert.deepEqual(h.handsFreeActiveCalls, []);
    } finally {
      h.cleanup();
    }
  });
});
