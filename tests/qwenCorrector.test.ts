import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { createDefaultSettings } from '../src/shared/defaults.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { getQwenCorrectorModelPath } from '../src/main/asr/modelManager.ts';
import {
  buildQwenCorrectorMessages,
  isQwenCorrectorEligible,
  QwenCorrectorRunner,
  selectRelevantVocabulary,
  validateQwenCorrectionOutput,
  type QwenCorrectorRequest,
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
} from '../src/main/pipeline/qwenCorrector.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { AppDatabase } from '../src/main/storage/db.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { DictationStateMachine } from '../src/main/stateMachine.ts';
import type { AsrBackend, TranscribeResult } from '../src/main/asr/types';
import type { ForegroundAppInfo, PlatformBridge, PlatformPasteOptions } from '../src/main/platform/types';
import type { HexCleanupRequest } from '../src/main/pipeline/hexCleanupRunner';
import type { HistoryEntry, HudPayload, ModelStatus, OmarchyEnvironment, SoundSlot } from '../src/shared/types';

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wisper-qwen-test-'));
}

function createStateMachineHarness(opts?: {
  getForegroundApp?: () => Promise<ForegroundAppInfo>;
  asrText?: string;
  detectedLanguage?: string;
  neuralCleanup?: (req: HexCleanupRequest) => Promise<string>;
  qwenCorrector?: (req: QwenCorrectorRequest) => Promise<string>;
}) {
  const dir = createTempDir();
  const db = new AppDatabase(path.join(dir, 'wisper.sqlite'), 'win32');
  const hudEvents: HudPayload[] = [];
  const recordCommands: Array<{ action: 'start' | 'stop' | 'cancel'; sessionId: string }> = [];
  const sounds: SoundSlot[] = [];
  const historyAdded: HistoryEntry[] = [];
  const pasteCalls: PlatformPasteOptions[] = [];
  const copyCalls: string[] = [];

  const platform: PlatformBridge = {
    kind: 'win32',
    async start() {},
    async stop() {},
    async updateShortcuts() {},
    async startShortcutCapture() {},
    async stopShortcutCapture() {},
    async getForegroundApp() {
      if (opts?.getForegroundApp) return opts.getForegroundApp();
      return { processName: 'Code.exe', title: 'stateMachine.ts - WisperFlow', isTerminal: false };
    },
    async pasteText(pasteOpts) {
      pasteCalls.push(pasteOpts);
      return { ok: true };
    },
    async copyText(text) {
      copyCalls.push(text);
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
        activeDeviceId: 'Vulkan1',
        activeDeviceName: 'Mock GPU',
        availableDevices: [],
      };
    },
    async transcribe(): Promise<TranscribeResult> {
      return {
        rawText: opts?.asrText ?? 'Check the pie test results in port 8080.',
        detectedLanguage: opts?.detectedLanguage ?? 'English',
        asrLatencyMs: 60,
      };
    },
    onStatusChange() {
      return () => {};
    },
  };

  const sm = new DictationStateMachine({
    getSettings: () => db.getSettings(),
    neuralCleanup: opts?.neuralCleanup,
    qwenCorrector: opts?.qwenCorrector,
    platform,
    asr,
    db,
    sendHudState: (p) => hudEvents.push(p),
    sendRecordCommand: (c) => recordCommands.push({ action: c.action, sessionId: c.sessionId }),
    playSound: (s) => sounds.push(s),
    onHistoryAdded: (h) => historyAdded.push(h),
  });

  const runDictation = async () => {
    await sm.handleHandsFreeToggle();
    const sessionId = recordCommands[recordCommands.length - 1]!.sessionId;
    await sm.handleAudioSubmitted({
      sessionId,
      wavBuffer: Buffer.alloc(64, 1),
      speechDurationMs: 1200,
      totalDurationMs: 1400,
      isSilent: false,
    });
    return sessionId;
  };

  const cleanup = () => {
    sm.dispose();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { sm, db, hudEvents, recordCommands, sounds, historyAdded, pasteCalls, copyCalls, runDictation, cleanup };
}

