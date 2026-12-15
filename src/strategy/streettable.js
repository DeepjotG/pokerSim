// Street tables and range-vs-range equity sweeps with exact card removal.
//
// A STREET TABLE is built once per (hand, street). For every runout of the current board
//   flop:  `runouts` sampled (turn, river) pairs: every turn card once (shuffled order), a random
//          distinct river, then more random turns if runouts > 49 - seeded, so it is reproducible
//   turn:  every possible river card (exact)
//   river: the board itself (exact)
// it stores the live combos (those not using a board/runout card) sorted by evaluate() score.
// "Live" = every combo with weight >= prune * max in at least one of the given ranges, plus
// `include` (the real hands we must evaluate, e.g. the hero's hole cards).
//
// A SWEEP then gives, for every live combo k at once, its equity against a weighted range V:
//   e(k) = sum over runouts of [win + tie/2 mass of V disjoint from k] / sum of [V mass disjoint from k]
// computed in one pass per runout with per-card prefix sums (O(N) per runout, no allocation):
//   win   = B - Bc[a] - Bc[b]                     (B = mass of lower-scored combos, Bc = per card)
//   tie   = G - Gc[a] - Gc[b] + V[k]              (G = mass of the equal-scored group)
//   total = Vt - Vc[a] - Vc[b] + V[k]
// This is exactly the card-removal-correct equity for the runouts in the table: on the turn and
// river it equals full enumeration (verified against core/equity.js to < 1e-9); on the flop it is a
// sampled estimate (per-combo standard error up to ~0.05 with 60 runouts).
//
// MULTIWAY (sweepMulti): per runout, the win shares against each opponent range are multiplied
// (independence approximation: ignores card removal BETWEEN opponents and treats a multiway tie
// as a product of half-shares). The ratio-of-sums weighting uses the product of the opponents'
// disjoint masses, so with one opponent sweepMulti === sweep.
// sweepMulti can also return NUT POTENTIAL np(k): the share of runouts on which k wins >= 95%
// against every opponent, and VOLATILITY: the standard deviation of the per-runout share.
//
// Tables are cached per key (e.g. handId + board) by getStreetTable() so that every seat and the
// coach share one table per street; missing combos are added in place (ensureCombos) instead of
// rebuilding.
// DETERMINISM: the flop runouts are sampled from a seed, `seedKey` + board. The cache key may be
// unique per process (an engine handId embeds a process-wide game counter), so callers pass a
// stable seedKey such as `hand#<handNumber>` (stableHandKey): the same seeded session then samples
// the same runouts in every run, whatever else ran before it in the process.

import { evaluate } from '../core/evaluator.js';
import { RNG } from '../core/rng.js';
import { N_COMBOS, COMBO_A, COMBO_B, COMBOS_WITH_CARD } from './combos.js';

export const DEFAULT_FLOP_RUNOUTS = 60;
/** Combos below this share of a range's max weight are left out of the table (they barely matter). */
export const DEFAULT_PRUNE = 0.005;
const MAX_OPP = 9;

