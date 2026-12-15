// Heads-up jam-or-fold Nash equilibrium (chip EV).
//
// The small blind either folds or moves all-in; the big blind then calls or folds.
// Both players act per hand class (169 classes); card removal is exact through the
// combo-pair counts of src/core/hu-matrix.js and the equities are the precomputed
// class-vs-class all-in equities.
//
// Solved with regret matching+ (CFR+) using alternating updates and linear averaging,
// which converges to the equilibrium of this two-player zero-sum game. `exploitability`
// is how much (in big blinds per hand, summed over both seats) a perfect counter-strategy
// could gain against the returned strategies; it reaches ~0 at the equilibrium.

import { N_CLASSES, pairCounts } from '../core/hu-matrix.js';
import { ALL_CLASSES, comboCount } from '../core/ranges.js';

const N = N_CLASSES;
const TOTAL_DEALS = 1326 * 1225;

/**
 * @param {Float64Array} eq 169x169 equity matrix (row = SB class)
 * @param {number} stack effective stack in big blinds, counted before posting blinds and antes
 * @param {{sb?: number, ante?: number, iterations?: number, target?: number}} opts
 *   ante is per player, in big blinds; target is the exploitability (bb/hand) at which to stop early
 */
export function solvePushFold(eq, stack, { sb = 0.5, ante = 0, iterations = 3000, target = 1e-4 } = {}) {
  const S = stack;
  const w = pairCounts();
  const foldSB = -sb - ante; // SB folds: loses blind + ante
  const winBlinds = 1 + ante; // SB jams, BB folds: SB wins BB's blind + ante
  // SB:  value(push | i) = base[i] + sum_j call[j] * D[i,j]
  // BB:  value(call) - value(fold) for class j = sum_i push[i] * E[i,j]
  const D = new Float64Array(N * N);
  const E = new Float64Array(N * N);
  const base = new Float64Array(N);
  const rowW = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    let b = 0;
    let rw = 0;
    for (let j = 0; j < N; j++) {
      const k = i * N + j;
      const wk = w[k];
      if (!wk) continue;
      const showdownSB = eq[k] * 2 * S - S;
      D[k] = wk * (showdownSB - winBlinds);
      E[k] = wk * (-showdownSB - (-1 - ante)); // BB's showdown net minus BB's fold net
      b += wk * winBlinds;
      rw += wk;
    }
    base[i] = b;
    rowW[i] = rw;
  }

  const push = new Float64Array(N).fill(0.5);
  const call = new Float64Array(N).fill(0.5);
  const rP = new Float64Array(N); // regret for "push" minus implied; we keep two regrets per infoset
  const rF = new Float64Array(N);
  const rC = new Float64Array(N);
  const rX = new Float64Array(N);
  const avgP = new Float64Array(N);
  const avgC = new Float64Array(N);
  const avgCW = new Float64Array(N);
  let avgPW = 0;
  let it = 0;
  let expl = Infinity;

  for (it = 1; it <= iterations; it++) {
    // --- SB regret update against the current BB strategy
    for (let i = 0; i < N; i++) {
      let v = base[i];
      const row = i * N;
      for (let j = 0; j < N; j++) v += call[j] * D[row + j];
      const vPush = v; // weighted by rowW[i]
      const vFold = foldSB * rowW[i];
      const vCur = push[i] * vPush + (1 - push[i]) * vFold;
      rP[i] = Math.max(0, rP[i] + vPush - vCur);
      rF[i] = Math.max(0, rF[i] + vFold - vCur);
      const s = rP[i] + rF[i];
      push[i] = s > 0 ? rP[i] / s : 0.5;
    }
    for (let i = 0; i < N; i++) avgP[i] += it * push[i];
    avgPW += it;

    // --- BB regret update against the new SB strategy
    for (let j = 0; j < N; j++) {
      let gain = 0; // value(call) - value(fold), weighted by reach
      let reach = 0;
      for (let i = 0; i < N; i++) {
        const k = i * N + j;
        gain += push[i] * E[k];
        reach += push[i] * w[k];
      }
      const vCur = call[j] * gain; // relative to folding
      rC[j] = Math.max(0, rC[j] + gain - vCur);
      rX[j] = Math.max(0, rX[j] + 0 - vCur);
      const s = rC[j] + rX[j];
      call[j] = s > 0 ? rC[j] / s : 0.5;
      avgC[j] += it * reach * call[j];
      avgCW[j] += it * reach;
    }

    if (it % 100 === 0 || it === iterations) {
      const P = avgP.map((x) => x / avgPW);
      const C = avgC.map((x, j) => (avgCW[j] > 0 ? x / avgCW[j] : 0));
      expl = exploitability(P, C, D, E, base, rowW, foldSB, w);
      if (expl < target) break;
    }
  }
  const P = avgP.map((x) => x / avgPW);
  const C = avgC.map((x, j) => (avgCW[j] > 0 ? x / avgCW[j] : 0));
  return summarize(P, C, { stack, sb, ante, iterations: Math.min(it, iterations), exploitability: expl, D, E, base, rowW, foldSB, w });
}

