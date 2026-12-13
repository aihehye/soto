#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  AGENT_FEEDBACK_FILENAME,
  appendFeedbackRecord,
  applyFeedbackToCorpus,
  buildFeedbackRecord,
  generateFeedbackReport,
  loadFeedbackRecords,
  loadPipelineConfigFromDb,
  loadRecentDictations,
  matchDictation,
  replayPipelineOnFeedback,
  resolveDefaultUserDataDir,
  type FeedbackFixInput,
  type FeedbackSeverity,
  type LogFeedbackInput,
} from '../main/pipeline/agentFeedback';

const VALID_SEVERITIES = new Set<FeedbackSeverity>(['clean', 'minor', 'moderate', 'broken']);

function trunc(text: string | null | undefined, max = 120): string {
  if (!text) return '';
  const single = String(text).replace(/\r?\n/g, ' \\n ');
  return single.length <= max ? single : single.slice(0, max - 1) + '…';
}

function pct(val: number | null | undefined): string {
  if (val === null || val === undefined) return 'n/a';
  return `${(val * 100).toFixed(1)}%`;
}

function signedPct(val: number | null | undefined): string {
  if (val === null || val === undefined) return 'n/a';
  const sign = val > 0 ? '+' : '';
  return `${sign}${(val * 100).toFixed(1)}%`;
}

function detectDefaultAgent(): string {
  if (process.env.SOTO_FEEDBACK_AGENT?.trim()) return process.env.SOTO_FEEDBACK_AGENT.trim();
  if (process.env.T3_ACP_MCP_NODE || process.env.T3_ACP_MCP_CALL) return 't3-code';
  if (process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT) return 'claude-code';
  if (process.env.CODEX_SANDBOX || process.env.CODEX_THREAD_ID) return 'codex';
  if (process.env.GEMINI_CLI) return 'gemini-cli';
  return 'cli';
}

function parseFixSpec(spec: string): FeedbackFixInput | null {
  const trimmed = spec.trim();
  if (!trimmed) return null;
  const arrowIdx = trimmed.indexOf('=>');
  if (arrowIdx !== -1) {
    return {
      heard: trimmed.slice(0, arrowIdx).trim(),
      intended: trimmed.slice(arrowIdx + 2).trim(),
    };
  }
  const dashIdx = trimmed.indexOf('->');
  if (dashIdx !== -1) {
    return {
      heard: trimmed.slice(0, dashIdx).trim(),
      intended: trimmed.slice(dashIdx + 2).trim(),
    };
  }
  return null;
}

function readStdinSync(): string {
  if (process.stdin.isTTY) return '';
  return fs.readFileSync(0, 'utf8');
}

interface ParsedCliArgs {
  command: string;
  flags: Record<string, string | boolean | string[]>;
  positionals: string[];
}

const REPEATABLE_FLAGS = new Set(['fix', 'tag']);
const BOOLEAN_FLAGS = new Set(['json', 'stdin', 'dry-run', 'overwrite', 'help', 'h', 'version', 'v']);

function parseCliArgs(argv: string[]): ParsedCliArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      let key: string;
      let val: string | undefined;
      if (eqIdx !== -1) {
        key = arg.slice(2, eqIdx);
        val = arg.slice(eqIdx + 1);
      } else {
        key = arg.slice(2);
      }
      if (BOOLEAN_FLAGS.has(key) && val === undefined) {
        flags[key] = true;
      } else {
        const resolved = val !== undefined ? val : (argv[++i] ?? '');
        if (REPEATABLE_FLAGS.has(key)) {
          const arr = Array.isArray(flags[key]) ? (flags[key] as string[]) : [];
          arr.push(resolved);
          flags[key] = arr;
        } else {
          flags[key] = resolved;
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else if (arg === '-v') {
      flags.version = true;
    } else {
      positionals.push(arg);
    }
  }

  const command = positionals[0] || 'help';
  return { command, flags, positionals: positionals.slice(1) };
}