/** FNV-1a 32-bit hash of a string (seeds for reproducible runout sampling). */
export function hashString(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Order-independent key of a board ('2,17,40'). */
export const boardKey = (board) => [...board].sort((a, b) => a - b).join(',');

/**
 * Stable per-hand seed key of an engine view: `hand#<handNumber>` (the same in every run of a seeded
 * session), falling back to view.handId and then 'nohand'. Use it for seeds, never as a cache key.
 */
export function stableHandKey(view) {
  if (view && Number.isFinite(view.handNumber)) return `hand#${view.handNumber}`;
  return view && view.handId != null ? String(view.handId) : 'nohand';
}

const streetOf = (board) => (board.length === 3 ? 'flop' : board.length === 4 ? 'turn' : 'river');

/** Runout card lists for a board: river [[]], turn every remaining card, flop `n` sampled (turn, river) pairs. */
export function runoutsFor(board, rng, n = DEFAULT_FLOP_RUNOUTS) {
  const used = new Uint8Array(52);
  for (const c of board) used[c] = 1;
  const deck = [];
  for (let c = 0; c < 52; c++) if (!used[c]) deck.push(c);
  if (board.length >= 5) return [[]];
  if (board.length === 4) return deck.map((c) => [c]);
  const r = rng || new RNG(hashString('flop:' + boardKey(board)));
  const turns = r.shuffle([...deck]);
  const out = [];
  for (let i = 0; i < n; i++) {
    if (i > 0 && i % turns.length === 0) r.shuffle(turns);
    const t = turns[i % turns.length];
    let rv;
    do rv = deck[r.int(deck.length)];
    while (rv === t);
    out.push([t, rv]);
  }
  return out;
}

// ---------------------------------------------------------------- fast scoring

// scoreCombos(full, ids) gives every combo the score evaluate([a, b, ...full]) and sorts them.
// Without a flush among the board + hole cards, a hand's score depends on ranks only, so it is computed
// once per hole-rank pair (<= 91 evaluate() calls on synthetic cards whose suits are dealt round-robin,
// which can never form a flush); only combos that can complete a flush are evaluated one by one.
// The stable LSD radix sort (scores < 2^24) orders by score, ties keeping the input order.
const RP = new Int32Array(169); // rank-pair scores for the current board, index lo * 13 + hi
const rankCount = new Uint8Array(13);
const suitCount = new Uint8Array(4);
let SC = new Int32Array(1400);
let P1 = new Int32Array(1400);
let P2 = new Int32Array(1400);
const COUNT = new Int32Array(256);

function rankPairScores(full) {
  rankCount.fill(0);
  for (const c of full) rankCount[c >> 2]++;
  const h = new Array(full.length + 2);
  for (let r1 = 0; r1 < 13; r1++) {
    for (let r2 = r1; r2 < 13; r2++) {
      rankCount[r1]++;
      rankCount[r2]++;
      let ok = true;
      let i = 0;
      for (let r = 12; r >= 0 && ok; r--) {
        const cnt = rankCount[r];
        if (cnt > 4) ok = false;
        for (let j = 0; j < cnt && ok; j++, i++) h[i] = r * 4 + (i & 3);
      }
      RP[r1 * 13 + r2] = ok ? evaluate(h) : 0; // impossible rank multisets never occur
      rankCount[r1]--;
      rankCount[r2]--;
    }
  }
}

function radixOrder(n) {
  // returns P1 holding the input positions 0..n-1 ordered by SC (stable)
  for (let t = 0; t < n; t++) P1[t] = t;
  let src = P1;
  let dst = P2;
  for (let shift = 0; shift < 24; shift += 8) {
    COUNT.fill(0);
    for (let t = 0; t < n; t++) COUNT[(SC[src[t]] >> shift) & 255]++;
    let sum = 0;
    for (let d = 0; d < 256; d++) {
      const c = COUNT[d];
      COUNT[d] = sum;
      sum += c;
    }
    for (let t = 0; t < n; t++) {
      const x = src[t];
      dst[COUNT[(SC[x] >> shift) & 255]++] = x;
    }
    const tmp = src;
    src = dst;
    dst = tmp;
  }
  return src; // after 3 passes: P2
}

/** Score the combos `ids` (none may use a card of `full`, 3-5 cards) and sort them by score ascending. */
export function scoreCombos(full, ids) {
  const n = ids.length;
  if (SC.length < n) {
    SC = new Int32Array(n);
    P1 = new Int32Array(n);
    P2 = new Int32Array(n);
  }
  rankPairScores(full);
  suitCount.fill(0);
  for (const c of full) suitCount[c & 3]++;
  let maxSuit = 0;
  for (let s = 0; s < 4; s++) if (suitCount[s] > maxSuit) maxSuit = suitCount[s];
  const h = [0, 0, ...full];
  for (let t = 0; t < n; t++) {
    const k = ids[t];
    const a = COMBO_A[k];
    const b = COMBO_B[k];
    let flush = maxSuit >= 5;
    if (!flush && maxSuit >= 3) {
      const sa = a & 3;
      const sb = b & 3;
      flush = sa === sb ? suitCount[sa] >= 3 : suitCount[sa] >= 4 || suitCount[sb] >= 4;
    }
    if (flush) {
      h[0] = a;
      h[1] = b;
      SC[t] = evaluate(h);
    } else {
      const ra = a >> 2;
      const rb = b >> 2;
      SC[t] = ra <= rb ? RP[ra * 13 + rb] : RP[rb * 13 + ra];
    }
  }
  const order = radixOrder(n);
  const outIds = new Int16Array(n);
  const outSc = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const t = order[i];
    outIds[i] = ids[t];
    outSc[i] = SC[t];
  }
  return { ids: outIds, sc: outSc, n };
}

