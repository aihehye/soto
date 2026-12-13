import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AGENT_FEEDBACK_FILENAME,
  LLM_EVAL_FILENAME,
  appendFeedbackRecord,
  applyFeedbackToCorpus,
  attributeFixStage,
  buildFeedbackRecord,
  computeCer,
  computeWer,
  extractWordDiffs,
  generateFeedbackReport,
  loadFeedbackRecords,
  loadPipelineConfigFromDb,
  loadRecentDictations,
  matchDictation,
  replayPipelineOnFeedback,
  type DictationCandidate,
  // @ts-ignore Node --experimental-strip-types requires explicit .ts extension
} from '../src/main/pipeline/agentFeedback.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { AppDatabase } from '../src/main/storage/db.ts';

function makeTempDir(prefix = 'soto-feedback-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('computeWer and computeCer measure word and character error rates accurately', () => {
  assert.equal(computeWer('what my actual intent was', 'what my actual intent was'), 0);
  // Case-insensitive WER, case-sensitive CER
  assert.equal(computeWer('Open T3 Code now', 'open t3 code now'), 0);
  assert.ok(computeCer('Open T3 Code now', 'open t3 code now') > 0);
  // 1 substitution out of 5 words = 0.2
  assert.equal(computeWer('what my actual intent was', 'what my astra intent was'), 0.2);
});

test('extractWordDiffs isolates misheard spans and repeated stutters cleanly', () => {
  const diffs = extractWordDiffs(
    'hey i want to improve the improve the app based on my astra intent',
    'hey i want to improve the app based on my actual intent'
  );
  assert.ok(
    diffs.some((d) => d.heard.toLowerCase() === 'astra' && d.intended.toLowerCase() === 'actual'),
    `Expected astra=>actual in ${JSON.stringify(diffs)}`
  );
  assert.ok(
    diffs.some((d) => d.heard.toLowerCase().includes('improve') && d.intended === ''),
    `Expected stutter deletion in ${JSON.stringify(diffs)}`
  );
});

test('attributeFixStage classifies all five pipeline fault stages accurately', () => {
  // 1. pipeline_rule_bug: ASR had "actual", rules turned it into "astra"
  assert.equal(
    attributeFixStage(
      { heard: 'astra', intended: 'actual' },
      {
        asrRaw: 'what my actual intent was',
        llmInput: 'what my astra intent was',
        llmOutput: 'what my Astra intent was',
        finalPasted: 'what my astra intent was',
      }
    ),
    'pipeline_rule_bug'
  );

  // 2. llm_regression: llmInput was right, LLM broke it or injected stutter
  assert.equal(
    attributeFixStage(
      { heard: 'where I can do what I can do', intended: 'where I can' },
      {
        asrRaw: 'create a tool where I can log feedback',
        llmInput: 'create a tool where I can log feedback',
        llmOutput: 'create a tool where I can do what I can do log feedback',
        finalPasted: 'create a tool where i can do what i can do log feedback',
      }
    ),
    'llm_regression'
  );

  // 3. post_format_issue: llmOutput kept intentional casing, finalPasted lowercased it
  assert.equal(
    attributeFixStage(
      { heard: 't3 code', intended: 'T3 Code' },
      {
        asrRaw: 'in T3 Code',
        llmInput: 'in T3 Code',
        llmOutput: 'in T3 Code',
        finalPasted: 'in t3 code',
      }
    ),
    'post_format_issue'
  );

  // 4. llm_missed_cleanup: filler left behind from ASR through LLM
  assert.equal(
    attributeFixStage(
      { heard: 'basically', intended: '' },
      {
        asrRaw: 'I basically want a CLI tool',
        llmInput: 'I basically want a CLI tool',
        llmOutput: 'I basically want a CLI tool',
        finalPasted: 'i basically want a cli tool',
      }
    ),
    'llm_missed_cleanup'
  );

  // 5. asr_error: ASR misheard "NectarLink" as "nectar link"
  assert.equal(
    attributeFixStage(
      { heard: 'nectar link', intended: 'NectarLink' },
      {
        asrRaw: 'open nectar link repo',
        llmInput: 'open nectar link repo',
        llmOutput: 'open nectar link repo',
        finalPasted: 'open nectar link repo',
      }
    ),
    'asr_error'
  );

  // 6. unknown when no trace exists
  assert.equal(
    attributeFixStage(
      { heard: 'foo', intended: 'bar' },
      { asrRaw: null, llmInput: null, llmOutput: null, finalPasted: null }
    ),
    'unknown'
  );
});