function getStringFlag(flags: ParsedCliArgs['flags'], key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

function getBoolFlag(flags: ParsedCliArgs['flags'], key: string): boolean {
  return flags[key] === true || flags[key] === 'true';
}

function getArrayFlag(flags: ParsedCliArgs['flags'], key: string): string[] {
  const v = flags[key];
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return [v];
  return [];
}

function printHelp(): void {
  console.log(`soto-feedback — AI agent transcription feedback & evaluation CLI for Soto

Usage:
  soto-feedback log [options]           Log intended vs transcribed voice text
  soto-feedback recent [options]        Show recent Soto dictations & pipeline traces
  soto-feedback report [options]        Analyze WER by stage, rule bugs, missing vocab
  soto-feedback replay [options]        Replay logged ASR inputs through current rules
  soto-feedback export-eval [options]   Export golden eval dataset (JSONL)
  soto-feedback apply-corpus [options]  Write verified intended text into LoRA corpus DB

Log options:
  --intended <text>        What the user actually meant (required unless --stdin)
  --pasted <text>          Exact voice-typed text the agent received (auto-links history)
  --history-id <id>        Explicit Soto history UUID (optional)
  --fix "heard=>intended"  Specific error span (repeatable)
  --tags <a,b,c>           Comma-separated tags (e.g. asr-error,domain-term,stutter)
  --severity <level>       clean | minor | moderate | broken (auto-inferred if omitted)
  --rating <1-5>           Optional quality rating
  --agent <name>           Agent name (default: auto-detected, e.g. t3-code, claude-code)
  --project <name>         Workspace/repo name (default: current folder name)
  --session <id>           Optional conversation/thread id
  --notes <text>           One-line diagnosis or improvement suggestion
  --stdin                  Read JSON payload from stdin (recommended for multi-line text)
  --user-data <dir>        Override Soto userData directory
  --json                   Emit machine-readable JSON

Examples:
  echo '{"pasted":"what my astra intent was","intended":"what my actual intent was","fixes":["astra=>actual"],"agent":"t3-code"}' | soto-feedback log --stdin --json
  soto-feedback recent --limit 5 --json
  soto-feedback report --days 14
  soto-feedback replay
`);
}

function handleLog(flags: ParsedCliArgs['flags']): number {
  const userDataDir = getStringFlag(flags, 'user-data') || resolveDefaultUserDataDir();
  const feedbackPath = path.join(userDataDir, AGENT_FEEDBACK_FILENAME);
  const jsonOut = getBoolFlag(flags, 'json');

  let stdinPayload: Record<string, unknown> = {};
  if (getBoolFlag(flags, 'stdin')) {
    const raw = readStdinSync().trim();
    if (!raw) {
      console.error('Error: --stdin specified but stdin was empty.');
      return 1;
    }
    try {
      stdinPayload = JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
      console.error(
        `Error: invalid JSON on stdin (${err instanceof Error ? err.message : String(err)}).`
      );
      return 1;
    }
  }

  const pickStr = (flagKey: string, ...bodyKeys: string[]): string | undefined => {
    const fromFlag = getStringFlag(flags, flagKey);
    if (fromFlag !== undefined) return fromFlag;
    for (const k of bodyKeys) {
      const v = stdinPayload[k];
      if (typeof v === 'string' && v.trim()) return v;
    }
    return undefined;
  };

  const intendedText = pickStr('intended', 'intendedText', 'intended');
  if (!intendedText?.trim()) {
    console.error('Error: --intended (or JSON "intended"/"intendedText") is required.');
    return 1;
  }

  const pastedText = pickStr('pasted', 'pastedText', 'pasted', 'transcribed', 'heard');
  const historyId = pickStr('history-id', 'historyId');
  const agent = pickStr('agent', 'agent') || detectDefaultAgent();
  const sessionId = pickStr('session', 'sessionId', 'session');
  const project = pickStr('project', 'project') || path.basename(process.cwd());
  const notes = pickStr('notes', 'notes', 'note');

  const rawSeverity = pickStr('severity', 'severity')?.toLowerCase() as FeedbackSeverity | undefined;
  const severity = rawSeverity && VALID_SEVERITIES.has(rawSeverity) ? rawSeverity : undefined;

  let rating: number | null = null;
  const ratingFlag = getStringFlag(flags, 'rating');
  if (ratingFlag !== undefined && ratingFlag !== '') {
    const parsed = Number(ratingFlag);
    if (Number.isFinite(parsed)) rating = parsed;
  } else if (typeof stdinPayload.rating === 'number' && Number.isFinite(stdinPayload.rating)) {
    rating = stdinPayload.rating;
  }

  const tags: string[] = [];
  const tagsCsv = getStringFlag(flags, 'tags');
  if (tagsCsv) {
    tags.push(...tagsCsv.split(',').map((t) => t.trim()).filter(Boolean));
  }
  for (const t of getArrayFlag(flags, 'tag')) {
    if (t.trim()) tags.push(t.trim());
  }
  if (Array.isArray(stdinPayload.tags)) {
    for (const t of stdinPayload.tags) {
      if (typeof t === 'string' && t.trim()) tags.push(t.trim());
    }
  }

  const fixes: FeedbackFixInput[] = [];
  for (const spec of getArrayFlag(flags, 'fix')) {
    const parsed = parseFixSpec(spec);
    if (parsed) fixes.push(parsed);
  }
  if (Array.isArray(stdinPayload.fixes)) {
    for (const item of stdinPayload.fixes) {
      if (typeof item === 'string') {
        const parsed = parseFixSpec(item);
        if (parsed) fixes.push(parsed);
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const heard = typeof obj.heard === 'string' ? obj.heard : '';
        const intended = typeof obj.intended === 'string' ? obj.intended : '';
        const note = typeof obj.note === 'string' ? obj.note : undefined;
        if (heard || intended) {
          fixes.push({ heard, intended, note });
        }
      }
    }
  }

  const recent = loadRecentDictations(userDataDir, 30);
  const match = matchDictation(recent, { historyId, pastedText, intendedText });

  const input: LogFeedbackInput = {
    intendedText,
    pastedText,
    historyId,
    agent,
    sessionId,
    project,
    severity,
    rating,
    tags,
    fixes,
    notes,
  };

  const record = buildFeedbackRecord(input, match);
  appendFeedbackRecord(feedbackPath, record);

  if (jsonOut) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          file: feedbackPath,
          record,
        },
        null,
        2
      )
    );
    return 0;
  }

  console.log(`Logged Soto feedback [${record.id.slice(0, 8)}] -> ${feedbackPath}`);
  console.log(
    `  Match    : ${record.matchMethod} (conf=${record.matchConfidence}, historyId=${record.historyId ? record.historyId.slice(0, 8) : 'none'})`
  );
  console.log(
    `  Severity : ${record.severity}  WER: final=${pct(record.metrics.finalWer)}` +
      (record.metrics.asrWer !== null
        ? ` (asr=${pct(record.metrics.asrWer)}, rules=${pct(record.metrics.llmInputWer)}, llm=${pct(record.metrics.llmOutputWer)}, delta=${signedPct(record.metrics.totalWerDelta)})`
        : '')
  );
  if (record.fixes.length > 0) {
    console.log('  Fixes    :');
    for (const f of record.fixes.slice(0, 8)) {
      console.log(`    - [${f.stage}] "${f.heard || '∅'}" => "${f.intended || '∅'}"`);
    }
  }
  return 0;
}

