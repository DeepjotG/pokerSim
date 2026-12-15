// Jam-or-fold subgames over the 169 hand classes (chip EV).
//
// Builds on the heads-up equity matrix (src/core/hu-matrix.js: class-vs-class all-in
// equity with exact class-level card removal, plus combo-pair counts) and the exact
// heads-up solver (src/strategy/pushfold.js). Three tools:
//
//   solveJamGame / solveJamFold   one jammer vs one or more callers, any pot and stack
//       sizes, optional range priors for every player. Solved with CFR+ (regret
//       matching+, alternating updates, linear averaging).
//       Uses: SB vs BB first in (reproduces pushfold.js), re-jam over an open (caller =
//       the opener, prior = its opening range), 4-bet jam vs a 3-bet, iso-jam vs limpers.
//   solveFirstIn(eq, {...})        first-in jam/fold for any seat at a 2-9 handed table.
//   callVsJam({...})               best response facing an all-in (no solve needed).
//
// ACCOUNTING. Everything is measured from the decision point, in any unit (bb usually):
//   pot       chips already in the middle (blinds, antes, limps, opens ...)
//   jamCost   chips the jammer adds by going all-in
//   caller k: cost (chips it adds to call) and risk (the jammer's chips it matches; equal
//             to jamCost unless the caller is the shorter stack)
//   Jammer folds: 0. Jam, everyone folds: +pot. Jam, caller k calls (the first caller makes
//   it heads-up): E * (pot + risk + cost) - risk. Caller: fold 0, call (1 - E)(...) - cost.
// With 2 players this is strategically identical to the start-of-hand accounting of
// pushfold.js (the two differ by constants), so solveJamFold reproduces solvePushFold.
//
// APPROXIMATIONS (why multiway results are tagged JAMFOLD_APPROX, not Nash):
//   * Multiway: independent callers. Each caller best-responds to the jam range alone
//     (it ignores that earlier players folded); the first caller creates a heads-up all-in
//     and everyone after it folds (no overcalls, no isolation). Error vs true multiway
//     Nash is unmeasured but small because jam ranges this tight are rarely overcalled.
//   * Unequal stacks: each caller's matched amount uses min(jammer, caller).
//   * Equities are class averages from the 200k-trial matrix (SE ~0.1pp).
//   * callVsJam with several opponents already all-in multiplies the heads-up equities
//     (independence); it underestimates dominated hands, i.e. it errs toward folding.
//
// PERFORMANCE. One CFR+ iteration costs a 169x169 mat-vec pair per caller group plus one
// for the callers' shared sums (dense loops when most classes are live, sparse otherwise).
// Identical consecutive callers (e.g. the non-blind seats behind a first-in jammer, equal
// stacks) form one group with one strategy. Runtime first-in solves stop at RUNTIME_TARGET
// or RUNTIME_ITERATIONS (deterministic: no wall clock) and are cached per game (players
// behind, their stacks on a 0.5bb grid, blinds, ante, stopping rule), so 6-max UTG and
// 9-max LJ share one solve. Typical: 10-40 ms; <= 4bb multiway up to ~60-120 ms the first
// time (see RUNTIME_TARGET; tests/jamfold.test.js measures it).

import { HU_EQUITY_B64 } from '../data/hu-equity.js';
import { buildEquityMatrix, pairCounts, N_CLASSES } from '../core/hu-matrix.js';
import { ALL_CLASSES, comboCount, parseRange } from '../core/ranges.js';
import { pushFoldChart } from './pushfold.js';

const N = N_CLASSES;
const COMBOS = Float64Array.from(ALL_CLASSES, (l) => comboCount(l));
const CLASS_IX = new Map(ALL_CLASSES.map((l, i) => [l, i]));

// ------------------------------------------------------------------ matrices

let SHIPPED = null; // { E, W, WE }
const prepared = new WeakMap(); // custom eq matrices -> { E, W, WE }

