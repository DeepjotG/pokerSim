// Seedable pseudo-random number generator (PRNG).
//
// Why seedable? A seed makes every "random" experiment reproducible:
// the same seed always produces the same deck order, so you can replay
// a session or compare two strategies on identical cards.

/** mulberry32: a tiny, fast, well-distributed 32-bit PRNG. Returns floats in [0, 1). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomSeed() {
  if (globalThis.crypto && globalThis.crypto.getRandomValues) {
    return globalThis.crypto.getRandomValues(new Uint32Array(1))[0];
  }
  return Math.floor(Math.random() * 4294967296);
}

/** MurmurHash3's 32-bit finalizer: a fast avalanche mix. */
function fmix32(h) {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** FNV-1a hash of a string. */
function hashLabel(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}

const DERIVE_ROUNDS = 4096;

/**
 * Seed of an independent named sub-stream of `seed` (e.g. 'bot:3', a bot's private RNG). Deterministic, so a seeded
 * session still replays exactly, and one-way: every round mixes the parent seed in again, so the rounds cannot be
 * undone one by one. Getting the parent back from a derived seed (or from the numbers an RNG seeded with it
 * produces) takes a search over all 2^32 parent seeds at DERIVE_ROUNDS mixes per try.
 */
export function deriveSeed(seed, label = '') {
  const s = seed >>> 0;
  let h = hashLabel(String(label)) ^ 0x9e3779b9;
  for (let i = 0; i < DERIVE_ROUNDS; i++) h = fmix32(((h ^ s) + i) >>> 0);
  return h;
}

export class RNG {
  constructor(seed = randomSeed()) {
    this.seed = seed >>> 0;
    this.state = this.seed; // mulberry32 state, kept on the object so it can be saved and restored
    this._spare = null;
  }

  /** Uniform float in [0, 1). Same sequence as mulberry32(seed). */
  next() {
    const a = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Snapshot of the generator, for undo / replay. */
  getState() {
    return { state: this.state, spare: this._spare };
  }

  setState(s) {
    this.state = s.state >>> 0;
    this._spare = s.spare ?? null;
  }

  /** Uniform integer in [0, n). */
  int(n) {
    return Math.floor(this.next() * n);
  }

  /** True with probability p. */
  chance(p) {
    return this.next() < p;
  }

  pick(arr) {
    return arr[this.int(arr.length)];
  }

  /** In-place Fisher–Yates shuffle: every permutation is equally likely. */
  shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      const t = arr[i];
      arr[i] = arr[j];
      arr[j] = t;
    }
    return arr;
  }

  /** Standard normal sample N(0,1) via the Box–Muller transform. */
  normal() {
    if (this._spare !== null) {
      const s = this._spare;
      this._spare = null;
      return s;
    }
    let u = 0;
    while (u === 0) u = this.next();
    const v = this.next();
    const r = Math.sqrt(-2 * Math.log(u));
    this._spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  }
}