function handleRecent(flags: ParsedCliArgs['flags']): number {
  const userDataDir = getStringFlag(flags, 'user-data') || resolveDefaultUserDataDir();
  const limit = Math.max(1, Number(getStringFlag(flags, 'limit')) || 10);
  const jsonOut = getBoolFlag(flags, 'json');

  const recent = loadRecentDictations(userDataDir, limit);
  const existingFeedback = loadFeedbackRecords(path.join(userDataDir, AGENT_FEEDBACK_FILENAME));
  const feedbackByHistory = new Set(existingFeedback.map((f) => f.historyId).filter(Boolean));

  const enriched = recent.map((item) => ({
    ...item,
    hasFeedback: feedbackByHistory.has(item.historyId),
  }));

  if (jsonOut) {
    console.log(JSON.stringify({ userDataDir, count: enriched.length, items: enriched }, null, 2));
    return 0;
  }

  if (enriched.length === 0) {
    console.log(`No recent Soto dictations found in: ${userDataDir}`);
    return 0;
  }

  console.log(`=== Last ${enriched.length} Soto Dictations (${userDataDir}) ===`);
  for (const item of enriched) {
    const fb = item.hasFeedback ? ' [FEEDBACK LOGGED]' : '';
    const model = item.modelName ? ` ${item.modelName}` : '';
    console.log(`\n• ${item.historyId.slice(0, 8)} | ${item.timestamp} | ${item.appName || '?'}${model}${fb}`);
    console.log(`  ASR   : ${trunc(item.asrRaw, 160)}`);
    if (item.llmInput && item.llmInput !== item.asrRaw) {
      console.log(`  RULES : ${trunc(item.llmInput, 160)}`);
    }
    if (item.llmOutput && item.llmOutput !== (item.llmInput ?? item.asrRaw)) {
      console.log(`  LLM   : ${trunc(item.llmOutput, 160)}`);
    }
    console.log(`  PASTED: ${trunc(item.finalPasted, 160)}`);
  }
  return 0;
}