function prepare(E) {
  const pc = pairCounts();
  const W = new Float64Array(N * N);
  const WE = new Float64Array(N * N);
  for (let k = 0; k < N * N; k++) {
    W[k] = pc[k];
    WE[k] = pc[k] * E[k];
  }
  return { E, W, WE };
}

/**
 * The shipped 169x169 heads-up equity matrix, decoded synchronously on first use from the
 * statically imported data module (~3 ms). Row = hero class, column = villain class.
 */
export function equityMatrix() {
  if (!SHIPPED) SHIPPED = prepare(buildEquityMatrix(HU_EQUITY_B64));
  return SHIPPED.E;
}

function mats(eq) {
  if (!eq || (SHIPPED && eq === SHIPPED.E)) {
    equityMatrix();
    return SHIPPED;
  }
  let m = prepared.get(eq);
  if (!m) {
    m = prepare(eq);
    prepared.set(eq, m);
  }
  return m;
}

/**
 * Class weights from any range format: null/undefined (= all ones), Float64Array(169) or
 * number array(169), {label: w}, a Set or array of labels, or a range string such as
 * 'QQ+, AKs' (parsed by ranges.js parseRange, which throws on a malformed token).
 * Weights are clipped to [0, 1].
 */
export function toWeights(r) {
  const out = new Float64Array(N);
  if (r === null || r === undefined) return out.fill(1);
  if (typeof r === 'string') r = parseRange(r);
  if (r instanceof Set || (Array.isArray(r) && typeof r[0] === 'string')) {
    for (const l of r) {
      const i = CLASS_IX.get(l);
      if (i !== undefined) out[i] = 1;
    }
    return out;
  }
  if (typeof r.length === 'number' && r.length === N) {
    for (let i = 0; i < N; i++) out[i] = Math.max(0, Math.min(1, Number(r[i]) || 0));
    return out;
  }
  ALL_CLASSES.forEach((l, i) => {
    if (r[l] !== undefined) out[i] = Math.max(0, Math.min(1, Number(r[l]) || 0));
  });
  return out;
}

/** Share of a weighted range: sum(combos x weight) / sum(combos x prior). */
function share(strat, prior) {
  let a = 0;
  let b = 0;
  for (let i = 0; i < N; i++) {
    const w = COMBOS[i] * (prior ? prior[i] : 1);
    a += w * strat[i];
    b += w;
  }
  return b > 0 ? a / b : 0;
}

/**
 * All-in equity of every hero class vs a weighted villain range (class-level card removal).
 * @returns {{ equity: Float64Array, weight: Float64Array }} weight[i] = villain combo-pair mass
 *   compatible with hero class i (0 when the range is empty or fully blocked).
 */
export function equitiesVsRange(range, eq = null) {
  const { W, WE } = mats(eq);
  const v = toWeights(range);
  const act = [];
  for (let j = 0; j < N; j++) if (v[j] > 0) act.push(j);
  const equity = new Float64Array(N);
  const weight = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    let a = 0;
    let b = 0;
    const row = i * N;
    for (const j of act) {
      a += WE[row + j] * v[j];
      b += W[row + j] * v[j];
    }
    equity[i] = b > 0 ? a / b : 0.5;
    weight[i] = b;
  }
  return { equity, weight };
}

/** Matrix equity of one hero class (index or label) vs a weighted range. */
export function equityVsRange(heroClass, range, eq = null) {
  const { W, WE } = mats(eq);
  const i = typeof heroClass === 'number' ? heroClass : ALL_CLASSES.indexOf(heroClass);
  const v = toWeights(range);
  let a = 0;
  let b = 0;
  for (let j = 0; j < N; j++) {
    if (!v[j]) continue;
    a += WE[i * N + j] * v[j];
    b += W[i * N + j] * v[j];
  }
  return b > 0 ? a / b : 0.5;
}

// ------------------------------------------------------------------ the CFR+ solver

