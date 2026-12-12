#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function defaultLogPath() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Soto', 'llm-eval.jsonl');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Soto', 'llm-eval.jsonl');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'Soto', 'llm-eval.jsonl');
}

function parseArgs(argv) {
  const opts = { file: defaultLogPath(), last: 15, days: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--file' && argv[i + 1]) {
      opts.file = path.resolve(argv[++i]);
    } else if (arg === '--last' && argv[i + 1]) {
      opts.last = Math.max(1, Number(argv[++i]) || 15);
    } else if (arg === '--days' && argv[i + 1]) {
      const d = Number(argv[++i]);
      if (Number.isFinite(d) && d > 0) opts.days = d;
    } else if (arg === '--json') {
      opts.json = true;
    }
  }
  return opts;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function trunc(text, max = 140) {
  if (!text) return '';
  const single = String(text).replace(/\r?\n/g, ' \\n ');
  return single.length <= max ? single : single.slice(0, max - 1) + '…';
}

const opts = parseArgs(process.argv.slice(2));

if (!fs.existsSync(opts.file)) {
  console.log(`No LLM eval data yet at: ${opts.file}`);
  console.log('Enable the local LLM corrector in Settings -> Cleanup and dictate a few sentences first.');
  process.exit(0);
}

const lines = fs.readFileSync(opts.file, 'utf8').split(/\r?\n/).filter(Boolean);
const cutoffMs = opts.days ? Date.now() - opts.days * 86_400_000 : null;

const dictations = [];
const editsByHistoryId = new Map();

for (const line of lines) {
  try {
    const rec = JSON.parse(line);
    if (cutoffMs && rec.timestamp && Date.parse(rec.timestamp) < cutoffMs) continue;
    if (rec.type === 'dictation') {
      dictations.push(rec);
    } else if (rec.type === 'user_edit' && rec.historyId) {
      editsByHistoryId.set(rec.historyId, rec);
    }
  } catch {
    // Skip malformed line
  }
}

const byStatus = {};
const byShadowReason = {};
const byModel = {};
const latencies = [];
const bootWaits = [];
const shadowBlocked = [];
const editedAfterLlm = [];

for (const d of dictations) {
  byStatus[d.status] = (byStatus[d.status] || 0) + 1;
  byModel[d.modelName || 'unknown'] = (byModel[d.modelName || 'unknown'] || 0) + 1;
  if (typeof d.latencyMs === 'number' && d.status !== 'skipped') {
    latencies.push(d.latencyMs);
  }
  if (typeof d.bootWaitMs === 'number' && d.bootWaitMs > 0) {
    bootWaits.push(d.bootWaitMs);
  }
  if (d.shadowFilterReason) {
    const bucket = d.shadowFilterReason.split(':')[0];
    byShadowReason[bucket] = (byShadowReason[bucket] || 0) + 1;
    shadowBlocked.push(d);
  }
  const userEdit = d.historyId ? editsByHistoryId.get(d.historyId) : null;
  if (userEdit) {
    editedAfterLlm.push({ dictation: d, edit: userEdit });
  }
}

latencies.sort((a, b) => a - b);
bootWaits.sort((a, b) => a - b);

const summary = {
  logFile: opts.file,
  totalDictations: dictations.length,
  models: byModel,
  statusCounts: byStatus,
  latencyMs: {
    p50: percentile(latencies, 50),
    p90: percentile(latencies, 90),
    p95: percentile(latencies, 95),
    max: latencies[latencies.length - 1] ?? 0,
  },
  coldBootCount: bootWaits.length,
  coldBootMaxMs: bootWaits[bootWaits.length - 1] ?? 0,
  shadowFilterWouldHaveRejected: shadowBlocked.length,
  shadowReasons: byShadowReason,
  manualUserEditsAfterLlm: editedAfterLlm.length,
};

if (opts.json) {
  console.log(JSON.stringify({ summary, shadowBlocked: shadowBlocked.slice(-20), editedAfterLlm: editedAfterLlm.slice(-20) }, null, 2));
  process.exit(0);
}

console.log('=== Soto Local LLM Eval Report ===');
console.log(`Log file : ${opts.file}`);
console.log(`Total    : ${summary.totalDictations} dictations${opts.days ? ` (last ${opts.days}d)` : ''}`);
console.log(`Models   : ${Object.entries(byModel).map(([k, v]) => `${k} (${v})`).join(', ') || 'none'}`);
console.log(`Statuses : ${Object.entries(byStatus).map(([k, v]) => `${k}=${v}`).join('  ') || 'none'}`);
console.log(
  `Latency  : p50=${summary.latencyMs.p50} ms  p90=${summary.latencyMs.p90} ms  p95=${summary.latencyMs.p95} ms  max=${summary.latencyMs.max} ms  (cold boots: ${summary.coldBootCount})`
);
console.log(
  `Old filter would have rejected: ${summary.shadowFilterWouldHaveRejected}/${summary.totalDictations}` +
    (Object.keys(byShadowReason).length
      ? `  [${Object.entries(byShadowReason).map(([k, v]) => `${k}=${v}`).join(', ')}]`
      : '')
);
console.log(`Manual edits you made after paste: ${summary.manualUserEditsAfterLlm}`);

if (shadowBlocked.length > 0) {
  console.log('\n--- Cases Old Safety Filter WOULD Have Rejected (kept unfiltered) ---');
  for (const d of shadowBlocked.slice(-10)) {
    const edited = editsByHistoryId.has(d.historyId) ? ' [YOU EDITED AFTER]' : '';
    console.log(`• [${d.shadowFilterReason}] (${d.latencyMs}ms, ${d.appName || 'unknown'})${edited}`);
    console.log(`  IN : ${trunc(d.llmInput)}`);
    console.log(`  OUT: ${trunc(d.llmOutput)}`);
    if (editsByHistoryId.has(d.historyId)) {
      console.log(`  FIX: ${trunc(editsByHistoryId.get(d.historyId).userCorrectedText)}`);
    }
  }
}

if (editedAfterLlm.length > 0) {
  console.log('\n--- Dictations You Manually Fixed After LLM ---');
  for (const { dictation: d, edit } of editedAfterLlm.slice(-10)) {
    console.log(`• (${d.status}, ${d.latencyMs}ms, ${d.appName || 'unknown'})`);
    console.log(`  ASR : ${trunc(d.asrRaw)}`);
    console.log(`  LLM : ${trunc(d.llmOutput)}`);
    console.log(`  YOU : ${trunc(edit.userCorrectedText)}`);
  }
}

const recent = dictations.slice(-opts.last);
if (recent.length > 0) {
  console.log(`\n--- Last ${recent.length} LLM Runs ---`);
  for (const d of recent) {
    const tag = d.shadowFilterReason ? ` shadow=${d.shadowFilterReason}` : '';
    const fb = d.hexFallbackUsed ? ' [hex-fallback]' : '';
    console.log(`[${d.status} ${d.latencyMs}ms${tag}${fb}] (${d.appName || '?'})`);
    console.log(`  IN : ${trunc(d.llmInput)}`);
    if (d.llmOutput !== d.llmInput) {
      console.log(`  OUT: ${trunc(d.llmOutput)}`);
    } else {
      console.log(`  OUT: (unchanged)`);
    }
  }
}