/** Sum of both best-response gains (bb/hand). 0 at a Nash equilibrium. */
function exploitability(P, C, D, E, base, rowW, foldSB, w) {
  // SB value of the profile and of the best response against C
  let vProfile = 0;
  let vBR_SB = 0;
  for (let i = 0; i < N; i++) {
    let v = base[i];
    const row = i * N;
    for (let j = 0; j < N; j++) v += C[j] * D[row + j];
    const vFold = foldSB * rowW[i];
    vProfile += P[i] * v + (1 - P[i]) * vFold;
    vBR_SB += Math.max(v, vFold);
  }
  // BB best response against P: BB value = -(SB value). For each j BB picks max(call, fold).
  // SB value against BB best response = vProfile - sum_j [max(0, gain_j) - C_j * gain_j]
  let bbImprove = 0;
  for (let j = 0; j < N; j++) {
    let gain = 0;
    for (let i = 0; i < N; i++) gain += P[i] * E[i * N + j];
    bbImprove += Math.max(0, gain) - C[j] * gain;
  }
  return (vBR_SB - vProfile + bbImprove) / TOTAL_DEALS;
}

function summarize(P, C, o) {
  let pushCombos = 0;
  let callCombos = 0;
  const pushRange = {};
  const callRange = {};
  for (let i = 0; i < N; i++) {
    const label = ALL_CLASSES[i];
    pushCombos += comboCount(label) * P[i];
    callCombos += comboCount(label) * C[i];
    pushRange[label] = P[i];
    callRange[label] = C[i];
  }
  // SB's equilibrium EV (bb/hand) and EV of each class
  let ev = 0;
  const pushEV = {};
  for (let i = 0; i < N; i++) {
    let v = o.base[i];
    for (let j = 0; j < N; j++) v += C[j] * o.D[i * N + j];
    pushEV[ALL_CLASSES[i]] = v / o.rowW[i];
    ev += P[i] * v + (1 - P[i]) * o.foldSB * o.rowW[i];
  }
  // Gains over folding, per class (bb): what the drill grades. pushGain = EV(jam) - EV(fold) for the SB;
  // callGain = EV(call) - EV(fold) for the BB facing the equilibrium jam range (card removal included).
  const pushGain = {};
  const callGain = {};
  for (let i = 0; i < N; i++) pushGain[ALL_CLASSES[i]] = pushEV[ALL_CLASSES[i]] - o.foldSB;
  for (let j = 0; j < N; j++) {
    let gain = 0;
    let reach = 0;
    for (let i = 0; i < N; i++) {
      gain += P[i] * o.E[i * N + j];
      reach += P[i] * o.w[i * N + j];
    }
    callGain[ALL_CLASSES[j]] = reach > 0 ? gain / reach : 0;
  }
  return {
    stack: o.stack,
    sb: o.sb,
    ante: o.ante,
    pushGain,
    callGain,
    push: pushRange, // class -> probability of jamming (SB)
    call: callRange, // class -> probability of calling a jam (BB)
    pushPct: pushCombos / 1326,
    callPct: callCombos / 1326,
    pushEV, // class -> SB's EV of jamming (bb), vs fold = -(sb + ante)
    evSB: ev / TOTAL_DEALS,
    iterations: o.iterations,
    exploitability: o.exploitability,
  };
}

const cache = new Map();

/** Cached solve, stack rounded to 0.5 bb. */
export function pushFoldChart(eq, stack, opts = {}) {
  const s = Math.max(1, Math.round(stack * 2) / 2);
  const key = `${s}|${opts.sb ?? 0.5}|${opts.ante ?? 0}`;
  if (!cache.has(key)) cache.set(key, solvePushFold(eq, s, opts));
  return cache.get(key);
}