/**
 * One jammer vs ordered callers, jam-or-fold / call-or-fold, solved with CFR+.
 *
 * @param {object} o
 * @param {*} [o.jamPrior]   jammer's range prior (169 weights; default all hands)
 * @param {number} o.pot     chips in the middle before the jam
 * @param {number} o.jamCost chips the jammer adds by jamming
 * @param {Array<{prior?, cost:number, risk?:number, count?:number}>} o.callers in the order they
 *   act after the jam. `count` > 1 = that many identical consecutive callers (one shared strategy).
 * @param {Float64Array} [o.eq] equity matrix (default: shipped)
 * @param {number} [o.iterations=1500] cap; [o.target=1e-4] stop when the summed best-response gain
 *   (same unit as pot) falls below this; [o.minIterations=100]
 * @returns {{ jam: Float64Array, calls: Float64Array[], jamEV: Float64Array, callEV: Float64Array[],
 *   jamPct: number, callPcts: number[], exploitability: number, iterations: number, ms: number }}
 *   jam[i] = P(jam | class i); jamEV[i] = EV(jam) - EV(fold) vs the average callers;
 *   callEV[g][j] = EV(call) - EV(fold) for caller group g holding j vs the average jam range
 *   (NaN where the jam range is fully blocked); jamPct = share of the jammer's prior that jams.
 */
