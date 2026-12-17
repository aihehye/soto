import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { finished } from 'node:stream/promises';

const root = dirname(fileURLToPath(import.meta.url));
const width = 1920;
const height = 1080;
const fps = 30;
const frames = 664;
const heroStills = [
  ['01-opener.png', 1.6],
  ['02-macbook-live.png', 5.8],
  ['03-macro-cleanup.png', 10.7],
  ['04-hub-specs.png', 14.8],
  ['05-payoff-split.png', 18.5],
  ['06-lockup.png', 21.3],
];
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
};

function browserPath() {
  const windowsRoots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA];
  const windowsApps = ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe'];
  const candidates = [process.env.CHROME_PATH,
    ...windowsRoots.filter(Boolean).flatMap((folder) => windowsApps.map((app) => join(folder, app))),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'];
  const chrome = candidates.find((path) => path && existsSync(path));
  if (!chrome) throw new Error('Install Chrome or Edge, or set CHROME_PATH to its executable.');
  return chrome;
}

async function serve() {
  const server = createServer((req, res) => {
    try {
      const file = resolve(root, `.${decodeURIComponent(new URL(req.url, 'http://localhost').pathname)}`);
      if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': mime[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
      createReadStream(file).on('error', () => res.destroy()).pipe(res);
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

function connect(browser) {
  const input = browser.stdio[3];
  const output = browser.stdio[4];
  const pending = new Map();
  const listeners = new Set();
  let messageId = 0;
  let chunks = [];

  function settle(id, error, result) {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    clearTimeout(request.timer);
    if (error) request.reject(error);
    else request.resolve(result);
  }

  function disconnect(error) {
    for (const id of pending.keys()) settle(id, error);
  }

  browser.on('error', disconnect);
  browser.on('close', (code) => disconnect(new Error(`Chrome closed its debugging pipe (${code}).`)));
  input.on('error', disconnect);
  output.on('error', disconnect);
  output.on('data', (chunk) => {
    let start = 0;
    for (let end = chunk.indexOf(0); end !== -1; end = chunk.indexOf(0, start)) {
      chunks.push(chunk.subarray(start, end));
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      chunks = [];
      start = end + 1;
      if (message.id) settle(message.id, message.error && new Error(message.error.message), message.result);
      else for (const listener of listeners) listener(message);
    }
    if (start < chunk.length) chunks.push(chunk.subarray(start));
  });

  return {
    listeners,
    send(method, params = {}, sessionId) {
      return new Promise((resolveRequest, reject) => {
        const id = ++messageId;
        const timer = setTimeout(() => settle(id, new Error(`Chrome timed out during ${method}.`)), 30000);
        pending.set(id, { resolve: resolveRequest, reject, timer });
        input.write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
      });
    },
  };
}

class GraphicsError extends Error {}

async function withPage(chrome, port, software, work) {
  const profile = mkdtempSync(join(root, '.render-chrome-'));
  const browser = spawn(chrome, [
    '--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking', '--disable-extensions',
    '--disable-crash-reporter', '--hide-scrollbars', '--mute-audio', '--enable-webgl',
    '--ignore-gpu-blocklist', '--force-color-profile=srgb',
    ...(software ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : ['--disable-software-rasterizer']),
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], windowsHide: true });
  const closed = new Promise((done) => browser.once('close', done));
  const cdp = connect(browser);
  const problems = [];
  try {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => cdp.send(method, params, sessionId);
    let loadPage;
    const pageLoaded = new Promise((done) => { loadPage = done; });
    cdp.listeners.add(({ sessionId: id, method, params }) => {
      if (id !== sessionId) return;
      if (method === 'Page.loadEventFired') loadPage();
      if (method === 'Runtime.exceptionThrown') problems.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
      if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
        problems.push(params.args.map((arg) => arg.value ?? arg.description).join(' '));
      }
      if (method === 'Log.entryAdded' && params.entry.level === 'error') problems.push(params.entry.text);
      if (method === 'Network.responseReceived' && params.response.status >= 400) {
        problems.push(`${params.response.status} ${params.response.url}`);
      }
    });
    await Promise.all(['Page.enable', 'Runtime.enable', 'Network.enable', 'Log.enable'].map((method) => send(method)));
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await send('Network.setBlockedURLs', { urls: ['https://*'] });
    const nav = await send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html?clean=1` });
    if (nav.errorText) throw new Error(nav.errorText);
    const loadTimeout = setTimeout(() => loadPage(false), 20000);
    const loaded = await pageLoaded;
    clearTimeout(loadTimeout);
    if (loaded === false) throw new Error('The film page did not finish loading.');

    async function evaluate(expression) {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
      return result.result.value;
    }

    const ready = await evaluate('window.__filmReady');
    if (!ready) throw new Error('The film did not expose a readiness result.');
    if (ready.graphicsError) throw new GraphicsError(ready.graphicsError);
    if (ready.brokenImages.length) throw new Error(`Unreadable assets: ${ready.brokenImages.join(', ')}`);
    if (!ready.fonts) throw new Error('The embedded font faces did not load.');

    function checkPage() {
      if (problems.length) throw new Error(`Film page reported errors:\n${[...new Set(problems)].join('\n')}`);
    }

    async function seek(time, inspect = false) {
      return evaluate(`(() => {
        window.__renderAt(${time});
        const state = ${inspect} ? window.__inspectFilm() : null;
        return new Promise(resolve => requestAnimationFrame(() => resolve(state)));
      })()`);
    }

    const probe = await seek(5.8, true);
    if (probe.drawCalls < 10 || probe.screenPixel[3] < 200 || probe.glError) {
      throw new GraphicsError(`The laptop WebGL pass was blank or invalid (${JSON.stringify(probe)}).`);
    }
    checkPage();
    console.log(`Page ready · ${software ? 'SwiftShader WebGL' : 'native WebGL'} · embedded fonts · no broken images`);

    async function capture(time, inspect) {
      const state = await seek(time, inspect);
      checkPage();
      if (state?.hardware && (state.drawCalls < 10 || state.screenPixel[3] < 200 || state.glError)) {
        throw new GraphicsError(`The laptop was blank at ${time}s (${JSON.stringify(state)}).`);
      }
      const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      return Buffer.from(shot.data, 'base64');
    }

    const result = await work(capture);
    checkPage();
    return result;
  } finally {
    browser.kill();
    await closed;
    rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}

function runFfmpeg(args, pipe = false) {
  const processHandle = spawn(process.env.FFMPEG_PATH || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    stdio: [pipe ? 'pipe' : 'ignore', 'inherit', 'inherit'], windowsHide: true,
  });
  const done = once(processHandle, 'close').then(([code]) => {
    if (code !== 0) throw new Error(`ffmpeg exited with status ${code}.`);
  });
  done.catch(() => {});
  return { processHandle, done };
}

async function renderStills(capture) {
  const dir = join(root, 'stills');
  mkdirSync(dir, { recursive: true });
  for (const [name, time] of heroStills) {
    const png = await capture(time, true);
    if (png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height) throw new Error(`Unexpected dimensions for ${name}.`);
    writeFileSync(join(dir, name), png);
    console.log(`Saved stills/${name} at ${time}s`);
  }
  const args = heroStills.flatMap(([name]) => ['-i', join(dir, name)]);
  const scales = heroStills.map((_, i) => `[${i}:v]scale=640:360,setsar=1[s${i}]`).join(';');
  const inputs = heroStills.map((_, i) => `[s${i}]`).join('');
  const filter = `${scales};${inputs}xstack=inputs=6:layout=0_0|640_0|1280_0|0_360|640_360|1280_360`;
  await runFfmpeg([...args, '-filter_complex', filter, '-frames:v', '1', '-update', '1', join(dir, 'hero-sheet.png')]).done;
  console.log('Saved stills/hero-sheet.png · zero page errors');
}

async function renderVideo(capture) {
  const dir = join(root, 'out');
  mkdirSync(dir, { recursive: true });
  const temporary = join(dir, 'wisper-flow-silent.partial.mp4');
  const { renameSync } = await import('node:fs');
  const { processHandle: encoder, done } = runFfmpeg([
    '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'png', '-i', '-', '-an',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', temporary,
  ], true);
  const streamFinished = finished(encoder.stdin);
  streamFinished.catch(() => {});
  try {
    for (let frame = 0; frame < frames; frame++) {
      const png = await capture(frame / fps, false);
      if (!encoder.stdin.write(png)) await Promise.race([once(encoder.stdin, 'drain'), done]);
      if (frame % 60 === 0 || frame === frames - 1) console.log(`Frame ${frame + 1}/${frames}`);
    }
    encoder.stdin.end();
    await Promise.all([streamFinished, done]);
    renameSync(temporary, join(dir, 'wisper-flow-silent.mp4'));
    console.log('Saved out/wisper-flow-silent.mp4');
  } finally {
    if (encoder.exitCode === null) encoder.kill();
    await done.catch(() => {});
    rmSync(temporary, { force: true });
  }
}

const mode = process.argv[2] ?? 'stills';
if (mode !== 'stills' && mode !== 'video') throw new Error('Usage: node render.mjs [stills|video]');
const chrome = browserPath();
const server = await serve();
try {
  const work = mode === 'stills' ? renderStills : renderVideo;
  const port = server.address().port;
  try {
    await withPage(chrome, port, false, work);
  } catch (error) {
    if (!(error instanceof GraphicsError)) throw error;
    console.log(`Native WebGL unavailable: ${error.message} Trying SwiftShader.`);
    await withPage(chrome, port, true, work);
  }
} finally {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