test('matchDictation resolves explicit, exact, fuzzy, and latest candidates properly', () => {
  const now = new Date('2026-12-13T05:00:00.000Z');
  const candidates: DictationCandidate[] = [
    {
      historyId: 'hist-latest-111',
      timestamp: '2026-12-13T04:58:00.000Z',
      appName: 't3 code (nightly).exe',
      windowTitle: 'T3 Code',
      modelName: 'Qwen3.5-2B-Q4_K_M',
      audioPath: 'corpus/hist-latest-111.webm',
      correctedText: null,
      asrRaw: 'check my actual intent versus voice transcription',
      llmInput: 'check my astra intent versus voice transcription',
      llmOutput: 'check my Astra intent versus voice transcription',
      finalPasted: 'check my astra intent versus voice transcription',
      llmStatus: 'applied',
      latencyMs: 320,
      e2eLatencyMs: 1100,
    },
    {
      historyId: 'hist-older-222',
      timestamp: '2026-12-13T04:10:00.000Z',
      appName: 'code.exe',
      windowTitle: 'VS Code',
      modelName: 'Qwen3.5-2B-Q4_K_M',
      audioPath: null,
      correctedText: null,
      asrRaw: 'run the smoke test on vulkan',
      llmInput: 'run the smoke test on vulkan',
      llmOutput: 'run the smoke test on Vulkan',
      finalPasted: 'run the smoke test on Vulkan',
      llmStatus: 'applied',
      latencyMs: 250,
      e2eLatencyMs: 900,
    },
  ];

  // Explicit prefix match
  const m1 = matchDictation(candidates, { historyId: 'hist-older' });
  assert.equal(m1.method, 'explicit');
  assert.equal(m1.candidate?.historyId, 'hist-older-222');

  // Exact match
  const m2 = matchDictation(candidates, {
    pastedText: 'check my astra intent versus voice transcription',
  });
  assert.equal(m2.method, 'exact');
  assert.equal(m2.candidate?.historyId, 'hist-latest-111');

  // Fuzzy match (user slightly edited or clipped text)
  const m3 = matchDictation(candidates, {
    pastedText: 'check my astra intent versus voice transcription please',
  });
  assert.equal(m3.method, 'fuzzy');
  assert.equal(m3.candidate?.historyId, 'hist-latest-111');
  assert.ok(m3.confidence >= 0.7);

  // Fallback to latest when pasted omitted and within 15 min
  const m4 = matchDictation(candidates, { intendedText: 'completely unrelated short note', now });
  assert.equal(m4.method, 'latest');
  assert.equal(m4.candidate?.historyId, 'hist-latest-111');
});

