import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

if (process.platform !== 'win32') {
  console.log('[skip] build:win-helper is Windows-only');
  process.exit(0);
}

const cscCandidates = [
  'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
  'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
];
const csc = cscCandidates.find((p) => fs.existsSync(p));
if (!csc) {
  throw new Error('Could not find .NET Framework csc.exe');
}

const src = path.join(root, 'native', 'win-helper', 'WinHelper.cs');
const testDir = process.argv.includes('--test') ? fs.mkdtempSync(path.join(os.tmpdir(), 'wisper-hotkeys-')) : null;
const out = path.join(testDir ?? path.dirname(src), 'wisper-win-helper.exe');

const cscDir = path.dirname(csc);
const wpfDir = path.join(cscDir, 'WPF');

try {
  console.log('Compiling WinHelper.cs via', csc);
  execFileSync(
    csc,
    [
      '/nologo',
      '/target:exe',
      '/platform:x64',
      '/optimize+',
      `/out:${out}`,
      '/r:System.dll',
      '/r:System.Core.dll',
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      '/r:System.Web.Extensions.dll',
      `/r:${path.join(wpfDir, 'UIAutomationClient.dll')}`,
      `/r:${path.join(wpfDir, 'UIAutomationTypes.dll')}`,
      `/r:${path.join(wpfDir, 'WindowsBase.dll')}`,
      src,
      ...(testDir ? ['/main:WindowsHotkeys', path.join(root, 'tests', 'WindowsHotkeys.cs')] : []),
    ],
    { stdio: 'inherit' }
  );
  if (testDir) execFileSync(out, [], { stdio: 'inherit' });
  else console.log('Built', out, `(${fs.statSync(out).size} bytes)`);
} finally {
  if (testDir) {
    fs.rmSync(out, { force: true });
    fs.rmdirSync(testDir);
  }
}
