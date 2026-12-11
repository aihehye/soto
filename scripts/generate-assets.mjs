import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import electron from 'electron';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const soundsDir = path.join(root, 'assets', 'sounds');

fs.mkdirSync(soundsDir, { recursive: true });

// ---- WAV Synthesizer (48 kHz 16-bit stereo PCM) ----
const SAMPLE_RATE = 48000;

function writeWavStereo(filePath, leftSamples, rightSamples = leftSamples) {
  const numSamples = leftSamples.length;
  const numChannels = 2;
  const bitsPerSample = 16;
  const byteRate = SAMPLE_RATE * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);
  const dataSize = numSamples * blockAlign;

  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i++) {
    const l = Math.max(-1, Math.min(1, leftSamples[i]));
    const r = Math.max(-1, Math.min(1, rightSamples[i]));
    buf.writeInt16LE(Math.round(l * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(r * 32767), 44 + i * 4 + 2);
  }
  fs.writeFileSync(filePath, buf);
}

function synthTone(durationMs, generator) {
  const n = Math.floor((SAMPLE_RATE * durationMs) / 1000);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const progress = i / Math.max(1, n - 1);
    samples[i] = generator(t, progress);
  }
  return samples;
}

function envSmooth(progress, attackFrac = 0.08, releaseFrac = 0.4) {
  let env = 1;
  if (progress < attackFrac) {
    env = Math.sin((progress / attackFrac) * (Math.PI / 2));
  } else if (progress > 1 - releaseFrac) {
    const r = (1 - progress) / releaseFrac;
    env = Math.sin(r * (Math.PI / 2));
  }
  return env;
}

function mixSegments(totalMs, segments) {
  const n = Math.floor((SAMPLE_RATE * totalMs) / 1000);
  const out = new Float32Array(n);
  for (const seg of segments) {
    const offset = Math.floor((SAMPLE_RATE * seg.startMs) / 1000);
    const data = synthTone(seg.durationMs, seg.fn);
    for (let i = 0; i < data.length && offset + i < n; i++) {
      out[offset + i] += data[i];
    }
  }
  for (let i = 0; i < n; i++) {
    out[i] = Math.tanh(out[i]);
  }
  return out;
}

// 1. dictation-start.wav (~155 ms soft rising pop)
writeWavStereo(
  path.join(soundsDir, 'dictation-start.wav'),
  synthTone(155, (t, p) => {
    const freq = 520 + 360 * Math.pow(p, 0.7);
    const env = envSmooth(p, 0.06, 0.55) * 0.28;
    return (Math.sin(2 * Math.PI * freq * t) + 0.2 * Math.sin(4 * Math.PI * freq * t)) * env;
  })
);

// 2. dictation-stop.wav (~210 ms soft falling pop)
writeWavStereo(
  path.join(soundsDir, 'dictation-stop.wav'),
  synthTone(210, (t, p) => {
    const freq = 740 - 300 * Math.pow(p, 0.8);
    const env = envSmooth(p, 0.05, 0.6) * 0.26;
    return (Math.sin(2 * Math.PI * freq * t) + 0.15 * Math.sin(4 * Math.PI * freq * t)) * env;
  })
);

// 3. popo-lock.wav (~180 ms crisp double-note lock chime)
writeWavStereo(
  path.join(soundsDir, 'popo-lock.wav'),
  mixSegments(180, [
    {
      startMs: 0,
      durationMs: 80,
      fn: (t, p) => Math.sin(2 * Math.PI * 660 * t) * envSmooth(p, 0.08, 0.5) * 0.24,
    },
    {
      startMs: 75,
      durationMs: 105,
      fn: (t, p) => Math.sin(2 * Math.PI * 988 * t) * envSmooth(p, 0.08, 0.65) * 0.26,
    },
  ])
);

// 4. paste.wav (~140 ms subtle tactile tick)
writeWavStereo(
  path.join(soundsDir, 'paste.wav'),
  synthTone(140, (t, p) => {
    const freq = 1040 - 280 * p;
    const decay = Math.exp(-p * 5.2);
    return Math.sin(2 * Math.PI * freq * t) * envSmooth(p, 0.04, 0.4) * decay * 0.22;
  })
);

// 5. error.wav (~420 ms gentle low two-note alert)
writeWavStereo(
  path.join(soundsDir, 'error.wav'),
  mixSegments(420, [
    {
      startMs: 0,
      durationMs: 180,
      fn: (t, p) => (Math.sin(2 * Math.PI * 330 * t) + 0.25 * Math.sin(2 * Math.PI * 495 * t)) * envSmooth(p, 0.06, 0.6) * 0.25,
    },
    {
      startMs: 160,
      durationMs: 260,
      fn: (t, p) => (Math.sin(2 * Math.PI * 247 * t) + 0.25 * Math.sin(2 * Math.PI * 370 * t)) * envSmooth(p, 0.06, 0.7) * 0.26,
    },
  ])
);

// 6. alert.wav (~480 ms warm notification chime)
writeWavStereo(
  path.join(soundsDir, 'alert.wav'),
  mixSegments(480, [
    {
      startMs: 0,
      durationMs: 240,
      fn: (t, p) => Math.sin(2 * Math.PI * 587.33 * t) * envSmooth(p, 0.05, 0.65) * 0.22,
    },
    {
      startMs: 120,
      durationMs: 360,
      fn: (t, p) => Math.sin(2 * Math.PI * 587.33 * t) * envSmooth(p, 0.05, 0.7) * 0.22,
    },
  ])
);

// 7. success.wav (~480 ms bright C-G fifth chime)
writeWavStereo(
  path.join(soundsDir, 'success.wav'),
  mixSegments(480, [
    {
      startMs: 0,
      durationMs: 220,
      fn: (t, p) => Math.sin(2 * Math.PI * 523.25 * t) * envSmooth(p, 0.05, 0.6) * 0.22,
    },
    {
      startMs: 110,
      durationMs: 370,
      fn: (t, p) => Math.sin(2 * Math.PI * 783.99 * t) * envSmooth(p, 0.05, 0.72) * 0.24,
    },
  ])
);

// 8. achievement.wav (~850 ms gentle 3-note milestone arpeggio)
writeWavStereo(
  path.join(soundsDir, 'achievement.wav'),
  mixSegments(850, [
    {
      startMs: 0,
      durationMs: 280,
      fn: (t, p) => Math.sin(2 * Math.PI * 523.25 * t) * envSmooth(p, 0.05, 0.65) * 0.2,
    },
    {
      startMs: 120,
      durationMs: 300,
      fn: (t, p) => Math.sin(2 * Math.PI * 659.25 * t) * envSmooth(p, 0.05, 0.65) * 0.2,
    },
    {
      startMs: 240,
      durationMs: 600,
      fn: (t, p) => (Math.sin(2 * Math.PI * 783.99 * t) + 0.3 * Math.sin(2 * Math.PI * 1046.5 * t)) * envSmooth(p, 0.05, 0.75) * 0.22,
    },
  ])
);

console.log('Generated 8 WAV cues in', soundsDir);
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
execFileSync(electron, [path.join(__dirname, 'generate-icons.cjs')], { env, stdio: 'inherit', windowsHide: true });
