// River solver: vector-form CFR+ for a heads-up river subgame on an ABSTRACTED betting tree.
//
// What it computes: an approximate Nash equilibrium of the river betting game between two given ranges (our range
// model's estimates), restricted to a small action abstraction:
//   unopened (OOP first, or IP after a check): check, bet 33% pot, bet 75% pot, all-in
//   facing a bet: fold, call, one raise (to 3x the bet, or all-in when that commits >= 60% of the stack)
//   after a raise: fold, call
// Bets of >= 85% of the remaining stack become all-in; bets below the minimum (one big blind) are dropped. The result
// is exact for that abstraction and those ranges only; the ranges themselves are estimates, so the label is
// "RIVER_SOLVER (approx. ranges)", never "GTO".
//
// Algorithm: CFR+ over vectors of combos (regret matching+, alternating updates, linear averaging of the strategy).
// Each player's combos live in one list sorted by hand score (the river street table), so a showdown terminal costs
// one O(n) sweep with exact card removal (per-card prefix sums, the same identity as streettable.js):
//   win = B - Bc[a] - Bc[b],  tie = G - Gc[a] - Gc[b] + q[t],  total = Vt - Vc[a] - Vc[b] + q[t].
// Payoffs are measured from the start of the river with the pot P (everything before this street's bets) up for
// grabs: winner +P + opponent's river chips, loser -own river chips, tie +P/2. The game is constant-sum (u0+u1 = P),
// so exploitability = (BR0 + BR1 - P Z) / 2 / Z, reported as a fraction of the current pot (Z = total weight of
// card-compatible combo pairs). All buffers are preallocated per node; an iteration allocates nothing.
//
// Exports:
//   solveRiver(spec) -> result              generic solver (tests, coach): see the JSDoc below
//   solveRiverSpot({ view, sc, table, H, V, hk, timeMs, force, snap }) -> spot result | null
//                                           used by postflop.js on heads-up rivers; null when the spot is out of scope
//                                           or the time box makes convergence unlikely (then the heuristic is used)

import { evaluate } from '../core/evaluator.js';
import { N_COMBOS, COMBO_A, COMBO_B, comboText } from './combos.js';
import { buildStreetTable } from './streettable.js';

export const SOLVER = {
  betSizes: [0.33, 0.75],
  raiseMult: 3,
  raiseAllInShare: 0.6, // a raise committing >= 60% of the stack becomes all-in
  allInSnap: 0.85, // a bet of >= 85% of the remaining stack becomes all-in
  maxCombos: 700, // the combo cap at a bot's ~25 ms budget ...
  combosPerMs: 30, // ... raised with the budget: ~50 iterations at ~0.75 us per combo per iteration must fit
  prune: 1e-3, // combos below this share of a range's max weight are dropped (except `include`)
  targetExpl: 0.01, // stop below 1% of the pot
  checkEvery: 10,
};

// ---------------------------------------------------------------- tree

let NODE_ID = 0;

/**
 * Build the abstract betting tree. x = [x0, x1] chips already put in on this street, cap = the maximum total river
 * investment (effective stack incl. current bets), opened = the OOP player has acted (IP to act after a check).
 * rootAmounts (optional) replaces the abstract bet/raise-to amounts of the ROOT node (legal amounts for the hero).
 */
