import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

export const ARTIFACTS = {
  winRuntime: {
    name: 'llama-b13171-bin-win-vulkan-x64.zip',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-win-vulkan-x64.zip',
    destZip: path.join(root, 'resources', 'runtime', 'llama-b13171-bin-win-vulkan-x64.zip'),
    destDir: path.join(root, 'resources', 'runtime', 'llama-server'),
    checkFile: path.join(root, 'resources', 'runtime', 'llama-server', 'llama-server.exe'),
  },
  winCudaRuntime: {
    name: 'llama-b13171-bin-win-cuda-12.4-x64.zip',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-win-cuda-12.4-x64.zip',
    cudartName: 'cudart-llama-bin-win-cuda-12.4-x64.zip',
    cudartUrl: 'https://github.com/ggml-org/llama.cpp/releases/download/b13171/cudart-llama-bin-win-cuda-12.4-x64.zip',
    destZip: path.join(root, 'resources', 'runtime', 'llama-b13171-bin-win-cuda-12.4-x64.zip'),
    destCudartZip: path.join(root, 'resources', 'runtime', 'cudart-llama-bin-win-cuda-12.4-x64.zip'),
    destDir: path.join(root, 'resources', 'runtime', 'llama-server'),
    checkFile: path.join(root, 'resources', 'runtime', 'llama-server', 'llama-server.exe'),
  },
  linuxRuntime: {
    name: 'llama-b13171-bin-ubuntu-vulkan-x64.tar.gz',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-ubuntu-vulkan-x64.tar.gz',
    destTar: path.join(root, 'resources', 'runtime', 'llama-b13171-bin-ubuntu-vulkan-x64.tar.gz'),
    destDir: path.join(root, 'resources', 'runtime', 'llama-server'),
    checkFile: path.join(root, 'resources', 'runtime', 'llama-server', 'llama-server'),
  },
  linuxCudaRuntime: {
    name: 'llama-b13171-bin-ubuntu-cuda-12.8-x64.tar.gz',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b13171/llama-b13171-bin-ubuntu-cuda-12.8-x64.tar.gz',
    cudartName: 'cudart-llama-b13171-bin-ubuntu-cuda-12.8-x64.tar.gz',
    cudartUrl: 'https://github.com/ggml-org/llama.cpp/releases/download/b13171/cudart-llama-b13171-bin-ubuntu-cuda-12.8-x64.tar.gz',
    destTar: path.join(root, 'resources', 'runtime', 'llama-b13171-bin-ubuntu-cuda-12.8-x64.tar.gz'),
    destCudartTar: path.join(root, 'resources', 'runtime', 'cudart-llama-b13171-bin-ubuntu-cuda-12.8-x64.tar.gz'),
    destDir: path.join(root, 'resources', 'runtime', 'llama-server'),
    checkFile: path.join(root, 'resources', 'runtime', 'llama-server', 'llama-server'),
  },
  crispAsr: {
    destDir: path.join(root, 'resources', 'runtime', 'crispasr'),
    winCuda13: {
      name: 'crispasr-windows-x86_64-cuda13.zip',
      url: 'https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.59/crispasr-windows-x86_64-cuda13.zip',
    },
    winCuda126: {
      name: 'crispasr-windows-x86_64-cuda126.zip',
      url: 'https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.59/crispasr-windows-x86_64-cuda126.zip',
    },
    winVulkan: {
      name: 'crispasr-windows-x86_64-vulkan.zip',
      url: 'https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.59/crispasr-windows-x86_64-vulkan.zip',
    },
    linuxCuda13: {
      name: 'crispasr-linux-x86_64-cuda13.tar.gz',
      url: 'https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.59/crispasr-linux-x86_64-cuda13.tar.gz',
    },
    linuxCuda12: {
      name: 'crispasr-linux-x86_64-cuda.tar.gz',
      url: 'https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.59/crispasr-linux-x86_64-cuda.tar.gz',
    },
    linuxVulkan: {
      name: 'crispasr-linux-x86_64-vulkan.tar.gz',
      url: 'https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.59/crispasr-linux-x86_64-vulkan.tar.gz',
    },
  },
  cohereNano: {
    name: 'cohere-transcribe-2-nano-q5_k.gguf',
    url: 'https://huggingface.co/cstr/cohere-transcribe-2.0-nano-GGUF/resolve/main/cohere-transcribe-2-nano-q5_k.gguf',
    dest: path.join(root, 'resources', 'models', 'cohere-transcribe-2-nano', 'cohere-transcribe-2-nano-q5_k.gguf'),
    minBytes: 338_856_000,
  },
  model: {
    name: 'Rumble-2-Flash-Q8_0.gguf',
    url: 'https://huggingface.co/AtomicChat/Rumble-2-Flash-GGUF/resolve/main/Rumble-2-Flash-Q8_0.gguf',
    dest: path.join(root, 'resources', 'models', 'rumble-2-flash', 'Rumble-2-Flash-Q8_0.gguf'),
    minBytes: 300_000_000,
  },
  mmproj: {
    name: 'mmproj-Rumble-2-Flash-Q8_0.gguf',
    url: 'https://huggingface.co/AtomicChat/Rumble-2-Flash-GGUF/resolve/main/mmproj-Rumble-2-Flash-Q8_0.gguf',
    dest: path.join(root, 'resources', 'models', 'rumble-2-flash', 'mmproj-Rumble-2-Flash-Q8_0.gguf'),
    minBytes: 180_000_000,
  },
};