export function solveJamGame({ jamPrior = null, pot, jamCost, callers = [], eq = null, iterations = 1500, target = 1e-4, minIterations = 100 } = {}) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const { W, WE } = mats(eq);
  const jp = toWeights(jamPrior);
  const groups = callers.map((c) => {
    const prior = toWeights(c.prior);
    const risk = c.risk ?? jamCost;
    const D = new Float64Array(N); // caller class mass given jammer class i
    for (let i = 0; i < N; i++) {
      let d = 0;
      const row = i * N;
      for (let j = 0; j < N; j++) if (prior[j]) d += W[row + j] * prior[j];
      D[i] = d;
    }
    return {
      prior,
      risk,
      cost: c.cost,
      count: Math.max(1, Math.round(c.count || 1)),
      potCalled: pot + risk + c.cost,
      D,
      c: new Float64Array(N).fill(0.5),
      rC: new Float64Array(N),
      rF: new Float64Array(N),
      avgNum: new Float64Array(N),
      avgDen: new Float64Array(N),
      C: new Float64Array(N), // P(call | jammer class) this iteration
      Q: new Float64Array(N), // jammer's equity when called (given jammer class)
      x: new Float64Array(N),
    };
  });

  const s = new Float64Array(N).fill(0.5);
  const rJ = new Float64Array(N);
  const rF = new Float64Array(N);
  const avgS = new Float64Array(N);
  let avgW = 0;
  const vJam = new Float64Array(N);
  const y = new Float64Array(N);
  const act = new Int32Array(N);

  // Mat-vec pair over the rows of W / WE: outA[i] = sum_j W_ij v_j, outB[i] = sum_j WE_ij v_j.
  // This is the hot loop (~95% of the time): dense when most entries are live (sequential
  // access is ~1.7x faster than gathering through `act`), sparse otherwise.
  const matVec = (v, outA, outB) => {
    let na = 0;
    for (let j = 0; j < N; j++) if (v[j] > 0) act[na++] = j;
    const dense = na > 96;
    for (let i = 0; i < N; i++) {
      let a = 0;
      let b = 0;
      const row = i * N;
      if (dense) {
        for (let j = 0; j < N; j++) {
          const vj = v[j];
          a += W[row + j] * vj;
          b += WE[row + j] * vj;
        }
      } else {
        for (let k = 0; k < na; k++) {
          const j = act[k];
          const vj = v[j];
          a += W[row + j] * vj;
          b += WE[row + j] * vj;
        }
      }
      outA[i] = a;
      outB[i] = b;
    }
  };

  // P(call) and equity-when-called of each caller group vs jammer class i, given the callers' strategies
  const callerResponse = (useAvg) => {
    for (const g of groups) {
      const { x, prior, c, avgNum, avgDen, C, Q, D } = g;
      for (let j = 0; j < N; j++) x[j] = prior[j] * (useAvg ? (avgDen[j] > 0 ? avgNum[j] / avgDen[j] : 0) : c[j]);
      matVec(x, C, Q); // C = reach mass, Q = equity mass
      for (let i = 0; i < N; i++) {
        const a = C[i];
        Q[i] = a > 0 ? Q[i] / a : 0.5;
        C[i] = D[i] > 0 ? a / D[i] : 0;
      }
    }
  };
  const jammerValues = () => {
    for (let i = 0; i < N; i++) {
      let pNone = 1;
      let ev = 0;
      for (const g of groups) {
        const Cg = g.C[i];
        if (Cg <= 0) continue;
        const pAny = g.count === 1 ? Cg : 1 - Math.pow(1 - Cg, g.count);
        ev += pNone * pAny * (g.Q[i] * g.potCalled - g.risk);
        pNone *= 1 - pAny;
      }
      vJam[i] = ev + pNone * pot;
    }
  };
  // Callers' sums vs a jam strategy `strat` (shared by every caller group, since a caller's
  // decision depends on the jam range only): RA[j] = sum_i W_ij jp_i strat_i (reach of class j)
  // and RB[j] = sum_i W_ij (1 - E_ij) jp_i strat_i = sum_i WE[j][i] y_i (caller's equity mass).
  // Caller g's counterfactual value of calling (vs folding) is RB[j] * potCalled - RA[j] * cost.
  const RA = new Float64Array(N);
  const RB = new Float64Array(N);
  const callerSums = (strat) => {
    for (let i = 0; i < N; i++) y[i] = jp[i] * strat[i];
    matVec(y, RA, RB); // W is symmetric and WE[j][i] = W_ij (1 - E_ij): row j of W / WE
  };
  const callerCfv = (strat, fn) => {
    callerSums(strat);
    for (let j = 0; j < N; j++) fn(j, RA[j], RB[j]);
  };

  const avgJam = () => avgS.map((v) => (avgW > 0 ? v / avgW : 0.5));
  let jamTotalW = 0;
  for (let i = 0; i < N; i++) jamTotalW += COMBOS[i] * jp[i];

  const exploitability = () => {
    const S = avgJam();
    callerResponse(true);
    jammerValues();
    let gain = 0;
    for (let i = 0; i < N; i++) gain += (COMBOS[i] * jp[i] * (Math.max(vJam[i], 0) - S[i] * vJam[i])) / (jamTotalW || 1);
    callerSums(S);
    for (const g of groups) {
      let Z = 0;
      for (let i = 0; i < N; i++) Z += jp[i] * g.D[i];
      let gg = 0;
      for (let j = 0; j < N; j++) {
        const cfv = RB[j] * g.potCalled - RA[j] * g.cost;
        const cbar = g.avgDen[j] > 0 ? g.avgNum[j] / g.avgDen[j] : 0;
        gg += g.prior[j] * (Math.max(cfv, 0) - cbar * cfv);
      }
      gain += (g.count * gg) / (Z || 1);
    }
    return gain;
  };

  let it = 0;
  let expl = Infinity;
  for (it = 1; it <= iterations; it++) {
    // jammer: regret update vs the callers' current strategies
    callerResponse(false);
    jammerValues();
    for (let i = 0; i < N; i++) {
      if (!jp[i]) continue;
      const v = vJam[i];
      const cur = s[i] * v;
      rJ[i] = Math.max(0, rJ[i] + v - cur);
      rF[i] = Math.max(0, rF[i] - cur);
      const z = rJ[i] + rF[i];
      s[i] = z > 0 ? rJ[i] / z : 0.5;
    }
    for (let i = 0; i < N; i++) avgS[i] += it * s[i];
    avgW += it;
    // callers: regret update vs the jammer's new strategy (alternating updates)
    if (groups.length) callerSums(s);
    for (const g of groups) {
      for (let j = 0; j < N; j++) {
        const A = RA[j];
        const cfv = RB[j] * g.potCalled - A * g.cost; // call minus fold, reach-weighted
        const cur = g.c[j] * cfv;
        g.rC[j] = Math.max(0, g.rC[j] + cfv - cur);
        g.rF[j] = Math.max(0, g.rF[j] - cur);
        const z = g.rC[j] + g.rF[j];
        g.c[j] = z > 0 ? g.rC[j] / z : 0.5;
        g.avgNum[j] += it * A * g.c[j];
        g.avgDen[j] += it * A;
      }
    }
    if (it >= minIterations && (it % 25 === 0 || it === iterations)) {
      expl = exploitability();
      if (expl < target) break;
    }
  }
  it = Math.min(it, iterations);
  if (!Number.isFinite(expl)) expl = exploitability();

  // final strategies and EVs vs the averaged opponents
  const jam = avgJam();
  callerResponse(true);
  jammerValues();
  const jamEV = Float64Array.from(vJam);
  const calls = groups.map((g) => Float64Array.from(g.avgNum, (v, j) => (g.avgDen[j] > 0 ? v / g.avgDen[j] : 0)));
  const callEV = groups.map((g) => {
    const out = new Float64Array(N);
    callerCfv(jam, (j, A, B) => (out[j] = A > 0 ? (B * g.potCalled - A * g.cost) / A : NaN));
    return out;
  });
  // classes the solver never saw (prior 0) still get a sensible strategy: the sign of their EV
  for (let i = 0; i < N; i++) if (!jp[i]) jam[i] = jamEV[i] > 0 ? 1 : 0;
  groups.forEach((g, k) => {
    for (let j = 0; j < N; j++) {
      if (g.avgDen[j] > 0) continue;
      calls[k][j] = callEV[k][j] > 0 ? 1 : 0; // never reached during the solve: use the best response
    }
  });
  const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    jam,
    calls,
    jamEV,
    callEV,
    jamPct: share(jam, jp),
    callPcts: calls.map((c, k) => share(c, groups[k].prior)),
    exploitability: expl,
    iterations: it,
    ms: t1 - t0,
  };
}