function buildTree({ P, x, cap, toAct, opened, raisesLeft, betSizes, raiseMult, minBet, allIn, rootAmounts }) {
  const nodes = [];
  const terminals = [];
  const decision = (player, x0, x1, isOpened, raises, isRoot) => {
    const xs = [x0, x1];
    const other = 1 - player;
    const node = { kind: 'act', id: NODE_ID++, player, x: xs, actions: [] };
    nodes.push(node);
    const facing = xs[other] > xs[player];
    const add = (label, to, child) => node.actions.push({ label, to, child });
    const term = (t) => {
      terminals.push(t);
      return t;
    };
    if (!facing) {
      if (player === 0 && !isOpened) add('check', x0, decision(1, x0, x1, true, raises, false));
      else add('check', x0, term({ kind: 'show', folder: -1, x: x0 }));
      const pot = P + x0 + x1;
      const tos = [];
      if (isRoot && rootAmounts) tos.push(...rootAmounts.map((a) => Math.min(a, cap)));
      else {
        for (const s of betSizes) {
          let to = xs[player] + s * pot;
          if (to - xs[player] >= SOLVER.allInSnap * (cap - xs[player])) to = cap;
          if (to - xs[player] < minBet && to < cap) continue;
          tos.push(Math.min(to, cap));
        }
        if (allIn) tos.push(cap);
      }
      for (const to of [...new Set(tos)].sort((a, b) => a - b)) {
        if (!(to > xs[player])) continue;
        const nx = [x0, x1];
        nx[player] = to;
        add(to >= cap ? 'allin' : 'bet', to, decision(other, nx[0], nx[1], true, raises, false));
      }
    } else {
      add('fold', xs[player], term({ kind: 'fold', folder: player, x: xs[player] })); // x = the folder's river chips
      add('call', xs[other], term({ kind: 'show', folder: -1, x: xs[other] }));
      if (raises > 0 && xs[other] < cap) {
        const tos = [];
        if (isRoot && rootAmounts) tos.push(...rootAmounts.map((a) => Math.min(a, cap)));
        else {
          let to = Math.max(raiseMult * xs[other], 2 * xs[other] - xs[player]);
          if (to - xs[player] >= SOLVER.raiseAllInShare * (cap - xs[player]) || to >= SOLVER.allInSnap * cap) to = cap;
          tos.push(Math.min(to, cap));
        }
        for (const to of [...new Set(tos)].sort((a, b) => a - b)) {
          if (!(to > xs[other])) continue;
          const nx = [x0, x1];
          nx[player] = to;
          add(to >= cap ? 'allin' : 'raise', to, decision(other, nx[0], nx[1], true, raises - 1, false));
        }
      }
    }
    return node;
  };
  const root = decision(toAct, x[0], x[1], opened, raisesLeft, true);
  return { root, nodes, terminals };
}

// ---------------------------------------------------------------- combo list

/** Live combos of both ranges sorted by river score; returns arrays indexed by position t. */
function comboList(board, ranges, include, prune, table) {
  const used = new Uint8Array(52);
  for (const c of board) used[c] = 1;
  const thr = ranges.map((R) => {
    let mx = 0;
    for (let k = 0; k < N_COMBOS; k++) if (R[k] > mx && !used[COMBO_A[k]] && !used[COMBO_B[k]]) mx = R[k];
    return mx * prune;
  });
  const keep = new Uint8Array(N_COMBOS);
  for (let k = 0; k < N_COMBOS; k++) {
    if (used[COMBO_A[k]] || used[COMBO_B[k]]) continue;
    if ((ranges[0][k] > 0 && ranges[0][k] >= thr[0]) || (ranges[1][k] > 0 && ranges[1][k] >= thr[1])) keep[k] = 1;
  }
  for (const k of include) if (k >= 0 && !used[COMBO_A[k]] && !used[COMBO_B[k]]) keep[k] = 1;
  // sorted order: reuse the street table's river runout when it covers every kept combo
  let ids = null;
  let sc = null;
  if (table && table.runouts && table.runouts.length === 1 && table.board.length === 5) {
    const rt = table.runouts[0];
    let covered = 0;
    for (let i = 0; i < rt.n; i++) if (keep[rt.ids[i]]) covered++;
    let need = 0;
    for (let k = 0; k < N_COMBOS; k++) need += keep[k];
    if (covered === need) {
      ids = [];
      sc = [];
      for (let i = 0; i < rt.n; i++) {
        if (!keep[rt.ids[i]]) continue;
        ids.push(rt.ids[i]);
        sc.push(rt.sc[i]);
      }
    }
  }
  if (!ids) {
    const list = [];
    for (let k = 0; k < N_COMBOS; k++) if (keep[k]) list.push(k);
    const t = buildStreetTable(board, [], null, { include: list }).runouts[0];
    ids = Array.from(t.ids);
    sc = Array.from(t.sc);
  }
  const n = ids.length;
  const L = { n, ids: Int16Array.from(ids), ca: new Uint8Array(n), cb: new Uint8Array(n), groups: [], pos: new Int16Array(N_COMBOS).fill(-1) };
  for (let t = 0; t < n; t++) {
    L.ca[t] = COMBO_A[ids[t]];
    L.cb[t] = COMBO_B[ids[t]];
    L.pos[ids[t]] = t;
    if (t === 0 || sc[t] !== sc[t - 1]) L.groups.push(t);
  }
  L.groups.push(n);
  L.groupStart = Int32Array.from(L.groups);
  return L;
}