function buildRunout(board, cards, liveList) {
  const full = [...board, ...cards];
  const used = new Uint8Array(52);
  for (const c of full) used[c] = 1;
  const ids = [];
  for (let i = 0; i < liveList.length; i++) {
    const k = liveList[i];
    if (!used[COMBO_A[k]] && !used[COMBO_B[k]]) ids.push(k);
  }
  const rt = scoreCombos(full, ids);
  rt.cards = cards;
  return rt;
}

/** Combos (not using board cards) that carry weight >= prune * max in any of the ranges, plus `include`. */
export function liveCombos(board, ranges = [], { prune = DEFAULT_PRUNE, include = [] } = {}) {
  const used = new Uint8Array(52);
  for (const c of board) used[c] = 1;
  const mask = new Uint8Array(N_COMBOS);
  for (const r of ranges) {
    if (!r) continue;
    let mx = 0;
    for (let k = 0; k < N_COMBOS; k++) if (r[k] > mx && !used[COMBO_A[k]] && !used[COMBO_B[k]]) mx = r[k];
    if (mx <= 0) continue;
    const thr = mx * prune;
    for (let k = 0; k < N_COMBOS; k++) if (r[k] > 0 && r[k] >= thr) mask[k] = 1;
  }
  for (const k of include) if (k >= 0) mask[k] = 1;
  for (const c of board) for (const k of COMBOS_WITH_CARD[c]) mask[k] = 0;
  return mask;
}

/**
 * Build a street table.
 *   board   3-5 cards
 *   ranges  Float32Array(1326) ranges whose support defines the live combos (any number)
 *   rng     RNG for flop runout sampling (null: seeded from the board, reproducible)
 *   opts    { runouts (flop only, default 60), include: [combo ids], prune, all (every combo live) }
 */
export function buildStreetTable(board, ranges = [], rng = null, { runouts = DEFAULT_FLOP_RUNOUTS, include = [], prune = DEFAULT_PRUNE, all = false } = {}) {
  const b = [...board];
  if (b.length < 3 || b.length > 5) throw new Error('A street table needs a flop, turn or river board');
  const mask = all ? liveCombos(b, [new Float32Array(N_COMBOS).fill(1)]) : liveCombos(b, ranges, { prune, include });
  const liveList = [];
  for (let k = 0; k < N_COMBOS; k++) if (mask[k]) liveList.push(k);
  const cards = runoutsFor(b, rng, runouts);
  const table = {
    board: b,
    street: streetOf(b),
    exact: b.length >= 4,
    nRunouts: cards.length,
    runouts: cards.map((c) => buildRunout(b, c, liveList)),
    live: mask,
    liveList: Int16Array.from(liveList),
    _now: null,
  };
  if (table.street === 'river') table._now = table;
  return table;
}

/** Table with the current board only (for made-hand strength "now", i.e. showdown value). */
export function nowTable(table) {
  if (!table._now) {
    table._now = {
      board: table.board,
      street: 'river',
      exact: true,
      nRunouts: 1,
      runouts: [scoreRunoutNow(table.board, table.liveList)],
      live: table.live,
      liveList: table.liveList,
      _now: null,
      isNow: true,
    };
    table._now._now = table._now;
  }
  return table._now;
}