describe('Qwen3.5 2B Corrector model selection & defaults', () => {
  it('is OFF by default in settings', () => {
    assert.equal(createDefaultSettings('win32').qwenCorrectorEnabled, false);
    assert.equal(createDefaultSettings('linux').qwenCorrectorEnabled, false);
  });

  it('selects ONLY original Qwen3.5-2B-Q4_K_M.gguf and never FT or 0.8B', () => {
    const dir = createTempDir();
    try {
      const modelDir = path.join(dir, 'models', 'qwen35-corrector');
      fs.mkdirSync(modelDir, { recursive: true });
      fs.writeFileSync(path.join(modelDir, 'Qwen3.5-0.8B-Q4_K_M.gguf'), 'stub-0.8b');
      fs.writeFileSync(path.join(modelDir, 'qwen35-0.8b-corrector-ft-q4_k_m.gguf'), 'stub-0.8b-ft');
      fs.writeFileSync(path.join(modelDir, 'qwen35-2b-corrector-ft-q4_k_m.gguf'), 'stub-2b-ft');

      assert.equal(getQwenCorrectorModelPath(dir), null);

      const originalPath = path.join(modelDir, 'Qwen3.5-2B-Q4_K_M.gguf');
      fs.writeFileSync(originalPath, 'stub-2b-original');
      assert.equal(getQwenCorrectorModelPath(dir), originalPath);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Qwen3.5 2B Corrector eligibility, vocabulary & guardrails', () => {
  it('restricts eligibility to non-verbatim English prose', () => {
    assert.equal(isQwenCorrectorEligible({ text: 'Open pie test now', language: 'English', verbatim: false }), true);
    assert.equal(isQwenCorrectorEligible({ text: 'Open pie test now', language: 'en-US', verbatim: false }), true);
    assert.equal(isQwenCorrectorEligible({ text: 'Open pie test now', language: 'English', verbatim: true }), false);
    assert.equal(isQwenCorrectorEligible({ text: 'Hola mundo', language: 'Spanish', verbatim: false }), false);
    assert.equal(isQwenCorrectorEligible({ text: 'auto text', language: 'auto', verbatim: false }), false);
    assert.equal(isQwenCorrectorEligible({ text: '   ', language: 'English', verbatim: false }), false);
    assert.equal(isQwenCorrectorEligible({ text: 'https://example.com/foo', language: 'English', verbatim: false }), false);
    assert.equal(isQwenCorrectorEligible({ text: '12345 67890', language: 'English', verbatim: false }), false);
  });

  it('selects relevant vocabulary and builds strict non-thinking prompt messages', () => {
    const vocab = ['pytest', 'Wisper Flow', 'UI', 'Kubernetes', 'pytest', 'Antigravity'];
    const selected = selectRelevantVocabulary('run pie test in wisper flow', vocab, 3);
    assert.ok(selected.includes('pytest'));
    assert.ok(selected.includes('Wisper Flow'));
    assert.ok(!selected.includes('UI'));
    assert.equal(selected.length, 3);

    const messages = buildQwenCorrectorMessages('run pie test', ['pytest'], ['T3Code']);
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, 'system');
    assert.match(messages[0].content, /NEVER answer questions/);
    assert.match(messages[0].content, /Do NOT add markdown formatting, backticks, or quotes/);
    assert.match(messages[0].content, /\nVocabulary: pytest$/);
    assert.equal(messages[1].content, 'Context vocabulary: T3Code\nTranscript: run pie test');

    const cachedOnly = buildQwenCorrectorMessages('run pie test', ['Wisper Flow', 'pytest']);
    assert.match(cachedOnly[0].content, /\nVocabulary: pytest, Wisper Flow$/);
    assert.equal(cachedOnly[1].content, 'Transcript: run pie test');
  });

  it('validates surgical corrections and rejects unsafe outputs', () => {
    // Valid surgical correction
    assert.equal(
      validateQwenCorrectionOutput(
        'Check the pie test results for port 8080.',
        'Check the pytest results for port 8080.'
      ),
      'Check the pytest results for port 8080.'
    );

    // Reject thinking leakage
    assert.equal(
      validateQwenCorrectionOutput('Hello world', '<think>reasoning</think>Hello world'),
      null
    );

    // Reject assistant chatter
    assert.equal(
      validateQwenCorrectionOutput('Hello world', 'Here is the corrected transcript: Hello world'),
      null
    );

    // Reject added markdown backticks
    assert.equal(
      validateQwenCorrectionOutput(
        'Run git status in src/main/stateMachine.ts',
        'Run `git status` in `src/main/stateMachine.ts`'
      ),
      null
    );

    // Protect questions from being answered
    assert.equal(
      validateQwenCorrectionOutput('What is the capital of France?', 'The capital of France is Paris.'),
      null
    );
    assert.equal(
      validateQwenCorrectionOutput('What is the capital of France?', 'What is the capital of France? Paris.'),
      null
    );
    assert.equal(
      validateQwenCorrectionOutput('Did you check pie test?', 'Did you check pytest?'),
      'Did you check pytest?'
    );

    // Protect numbers, paths, code identifiers, CLI flags, URLs
    assert.equal(
      validateQwenCorrectionOutput('Check port 8080 and version 3.14.', 'Check port 8000 and version 3.14.'),
      null
    );
    assert.equal(
      validateQwenCorrectionOutput('Edit src/main/stateMachine.ts for user_id 42.', 'Edit src/main/statemachine.ts for user_id 42.'),
      null
    );
    assert.equal(
      validateQwenCorrectionOutput('Pass --no-webui to llama-server.', 'Pass --webui to llama-server.'),
      null
    );
    assert.equal(
      validateQwenCorrectionOutput('Open https://example.com/docs now.', 'Open example.com/docs now.'),
      null
    );

    // Protect verbatim protected terms (e.g. inline snippet trigger)
    assert.equal(
      validateQwenCorrectionOutput('Send my email to John please.', 'Send the address to John please.', ['my email']),
      null
    );

    // Reject paraphrasing / excessive rewrite
    assert.equal(
      validateQwenCorrectionOutput(
        'Please review the pull request before noon tomorrow.',
        'Kindly inspect and approve our code changes prior to midday.'
      ),
      null
    );
  });
});

describe('QwenCorrectorRunner lifecycle and failure fallbacks', () => {
  it('gracefully falls back when binary or model is missing', async () => {
    const runner = new QwenCorrectorRunner({
      resolvePaths: () => ({ binaryPath: null, modelPath: null }),
    });
    const status = runner.getStatus();
    assert.equal(status.runtimePresent, false);
    assert.equal(status.modelPresent, false);
    assert.equal(await runner.startIfReady('auto'), false);

    const out = await runner.correct({
      text: 'Check pie test.',
      language: 'English',
      verbatim: false,
      vocabularyTerms: ['pytest'],
    });
    assert.equal(out, 'Check pie test.');
  });

  it('sends non-thinking payload and handles valid, invalid, HTTP error, timeout, and abort', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    let mode: 'ok' | 'invalid' | 'http500' | 'hang' = 'ok';

    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (mode === 'hang') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      if (mode === 'http500') {
        return new Response('server error', { status: 500 });
      }
      const content =
        mode === 'invalid'
          ? 'Here is the corrected text: `pytest` is great!'
          : 'Check the pytest results.';
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const runner = new QwenCorrectorRunner({
      baseUrlOverride: 'http://127.0.0.1:19999',
      fetchImpl: fakeFetch,
      defaultTimeoutMs: 80,
      resolvePaths: () => ({ binaryPath: 'fake-llama-server', modelPath: 'fake-Qwen3.5-2B-Q4_K_M.gguf' }),
    });

    // Valid correction + verify non-thinking kwargs
    const okOut = await runner.correct({
      text: 'Check the pie test results.',
      language: 'English',
      verbatim: false,
      vocabularyTerms: ['pytest'],
    });
    assert.equal(okOut, 'Check the pytest results.');
    assert.deepEqual((capturedBody as { chat_template_kwargs?: unknown } | null)?.chat_template_kwargs, {
      enable_thinking: false,
    });
    assert.equal((capturedBody as { temperature?: unknown } | null)?.temperature, 0);

    // Invalid output -> fallback
    mode = 'invalid';
    assert.equal(
      await runner.correct({
        text: 'Check the pie test results.',
        language: 'English',
        verbatim: false,
        vocabularyTerms: ['pytest'],
      }),
      'Check the pie test results.'
    );

    // HTTP 500 -> fallback
    mode = 'http500';
    assert.equal(
      await runner.correct({
        text: 'Check the pie test results.',
        language: 'English',
        verbatim: false,
        vocabularyTerms: ['pytest'],
      }),
      'Check the pie test results.'
    );

    // Timeout -> fallback
    mode = 'hang';
    assert.equal(
      await runner.correct({
        text: 'Check the pie test results.',
        language: 'English',
        verbatim: false,
        vocabularyTerms: ['pytest'],
      }),
      'Check the pie test results.'
    );

    // External abort -> immediate fallback
    const ac = new AbortController();
    const pending = runner.correct({
      text: 'Check the pie test results.',
      language: 'English',
      verbatim: false,
      vocabularyTerms: ['pytest'],
      signal: ac.signal,
      timeoutMs: 5000,
    });
    ac.abort();
    assert.equal(await pending, 'Check the pie test results.');

    await runner.stop();
  });
});

describe('DictationStateMachine Qwen3.5 2B end-to-end integration', () => {
  it('preserves default OFF behavior without invoking Qwen corrector', async () => {
    let qwenCalls = 0;
    const h = createStateMachineHarness({
      asrText: 'Check the pie test results.',
      qwenCorrector: async (req) => {
        qwenCalls++;
        return req.text;
      },
    });
    try {
      assert.equal(h.db.getSettings().qwenCorrectorEnabled, false);
      await h.runDictation();
      assert.equal(qwenCalls, 0);
      assert.equal(h.pasteCalls.length, 1);
      assert.equal(h.pasteCalls[0].text, 'Check the pie test results.');
    } finally {
      h.cleanup();
    }
  });

  it('runs Qwen when enabled, avoids double dictionary corrections, and skips exact snippets & verbatim', async () => {
    const qwenRequests: QwenCorrectorRequest[] = [];
    const h = createStateMachineHarness({
      asrText: 'open whisper flow and check pie test for my sig',
      qwenCorrector: async (req) => {
        qwenRequests.push(req);
        return req.text.replace('pie test', 'pytest');
      },
    });
    try {
      h.db.updateSettings({ qwenCorrectorEnabled: true });
      h.db.upsertDictionary({ phrase: 'whisper flow', replacement: 'Wisper Flow', enabled: true });
      h.db.upsertDictionary({ phrase: 'pytest', replacement: null, enabled: true });
      h.db.upsertSnippet({ trigger: 'my sig', expansion: '— Maniteja', exactOnly: false, enabled: true });
      h.db.upsertSnippet({ trigger: 'standup link', expansion: 'https://meet.example/standup', exactOnly: true, enabled: true });

      await h.runDictation();
      assert.equal(qwenRequests.length, 1);
      // Exact dictionary replacement ran BEFORE Qwen so Qwen saw canonical "Wisper Flow"
      assert.match(qwenRequests[0].text, /Wisper Flow/);
      assert.ok(qwenRequests[0].vocabularyTerms.includes('pytest'));
      assert.ok(qwenRequests[0].protectedTerms?.includes('my sig'));
      // Inline snippet expanded cleanly after Qwen
      assert.equal(h.pasteCalls[0].text, 'open Wisper Flow and check pytest for — Maniteja');
      // Dictionary usage incremented once (not double-applied)
      const dict = h.db.listDictionary().find((d) => d.phrase === 'whisper flow');
      assert.equal(dict?.frequencyUsed, 1);

      // Verbatim mode skips Qwen
      h.db.updateSettings({ rumble: { digits: true, filler: false, verbatim: true } });
      await h.runDictation();
      assert.equal(qwenRequests.length, 1);
    } finally {
      h.cleanup();
    }
  });

  it('skips Qwen on exact snippet matches', async () => {
    let qwenCalls = 0;
    const h = createStateMachineHarness({
      asrText: 'standup link',
      qwenCorrector: async (req) => {
        qwenCalls++;
        return req.text;
      },
    });
    try {
      h.db.updateSettings({ qwenCorrectorEnabled: true });
      h.db.upsertSnippet({ trigger: 'standup link', expansion: 'https://meet.example/standup', exactOnly: true, enabled: true });
      await h.runDictation();
      assert.equal(qwenCalls, 0);
      assert.equal(h.pasteCalls[0].text, 'https://meet.example/standup');
    } finally {
      h.cleanup();
    }
  });

  it('aborts in-flight Qwen request on cancel and does not paste', async () => {
    let aborted = false;
    let releaseQwen!: () => void;
    const qwenStarted = new Promise<void>((resolve) => {
      releaseQwen = resolve;
    });

    const h = createStateMachineHarness({
      asrText: 'Check the pie test results.',
      qwenCorrector: async (req) => {
        releaseQwen();
        return new Promise<string>((resolve) => {
          req.signal?.addEventListener('abort', () => {
            aborted = true;
            resolve(req.text);
          }, { once: true });
        });
      },
    });
    try {
      h.db.updateSettings({ qwenCorrectorEnabled: true });
      await h.sm.handleHandsFreeToggle();
      const sessionId = h.recordCommands[h.recordCommands.length - 1]!.sessionId;
      const submitPromise = h.sm.handleAudioSubmitted({
        sessionId,
        wavBuffer: Buffer.alloc(64, 1),
        speechDurationMs: 1200,
        totalDurationMs: 1400,
        isSilent: false,
      });

      await qwenStarted;
      await h.sm.handleCancel();
      await submitPromise;

      assert.equal(aborted, true);
      assert.equal(h.pasteCalls.length, 0);
      assert.equal(h.historyAdded.length, 0);
    } finally {
      h.cleanup();
    }
  });

  it('prevents wrong-app paste when foreground app changes during Qwen correction', async () => {
    let fgCall = 0;
    const h = createStateMachineHarness({
      asrText: 'Check the pie test results.',
      getForegroundApp: async () => {
        fgCall++;
        return fgCall === 1
          ? { processName: 'Code.exe', title: 'editor', isTerminal: false }
          : { processName: 'Discord.exe', title: 'chat', isTerminal: false };
      },
      qwenCorrector: async (req) => req.text.replace('pie test', 'pytest'),
    });
    try {
      h.db.updateSettings({ qwenCorrectorEnabled: true });
      await h.runDictation();
      assert.equal(h.pasteCalls.length, 0);
      assert.equal(h.copyCalls.length, 1);
      assert.equal(h.copyCalls[0], 'Check the pytest results.');
      assert.ok(h.sounds.includes('alert'));
    } finally {
      h.cleanup();
    }
  });

  it('runs Hex then Qwen cleanly without double dictionary replacement and falls back on Qwen failure', async () => {
    const order: string[] = [];
    const h = createStateMachineHarness({
      asrText: 'um check whisper flow results',
      neuralCleanup: async (req) => {
        order.push(`hex:${req.text}`);
        return req.text.replace(/^um\s+/i, '');
      },
      qwenCorrector: async (req) => {
        order.push(`qwen:${req.text}`);
        throw new Error('simulated qwen failure');
      },
    });
    try {
      h.db.updateSettings({ neuralCleanupEnabled: true, qwenCorrectorEnabled: true });
      h.db.upsertDictionary({ phrase: 'whisper flow', replacement: 'Wisper Flow', enabled: true });
      await h.runDictation();
      assert.deepEqual(order, [
        'hex:um check Wisper Flow results',
        'qwen:check Wisper Flow results',
      ]);
      assert.equal(h.pasteCalls[0].text, 'check Wisper Flow results');
    } finally {
      h.cleanup();
    }
  });
});