// ---------------------------------------------------------------- the solver

/**
 * Solve a heads-up river subgame.
 *   board        5 cards
 *   ranges       [R0 (OOP, acts first), R1 (IP)]: Float32Array/Float64Array(1326) weights (no card removal needed)
 *   pot          P: the pot before this street's bets (chips)
 *   bets         [x0, x1]: river chips already put in by OOP / IP (default [0, 0])
 *   cap          maximum total river investment for both (effective stack incl. bets; default: P x 100)
 *   toAct        0 | 1 (default 0); opened: true if IP acts after an OOP check (default: toAct === 1)
 *   raisesLeft   raises allowed from the root on (default 1)
 *   betSizes     unopened bet sizes, fractions of the pot (default [0.33, 0.75]); allIn (default true) adds all-in
 *   raiseMult    raise-to multiple of the bet faced (default 3)
 *   minBet       smallest bet (default 1)
 *   rootAmounts  optional bet/raise-to totals for the root (legal amounts)
 *   iterations   max iterations (default 1000); timeMs time box (default Infinity); targetExpl (default 0.01)
 *   include      combo ids kept regardless of weight; prune (default 1e-3); maxCombos (default Infinity)
 *   table        optional river street table (its sorted runout is reused)
 *   abortSlow    if true, give up early (aborted: true) when the measured speed cannot reach targetExpl in time
 *   abortProjected  if true, give up early (aborted: true) once the exploitability projected at the iteration cap
 *                stays above targetExpl (CFR+ falls roughly as 1/T: expl x it / iterations, checked from iteration
 *                30). Deterministic (no clock), for fixed-iteration solves such as the coach's.
 * Returns { root, nodes, n, ids, pos, iters, ms, expl, converged, aborted, P, avgStrategy(node, t), rangeFreqs(node),
 *           actionValues(player, node) -> [Float64Array per action] (avg-strategy counterfactual values), Z,
 *           compatMass(player, t) } or null if a range is empty.
 */
