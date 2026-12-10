import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { it } from 'node:test';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { HexCleanupRunner, hexCleanupDeadlineMs, type HexCleanupRequest } from '../src/main/pipeline/hexCleanupRunner.ts';

const fakeWorker = `
  const fs = require('node:fs');
  const input = require('node:readline').createInterface({ input: process.stdin });
  console.log(JSON.stringify({ type: 'ready', version: '3.1', loadMs: 3 }));
  input.on('line', (line) => {
    const { cmd, id, text, language, protectedTerms } = JSON.parse(line);
    if (cmd === 'shutdown') {
      if (process.argv[1]) fs.writeFileSync(process.argv[1], 'shutdown');
      process.exit(0);
    }
    if (text === 'timeout') return;
    if (text === 'malformed') return console.log('{');
    if (text === 'crash') return process.exit(17);
    const output = text === 'empty' ? ' ' : [id, language, text, ...protectedTerms].join(' ');
    console.log(JSON.stringify({ id, ok: true, text: output, changed: true, elapsedMs: 2 }));
  });
`;

function request(text: string, overrides: Partial<HexCleanupRequest> = {}): HexCleanupRequest {
  return { text, asrFamily: 'qwen3', language: 'en', style: 'prose', protectedTerms: ['Cohere'], verbatim: false, ...overrides };
}

it('warms, serializes requests, and stops via the shutdown command', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wisper-hex-test-'));
  const shutdownMarker = path.join(dir, 'shutdown');
  const runner = new HexCleanupRunner(() => ({ file: process.execPath, args: ['-e', fakeWorker, shutdownMarker] }));
  try {
    assert.equal(runner.getStatus(), 'idle');
    const started = runner.startIfReady();
    assert.equal(runner.getStatus(), 'starting');
    assert.equal(await runner.cleanup(request('before ready')), 'before ready');
    assert.equal(await started, true);
    assert.equal(runner.getStatus(), 'ready');

    assert.deepEqual(await Promise.all([
      runner.cleanup(request('one')), runner.cleanup(request('two')),
    ]), ['1 en one Cohere', '2 en two Cohere']);
    assert.equal(await runner.cleanup(request('empty')), 'empty');
    assert.equal(await runner.cleanup(request('keep verbatim', { verbatim: true })), 'keep verbatim');
    assert.equal(await runner.cleanup(request('hola', { language: 'es' })), 'hola');
    assert.equal(await runner.cleanup(request('three', { language: 'English' })), '4 en three Cohere');
    await runner.stop();
    assert.equal(runner.getStatus(), 'idle');
    assert.equal(await readFile(shutdownMarker, 'utf8'), 'shutdown');
  } finally {
    await runner.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const failure of ['timeout', 'malformed', 'crash'] as const) {
  it('falls back on ' + failure + ' and lazily starts a fresh worker', async () => {
    const runner = new HexCleanupRunner(() => ({ file: process.execPath, args: ['-e', fakeWorker] }));
    try {
      assert.equal(await runner.startIfReady(), true);
      assert.deepEqual(await Promise.all([
        runner.cleanup(request(failure)), runner.cleanup(request('queued')),
      ]), [failure, 'queued']);
      assert.equal(runner.getStatus(), 'unhealthy');
      assert.equal(await runner.startIfReady(), false);
      await delay(275);
      assert.equal(await runner.cleanup(request('recover')), 'recover');
      assert.equal(await runner.startIfReady(), true);
      assert.equal(await runner.cleanup(request('ready again')), '3 en ready again Cohere');
    } finally {
      await runner.stop();
    }
  });
}

it('uses Hex ONNX window budgets for short, long, and multi-line dictation', () => {
  assert.equal(hexCleanupDeadlineMs('word '.repeat(140)), 350);
  assert.equal(hexCleanupDeadlineMs('word '.repeat(141)), 600);
  assert.equal(hexCleanupDeadlineMs('one\n\ntwo\nthree'), 850);
  assert.equal(hexCleanupDeadlineMs('word '.repeat(10_000)), 1000);
});