function handleReport(flags: ParsedCliArgs['flags']): number {
  const userDataDir = getStringFlag(flags, 'user-data') || resolveDefaultUserDataDir();
  const feedbackPath = path.join(userDataDir, AGENT_FEEDBACK_FILENAME);
  const jsonOut = getBoolFlag(flags, 'json');

  const daysRaw = getStringFlag(flags, 'days');
  const days = daysRaw ? Number(daysRaw) : null;
  const agent = getStringFlag(flags, 'agent') || null;
  const tag = getStringFlag(flags, 'tag') || null;
  const project = getStringFlag(flags, 'project') || null;
  const sevRaw = getStringFlag(flags, 'severity')?.toLowerCase() as FeedbackSeverity | undefined;
  const severity = sevRaw && VALID_SEVERITIES.has(sevRaw) ? sevRaw : null;

  const records = loadFeedbackRecords(feedbackPath, { days, agent, severity, tag, project });
  const config = loadPipelineConfigFromDb(userDataDir);
  const report = generateFeedbackReport(records, config.dictionary);

  if (jsonOut) {
    console.log(JSON.stringify({ userDataDir, feedbackPath, report }, null, 2));
    return 0;
  }

  console.log('=== Soto Agent Feedback Eval Report ===');
  console.log(`Data file : ${feedbackPath}`);
  console.log(
    `Samples   : ${report.totalFeedback} total (${report.matchedDictations} linked to Soto trace, ${pct(report.matchRate)} match rate)`
  );
  if (report.totalFeedback === 0) {
    console.log('No agent feedback logged yet. Use `soto-feedback log --stdin` to record entries.');
    return 0;
  }

  console.log(
    `Severity  : clean=${report.severityCounts.clean}  minor=${report.severityCounts.minor}  moderate=${report.severityCounts.moderate}  broken=${report.severityCounts.broken}` +
      (report.averageRating !== null ? `  avgRating=${report.averageRating.toFixed(2)}/5` : '')
  );
  console.log(
    `Agents    : ${Object.entries(report.agentCounts)
      .map(([k, v]) => `${k}(${v})`)
      .join(', ')}`
  );

  const sw = report.stageWer;
  console.log('\n--- Stage-by-Stage Word Error Rate (lower is better) ---');
  console.log(
    `  ASR raw   : ${pct(sw.avgAsrWer)}  (${sw.sampleCount} traced)`
  );
  console.log(
    `  After rules: ${pct(sw.avgLlmInputWer)}  (improved ${sw.rulesImprovedCount}, regressed ${sw.rulesRegressedCount})`
  );
  console.log(
    `  After LLM : ${pct(sw.avgLlmOutputWer)}  (improved ${sw.llmImprovedCount}, regressed ${sw.llmRegressedCount})`
  );
  console.log(
    `  Final     : ${pct(sw.avgFinalWer)}  CER=${pct(sw.avgFinalCer)}  (net improved ${sw.netImprovedCount}, net regressed ${sw.netRegressedCount})`
  );

  console.log('\n--- Fault Attribution (by error span) ---');
  for (const [stage, count] of Object.entries(report.faultStageCounts)) {
    if (count > 0) {
      console.log(`  ${stage.padEnd(20)} : ${count}`);
    }
  }

  if (report.suspectedDictionaryBugs.length > 0) {
    console.log('\n--- Suspected Bad Dictionary / Pipeline Rules (ASR was RIGHT, rules broke it!) ---');
    for (const bug of report.suspectedDictionaryBugs) {
      const ruleText =
        bug.matchingRules.length > 0
          ? bug.matchingRules
              .map((r) => `"${r.phrase}" -> "${r.replacement ?? '(hint)'}"${r.enabled ? '' : ' [disabled]'}`)
              .join('; ')
          : 'no direct dictionary match (check phonetic matcher or regex rules)';
      console.log(`  • "${bug.intended}" -> "${bug.heard}" (${bug.count}x)  |  Suspect: ${ruleText}`);
    }
  }

  if (report.topConfusions.length > 0) {
    console.log('\n--- Top Recurring Errors ---');
    for (const c of report.topConfusions.slice(0, 12)) {
      console.log(`  • [${c.primaryStage}] "${c.heard || '∅'}" => "${c.intended || '∅'}" (${c.count}x)`);
    }
  }

  if (report.missingVocabulary.length > 0) {
    console.log('\n--- Missing Vocabulary Candidates (ASR missed, not in Soto Dictionary) ---');
    for (const v of report.missingVocabulary.slice(0, 10)) {
      console.log(`  • "${v.term}" (${v.count}x; heard as: ${v.heardVariants.join(', ') || 'dropped'})`);
    }
  }

  if (report.worstRegressions.length > 0) {
    console.log('\n--- Worst Pipeline Regressions (Final WER worse than raw ASR) ---');
    for (const reg of report.worstRegressions.slice(0, 5)) {
      console.log(
        `  • [${reg.appName || '?'}] ASR WER ${pct(reg.asrWer)} -> Final WER ${pct(reg.finalWer)} (${signedPct(reg.werDelta)})`
      );
      if (reg.asrRaw) console.log(`    ASR   : ${trunc(reg.asrRaw)}`);
      if (reg.llmInput && reg.llmInput !== reg.asrRaw) console.log(`    RULES : ${trunc(reg.llmInput)}`);
      if (reg.llmOutput && reg.llmOutput !== reg.llmInput) console.log(`    LLM   : ${trunc(reg.llmOutput)}`);
      console.log(`    PASTED: ${trunc(reg.finalPasted)}`);
      console.log(`    INTENT: ${trunc(reg.intendedText)}`);
    }
  }

  if (report.recentFeedback.length > 0) {
    console.log('\n--- Recent Feedback (Raw ASR vs Pipeline vs Intent) ---');
    for (const item of report.recentFeedback.slice(0, 5)) {
      const hid = item.historyId ? item.historyId.slice(0, 8) : 'unmatched';
      console.log(
        `  • [${item.severity}] ${hid} (${item.agent}, WER=${pct(item.finalWer)}, delta=${signedPct(item.totalWerDelta)})`
      );
      if (item.asrRaw) console.log(`    ASR   : ${trunc(item.asrRaw, 150)}`);
      if (item.llmInput && item.llmInput !== item.asrRaw) console.log(`    RULES : ${trunc(item.llmInput, 150)}`);
      if (item.llmOutput && item.llmOutput !== item.llmInput) console.log(`    LLM   : ${trunc(item.llmOutput, 150)}`);
      console.log(`    PASTED: ${trunc(item.pastedText, 150)}`);
      console.log(`    INTENT: ${trunc(item.intendedText, 150)}`);
    }
  }

  return 0;
}