export function solveRiver(spec) {
  const t0 = now();
  const {
    board,
    ranges,
    pot: P,
    bets = [0, 0],
    toAct = 0,
    raisesLeft = 1,
    betSizes = SOLVER.betSizes,
    raiseMult = SOLVER.raiseMult,
    minBet = 1,
    allIn = true,
    rootAmounts = null,
    iterations = 1000,
    timeMs = Infinity,
    targetExpl = SOLVER.targetExpl,
    include = [],
    prune = SOLVER.prune,
    maxCombos = Infinity,
    table = null,
    abortSlow = false,
    abortProjected = false,
    checkEvery = SOLVER.checkEvery,
  } = spec;
  const opened = spec.opened ?? toAct === 1;
  const cap = spec.cap ?? P * 100;
  const L = comboList(board, ranges, include, prune, table);
  const n = L.n;
  if (n === 0 || n > maxCombos) return null;
  const R = [new Float64Array(n), new Float64Array(n)];
  for (let t = 0; t < n; t++) {
    const k = L.ids[t];
    R[0][t] = ranges[0][k] > 0 ? ranges[0][k] : 0;
    R[1][t] = ranges[1][k] > 0 ? ranges[1][k] : 0;
  }
  if (!R[0].some((w) => w > 0) || !R[1].some((w) => w > 0)) return null;
  const { root, nodes, terminals } = buildTree({ P, x: bets, cap, toAct, opened, raisesLeft, betSizes, raiseMult, minBet, allIn, rootAmounts });

  // active positions per player (combos in that player's range), ascending = sorted by hand score
  const idxs = [0, 1].map((p) => {
    const list = [];
    for (let t = 0; t < n; t++) if (R[p][t] > 0) list.push(t);
    return Int32Array.from(list);
  });
  // preallocated per-node buffers
  for (const node of nodes) {
    const nA = node.actions.length;
    node.nA = nA;
    node.regret = new Float64Array(nA * n);
    node.stratSum = new Float64Array(nA * n);
    node.sigma = new Float64Array(nA * n);
    node.val = new Float64Array(n);
    node.reach = new Float64Array(n);
    node.vals = new Array(nA).fill(null);
  }
  for (const tn of terminals) tn.val = new Float64Array(n);

  const { ca, cb, groupStart } = L;
  const nG = groupStart.length - 1;
  const Vc = new Float64Array(52);
  const Bc = new Float64Array(52);
  const Gc = new Float64Array(52);

  // ---- terminals: values for player p's combos given opponent reach q
  const terminal = (tn, p, q) => {
    const out = tn.val;
    const Ip = idxs[p];
    const Io = idxs[1 - p];
    const mP = Ip.length;
    const mO = Io.length;
    Vc.fill(0);
    let Vt = 0;
    for (let j = 0; j < mO; j++) {
      const t = Io[j];
      const w = q[t];
      if (w !== 0) {
        Vt += w;
        Vc[ca[t]] += w;
        Vc[cb[t]] += w;
      }
    }
    if (tn.kind === 'fold') {
      const coef = tn.folder === p ? -tn.x : P + tn.x;
      for (let j = 0; j < mP; j++) {
        const t = Ip[j];
        out[t] = coef * (Vt - Vc[ca[t]] - Vc[cb[t]] + q[t]);
      }
      return out;
    }
    const x = tn.x;
    const cWin = P + x;
    const cTie = 0.5 * P;
    Bc.fill(0);
    let B = 0;
    let io = 0;
    let ip = 0;
    for (let g = 0; g < nG && ip < mP; g++) {
      const end = groupStart[g + 1];
      const io0 = io;
      let G = 0;
      while (io < mO && Io[io] < end) {
        const t = Io[io++];
        const w = q[t];
        G += w;
        Gc[ca[t]] += w;
        Gc[cb[t]] += w;
      }
      while (ip < mP && Ip[ip] < end) {
        const t = Ip[ip++];
        const a = ca[t];
        const b = cb[t];
        const win = B - Bc[a] - Bc[b];
        const tie = G - Gc[a] - Gc[b] + q[t];
        const tot = Vt - Vc[a] - Vc[b] + q[t];
        out[t] = cWin * win + cTie * tie - x * (tot - win - tie);
      }
      for (let j = io0; j < io; j++) {
        const t = Io[j];
        const w = q[t];
        const a = ca[t];
        const b = cb[t];
        B += w;
        Bc[a] += w;
        Bc[b] += w;
        Gc[a] = 0;
        Gc[b] = 0;
      }
    }
    // reset Gc for opponent combos in groups after the last p combo (not visited above)
    for (let j = io; j < mO; j++) {
      Gc[ca[Io[j]]] = 0;
      Gc[cb[Io[j]]] = 0;
    }
    return out;
  };

  // strategy of node.player over its active combos: regret matching+ (avg = false) or the average strategy
  const strategy = (node, avg) => {
    const nA = node.nA;
    const src = avg ? node.stratSum : node.regret;
    const sig = node.sigma;
    const I = idxs[node.player];
    for (let j = 0; j < I.length; j++) {
      const t = I[j];
      let z = 0;
      for (let a = 0; a < nA; a++) z += src[a * n + t];
      if (z > 0) for (let a = 0; a < nA; a++) sig[a * n + t] = src[a * n + t] / z;
      else for (let a = 0; a < nA; a++) sig[a * n + t] = 1 / nA;
    }
    return sig;
  };

  // ---- one CFR+ traversal for player p (rp: p's reach, q: opponent reach), iteration weight w
  const cfr = (node, p, rp, q, w) => {
    if (node.kind !== 'act') return terminal(node, p, q);
    const nA = node.nA;
    const sig = strategy(node, false);
    const out = node.val;
    const buf = node.reach;
    const Ip = idxs[p];
    const mP = Ip.length;
    if (node.player === p) {
      const vals = node.vals;
      for (let a = 0; a < nA; a++) {
        for (let j = 0; j < mP; j++) {
          const t = Ip[j];
          buf[t] = rp[t] * sig[a * n + t];
        }
        vals[a] = cfr(node.actions[a].child, p, buf, q, w);
      }
      const reg = node.regret;
      const ss = node.stratSum;
      for (let j = 0; j < mP; j++) {
        const t = Ip[j];
        let v = 0;
        for (let a = 0; a < nA; a++) v += sig[a * n + t] * vals[a][t];
        out[t] = v;
        const r0 = w * rp[t];
        for (let a = 0; a < nA; a++) {
          const i = a * n + t;
          const r = reg[i] + vals[a][t] - v;
          reg[i] = r > 0 ? r : 0;
          ss[i] += r0 * sig[i];
        }
      }
      return out;
    }
    const Io = idxs[1 - p];
    const mO = Io.length;
    for (let j = 0; j < mP; j++) out[Ip[j]] = 0;
    for (let a = 0; a < nA; a++) {
      for (let j = 0; j < mO; j++) {
        const t = Io[j];
        buf[t] = q[t] * sig[a * n + t];
      }
      const v = cfr(node.actions[a].child, p, rp, buf, w);
      for (let j = 0; j < mP; j++) {
        const t = Ip[j];
        out[t] += v[t];
      }
    }
    return out;
  };

  // ---- best response (mode 'br') or average-strategy values (mode 'avg') of p; q = opponent reach
  const evaluateTree = (node, p, q, mode) => {
    if (node.kind !== 'act') return terminal(node, p, q);
    const nA = node.nA;
    const out = node.val;
    const Ip = idxs[p];
    const mP = Ip.length;
    if (node.player === p) {
      const vals = node.vals;
      for (let a = 0; a < nA; a++) vals[a] = evaluateTree(node.actions[a].child, p, q, mode);
      if (mode === 'br') {
        for (let j = 0; j < mP; j++) {
          const t = Ip[j];
          let v = -Infinity;
          for (let a = 0; a < nA; a++) if (vals[a][t] > v) v = vals[a][t];
          out[t] = v;
        }
      } else {
        const sig = strategy(node, true);
        for (let j = 0; j < mP; j++) {
          const t = Ip[j];
          let v = 0;
          for (let a = 0; a < nA; a++) v += sig[a * n + t] * vals[a][t];
          out[t] = v;
        }
      }
      return out;
    }
    const sig = strategy(node, true);
    const buf = node.reach;
    const Io = idxs[1 - p];
    for (let j = 0; j < mP; j++) out[Ip[j]] = 0;
    for (let a = 0; a < nA; a++) {
      for (let j = 0; j < Io.length; j++) {
        const t = Io[j];
        buf[t] = q[t] * sig[a * n + t];
      }
      const v = evaluateTree(node.actions[a].child, p, buf, mode);
      for (let j = 0; j < mP; j++) out[Ip[j]] += v[Ip[j]];
    }
    return out;
  };

  // compatible-pair mass: for each of p's combos, the opponent's initial weight not sharing a card
  const compat = (p) => {
    const q = R[1 - p];
    Vc.fill(0);
    let Vt = 0;
    for (let t = 0; t < n; t++) {
      Vt += q[t];
      Vc[ca[t]] += q[t];
      Vc[cb[t]] += q[t];
    }
    const out = new Float64Array(n);
    for (let t = 0; t < n; t++) out[t] = Vt - Vc[ca[t]] - Vc[cb[t]] + q[t];
    return out;
  };
  const tot = [compat(0), compat(1)];
  let Z = 0;
  for (let t = 0; t < n; t++) Z += R[0][t] * tot[0][t];
  const potNow = P + bets[0] + bets[1];

  const exploitability = () => {
    let b = 0;
    for (let p = 0; p < 2; p++) {
      const v = evaluateTree(root, p, R[1 - p], 'br');
      for (const t of idxs[p]) b += R[p][t] * v[t];
    }
    return Z > 0 ? Math.max(0, (b - P * Z) / 2 / Z / Math.max(1e-9, potNow)) : 0;
  };

  let iters = 0;
  let expl = Infinity;
  let explAt = -1;
  let aborted = false;
  for (let it = 1; it <= iterations; it++) {
    cfr(root, 0, R[0], R[1], it);
    cfr(root, 1, R[1], R[0], it);
    iters = it;
    if (it % checkEvery === 0) {
      expl = exploitability();
      explAt = it;
      if (expl < targetExpl) break;
      if (abortProjected && it >= 30 && (expl * it) / iterations > targetExpl) {
        aborted = true; // projected to miss the target at the cap: let the caller's fallback answer sooner
        break;
      }
    }
    const el = now() - t0;
    if (el > timeMs) break;
    // projected time for ~50 iterations (typical convergence to 1% of the pot on realistic rivers) vs the budget
    if (abortSlow && it === 8 && (el / it) * 50 > timeMs * 1.2) {
      aborted = true;
      break;
    }
  }
  if (!aborted && explAt !== iters) expl = exploitability();
  const ms = now() - t0;

  const res = {
    root,
    nodes,
    n,
    ids: L.ids,
    pos: L.pos,
    P,
    potNow,
    Z,
    iters,
    ms,
    expl,
    aborted,
    converged: !aborted && expl < targetExpl,
    ranges: R,
    /** Average strategy of the node's player for combo position t: Float64Array(nActions). */
    avgStrategy(node, t) {
      const nA = node.actions.length;
      let z = 0;
      for (let a = 0; a < nA; a++) z += node.stratSum[a * n + t];
      const out = new Float64Array(nA);
      for (let a = 0; a < nA; a++) out[a] = z > 0 ? node.stratSum[a * n + t] / z : 1 / nA;
      return out;
    },
    /** Range-weighted action frequencies at a node (weights = the acting player's reach of the node). */
    rangeFreqs(node, reach = null) {
      const nA = node.actions.length;
      const w = reach || R[node.player];
      const f = new Float64Array(nA);
      let tot = 0;
      for (let t = 0; t < n; t++) {
        if (!(w[t] > 0)) continue;
        const s = res.avgStrategy(node, t);
        for (let a = 0; a < nA; a++) f[a] += w[t] * s[a];
        tot += w[t];
      }
      return node.actions.map((act, a) => ({ label: act.label, to: act.to, freq: tot > 0 ? f[a] / tot : 0 }));
    },
    /** Counterfactual values (both on average strategies) of each action at `node` for its player; q = opponent reach. */
    actionValues(node, q) {
      return node.actions.map((act) => Float64Array.from(evaluateTree(act.child, node.player, q, 'avg')));
    },
    /** Opponent initial weight compatible with each of player p's combos (normaliser of counterfactual values). */
    compatMass(p) {
      return tot[p];
    },
    /** Every decision node's average strategy is a probability vector (diagnostics / tests). */
    checkStrategies() {
      for (const node of nodes) {
        for (let t = 0; t < n; t++) {
          const s = res.avgStrategy(node, t);
          let z = 0;
          for (const x of s) {
            if (!(x >= 0) || x > 1 + 1e-9) return false;
            z += x;
          }
          if (Math.abs(z - 1) > 1e-9) return false;
        }
      }
      return true;
    },
  };
  return res;
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

// ---------------------------------------------------------------- the postflop.js entry point

/**
 * Solve the current heads-up river decision of view.seat. Inputs (from postflop.js):
 *   view, sc (streetContext), table (river street table), H (hero range, hero combo included), V (villain range),
 *   hk (hero combo index), timeMs (time box), force (skip the size / speed gates), snap(to) -> legal amount,
 *   iterations (CFR+ iteration cap, default 400; with timeMs = Infinity the solve is deterministic),
 *   abortProjected (stop early when the 1/T projection misses the target at the cap, see solveRiver).
 * Returns null when out of scope (not a heads-up river, too many combos, projected too slow), else
 *   { actions: [{ kind: 'check'|'bet'|'fold'|'call'|'raise', to?, freq, ev }], features, hand, rangeFreqs, iters,
 *     expl, ms, converged }
 * ev = chips relative to now (fold = 0), from the solved strategies' counterfactual values.
 */
export function solveRiverSpot({ view, sc, table, H, V, hk, timeMs = 20, force = false, snap = null, iterations = 400, abortProjected = false }) {
  if (!view || view.street !== 'river' || !sc || sc.nOpp !== 1 || !view.board || view.board.length !== 5) return null;
  const legal = view.legal;
  const vSeat = sc.opponents[0];
  const vp = (view.players || []).find((p) => p.id === vSeat);
  if (!vp || !legal) return null;
  const hero = sc.ip ? 1 : 0;
  const xh = view.bet || 0;
  const xv = vp.bet || 0;
  const P = view.pot - xh - xv;
  const cap = Math.min((view.stack || 0) + xh, (vp.stack || 0) + xv);
  if (!(P > 0) || !(cap > xh)) return null;
  const bets = hero === 0 ? [xh, xv] : [xv, xh];
  const facing = legal.toCall > 0;
  const snapTo = (to) => (snap ? snap(to) : Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, Math.round(to))));
  // legal root amounts (engine totals) and their tree equivalents (capped at the effective stack)
  const engineTos = [];
  if (legal.canRaise && legal.maxRaiseTo > Math.max(xh, view.currentBet || 0)) {
    if (!facing) for (const s of SOLVER.betSizes) engineTos.push(snapTo(xh + s * view.pot));
    else engineTos.push(snapTo(Math.max(SOLVER.raiseMult * view.currentBet, 2 * view.currentBet - xh)));
    engineTos.push(legal.maxRaiseTo);
  }
  const treeOf = new Map();
  for (const to of engineTos) {
    const tt = Math.min(to, cap);
    if (!treeOf.has(tt) || to > treeOf.get(tt)) treeOf.set(tt, to); // several legal amounts may cap to one all-in
  }
  const rootAmounts = [...treeOf.keys()].filter((tt) => tt > Math.max(xh, xv));
  const ranges = hero === 0 ? [H, V] : [V, H];
  const res = solveRiver({
    board: view.board,
    ranges,
    pot: P,
    bets,
    cap,
    toAct: hero,
    opened: hero === 1 || facing,
    raisesLeft: legal.canRaise ? 1 : 0,
    minBet: view.bigBlind || 1,
    rootAmounts,
    iterations,
    timeMs,
    include: [hk],
    // realistic river ranges keep ~1000 combos of support (epsilon floors), so only larger budgets (the coach's
    // ~150 ms) can afford them; a bot's 25 ms budget keeps the 700-combo cap
    maxCombos: force ? N_COMBOS : Math.max(SOLVER.maxCombos, Math.floor(timeMs * SOLVER.combosPerMs)),
    table,
    abortSlow: !force,
    abortProjected,
  });
  if (!res) return null;
  const t = res.pos[hk];
  if (t < 0) return null;
  const root = res.root;
  const strat = res.avgStrategy(root, t);
  const q = res.ranges[1 - hero];
  const vals = res.actionValues(root, q);
  const tot = res.compatMass(hero)[t];
  const actions = root.actions.map((a, i) => {
    const kind = a.label === 'allin' ? (facing ? 'raise' : 'bet') : a.label;
    const to = kind === 'bet' || kind === 'raise' ? treeOf.get(a.to) ?? a.to : undefined;
    const ev = tot > 0 ? vals[i][t] / tot + xh : 0;
    return { kind, to, freq: strat[i], ev: kind === 'fold' ? 0 : ev };
  });
  // range-level frequencies and equity of the hero hand (showdown share vs the villain range)
  const rf = res.rangeFreqs(root);
  const rangeFreqs = {};
  rf.forEach((r, i) => {
    const key = actions[i].kind === 'bet' || actions[i].kind === 'raise' ? `${actions[i].kind} ${Math.round(actions[i].to)}` : actions[i].kind;
    rangeFreqs[key] = (rangeFreqs[key] || 0) + r.freq;
  });
  const eq = showdownEquity(view.board, hk, V);
  return {
    actions,
    features: { solver: 'CFR+', combos: res.n, nodes: res.nodes.length, pot: P, cap, rootAmounts: rootAmounts.map((tt) => treeOf.get(tt)) },
    hand: { combo: comboText(hk), equity: eq, sdv: eq, draw: 0, np: 0, realization: 1 },
    rangeFreqs,
    iters: res.iters,
    expl: res.expl,
    ms: res.ms,
    converged: res.converged,
  };
}

/** Showdown equity of combo k against range V on a 5-card board (exact card removal). */
function showdownEquity(board, k, V) {
  const a = COMBO_A[k];
  const b = COMBO_B[k];
  const s = evaluate([a, b, ...board]);
  const used = new Uint8Array(52);
  for (const c of board) used[c] = 1;
  used[a] = 1;
  used[b] = 1;
  let win = 0;
  let tie = 0;
  let tot = 0;
  const h = [0, 0, ...board];
  for (let j = 0; j < N_COMBOS; j++) {
    const w = V[j];
    if (!(w > 0) || used[COMBO_A[j]] || used[COMBO_B[j]]) continue;
    h[0] = COMBO_A[j];
    h[1] = COMBO_B[j];
    const o = evaluate(h);
    tot += w;
    if (s > o) win += w;
    else if (s === o) tie += w;
  }
  return tot > 0 ? (win + 0.5 * tie) / tot : 0.5;
}
