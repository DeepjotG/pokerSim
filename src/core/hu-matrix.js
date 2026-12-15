// Heads-up preflop matrices over the 169 hand classes (ALL_CLASSES order).
//
//  * equity(i, j)  all-in equity of class i vs class j, card removal included
//                  (precomputed by scripts/gen-hu-equity.js, decoded lazily)
//  * pairs(i, j)   number of concrete combo pairs (i, j) that share no card;
//                  the joint probability of the deal (i, j) is pairs(i, j) / (1326 * 1225)

import { ALL_CLASSES, combosForClass } from './ranges.js';

export const N_CLASSES = 169;
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Index of (i, j), i < j, in the row-major upper triangle. */
export function pairIndex(i, j) {
  return i * N_CLASSES - (i * (i + 1)) / 2 + (j - i - 1);
}

/** Encode equities (0..1) as 12-bit values, 2 base64url characters each. */
export function encodeTriangle(values) {
  let s = '';
  for (const v of values) {
    const q = Math.max(0, Math.min(4095, Math.round(v * 4095)));
    s += B64[q >> 6] + B64[q & 63];
  }
  return s;
}

export function decodeTriangle(str) {
  const out = new Float64Array(str.length / 2);
  for (let k = 0; k < out.length; k++) out[k] = (B64.indexOf(str[2 * k]) * 64 + B64.indexOf(str[2 * k + 1])) / 4095;
  return out;
}

let EQ = null; // Float64Array(169*169)
let PAIRS = null; // Uint8Array(169*169)

/** Full 169x169 equity matrix (row i = hero class, column j = villain class). */
export async function loadEquityMatrix() {
  if (EQ) return EQ;
  const { HU_EQUITY_B64 } = await import('../data/hu-equity.js');
  return buildEquityMatrix(HU_EQUITY_B64);
}

export function buildEquityMatrix(b64) {
  const tri = decodeTriangle(b64);
  const m = new Float64Array(N_CLASSES * N_CLASSES);
  for (let i = 0; i < N_CLASSES; i++) {
    m[i * N_CLASSES + i] = 0.5; // a class against itself is symmetric
    for (let j = i + 1; j < N_CLASSES; j++) {
      const e = tri[pairIndex(i, j)];
      m[i * N_CLASSES + j] = e;
      m[j * N_CLASSES + i] = 1 - e;
    }
  }
  EQ = m;
  return m;
}

/** Combo-pair counts with card removal: pairs[i*169+j] = # non-overlapping (combo of i, combo of j). */
export function pairCounts() {
  if (PAIRS) return PAIRS;
  const combos = ALL_CLASSES.map(combosForClass);
  const m = new Uint8Array(N_CLASSES * N_CLASSES);
  for (let i = 0; i < N_CLASSES; i++) {
    for (let j = 0; j < N_CLASSES; j++) {
      let n = 0;
      for (const a of combos[i]) {
        for (const b of combos[j]) {
          if (a[0] !== b[0] && a[0] !== b[1] && a[1] !== b[0] && a[1] !== b[1]) n++;
        }
      }
      m[i * N_CLASSES + j] = n;
    }
  }
  PAIRS = m;
  return m;
}
