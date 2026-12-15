// Table sounds, synthesised with the Web Audio API (no audio files needed).
// All sounds are short and quiet; `setEnabled(false)` silences everything.

let ctx = null;
let enabled = true;
let volume = 0.5;

function ac() {
  if (!ctx) {
    const C = window.AudioContext || window.webkitAudioContext;
    if (!C) return null;
    ctx = new C();
  }
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}

export function setEnabled(on) {
  enabled = !!on;
}
export function isEnabled() {
  return enabled;
}
export function setVolume(v) {
  volume = Math.max(0, Math.min(1, v));
}

function noiseBuffer(a, seconds) {
  const len = Math.max(1, Math.floor(a.sampleRate * seconds));
  const buf = a.createBuffer(1, len, a.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  return buf;
}

function noise(a, t, { dur = 0.05, freq = 3000, q = 1, gain = 0.3, type = 'bandpass', sweepTo = null }) {
  const src = a.createBufferSource();
  src.buffer = noiseBuffer(a, dur);
  const f = a.createBiquadFilter();
  f.type = type;
  f.frequency.setValueAtTime(freq, t);
  if (sweepTo) f.frequency.exponentialRampToValueAtTime(sweepTo, t + dur);
  f.Q.value = q;
  const g = a.createGain();
  g.gain.setValueAtTime(gain * volume, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(f).connect(g).connect(a.destination);
  src.start(t);
  src.stop(t + dur + 0.01);
}

function tone(a, t, { freq = 880, dur = 0.15, gain = 0.15, type = 'sine', to = null }) {
  const o = a.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  if (to) o.frequency.exponentialRampToValueAtTime(to, t + dur);
  const g = a.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain * volume, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(a.destination);
  o.start(t);
  o.stop(t + dur + 0.02);
}

const SOUNDS = {
  deal: (a, t) => noise(a, t, { dur: 0.06, freq: 2500, q: 0.8, gain: 0.25, type: 'highpass', sweepTo: 6000 }),
  chip: (a, t) => {
    tone(a, t, { freq: 3200, dur: 0.04, gain: 0.08, type: 'triangle' });
    tone(a, t + 0.035, { freq: 2600, dur: 0.05, gain: 0.07, type: 'triangle' });
  },
  check: (a, t) => {
    noise(a, t, { dur: 0.05, freq: 300, q: 2, gain: 0.5, type: 'lowpass' });
    noise(a, t + 0.11, { dur: 0.05, freq: 300, q: 2, gain: 0.45, type: 'lowpass' });
  },
  fold: (a, t) => noise(a, t, { dur: 0.18, freq: 1800, q: 0.6, gain: 0.18, type: 'bandpass', sweepTo: 500 }),
  allin: (a, t) => {
    for (let k = 0; k < 7; k++) tone(a, t + k * 0.03, { freq: 2400 + (k % 3) * 400, dur: 0.05, gain: 0.07, type: 'triangle' });
  },
  win: (a, t) => {
    [523.25, 659.25, 783.99, 1046.5].forEach((f, k) => tone(a, t + k * 0.08, { freq: f, dur: 0.35, gain: 0.09 }));
  },
  lose: (a, t) => tone(a, t, { freq: 330, to: 220, dur: 0.35, gain: 0.07, type: 'sine' }),
  turn: (a, t) => tone(a, t, { freq: 1318.5, dur: 0.18, gain: 0.08 }),
  tick: (a, t) => tone(a, t, { freq: 1000, dur: 0.03, gain: 0.04, type: 'square' }),
};

export function play(name) {
  if (!enabled || volume <= 0) return;
  const fn = SOUNDS[name];
  if (!fn) return;
  try {
    const a = ac();
    if (!a) return;
    fn(a, a.currentTime + 0.005);
  } catch {
    /* audio is optional */
  }
}
