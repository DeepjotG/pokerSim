// Hole-card combos: the 1326-entry representation every range uses.
//
// A RANGE is a Float32Array(1326): one weight per two-card combo, indexed by comboIndex(a, b).
// Weights are relative likelihoods (usually 0..1: "how often would this player hold this exact
// combo and play it this way"). Ranges are stored WITHOUT card removal; callers remove the cards
// they know (their own hole cards, the board) at query time with the `dead` arguments below.
//
// Index for cards a < b (cards are 0..51, see core/cards.js):
//   idx = a*51 - a*(a-1)/2 + (b - a - 1)      idx(0,1) = 0, idx(0,51) = 50, idx(1,2) = 51, idx(50,51) = 1325
// Lookup tables: COMBO_A / COMBO_B (the two cards), CLASS_OF (0..168 in core/ranges ALL_CLASSES order),
// CLASS_COMBOS (combo ids per class), COMBOS_WITH_CARD (the 51 combos containing each card).
//
// Also home of softTop(), the "soft top fraction" membership used by the postflop policy and the
// range model: select the best `budget` weight of a pool by some score, with a logistic edge so
// that strategies mix smoothly near thresholds and tied scores always get identical memberships.
//
// Pure, DOM-free, dependency-free apart from core modules (runs in Node and in Web Workers).

import { ALL_CLASSES, parseRange, comboCount } from '../core/ranges.js';
import { handClass, cardToString } from '../core/cards.js';

export const N_COMBOS = 1326;
export const N_CLASSES = 169;

/** First (lower) card of each combo. */
export const COMBO_A = new Uint8Array(N_COMBOS);
/** Second (higher) card of each combo. */
export const COMBO_B = new Uint8Array(N_COMBOS);
/** Class index (0..168, ALL_CLASSES order) of each combo. */
export const CLASS_OF = new Uint8Array(N_COMBOS);
/** IDX[a * 52 + b] = combo index of the unordered pair {a, b} (-1 when a === b). */
export const IDX = new Int16Array(52 * 52).fill(-1);
/** Class label -> class index. */
export const CLASS_INDEX = Object.create(null);
/** Combo ids of each class (6 for pairs, 4 suited, 12 offsuit). */
export const CLASS_COMBOS = [];
/** The 51 combo ids that contain each card. */
export const COMBOS_WITH_CARD = [];

ALL_CLASSES.forEach((label, i) => (CLASS_INDEX[label] = i));
{
  const perClass = Array.from({ length: N_CLASSES }, () => []);
  const perCard = Array.from({ length: 52 }, () => []);
  let k = 0;
  for (let a = 0; a < 52; a++) {
    for (let b = a + 1; b < 52; b++) {
      COMBO_A[k] = a;
      COMBO_B[k] = b;
      IDX[a * 52 + b] = k;
      IDX[b * 52 + a] = k;
      const c = CLASS_INDEX[handClass(a, b)];
      CLASS_OF[k] = c;
      perClass[c].push(k);
      perCard[a].push(k);
      perCard[b].push(k);
      k++;
    }
  }
  for (const list of perClass) CLASS_COMBOS.push(Int16Array.from(list));
  for (const list of perCard) COMBOS_WITH_CARD.push(Int16Array.from(list));
}

/** Combo index of two distinct cards (any order); -1 if a === b. */
export function comboIndex(a, b) {
  if (a === b) return -1;
  if (a > b) [a, b] = [b, a];
  return a * 51 - (a * (a - 1)) / 2 + (b - a - 1);
}

export const comboCards = (k) => [COMBO_A[k], COMBO_B[k]];
export const comboClass = (k) => ALL_CLASSES[CLASS_OF[k]];
/** 'AhKd' style text, higher card first. */
export const comboText = (k) => cardToString(COMBO_B[k]) + cardToString(COMBO_A[k]);

/** A new empty (or constant) range. */
export function newRange(fill = 0) {
  const r = new Float32Array(N_COMBOS);
  if (fill) r.fill(fill);
  return r;
}