/**
 * Two-player jam/fold subgame (design signature). Either give explicit pot / jamCost /
 * callCost, or the symmetric shorthand A (chips each side still adds) and dead (pot now).
 * @returns solveJamGame result plus { call, callPct, callEVs }
 */
export function solveJamFold({ eq = null, jamPrior = null, callPrior = null, pot, jamCost, callCost, A, dead, risk, iterations, target } = {}) {
  const P = pot ?? dead ?? 0;
  const jc = jamCost ?? A;
  const cc = callCost ?? A;
  const r = solveJamGame({ eq, jamPrior, pot: P, jamCost: jc, callers: [{ prior: callPrior, cost: cc, risk: risk ?? jc }], iterations, target });
  return { ...r, call: r.calls[0], callPct: r.callPcts[0], callEVs: r.callEV[0] };
}

// ------------------------------------------------------------------ first-in jam/fold

const firstInCache = new Map();
const round2 = (x) => Math.round(x * 2) / 2;

/**
 * Runtime stopping rule: summed best-response gain < 3e-4 bb/hand, or RUNTIME_ITERATIONS
 * iterations (a fixed cap keeps every solve deterministic and bounded; no wall clock).
 * Measured (Node 22, shared 4-vCPU container, timings vary about 2x with load):
 * - 6-max / 9-max at 6-25bb: 15-75 ms, mean ~27 ms; jam% within ~0.45pp of a 3e-5 solve.
 * - <= 4bb multiway converges slowly (many near-indifferent hands): the cap binds there,
 *   costs 60-120 ms the first time and leaves jam% up to ~1.5pp (L1) off the tight solve.
 * Results are cached, so each (game, stack) is solved once per session.
 */
export const RUNTIME_TARGET = 3e-4;
export const RUNTIME_ITERATIONS = 250;

