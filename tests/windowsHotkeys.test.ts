import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { it } from 'node:test';

it('Windows helper requires both live modifiers for Ctrl+Win PTT', { skip: process.platform !== 'win32' }, () => {
  const buildScript = fileURLToPath(new URL('../scripts/build-win-helper.mjs', import.meta.url));
  execFileSync(process.execPath, [buildScript, '--test'], { stdio: 'inherit' });
});