/** Range from per-class weights {label: w}; classes not listed get 0. */
export function fromClassWeights(weights) {
  const r = new Float32Array(N_COMBOS);
  for (const label of Object.keys(weights)) {
    const c = CLASS_INDEX[label];
    const w = Number(weights[label]);
    if (c === undefined || !(w > 0)) continue;
    for (const k of CLASS_COMBOS[c]) r[k] = w;
  }
  return r;
}

/** Range with weight `w` on every class of an iterable of labels (Set or array). */
export function fromClasses(classes, w = 1) {
  const r = new Float32Array(N_COMBOS);
  for (const label of classes) {
    const c = CLASS_INDEX[label];
    if (c === undefined) continue;
    for (const k of CLASS_COMBOS[c]) r[k] = w;
  }
  return r;
}

/** Range from standard notation ('22+, A2s+, KTo+'), weight `w`. */
export function fromRange(text, w = 1) {
  return fromClasses(parseRange(text), w);
}

/** Uint8Array(52) with 1 for every dead card. */
export function deadMask(dead = []) {
  const m = new Uint8Array(52);
  if (dead) for (const c of dead) if (c >= 0 && c < 52) m[c] = 1;
  return m;
}

/** True if combo k uses a card flagged in `mask` (from deadMask). */
export const isBlocked = (k, mask) => mask[COMBO_A[k]] === 1 || mask[COMBO_B[k]] === 1;

/** Copy of `range` with every combo that uses a dead card set to 0. */
export function removeDead(range, dead = []) {
  const out = Float32Array.from(range);
  for (const c of dead) for (const k of COMBOS_WITH_CARD[c]) out[k] = 0;
  return out;
}

/** [[c1, c2, w]] for core/equity.js calcEquity (combos with dead cards or w <= minWeight dropped). */
export function toCombos(range, dead = [], minWeight = 0) {
  const m = deadMask(dead);
  const out = [];
  for (let k = 0; k < N_COMBOS; k++) {
    const w = range[k];
    if (w > minWeight && !m[COMBO_A[k]] && !m[COMBO_B[k]]) out.push([COMBO_A[k], COMBO_B[k], w]);
  }
  return out;
}

/** Total weight of the combos not using dead cards. */
export function mass(range, dead = []) {
  const m = deadMask(dead);
  let s = 0;
  for (let k = 0; k < N_COMBOS; k++) if (range[k] > 0 && !m[COMBO_A[k]] && !m[COMBO_B[k]]) s += range[k];
  return s;
}

/**
 * Average weight per hand class over the combos still possible (13x13 heat map data):
 * {label: 0..1}. A class with every combo blocked gets 0.
 */
export function grid169(range, dead = []) {
  const m = deadMask(dead);
  const out = {};
  for (let c = 0; c < N_CLASSES; c++) {
    let s = 0;
    let n = 0;
    for (const k of CLASS_COMBOS[c]) {
      if (m[COMBO_A[k]] || m[COMBO_B[k]]) continue;
      s += range[k] > 0 ? range[k] : 0;
      n++;
    }
    out[ALL_CLASSES[c]] = n ? Math.min(1, s / n) : 0;
  }
  return out;
}

/**
 * Width of a range: weighted share of all possible combos (0..1), e.g. 0.308 for a CO open with
 * weights 1 (core) / 0.5 (mix). Combos using dead cards are excluded from both numerator and denominator.
 */
export function rangePct(range, dead = []) {
  const m = deadMask(dead);
  let s = 0;
  let n = 0;
  for (let k = 0; k < N_COMBOS; k++) {
    if (m[COMBO_A[k]] || m[COMBO_B[k]]) continue;
    n++;
    const w = range[k];
    if (w > 0) s += Math.min(1, w);
  }
  return n ? s / n : 0;
}

/** Effective sample size (sum w)^2 / sum w^2, in combos: how many combos the weight is spread over. */
export function ess(range, dead = []) {
  const m = deadMask(dead);
  let s = 0;
  let s2 = 0;
  for (let k = 0; k < N_COMBOS; k++) {
    const w = range[k];
    if (w > 0 && !m[COMBO_A[k]] && !m[COMBO_B[k]]) {
      s += w;
      s2 += w * w;
    }
  }
  return s2 > 0 ? (s * s) / s2 : 0;
}