function detectNvidiaCudaVersion() {
  try {
    const out = execFileSync('nvidia-smi', [], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const m = out.match(/CUDA Version:\s*(\d+)\.(\d+)/i);
    if (!m) return null;
    return { major: Number(m[1]), minor: Number(m[2]) };
  } catch {
    return null;
  }
}

async function downloadFile(url, dest, label) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  const headRes = await fetch(url, { method: 'HEAD', redirect: 'follow' });
  const expectedSize = Number(headRes.headers.get('content-length') || '0');

  if (fs.existsSync(dest)) {
    const existing = fs.statSync(dest).size;
    if (expectedSize > 0 && existing === expectedSize) {
      console.log(`[skip] ${label} already downloaded (${(existing / 1e6).toFixed(1)} MB)`);
      return;
    }
  }

  console.log(`[download] ${label} from ${url}`);
  const part = `${dest}.part`;
  let downloaded = fs.existsSync(part) ? fs.statSync(part).size : 0;

  const headers = {};
  if (downloaded > 0 && expectedSize > 0 && downloaded < expectedSize) {
    headers.Range = `bytes=${downloaded}-`;
    console.log(`  resuming from ${(downloaded / 1e6).toFixed(1)} MB`);
  } else {
    downloaded = 0;
  }

  const res = await fetch(url, { headers, redirect: 'follow' });
  if (!res.ok && res.status !== 206) {
    throw new Error(`HTTP ${res.status} downloading ${url}`);
  }

  const total = expectedSize || downloaded + Number(res.headers.get('content-length') || '0');
  const append = res.status === 206 && downloaded > 0;
  let lastPrint = Date.now();

  const out = fs.createWriteStream(part, { flags: append ? 'a' : 'w' });
  const reader = res.body.getReader();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      downloaded += value.byteLength;
      if (!out.write(value)) {
        await new Promise((r) => out.once('drain', r));
      }
      const now = Date.now();
      if (now - lastPrint > 1500) {
        const pct = total > 0 ? ((downloaded / total) * 100).toFixed(1) : '?';
        console.log(`  ${label}: ${(downloaded / 1e6).toFixed(1)} / ${(total / 1e6).toFixed(1)} MB (${pct}%)`);
        lastPrint = now;
      }
    }
  } finally {
    await new Promise((resolve, reject) => {
      out.end((err) => (err ? reject(err) : resolve()));
    });
  }

  if (expectedSize > 0 && fs.statSync(part).size !== expectedSize) {
    throw new Error(`Size mismatch for ${label}: got ${fs.statSync(part).size}, expected ${expectedSize}`);
  }
  fs.renameSync(part, dest);
  console.log(`[done] ${label} (${(fs.statSync(dest).size / 1e6).toFixed(1)} MB)`);
}

