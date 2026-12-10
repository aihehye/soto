import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { HexCleanupModelManager } from '../src/main/pipeline/hexCleanupModelManager.ts';
import type { HexCleanupDownloadProgress } from '../src/shared/types';

const modelFiles = ['cleanup_tagger_v3.int8.onnx', 'tokenizer.json', 'runtime.json'];

it('prefers a complete user model and falls back to the bundled model', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wisper-hex-model-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const userData = path.join(dir, 'user');
  const resources = path.join(dir, 'bundle');
  const userModel = path.join(userData, 'resources', 'models', 'hex-cleanup-tagger-v3');
  const bundledModel = path.join(resources, 'resources', 'models', 'hex-cleanup-tagger-v3');
  const binary = path.join(resources, 'hex-cleanup',
    process.platform === 'win32' ? 'wisper-hex-cleanup.exe' : 'wisper-hex-cleanup');
  const manager = new HexCleanupModelManager(userData, dir, resources);
  assert.equal(manager.getBinary(), undefined);
  await mkdir(path.dirname(binary), { recursive: true });
  await writeFile(binary, 'worker');
  await mkdir(bundledModel, { recursive: true });
  await mkdir(userModel, { recursive: true });
  for (const file of modelFiles) await writeFile(path.join(bundledModel, file), 'asset');
  assert.equal(manager.getBinary(), binary);
  assert.equal(manager.getModelDir(), bundledModel);
  await writeFile(path.join(userModel, modelFiles[0]), 'asset');
  assert.equal(manager.getModelDir(), bundledModel);
  for (const file of modelFiles.slice(1)) await writeFile(path.join(userModel, file), 'asset');
  assert.equal(manager.getModelDir(), userModel);
});

it('resumes a partial model download and discards a complete archive with the wrong checksum', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'wisper-hex-download-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const userData = path.join(dir, 'user');
  const parent = path.join(userData, 'resources', 'models');
  const part = path.join(parent, 'HexCleanupTagger-3-onnx.zip.part');
  const manager = new HexCleanupModelManager(userData, dir);
  await mkdir(parent, { recursive: true });
  await writeFile(part, 'abc');
  const fetch = t.mock.method(globalThis, 'fetch', async (_url: string, options?: RequestInit) => {
    assert.equal(new Headers(options?.headers).get('range'), 'bytes=3-');
    return new Response('def', {
      status: 206,
      headers: { 'Content-Range': 'bytes 3-26975341/26975342' },
    });
  });

  const phases: HexCleanupDownloadProgress['phase'][] = [];
  const download = manager.download(() => {
    const progress = manager.getStatus().downloadProgress;
    if (progress) phases.push(progress.phase);
  });
  assert.equal(manager.download(() => {}), download);
  await download;
  assert.equal(await readFile(part, 'utf8'), 'abcdef');
  assert.match(manager.getStatus().downloadError ?? '', /incomplete/);

  await truncate(part, 26_975_342);
  await manager.download(() => {
    const progress = manager.getStatus().downloadProgress;
    if (progress) phases.push(progress.phase);
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.ok(phases.includes('downloading'));
  assert.equal(phases.at(-1), 'verifying');
  assert.equal(phases.includes('installing'), false);
  assert.match(manager.getStatus().downloadError ?? '', /checksum/);
  assert.equal(manager.getModelDir(), undefined);
  await assert.rejects(readFile(part), { code: 'ENOENT' });
});
