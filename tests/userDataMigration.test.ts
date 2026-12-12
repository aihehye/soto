import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { resolveAndMigrateUserDataDir } from '../src/main/storage/userDataMigration.ts';

describe('resolveAndMigrateUserDataDir', () => {
  it('returns soto userData path when neither soto nor wisper-flow exists', () => {
    const tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'soto-userdata-fresh-'));
    try {
      const resolved = resolveAndMigrateUserDataDir(tmpAppData);
      assert.equal(resolved, path.join(tmpAppData, 'soto'));
    } finally {
      fs.rmSync(tmpAppData, { recursive: true, force: true });
    }
  });

  it('atomically renames legacy wisper-flow dir to soto when soto does not exist', () => {
    const tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'soto-userdata-migrate-'));
    try {
      const legacyDir = path.join(tmpAppData, 'wisper-flow');
      const sotoDir = path.join(tmpAppData, 'soto');
      fs.mkdirSync(path.join(legacyDir, 'resources', 'models'), { recursive: true });
      fs.writeFileSync(path.join(legacyDir, 'flow.sqlite'), 'sqlite-data');
      fs.writeFileSync(path.join(legacyDir, 'resources', 'models', 'model.gguf'), 'weights');

      const resolved = resolveAndMigrateUserDataDir(tmpAppData);
      assert.equal(resolved, sotoDir);
      assert.equal(fs.existsSync(legacyDir), false);
      assert.equal(fs.readFileSync(path.join(sotoDir, 'flow.sqlite'), 'utf8'), 'sqlite-data');
      assert.equal(
        fs.readFileSync(path.join(sotoDir, 'resources', 'models', 'model.gguf'), 'utf8'),
        'weights'
      );
    } finally {
      fs.rmSync(tmpAppData, { recursive: true, force: true });
    }
  });

  it('falls back cleanly to legacy wisper-flow dir when atomic rename fails (EPERM/EBUSY)', () => {
    const tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'soto-userdata-locked-'));
    try {
      const legacyDir = path.join(tmpAppData, 'wisper-flow');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(path.join(legacyDir, 'flow.sqlite'), 'sqlite-data');

      const resolved = resolveAndMigrateUserDataDir(tmpAppData, {
        existsSync: (target) => fs.existsSync(target),
        renameSync: () => {
          const err = new Error('EBUSY: resource busy or locked');
          (err as NodeJS.ErrnoException).code = 'EBUSY';
          throw err;
        },
      });

      assert.equal(resolved, legacyDir);
      assert.equal(fs.existsSync(path.join(tmpAppData, 'soto')), false);
      assert.equal(fs.readFileSync(path.join(legacyDir, 'flow.sqlite'), 'utf8'), 'sqlite-data');
    } finally {
      fs.rmSync(tmpAppData, { recursive: true, force: true });
    }
  });

  it('prefers soto dir when it already exists', () => {
    const tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'soto-userdata-existing-'));
    try {
      const legacyDir = path.join(tmpAppData, 'wisper-flow');
      const sotoDir = path.join(tmpAppData, 'soto');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.mkdirSync(sotoDir, { recursive: true });
      fs.writeFileSync(path.join(sotoDir, 'flow.sqlite'), 'new-db');

      const resolved = resolveAndMigrateUserDataDir(tmpAppData);
      assert.equal(resolved, sotoDir);
      assert.equal(fs.existsSync(legacyDir), true);
      assert.equal(fs.readFileSync(path.join(sotoDir, 'flow.sqlite'), 'utf8'), 'new-db');
    } finally {
      fs.rmSync(tmpAppData, { recursive: true, force: true });
    }
  });
});