function handleReplay(flags: ParsedCliArgs['flags']): number {
  const userDataDir = getStringFlag(flags, 'user-data') || resolveDefaultUserDataDir();
  const feedbackPath = path.join(userDataDir, AGENT_FEEDBACK_FILENAME);
  const jsonOut = getBoolFlag(flags, 'json');
  const daysRaw = getStringFlag(flags, 'days');
  const days = daysRaw ? Number(daysRaw) : null;

  const records = loadFeedbackRecords(feedbackPath, { days });
  const config = loadPipelineConfigFromDb(userDataDir);
  const summary = replayPipelineOnFeedback(records, config);

  if (jsonOut) {
    console.log(JSON.stringify({ userDataDir, summary }, null, 2));
    return 0;
  }

  console.log('=== Soto Deterministic Pipeline Replay ===');
  console.log(`Evaluated : ${summary.evaluatedCount} traced feedback samples`);
  console.log(
    `WER       : old rules=${pct(summary.avgOldRulesWer)} -> current rules=${pct(summary.avgNewRulesWer)} (delta=${signedPct(summary.avgWerDelta)})`
  );
  console.log(
    `Diffs     : improved=${summary.improvedCount}  regressed=${summary.regressedCount}  unchanged=${summary.unchangedCount}`
  );

  if (summary.changes.length > 0) {
    console.log('\n--- Changed Outputs ---');
    for (const ch of summary.changes.slice(0, 10)) {
      console.log(
        `  • [${ch.historyId?.slice(0, 8) || ch.feedbackId.slice(0, 8)}] WER ${pct(ch.oldRulesWer)} -> ${pct(ch.newRulesWer)} (${signedPct(ch.werDelta)})`
      );
      console.log(`    OLD: ${trunc(ch.oldRulesText)}`);
      console.log(`    NEW: ${trunc(ch.newRulesText)}`);
      console.log(`    REF: ${trunc(ch.intendedText)}`);
    }
  }
  return 0;
}