/**
 * First-in jam/fold strategy for the seat `seatIdx` (index in preflop action order,
 * 0 = first to act; the last two are SB and BB, heads-up 0 = SB/button).
 * @param {Float64Array|null} eq equity matrix (null = shipped)
 * @param {object} o
 * @param {number} o.nDealt players dealt in (2-9)
 * @param {number} o.seatIdx jammer's action-order index
 * @param {number|number[]} o.stacks stack(s) in bb BEFORE posting blinds/antes (pushfold.js
 *   convention); one number = everyone; an array is indexed by action order
 * @param {number} [o.sb=0.5] [o.bb=1] [o.ante=0] per player, in bb
 * @param {number} [o.iterations=RUNTIME_ITERATIONS] [o.target=RUNTIME_TARGET] CFR+ cap and stopping rule
 * @param {boolean} [o.exactHU=true] heads-up with equal stacks uses the exact pushfold.js chart
 *   (tight target, cached per 0.5bb); false = this module's CFR+ with `target` (faster, approx.)
 * @returns {{ jam: Float64Array, jamPct, jamEV: Float64Array, callers: [{seatIdx, call, callPct, callEV}],
 *   source: 'NASH_HU'|'JAMFOLD_APPROX', exploitability, ms, stack }}
 *   jamEV[i] = EV(jam) - EV(fold) in bb; callEV likewise for each caller facing the jam range.
 *   Results are cached per game (players behind, their stacks, blinds, antes, target).
 */
