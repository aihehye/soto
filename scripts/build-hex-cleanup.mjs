import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const helper = path.join(root, 'native', 'hex-cleanup');
const target = path.join(helper, 'target');
const binary = process.platform === 'win32' ? 'wisper-hex-cleanup.exe' : 'wisper-hex-cleanup';
const out = path.join(helper, binary);

console.log('Compiling wisper-hex-cleanup via cargo');
execFileSync('cargo', [
  'build',
  '--release',
  '--manifest-path', path.join(helper, 'Cargo.toml'),
  '--target-dir', target,
  '--locked',
], { cwd: root, stdio: 'inherit' });

fs.copyFileSync(path.join(target, 'release', binary), out);
console.log('Built', out, `(${fs.statSync(out).size} bytes)`);
