import fs from 'node:fs';
import path from 'node:path';

export interface UserDataFs {
  existsSync(target: string): boolean;
  renameSync(oldPath: string, newPath: string): void;
}

/**
 * Resolves the active userData directory for Soto, atomically migrating the
 * legacy `wisper-flow` profile if `soto` does not exist yet. If the rename
 * fails (e.g. locked files on Windows with EPERM/EBUSY), falls back cleanly
 * to the legacy directory so databases, corpus data, and models are preserved.
 */
export function resolveAndMigrateUserDataDir(
  appDataDir: string,
  fsOps: UserDataFs = fs
): string {
  const sotoDir = path.join(appDataDir, 'soto');
  const legacyDir = path.join(appDataDir, 'wisper-flow');

  if (!fsOps.existsSync(sotoDir) && fsOps.existsSync(legacyDir)) {
    try {
      fsOps.renameSync(legacyDir, sotoDir);
      return sotoDir;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[Soto] Could not migrate legacy userData "${legacyDir}" -> "${sotoDir}" (${msg}); falling back to legacy directory.`
      );
      return legacyDir;
    }
  }

  return sotoDir;
}