test('end-to-end DB join, report generation, dictionary bug attribution, replay, and corpus sync', () => {
  const dir = makeTempDir();
  try {
    const dbPath = path.join(dir, 'flow.sqlite');
    const db = new AppDatabase(dbPath);
    db.upsertDictionary({ phrase: 'hashtag', replacement: 'astra', enabled: true });
    const saved = db.addHistory({
      timestamp: '2026-12-13T04:33:38.832Z',
      asrText: 'what my actual intent was versus voice transcription for nectar link',
      formattedText: 'what my Astra intent was versus voice transcription for nectar link',
      pastedText: 'what my astra intent was versus voice transcription for nectar link',
      appName: 't3 code (nightly).exe',
      windowTitle: 'T3 Code',
      durationSec: 4.5,
      speechDurationSec: 3.9,
      numWords: 11,
      e2eLatencyMs: 1250,
      language: 'en',
      micDevice: 'default',
      archived: false,
      audioPath: 'corpus/sample.webm',
      correctedText: null,
      mode: 'dictation',
      modelUsed: 'Qwen3.5-2B-Q4_K_M',
    });
    db.close();

    // Write matching llm-eval.jsonl trace
    fs.writeFileSync(
      path.join(dir, LLM_EVAL_FILENAME),
      JSON.stringify({
        type: 'dictation',
        timestamp: '2026-12-13T04:33:38.833Z',
        historyId: saved.id,
        appName: 't3 code (nightly).exe',
        windowTitle: 'T3 Code',
        modelName: 'Qwen3.5-2B-Q4_K_M',
        asrRaw: 'what my actual intent was versus voice transcription for nectar link',
        llmInput: 'what my astra intent was versus voice transcription for nectar link',
        llmOutput: 'what my Astra intent was versus voice transcription for nectar link',
        finalPasted: 'what my astra intent was versus voice transcription for nectar link',
        status: 'applied',
        latencyMs: 500,
        bootWaitMs: 0,
        e2eLatencyMs: 1250,
        shadowFilterReason: null,
        hexFallbackUsed: false,
      }) + '\n',
      'utf8'
    );

    const recent = loadRecentDictations(dir, 10);
    assert.equal(recent.length, 1);
    assert.equal(recent[0].historyId, saved.id);
    assert.equal(recent[0].audioPath, 'corpus/sample.webm');

    const match = matchDictation(recent, {
      pastedText: 'what my astra intent was versus voice transcription for nectar link',
    });
    const record = buildFeedbackRecord(
      {
        pastedText: 'what my astra intent was versus voice transcription for nectar link',
        intendedText: 'what my actual intent was versus voice transcription for NectarLink',
        fixes: [
          { heard: 'astra', intended: 'actual' },
          { heard: 'nectar link', intended: 'NectarLink' },
        ],
        agent: 't3-code',
        rating: 3,
        notes: 'Phonetic dictionary matched actual -> astra',
      },
      match
    );

    assert.equal(record.matchMethod, 'exact');
    assert.equal(record.fixes.find((f) => f.heard === 'astra')?.stage, 'pipeline_rule_bug');
    assert.equal(record.fixes.find((f) => f.heard === 'nectar link')?.stage, 'asr_error');
    assert.ok((record.metrics.rulesWerDelta ?? 0) > 0, 'Rules made WER worse');
    assert.ok(record.tags.includes('dict-false-positive'));
    assert.ok(record.tags.includes('pipeline-regression'));

    const feedbackFile = path.join(dir, AGENT_FEEDBACK_FILENAME);
    appendFeedbackRecord(feedbackFile, record);
    const loaded = loadFeedbackRecords(feedbackFile);
    assert.equal(loaded.length, 1);

    const config = loadPipelineConfigFromDb(dir);
    const report = generateFeedbackReport(loaded, config.dictionary);
    assert.equal(report.totalFeedback, 1);
    assert.equal(report.matchedDictations, 1);
    assert.equal(report.faultStageCounts.pipeline_rule_bug, 1);
    assert.equal(report.faultStageCounts.asr_error, 1);
    assert.equal(report.suspectedDictionaryBugs.length, 1);
    assert.equal(report.suspectedDictionaryBugs[0].matchingRules[0]?.phrase, 'hashtag');
    assert.equal(report.suspectedDictionaryBugs[0].matchingRules[0]?.replacement, 'astra');
    assert.ok(report.missingVocabulary.some((v) => v.term === 'NectarLink'));
    assert.equal(report.worstRegressions.length, 1);

    // Replay with current DB (after disabling the bad rule, WER should drop!)
    const db2 = new AppDatabase(dbPath);
    const badRule = db2.listDictionary()[0];
    db2.upsertDictionary({ ...badRule, enabled: false });
    db2.close();

    const updatedConfig = loadPipelineConfigFromDb(dir);
    const replay = replayPipelineOnFeedback(loaded, updatedConfig);
    assert.equal(replay.evaluatedCount, 1);
    assert.equal(replay.improvedCount, 1);
    assert.ok(replay.avgWerDelta < 0, 'Disabling bad rule improves replay WER');

    // Corpus sync dry-run then real apply
    const dryRes = applyFeedbackToCorpus(dir, loaded, { dryRun: true });
    assert.equal(dryRes.updated, 1);
    const dbCheck1 = new AppDatabase(dbPath);
    assert.equal(dbCheck1.getLatestHistory()?.correctedText, null);
    dbCheck1.close();

    const applyRes = applyFeedbackToCorpus(dir, loaded, { dryRun: false });
    assert.equal(applyRes.updated, 1);
    const dbCheck2 = new AppDatabase(dbPath);
    assert.equal(
      dbCheck2.getLatestHistory()?.correctedText,
      'what my actual intent was versus voice transcription for NectarLink'
    );
    dbCheck2.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('built soto-feedback CLI handles --stdin JSON and produces clean --json output', () => {
  const cliPath = path.resolve(process.cwd(), 'dist', 'cli', 'soto-feedback.cjs');
  if (!fs.existsSync(cliPath)) return;

  const dir = makeTempDir('soto-cli-test-');
  try {
    const payload = JSON.stringify({
      pasted: 'check the pie test results in t3 code',
      intended: 'check the pytest results in T3 Code',
      fixes: ['pie test=>pytest', 't3 code=>T3 Code'],
      agent: 'test-agent',
      rating: 4,
    });

    const logOut = execFileSync(
      process.execPath,
      [cliPath, 'log', '--stdin', '--json', '--user-data', dir],
      { input: payload, encoding: 'utf8' }
    );
    const parsedLog = JSON.parse(logOut);
    assert.equal(parsedLog.ok, true);
    assert.equal(parsedLog.record.agent, 'test-agent');
    assert.equal(parsedLog.record.fixes.length, 2);

    const reportOut = execFileSync(
      process.execPath,
      [cliPath, 'report', '--json', '--user-data', dir],
      { encoding: 'utf8' }
    );
    const parsedReport = JSON.parse(reportOut);
    assert.equal(parsedReport.report.totalFeedback, 1);
    assert.equal(parsedReport.report.averageRating, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
