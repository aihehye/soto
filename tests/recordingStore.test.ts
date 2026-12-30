import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { formatRecordingFilename, RecordingStore } from '../src/main/storage/recordingStore.ts';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'soto-rec-'));
}

function makeFakeWav(payloadBytes = 128): Buffer {
  return Buffer.alloc(44 + payloadBytes, 1);
}

describe('RecordingStore', () => {
  it('formats local timestamped filenames without spaces', () => {
    const dt = new Date(2026, 11, 28, 7, 52, 15);
    assert.equal(formatRecordingFilename(dt), 'soto-20261228-075215.wav');
  });

  it('rejects empty or header-only WAV buffers', async () => {
    const dir = makeTempDir();
    try {
      const store = new RecordingStore(dir);
      assert.equal(await store.saveWav(Buffer.alloc(0)), null);
      assert.equal(await store.saveWav(Buffer.alloc(44)), null);
      assert.equal(fs.existsSync(store.getRecordingsDir()), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('saves valid WAVs and handles same-second collisions with suffixes', async () => {
    const dir = makeTempDir();
    try {
      const store = new RecordingStore(dir);
      const fixedTime = new Date(2026, 11, 28, 8, 5, 9);
      const first = await store.saveWav(makeFakeWav(64), fixedTime);
      const second = await store.saveWav(makeFakeWav(64), fixedTime);
      const third = await store.saveWav(makeFakeWav(64), fixedTime);

      assert.ok(first && second && third);
      assert.equal(first.fileName, 'soto-20261228-080509.wav');
      assert.equal(second.fileName, 'soto-20261228-080509-2.wav');
      assert.equal(third.fileName, 'soto-20261228-080509-3.wav');
      assert.equal(store.resolveExisting(first.filePath), first.filePath);
      assert.equal(store.resolveExisting(second.filePath), second.filePath);
      assert.equal(store.resolveExisting(third.filePath), third.filePath);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes oldest files past maxFiles while protecting the newly saved file', async () => {
    const dir = makeTempDir();
    try {
      const store = new RecordingStore(dir, { maxFiles: 2 });
      const r1 = await store.saveWav(makeFakeWav(100), new Date(2026, 11, 28, 10, 0, 1));
      const r2 = await store.saveWav(makeFakeWav(100), new Date(2026, 11, 28, 10, 0, 2));
      const r3 = await store.saveWav(makeFakeWav(100), new Date(2026, 11, 28, 10, 0, 3));

      assert.ok(r1 && r2 && r3);
      assert.equal(store.resolveExisting(r1.filePath), null);
      assert.equal(store.resolveExisting(r2.filePath), r2.filePath);
      assert.equal(store.resolveExisting(r3.filePath), r3.filePath);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prunes oldest files past maxBytes while never deleting the protected file', async () => {
    const dir = makeTempDir();
    try {
      const store = new RecordingStore(dir, { maxFiles: 10, maxBytes: 250 });
      const r1 = await store.saveWav(makeFakeWav(200), new Date(2026, 11, 28, 11, 0, 1));
      const r2 = await store.saveWav(makeFakeWav(260), new Date(2026, 11, 28, 11, 0, 2));

      assert.ok(r1 && r2);
      assert.equal(store.resolveExisting(r1.filePath), null);
      assert.equal(store.resolveExisting(r2.filePath), r2.filePath);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent saves so the latest enqueued recording always wins and survives pruning', async () => {
    const dir = makeTempDir();
    try {
      const store = new RecordingStore(dir, { maxFiles: 1 });
      const p1 = store.saveWav(makeFakeWav(100), new Date(2026, 11, 28, 13, 0, 1));
      const p2 = store.saveWav(makeFakeWav(100), new Date(2026, 11, 28, 13, 0, 2));
      const p3 = store.saveWav(makeFakeWav(100), new Date(2026, 11, 28, 13, 0, 3));

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      assert.ok(r1 && r2 && r3);
      assert.equal(store.getLastSavedPath(), r3.filePath);
      assert.equal(store.resolveExisting(r1.filePath), null);
      assert.equal(store.resolveExisting(r2.filePath), null);
      assert.equal(store.resolveExisting(r3.filePath), r3.filePath);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolveExisting returns null for missing or deleted paths', async () => {
    const dir = makeTempDir();
    try {
      const store = new RecordingStore(dir);
      const saved = await store.saveWav(makeFakeWav(32), new Date(2026, 11, 28, 12, 0, 0));
      assert.ok(saved);
      fs.unlinkSync(saved.filePath);
      assert.equal(store.resolveExisting(saved.filePath), null);
      assert.equal(store.resolveExisting(null), null);
      assert.equal(store.resolveExisting(''), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