function handleExportEval(flags: ParsedCliArgs['flags']): number {
  const userDataDir = getStringFlag(flags, 'user-data') || resolveDefaultUserDataDir();
  const feedbackPath = path.join(userDataDir, AGENT_FEEDBACK_FILENAME);
  const daysRaw = getStringFlag(flags, 'days');
  const days = daysRaw ? Number(daysRaw) : null;
  const outPath = getStringFlag(flags, 'out');

  const records = loadFeedbackRecords(feedbackPath, { days });
  const lines = records.map((r) =>
    JSON.stringify({
      id: r.id,
      historyId: r.historyId,
      timestamp: r.timestamp,
      appName: r.appName,
      modelName: r.modelName,
      audioPath: r.audioPath,
      asrRaw: r.asrRaw,
      llmInput: r.llmInput,
      llmOutput: r.llmOutput,
      finalPasted: r.pastedText,
      intendedText: r.intendedText,
      severity: r.severity,
      tags: r.tags,
      fixes: r.fixes,
      metrics: r.metrics,
    })
  );
  const payload = lines.length > 0 ? lines.join('\n') + '\n' : '';

  if (outPath) {
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, payload, 'utf8');
    console.log(`Exported ${records.length} golden eval cases to ${resolved}`);
  } else {
    process.stdout.write(payload);
  }
  return 0;
}

function handleApplyCorpus(flags: ParsedCliArgs['flags']): number {
  const userDataDir = getStringFlag(flags, 'user-data') || resolveDefaultUserDataDir();
  const feedbackPath = path.join(userDataDir, AGENT_FEEDBACK_FILENAME);
  const jsonOut = getBoolFlag(flags, 'json');
  const dryRun = getBoolFlag(flags, 'dry-run');
  const overwrite = getBoolFlag(flags, 'overwrite');
  const minConfRaw = getStringFlag(flags, 'min-confidence');
  const minConfidence = minConfRaw ? Number(minConfRaw) : 0.7;

  const records = loadFeedbackRecords(feedbackPath);
  const result = applyFeedbackToCorpus(userDataDir, records, {
    dryRun,
    overwrite,
    minConfidence: Number.isFinite(minConfidence) ? minConfidence : 0.7,
  });

  if (jsonOut) {
    console.log(JSON.stringify({ userDataDir, result }, null, 2));
    return 0;
  }

  console.log(
    `${dryRun ? '[DRY RUN] ' : ''}Corpus sync: updated=${result.updated}, considered=${result.considered}, skippedAlreadyCorrected=${result.skippedAlreadyCorrected}, skippedUnmatched=${result.skippedUnmatched}, skippedIdentical=${result.skippedIdentical}`
  );
  return 0;
}

export function main(argv: string[] = process.argv.slice(2)): number {
  const { command, flags } = parseCliArgs(argv);
  if (getBoolFlag(flags, 'version') || command === 'version') {
    console.log('soto-feedback 1.0.0');
    return 0;
  }
  if (getBoolFlag(flags, 'help') || command === 'help') {
    printHelp();
    return 0;
  }

  switch (command) {
    case 'log':
      return handleLog(flags);
    case 'recent':
      return handleRecent(flags);
    case 'report':
      return handleReport(flags);
    case 'replay':
      return handleReplay(flags);
    case 'export-eval':
      return handleExportEval(flags);
    case 'apply-corpus':
      return handleApplyCorpus(flags);
    default:
      console.error(`Unknown command: ${command}\nRun "soto-feedback --help" for usage.`);
      return 1;
  }
}

const exitCode = main();
if (exitCode !== 0) {
  process.exit(exitCode);
}