// Current-board strength: a combo's "score now" is evaluate(hole + board) (5, 6 or 7 cards), which
// ranks made hands correctly.
function scoreRunoutNow(board, liveList) {
  const used = new Uint8Array(52);
  for (const c of board) used[c] = 1;
  const ids = [];
  for (const k of liveList) if (!used[COMBO_A[k]] && !used[COMBO_B[k]]) ids.push(k);
  const rt = scoreCombos(board, ids);
  rt.cards = [];
  return rt;
}

/** Add combos to a table in place (evaluated on every runout and merged into the sorted lists). */
export function ensureCombos(table, combos) {
  const add = [];
  const bm = new Uint8Array(52);
  for (const c of table.board) bm[c] = 1;
  for (const k of combos) {
    if (k < 0 || table.live[k] || bm[COMBO_A[k]] || bm[COMBO_B[k]] || add.includes(k)) continue;
    add.push(k);
  }
  if (!add.length) return table;
  for (const k of add) table.live[k] = 1;
  const liveList = [];
  for (let k = 0; k < N_COMBOS; k++) if (table.live[k]) liveList.push(k);
  table.liveList = Int16Array.from(liveList);
  table.runouts = table.runouts.map((rt) => mergeRunout(table.board, rt, add));
  if (table._now && table._now !== table) {
    const nt = table._now;
    nt.liveList = table.liveList;
    nt.runouts = [mergeRunout(table.board, nt.runouts[0], add, true)];
  }
  return table;
}

function mergeRunout(board, rt, add, nowOnly = false) {
  const full = nowOnly ? [...board] : [...board, ...rt.cards];
  const used = new Uint8Array(52);
  for (const c of full) used[c] = 1;
  const extra = add.filter((k) => !used[COMBO_A[k]] && !used[COMBO_B[k]]);
  if (!extra.length) return rt;
  extra.sort((x, y) => x - y);
  const scored = scoreCombos(full, extra);
  const es = Array.from(scored.ids, (k, i) => ({ k, s: scored.sc[i] }));
  const n = rt.n + es.length;
  const ids = new Int16Array(n);
  const sc = new Int32Array(n);
  let i = 0;
  let j = 0;
  for (let o = 0; o < n; o++) {
    if (j >= es.length || (i < rt.n && rt.sc[i] <= es[j].s)) {
      ids[o] = rt.ids[i];
      sc[o] = rt.sc[i++];
    } else {
      ids[o] = es[j].k;
      sc[o] = es[j++].s;
    }
  }
  return { ids, sc, n, cards: rt.cards };
}

// ---------------------------------------------------------------- sweeps

// Scratch buffers (reused: sweeps allocate nothing per runout).
const Vc = new Float64Array(52);
const Bc = new Float64Array(52);
const Gc = new Float64Array(52);
const NUM = Array.from({ length: MAX_OPP }, () => new Float64Array(N_COMBOS));
const DEN = Array.from({ length: MAX_OPP }, () => new Float64Array(N_COMBOS));

/**
 * One runout: for each position t of rt (combo rt.ids[t]) write the win+tie/2 mass (num) and the
 * total compatible mass (den) of range V. Weights <= 0 count as 0.
 */