function extractArchiveWindows(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`,
    ],
    { stdio: 'inherit' }
  );
}

function extractArchiveLinux(tarPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  execFileSync('tar', ['-xzf', tarPath, '-C', destDir, '--strip-components=1'], { stdio: 'inherit' });
}

function flattenSingleNestedDir(destDir, expectedBinaryName) {
  const target = path.join(destDir, expectedBinaryName);
  if (fs.existsSync(target)) return;
  const entries = fs.readdirSync(destDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const nested = path.join(destDir, entry.name);
      if (fs.existsSync(path.join(nested, expectedBinaryName))) {
        for (const f of fs.readdirSync(nested)) {
          fs.renameSync(path.join(nested, f), path.join(destDir, f));
        }
        return;
      }
    }
  }
}

async function main() {
  const isWin = process.platform === 'win32';
  const withCrispAsr = process.argv.includes('--with-crispasr');
  const cuda = detectNvidiaCudaVersion();
  const useWinCuda = isWin && cuda && (cuda.major > 12 || (cuda.major === 12 && cuda.minor >= 4));
  const useLinuxCuda = !isWin && cuda && (cuda.major > 12 || (cuda.major === 12 && cuda.minor >= 8));

  const runtime = isWin
    ? (useWinCuda ? ARTIFACTS.winCudaRuntime : ARTIFACTS.winRuntime)
    : (useLinuxCuda ? ARTIFACTS.linuxCudaRuntime : ARTIFACTS.linuxRuntime);

  console.log(
    `[runtime] Detected ${cuda ? `NVIDIA CUDA ${cuda.major}.${cuda.minor}` : 'non-NVIDIA / Vulkan'} -> llama-server: ${runtime.name}`
  );

  if (!fs.existsSync(runtime.checkFile)) {
    const archivePath = isWin ? runtime.destZip : runtime.destTar;
    await downloadFile(runtime.url, archivePath, runtime.name);
    console.log(`[extract] ${runtime.name} -> ${runtime.destDir}`);
    if (isWin) {
      extractArchiveWindows(archivePath, runtime.destDir);
    } else {
      extractArchiveLinux(archivePath, runtime.destDir);
    }
    if ('cudartUrl' in runtime && runtime.cudartUrl) {
      const cudartArchive = isWin ? runtime.destCudartZip : runtime.destCudartTar;
      await downloadFile(runtime.cudartUrl, cudartArchive, runtime.cudartName);
      console.log(`[extract] ${runtime.cudartName} -> ${runtime.destDir}`);
      if (isWin) {
        extractArchiveWindows(cudartArchive, runtime.destDir);
      } else {
        extractArchiveLinux(cudartArchive, runtime.destDir);
      }
      try {
        fs.unlinkSync(cudartArchive);
      } catch {}
    }
    flattenSingleNestedDir(runtime.destDir, path.basename(runtime.checkFile));
    if (!fs.existsSync(runtime.checkFile)) {
      throw new Error(`Expected binary missing after extraction: ${runtime.checkFile}`);
    }
    if (!isWin) {
      fs.chmodSync(runtime.checkFile, 0o755);
    }
    try {
      fs.unlinkSync(archivePath);
    } catch {}
  } else {
    console.log(`[skip] Runtime binary already present: ${runtime.checkFile}`);
  }

  if (withCrispAsr) {
    const crispBinName = isWin ? 'crispasr.exe' : 'crispasr';
    const crispCheck = path.join(ARTIFACTS.crispAsr.destDir, crispBinName);
    if (!fs.existsSync(crispCheck)) {
      const crispPkg = isWin
        ? (cuda && cuda.major >= 13
            ? ARTIFACTS.crispAsr.winCuda13
            : cuda && (cuda.major > 12 || (cuda.major === 12 && cuda.minor >= 6))
              ? ARTIFACTS.crispAsr.winCuda126
              : ARTIFACTS.crispAsr.winVulkan)
        : (cuda && cuda.major >= 13
            ? ARTIFACTS.crispAsr.linuxCuda13
            : cuda && cuda.major >= 12
              ? ARTIFACTS.crispAsr.linuxCuda12
              : ARTIFACTS.crispAsr.linuxVulkan);
      const crispArchive = path.join(root, 'resources', 'runtime', crispPkg.name);
      await downloadFile(crispPkg.url, crispArchive, crispPkg.name);
      console.log(`[extract] ${crispPkg.name} -> ${ARTIFACTS.crispAsr.destDir}`);
      if (isWin) {
        extractArchiveWindows(crispArchive, ARTIFACTS.crispAsr.destDir);
      } else {
        extractArchiveLinux(crispArchive, ARTIFACTS.crispAsr.destDir);
      }
      flattenSingleNestedDir(ARTIFACTS.crispAsr.destDir, crispBinName);
      if (!isWin && fs.existsSync(crispCheck)) {
        fs.chmodSync(crispCheck, 0o755);
      }
      try {
        fs.unlinkSync(crispArchive);
      } catch {}
    } else {
      console.log(`[skip] CrispASR binary already present: ${crispCheck}`);
    }
    await downloadFile(ARTIFACTS.cohereNano.url, ARTIFACTS.cohereNano.dest, ARTIFACTS.cohereNano.name);
  }

  await downloadFile(ARTIFACTS.model.url, ARTIFACTS.model.dest, ARTIFACTS.model.name);
  await downloadFile(ARTIFACTS.mmproj.url, ARTIFACTS.mmproj.dest, ARTIFACTS.mmproj.name);
  console.log('All runtime and model artifacts verified.');
}

if (
  process.argv[1] &&
  fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
