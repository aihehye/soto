#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const cliBundle = path.join(repoRoot, 'dist', 'cli', 'soto-feedback.cjs');
const skillSource = path.join(repoRoot, 'skills', 'soto-feedback');

if (!fs.existsSync(cliBundle)) {
  console.error(`Missing built CLI bundle: ${cliBundle}`);
  console.error('Run `npm run build:cli` first.');
  process.exit(1);
}

function installCliShims() {
  const installed = [];
  if (process.platform === 'win32') {
    const npmBin = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'npm');
    fs.mkdirSync(npmBin, { recursive: true });

    const cmdPath = path.join(npmBin, 'soto-feedback.cmd');
    const cmdContent = `@echo off\r\nnode "${cliBundle}" %*\r\n`;
    fs.writeFileSync(cmdPath, cmdContent, 'utf8');
    installed.push(cmdPath);

    // POSIX shim for Git Bash / MSYS2 / WSL interop
    const shPath = path.join(npmBin, 'soto-feedback');
    const unixBundle = cliBundle.replace(/\\/g, '/');
    const shContent = `#!/bin/sh\nexec node "${unixBundle}" "$@"\n`;
    fs.writeFileSync(shPath, shContent, 'utf8');
    installed.push(shPath);
  } else {
    const localBin = path.join(os.homedir(), '.local', 'bin');
    fs.mkdirSync(localBin, { recursive: true });
    const shPath = path.join(localBin, 'soto-feedback');
    const shContent = `#!/usr/bin/env sh\nexec node "${cliBundle}" "$@"\n`;
    fs.writeFileSync(shPath, shContent, { mode: 0o755 });
    fs.chmodSync(shPath, 0o755);
    installed.push(shPath);
  }
  return installed;
}

function linkSkillDir(parentDir) {
  if (!fs.existsSync(parentDir)) return null;
  const targetLink = path.join(parentDir, 'soto-feedback');
  try {
    const existing = fs.lstatSync(targetLink);
    if (existing.isSymbolicLink()) {
      const currentTarget = fs.readlinkSync(targetLink);
      if (path.resolve(parentDir, currentTarget) === path.resolve(skillSource)) {
        return { path: targetLink, status: 'up-to-date' };
      }
      fs.unlinkSync(targetLink);
    } else {
      fs.rmSync(targetLink, { recursive: true, force: true });
    }
  } catch {
    // Does not exist yet
  }

  try {
    fs.symlinkSync(skillSource, targetLink, process.platform === 'win32' ? 'junction' : 'dir');
    return { path: targetLink, status: 'linked' };
  } catch {
    fs.cpSync(skillSource, targetLink, { recursive: true });
    return { path: targetLink, status: 'copied' };
  }
}

function installSkills() {
  if (!fs.existsSync(skillSource)) return [];
  const home = os.homedir();
  const skillRoots = [
    path.join(home, '.gemini', 'config', 'skills'),
    path.join(home, '.claude', 'skills'),
    path.join(home, '.agents', 'skills'),
    path.join(home, '.skills'), // ~/.codex/skills junctions here on this machine
  ];

  // If ~/.codex/skills is a real directory (not a junction to ~/.skills), install there too
  const codexSkills = path.join(home, '.codex', 'skills');
  try {
    if (fs.existsSync(codexSkills) && !fs.lstatSync(codexSkills).isSymbolicLink()) {
      skillRoots.push(codexSkills);
    }
  } catch {
    // Ignore
  }

  const results = [];
  for (const root of skillRoots) {
    const res = linkSkillDir(root);
    if (res) results.push(res);
  }
  return results;
}

const shims = installCliShims();
const skills = installSkills();

console.log('Installed soto-feedback CLI shims:');
for (const s of shims) {
  console.log(`  - ${s}`);
}
console.log('\nInstalled soto-feedback skill:');
for (const sk of skills) {
  console.log(`  - ${sk.path} (${sk.status})`);
}