function runoutPass(rt, V, num, den) {
  const ids = rt.ids;
  const sc = rt.sc;
  const n = rt.n;
  Vc.fill(0);
  Bc.fill(0);
  let Vt = 0;
  for (let t = 0; t < n; t++) {
    const k = ids[t];
    const w = V[k];
    if (w > 0) {
      Vt += w;
      Vc[COMBO_A[k]] += w;
      Vc[COMBO_B[k]] += w;
    }
  }
  let B = 0;
  let t = 0;
  while (t < n) {
    const s = sc[t];
    let u = t;
    let G = 0;
    while (u < n && sc[u] === s) {
      const k = ids[u];
      const w = V[k];
      if (w > 0) {
        G += w;
        Gc[COMBO_A[k]] += w;
        Gc[COMBO_B[k]] += w;
      }
      u++;
    }
    for (let x = t; x < u; x++) {
      const k = ids[x];
      const a = COMBO_A[k];
      const b = COMBO_B[k];
      const vk = V[k] > 0 ? V[k] : 0;
      num[x] = B - Bc[a] - Bc[b] + 0.5 * (G - Gc[a] - Gc[b] + vk);
      den[x] = Vt - Vc[a] - Vc[b] + vk;
    }
    for (let x = t; x < u; x++) {
      const k = ids[x];
      const w = V[k];
      if (w > 0) {
        B += w;
        Bc[COMBO_A[k]] += w;
        Bc[COMBO_B[k]] += w;
      }
      Gc[COMBO_A[k]] = 0;
      Gc[COMBO_B[k]] = 0;
    }
    t = u;
  }
}

/**
 * Equity of every live combo against range V (heads-up). Returns Float64Array(1326); combos not
 * live in the table get `fill` (default 0). If V has no mass compatible with a combo, its equity is 0.5.
 */
export function sweep(table, V, out = new Float64Array(N_COMBOS), fill = 0) {
  const num = new Float64Array(N_COMBOS);
  const den = new Float64Array(N_COMBOS);
  const nb = NUM[0];
  const db = DEN[0];
  for (const rt of table.runouts) {
    runoutPass(rt, V, nb, db);
    const ids = rt.ids;
    for (let t = 0; t < rt.n; t++) {
      const k = ids[t];
      num[k] += nb[t];
      den[k] += db[t];
    }
  }
  out.fill(fill);
  const live = table.liveList;
  for (let i = 0; i < live.length; i++) {
    const k = live[i];
    const d = den[k];
    out[k] = d > 1e-12 ? Math.min(1, Math.max(0, num[k] / d)) : 0.5;
  }
  return out;
}

/**
 * Equity of every live combo against several opponent ranges at once (independence product per
 * runout). Options: np (nut potential: share of runouts winning >= `nutShare` vs everyone),
 * vol (std-dev of the per-runout share). Returns { eq, np?, vol? } (Float64Array(1326) each).
 */
export function sweepMulti(table, Vs, { np = false, vol = false, nutShare = 0.95 } = {}) {
  const list = Vs.filter(Boolean).slice(0, MAX_OPP);
  const m = list.length;
  const eq = new Float64Array(N_COMBOS);
  if (m === 0) {
    eq.fill(1);
    return { eq, np: np ? new Float64Array(N_COMBOS).fill(1) : null, vol: vol ? new Float64Array(N_COMBOS) : null };
  }
  const num = new Float64Array(N_COMBOS);
  const den = new Float64Array(N_COMBOS);
  const cnt = np || vol ? new Float64Array(N_COMBOS) : null;
  const nut = np ? new Float64Array(N_COMBOS) : null;
  const s1 = vol ? new Float64Array(N_COMBOS) : null;
  const s2 = vol ? new Float64Array(N_COMBOS) : null;
  for (const rt of table.runouts) {
    for (let j = 0; j < m; j++) runoutPass(rt, list[j], NUM[j], DEN[j]);
    const ids = rt.ids;
    for (let t = 0; t < rt.n; t++) {
      const k = ids[t];
      let N = 1;
      let D = 1;
      let share = 1;
      for (let j = 0; j < m; j++) {
        const dj = DEN[j][t];
        N *= NUM[j][t];
        D *= dj;
        share *= dj > 1e-12 ? NUM[j][t] / dj : 1;
      }
      num[k] += N;
      den[k] += D;
      if (cnt) {
        cnt[k] += 1;
        if (nut && share >= nutShare) nut[k] += 1;
        if (s1) {
          s1[k] += share;
          s2[k] += share * share;
        }
      }
    }
  }
  const live = table.liveList;
  for (let i = 0; i < live.length; i++) {
    const k = live[i];
    eq[k] = den[k] > 1e-12 ? Math.min(1, Math.max(0, num[k] / den[k])) : 0.5;
    if (nut) nut[k] = cnt[k] ? nut[k] / cnt[k] : 0;
    if (s1) {
      const mu = cnt[k] ? s1[k] / cnt[k] : 0;
      s1[k] = cnt[k] ? Math.sqrt(Math.max(0, s2[k] / cnt[k] - mu * mu)) : 0;
    }
  }
  return { eq, np: nut, vol: s1 };
}