export function solveFirstIn(eq, { nDealt, seatIdx, stacks, sb = 0.5, bb = 1, ante = 0, iterations = RUNTIME_ITERATIONS, target = RUNTIME_TARGET, exactHU = true } = {}) {
  const n = Math.max(2, Math.min(9, nDealt | 0));
  const p = Math.max(0, Math.min(n - 2, seatIdx | 0));
  const st = Array.isArray(stacks) ? stacks.map((x) => Math.max(0.5, round2(x))) : new Array(n).fill(Math.max(0.5, round2(stacks)));
  const custom = eq && SHIPPED && eq !== SHIPPED.E ? 'custom' : '';
  // Players who folded before the jammer only matter through their antes, so the key is the
  // game the jammer actually plays (6-max UTG and 9-max LJ share one solve).
  const exact = n === 2 && st[0] === st[1] && exactHU;
  const key = `${exact ? 'hu' : 'mw'}|${n - p - 1}|${st.slice(p).join(',')}|${sb}|${bb}|${ante}|${n * ante}|${target}|${exact ? '' : iterations}|${custom}`;
  const hit = firstInCache.get(key);
  if (hit) return { ...hit, callers: hit.callers.map((c, k) => ({ ...c, seatIdx: p + 1 + k })) };
  const blind = (q) => (n === 2 ? (q === 0 ? sb : bb) : q === n - 2 ? sb : q === n - 1 ? bb : 0);
  let out;
  if (exact) {
    // exact heads-up Nash (pushfold.js), same accounting (stack before posting)
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const r = pushFoldChart(eq || equityMatrix(), st[0], { sb, ante });
    const jam = Float64Array.from(ALL_CLASSES, (l) => r.push[l]);
    const call = Float64Array.from(ALL_CLASSES, (l) => r.call[l]);
    // exact gains over folding from pushfold.js (pushGain = pushEV + sb + ante)
    const jamEV = Float64Array.from(ALL_CLASSES, (l) => (r.pushGain ? r.pushGain[l] : r.pushEV[l] + sb + ante));
    const callEV = r.callGain ? Float64Array.from(ALL_CLASSES, (l) => r.callGain[l]) : null;
    out = {
      jam,
      jamPct: r.pushPct,
      jamEV,
      callers: [{ seatIdx: 1, call, callPct: r.callPct, callEV }],
      source: 'NASH_HU',
      exploitability: r.exploitability,
      stack: st[0],
      ms: (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0,
    };
  } else {
    const live = (q) => st[q] - ante; // chips that can go in as bets
    const pot = sb + bb + n * ante;
    const jamCost = live(p) - blind(p);
    const callers = [];
    for (let q = p + 1; q < n; q++) {
      const L = Math.min(live(p), live(q));
      const c = { cost: Math.max(0, L - blind(q)), risk: Math.max(0, L - blind(p)), seats: [q] };
      const last = callers[callers.length - 1];
      if (last && last.cost === c.cost && last.risk === c.risk) {
        last.count++;
        last.seats.push(q);
      } else callers.push({ ...c, count: 1 });
    }
    const r = solveJamGame({ eq, pot, jamCost, callers, iterations, target });
    const callerOut = [];
    callers.forEach((c, g) => c.seats.forEach((q) => callerOut.push({ seatIdx: q, call: r.calls[g], callPct: r.callPcts[g], callEV: r.callEV[g] })));
    out = {
      jam: r.jam,
      jamPct: r.jamPct,
      jamEV: r.jamEV,
      callers: callerOut,
      source: 'JAMFOLD_APPROX',
      exploitability: r.exploitability,
      iterations: r.iterations,
      stack: st[p],
      ms: r.ms,
    };
  }
  if (firstInCache.size > 400) firstInCache.delete(firstInCache.keys().next().value);
  firstInCache.set(key, out);
  return out;
}

// ------------------------------------------------------------------ facing a jam

/**
 * Best response facing an all-in: call iff equity >= toCall / (pot + toCall) (+ extraReq).
 * @param {object} o
 * @param {*} o.jamRange the jammer's range (169 weights or {label: w})
 * @param {number} o.pot chips in the pot now, counting only the part of the jam hero can match
 * @param {number} o.toCall chips hero adds to call
 * @param {Array} [o.others] ranges of other opponents already all-in in this pot; hero's
 *   showdown equity is approximated by the product of heads-up equities (independence)
 * @param {number} [o.extraReq=0] added to the required equity (e.g. players still to act)
 * @param {number} [o.softness=0.004] logistic width (equity units) of the call/fold edge,
 *   so near-indifferent hands mix instead of flipping on matrix noise (0 = pure)
 * @returns {{ required, equity: Float64Array, evCall: Float64Array, call: Float64Array, jamPct }}
 *   evCall[i] = EV(call) - EV(fold) in pot units.
 */
export function callVsJam({ jamRange, pot, toCall, others = [], extraReq = 0, softness = 0.004, eq = null } = {}) {
  const base = equitiesVsRange(jamRange, eq).equity;
  const equity = Float64Array.from(base);
  for (const r of others) {
    const e2 = equitiesVsRange(r, eq).equity;
    for (let i = 0; i < N; i++) equity[i] *= e2[i];
  }
  const required = toCall > 0 ? toCall / (pot + toCall) + extraReq : 0;
  const evCall = new Float64Array(N);
  const call = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    evCall[i] = equity[i] * (pot + toCall) - toCall; // pure EV; extraReq only moves the threshold
    const d = equity[i] - required;
    call[i] = toCall <= 0 ? 1 : softness > 0 ? 1 / (1 + Math.exp(-d / softness)) : d > 0 ? 1 : 0;
  }
  return { required, equity, evCall, call, jamPct: share(toWeights(jamRange), null) };
}

/**
 * Exact heads-up push/fold chart (cached per 0.5bb), in this module's vector format.
 * jamEV = EV(jam) - EV(fold) for the SB, callEV = EV(call) - EV(fold) for the BB facing the
 * equilibrium jam range (bb; pushfold.js pushGain / callGain, card removal included).
 */
export function huPushFold(stackBB, { sb = 0.5, ante = 0 } = {}) {
  const r = pushFoldChart(equityMatrix(), stackBB, { sb, ante });
  return {
    stack: r.stack,
    jam: Float64Array.from(ALL_CLASSES, (l) => r.push[l]),
    call: Float64Array.from(ALL_CLASSES, (l) => r.call[l]),
    jamEV: Float64Array.from(ALL_CLASSES, (l) => (r.pushGain ? r.pushGain[l] : r.pushEV[l] + sb + ante)),
    callEV: r.callGain ? Float64Array.from(ALL_CLASSES, (l) => r.callGain[l]) : null,
    jamPct: r.pushPct,
    callPct: r.callPct,
    evSB: r.evSB,
    exploitability: r.exploitability,
  };
}