/** Class labels sorted by average weight (desc), at most n, ignoring classes below minAvg. */
export function topClasses(range, n = 12, dead = [], minAvg = 0.05) {
  const g = grid169(range, dead);
  return ALL_CLASSES.filter((l) => g[l] >= minAvg)
    .sort((x, y) => g[y] - g[x] || comboCount(y) - comboCount(x))
    .slice(0, n);
}

// ---------------------------------------------------------------- soft memberships

/** log(1 + e^x) without overflow. */
export function softplus(x) {
  if (x > 30) return x;
  if (x < -30) return Math.exp(x);
  return Math.log1p(Math.exp(x));
}

/** Logistic function. */
export const sigmoid = (x) => (x >= 0 ? 1 / (1 + Math.exp(-x)) : Math.exp(x) / (1 + Math.exp(x)));

/** Soft threshold membership: ~1 well above theta, 0.5 at theta, ~0 well below (edge = logistic scale). */
export const above = (x, theta, edge) => (edge > 0 ? sigmoid((x - theta) / edge) : x >= theta ? 1 : 0);

/**
 * Order the combos `ids` (those with weight > 0) by score, best first. Returns an Int16Array.
 * Reuse the result for several softTopSorted() calls with the same score.
 */
export function sortByScore(ids, score, weight) {
  const list = [];
  for (let i = 0; i < ids.length; i++) {
    const k = ids[i];
    if (weight[k] > 0) list.push(k);
  }
  list.sort((x, y) => score[y] - score[x] || x - y);
  return Int16Array.from(list);
}

/**
 * Soft "top `budget` of the pool" membership, written into out[k] (0..1) for every k in `order`.
 *
 *   order   combos sorted best-first (from sortByScore)
 *   score   the sort score (used only to detect ties: scores within 1e-9 relative get the same membership)
 *   weight  pool weight of each combo (e.g. the range times "not already used for value")
 *   budget  how much pool weight to select
 *   edge    logistic edge width in weight units (e.g. 0.02 * total weight); 0 = hard cut
 *
 * Membership of a tie group occupying cumulative weight [c0, c1] is the average of
 * sigmoid((budget - c) / edge) over the group, i.e. edge*(sp((B-c0)/edge) - sp((B-c1)/edge))/(c1-c0).
 * The edge is narrowed near the ends of the pool so that sum(weight * out) stays ~= budget.
 * Returns the total selected weight.
 */
export function softTopSorted(order, score, weight, budget, edge, out) {
  let total = 0;
  for (let i = 0; i < order.length; i++) total += weight[order[i]];
  if (!(budget > 0) || total <= 0) {
    for (let i = 0; i < order.length; i++) out[order[i]] = 0;
    return 0;
  }
  if (budget >= total) {
    for (let i = 0; i < order.length; i++) out[order[i]] = 1;
    return total;
  }
  const d = Math.min(edge, 0.5 * budget, 0.5 * (total - budget));
  let c = 0;
  let selected = 0;
  let i = 0;
  while (i < order.length) {
    const s = score[order[i]];
    const tol = 1e-9 * (Math.abs(s) + 1);
    let j = i;
    let gw = 0;
    while (j < order.length && s - score[order[j]] <= tol) gw += weight[order[j++]];
    const c0 = c;
    const c1 = c + gw;
    let m;
    if (gw <= 0) m = c0 < budget ? 1 : 0;
    else if (d > 1e-12) m = (d * (softplus((budget - c0) / d) - softplus((budget - c1) / d))) / gw;
    else m = Math.max(0, Math.min(1, (budget - c0) / gw));
    m = Math.max(0, Math.min(1, m));
    for (let x = i; x < j; x++) out[order[x]] = m;
    selected += m * gw;
    c = c1;
    i = j;
  }
  return selected;
}

/** One-shot softTop: sorts `ids` by score and applies softTopSorted. */
export function softTop(ids, score, weight, budget, edge, out) {
  return softTopSorted(sortByScore(ids, score, weight), score, weight, budget, edge, out);
}