/** Weighted average of `values` over range H's live combos (e.g. range equity). */
export function rangeAverage(table, H, values) {
  let s = 0;
  let w = 0;
  const live = table.liveList;
  for (let i = 0; i < live.length; i++) {
    const k = live[i];
    const h = H[k];
    if (h > 0) {
      s += h * values[k];
      w += h;
    }
  }
  return w > 0 ? s / w : 0;
}

/** Share of H's live weight with values[k] >= thr. */
export function shareAbove(table, H, values, thr) {
  let s = 0;
  let w = 0;
  const live = table.liveList;
  for (let i = 0; i < live.length; i++) {
    const k = live[i];
    const h = H[k];
    if (h > 0) {
      w += h;
      if (values[k] >= thr) s += h;
    }
  }
  return w > 0 ? s / w : 0;
}

/** Total live weight of H in the table. */
export function liveMass(table, H) {
  let s = 0;
  const live = table.liveList;
  for (let i = 0; i < live.length; i++) if (H[live[i]] > 0) s += H[live[i]];
  return s;
}

/**
 * Per-card masses of a range over the table's live combos: { total, card: Float64Array(52) }.
 * massDisjoint(cm, V, k) = V mass not sharing a card with combo k (exact card removal).
 */
export function cardMasses(table, V) {
  const card = new Float64Array(52);
  let total = 0;
  const live = table.liveList;
  for (let i = 0; i < live.length; i++) {
    const k = live[i];
    const w = V[k];
    if (w > 0) {
      total += w;
      card[COMBO_A[k]] += w;
      card[COMBO_B[k]] += w;
    }
  }
  return { total, card };
}

export function massDisjoint(cm, V, k) {
  const vk = V[k] > 0 ? V[k] : 0;
  return Math.max(0, cm.total - cm.card[COMBO_A[k]] - cm.card[COMBO_B[k]] + vk);
}

// ---------------------------------------------------------------- shared cache

const CACHE = new Map(); // key -> table (most recent last)
const CACHE_SIZE = 6;

/**
 * Cached street table for `key` (e.g. `${handId}|${boardKey(board)}`): built on first use, then
 * reused; combos needed by later callers (support of their ranges, include) are added in place.
 * Runouts are seeded from `seedKey` (default: the key) and the board, so every caller sees the same
 * table; pass a stable seedKey (stableHandKey(view)) to make seeded sessions replay identically.
 */
export function getStreetTable({ key, seedKey = key, board, ranges = [], include = [], runouts = DEFAULT_FLOP_RUNOUTS, prune = DEFAULT_PRUNE }) {
  const k = `${key}|${boardKey(board)}`;
  let table = CACHE.get(k);
  if (table) {
    CACHE.delete(k);
    CACHE.set(k, table);
    const need = liveCombos(board, ranges, { prune, include });
    const missing = [];
    for (let c = 0; c < N_COMBOS; c++) if (need[c] && !table.live[c]) missing.push(c);
    if (missing.length) ensureCombos(table, missing);
    return table;
  }
  table = buildStreetTable(board, ranges, new RNG(hashString(`table:${seedKey}|${boardKey(board)}`)), { runouts, include, prune });
  CACHE.set(k, table);
  while (CACHE.size > CACHE_SIZE) CACHE.delete(CACHE.keys().next().value);
  return table;
}

/** Drop every cached table (tests). */
export function clearTableCache() {
  CACHE.clear();
}
