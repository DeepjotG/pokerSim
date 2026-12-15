// River solver (vector CFR+ on an abstracted heads-up river tree): toy-game theory values, convergence on a
// realistic river (and the deterministic projected early stop), valid strategies, and the postflop.js integration
// (time box with heuristic fallback, fixed iteration cap).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCards } from '../src/core/cards.js';
import { parseRange } from '../src/core/ranges.js';
import { N_COMBOS, COMBO_A, COMBO_B, fromRange, fromClasses } from '../src/strategy/combos.js';
import { solveRiver } from '../src/strategy/riversolver.js';
import { postflopMix } from '../src/strategy/postflop.js';

const TOY_BOARD = parseCards('AsKsQd7h2c');
const POLAR = fromRange('JT, 65'); // JT = Broadway (nuts), 65 = six high (air)
const CATCHER = fromRange('99'); // beats air, loses to the nuts
const isNut = (k) => COMBO_A[k] >> 2 === 9 || COMBO_B[k] >> 2 === 9 || COMBO_A[k] >> 2 === 8;

/** OOP bet frequency of nuts / bluff share of the bets at the root, and IP's call frequency facing the bet. */
function toyStats(res) {
  const root = res.root;
  const bi = root.actions.findIndex((a) => a.label !== 'check');
  let nutBet = 0;
  let nutW = 0;
  let airBet = 0;
  for (let t = 0; t < res.n; t++) {
    const w = res.ranges[0][t];
    if (!w) continue;
    const p = res.avgStrategy(root, t)[bi];
    if (isNut(res.ids[t])) {
      nutBet += w * p;
      nutW += w;
    } else airBet += w * p;
  }
  const facing = root.actions[bi].child;
  const ci = facing.actions.findIndex((a) => a.label === 'call');
  let call = 0;
  let w1 = 0;
  for (let t = 0; t < res.n; t++) {
    const w = res.ranges[1][t];
    if (!w) continue;
    call += w * res.avgStrategy(facing, t)[ci];
    w1 += w;
  }
  return { nutBet: nutBet / nutW, bluffShare: airBet / (airBet + nutBet), call: call / w1 };
}

test('toy game, pot-size bet: bluff share 1/3, call 1/2, exploitability < 0.1% of the pot', () => {
  const res = solveRiver({ board: TOY_BOARD, ranges: [POLAR, CATCHER], pot: 10, cap: 10, betSizes: [1], allIn: false, raisesLeft: 0, iterations: 2000, targetExpl: 0 });
  const s = toyStats(res);
  assert.equal(res.iters, 2000);
  assert.ok(s.nutBet > 0.99, `nuts bet ${s.nutBet}`);
  assert.ok(Math.abs(s.bluffShare - 1 / 3) <= 0.005, `bluff share ${s.bluffShare}`);
  assert.ok(Math.abs(s.call - 0.5) <= 0.01, `call ${s.call}`);
  assert.ok(res.expl < 0.001, `exploitability ${res.expl}`);
});

test('toy game, half-pot bet: bluff share 25%, call 66.7%', () => {
  const res = solveRiver({ board: TOY_BOARD, ranges: [POLAR, CATCHER], pot: 10, cap: 50, betSizes: [0.5], allIn: false, raisesLeft: 0, iterations: 2000, targetExpl: 0 });
  const s = toyStats(res);
  assert.ok(Math.abs(s.bluffShare - 0.25) <= 0.005, `bluff share ${s.bluffShare}`);
  assert.ok(Math.abs(s.call - 2 / 3) <= 0.01, `call ${s.call}`);
});

test('realistic ~400-combo river (full tree: 33% / 75% / all-in, one raise) reaches < 1% pot within 100 iterations', () => {
  const board = parseCards('Kh7d2c5s9h');
  const ip = fromRange('22+, A2s+, K2s+, Q8s+, J8s+, T8s+, 97s+, 86s+, 75s+, 64s+, 54s, A2o+, K8o+, QTo+, JTo');
  const oop = fromRange('TT-22, AJs-A2s, KQs-K2s, QJs-Q8s, JTs-J8s, T9s-T8s, 98s-97s, 87s-86s, 76s-75s, 65s-64s, 54s, AQo-A8o, KQo-K9o, QJo-QTo, JTo');
  const res = solveRiver({ board, ranges: [oop, ip], pot: 20, cap: 90, iterations: 100, targetExpl: 0.01 });
  assert.ok(res.n >= 380 && res.n <= 450, `combos ${res.n}`);
  assert.equal(res.nodes.length, 12, 'OOP 4 actions, IP 4 after a check, fold/call/raise facing bets, fold/call facing raises');
  assert.ok(res.iters <= 100 && res.expl < 0.01, `${res.iters} iterations, exploitability ${res.expl}`);
  assert.ok(res.converged);
  assert.ok(res.checkStrategies(), 'every node strategy is a probability vector');
  const f = res.rangeFreqs(res.root);
  assert.ok(Math.abs(f.reduce((s, x) => s + x.freq, 0) - 1) < 1e-9);

  // abortProjected (the coach's fixed-iteration mode): a run that will converge is left alone; a target the 1/T
  // projection cannot reach by the cap stops at the first check from iteration 30 on, deterministically
  const kept = solveRiver({ board, ranges: [oop, ip], pot: 20, cap: 90, iterations: 100, targetExpl: 0.01, abortProjected: true });
  assert.ok(kept.converged && !kept.aborted && kept.iters === res.iters);
  const hopeless = solveRiver({ board, ranges: [oop, ip], pot: 20, cap: 90, iterations: 100, targetExpl: 0.0005, abortProjected: true });
  assert.ok(hopeless.aborted && !hopeless.converged, `aborted ${hopeless.aborted} after ${hopeless.iters}`);
  assert.ok(hopeless.iters >= 30 && hopeless.iters < 100 && hopeless.iters % 10 === 0, `stopped at ${hopeless.iters}`);
  const again = solveRiver({ board, ranges: [oop, ip], pot: 20, cap: 90, iterations: 100, targetExpl: 0.0005, abortProjected: true });
  assert.equal(again.iters, hopeless.iters);
});

test('subgame from a facing-bet node: indifferent bluff-catcher, values in chips', () => {
  // IP holds 99 facing a pot-size all-in from a balanced range (nuts 1 : air 0.5): calling and folding are worth ~0
  const V = new Float32Array(N_COMBOS);
  for (let k = 0; k < N_COMBOS; k++) if (POLAR[k]) V[k] = isNut(k) ? 1 : 0.5;
  const res = solveRiver({ board: TOY_BOARD, ranges: [V, CATCHER], pot: 10, bets: [10, 0], cap: 10, toAct: 1, iterations: 200, targetExpl: 0 });
  assert.deepEqual(res.root.actions.map((a) => a.label), ['fold', 'call'], 'no raise over an all-in');
  const vals = res.actionValues(res.root, res.ranges[0]);
  const tot = res.compatMass(1);
  for (let t = 0; t < res.n; t++) {
    if (!res.ranges[1][t]) continue;
    const ci = vals[1][t] / tot[t];
    const fi = vals[0][t] / tot[t];
    assert.ok(Math.abs(fi - 0) < 1e-9, 'folding loses nothing beyond the river start');
    assert.ok(Math.abs(ci) < 0.05, `call value ${ci}`);
  }
});

// ---------------------------------------------------------------- postflop.js integration

const BTN = fromRange('22+, A2s+, K2s+, Q4s+, J6s+, T6s+, 95s+, 85s+, 74s+, 63s+, 53s+, 43s, A2o+, K8o+, Q9o+, J9o+, T9o');
const BB_CONTINUE = parseRange('22+, A2s+, K2s+, Q2s+, J3s+, T4s+, 94s+, 84s+, 73s+, 62s+, 52s+, 42s+, 32s, A2o+, K5o+, Q8o+, J8o+, T8o+, 97o+, 86o+, 76o, 65o');
const BB_3BET = parseRange('99+, ATs+, KTs+, QJs, AJo+, KQo, A5s-A2s, K9s-K6s, Q9s-Q8s, J8s, T8s, 97s, 86s, 75s, 64s, 53s');
const BB_FLAT = fromClasses([...BB_CONTINUE].filter((l) => !BB_3BET.has(l)));

let hands = 0;
/** Heads-up river view: seat 0 = button (IP), seat 1 = big blind (OOP); pot 40 before the river, 180 behind. */
function riverView({ board, hole, hero, actions = [], stacks = [180, 180] }) {
  const b = parseCards(board);
  const bets = [0, 0];
  const st = [...stacks];
  let pot = 40;
  const events = [
    { type: 'post', player: 0, kind: 'sb', amount: 1 },
    { type: 'post', player: 1, kind: 'bb', amount: 2 },
    { type: 'action', street: 'preflop', player: 0, action: 'raise', amount: 5, to: 6, toCall: 1, potBefore: 3, allIn: false },
    { type: 'action', street: 'preflop', player: 1, action: 'call', amount: 4, to: 6, toCall: 4, potBefore: 9, allIn: false },
    { type: 'street', street: 'flop', board: b.slice(0, 3), pot: 12 },
    { type: 'street', street: 'turn', board: b.slice(0, 4), pot: 40 },
    { type: 'street', street: 'river', board: b, pot: 40 },
  ];
  let current = 0;
  for (const [seat, action, to] of actions) {
    const toCall = current - bets[seat];
    const potBefore = pot;
    const amount = action === 'check' ? 0 : to - bets[seat];
    st[seat] -= amount;
    bets[seat] += amount;
    pot += amount;
    if (action !== 'check') current = to;
    events.push({ type: 'action', street: 'river', player: seat, toCall, potBefore, action, amount, to: bets[seat], allIn: st[seat] === 0 });
  }
  const toCall = current - bets[hero];
  const legal = { player: hero, toCall, canCheck: toCall === 0, callAmount: Math.min(toCall, st[hero]), canRaise: st[hero] > toCall && st[1 - hero] > 0, minRaiseTo: Math.min(current + Math.max(2, current), st[hero] + bets[hero]), maxRaiseTo: st[hero] + bets[hero], isBet: current === 0, pot };
  const players = [0, 1].map((id) => ({ id, name: `p${id}`, stack: st[id], bet: bets[id], contributed: 0, inHand: true, folded: false, allIn: st[id] === 0, position: id === 0 ? 'SB' : 'BB' }));
  return { seat: hero, handId: `river-test:${++hands}`, handNumber: hands, hole: parseCards(hole), board: b, street: 'river', pot, stack: st[hero], bet: bets[hero], currentBet: current, bigBlind: 2, raisesThisStreet: actions.filter((a) => a[1] !== 'check').length, opponents: 1, legal, isDealer: hero === 0, position: hero === 0 ? 'SB' : 'BB', positions: { 0: 'SB', 1: 'BB' }, ante: 0, dealer: 0, sbSeat: 0, bbSeat: 1, potBeforeStreet: 40, lastRaiseSize: 2, players, events };
}

function assertLegal(res, view) {
  const L = view.legal;
  assert.ok(Math.abs(res.actions.reduce((s, a) => s + a.freq, 0) - 1) < 1e-9);
  for (const a of res.actions) {
    assert.ok(Number.isFinite(a.ev));
    if (a.to !== undefined) assert.ok(a.to >= L.minRaiseTo && a.to <= L.maxRaiseTo && Number.isInteger(a.to), `amount ${a.to}`);
    if (a.type === 'check') assert.ok(L.canCheck);
    if (a.type === 'call' || a.type === 'fold') assert.ok(L.toCall > 0);
  }
}

test('postflopMix uses the solver on heads-up rivers when it converges in budget, else the heuristic', () => {
  // The routing is checked with budgets that do not depend on machine load: a fixed iteration count (the coach's
  // deterministic path, advisor COACH.solverIterations = 80) and a generous wall-clock budget (these rivers converge
  // in ~10-30 ms when idle; a 150 ms budget failed under the parallel full suite).
  // IP after a check
  const v1 = riverView({ board: 'QhJhTd4c2s', hole: 'AdKc', hero: 0, actions: [[1, 'check']] });
  const r1 = postflopMix({ view: v1, heroRange: BTN, villainRanges: [{ seat: 1, range: BB_FLAT }], timeBudgetMs: 2000 });
  assert.equal(r1.source, 'RIVER_SOLVER');
  assert.ok(r1.details.solver.converged && r1.details.solver.expl < 0.01);
  assertLegal(r1, v1);
  const r1f = postflopMix({ view: v1, heroRange: BTN, villainRanges: [{ seat: 1, range: BB_FLAT }], solverIterations: 80 });
  assert.equal(r1f.source, 'RIVER_SOLVER');
  assert.deepEqual(r1f.actions, postflopMix({ view: v1, heroRange: BTN, villainRanges: [{ seat: 1, range: BB_FLAT }], solverIterations: 80 }).actions, 'a fixed iteration count is deterministic');
  // OOP facing a 75% pot bet (the solver root offers fold / call / one raise)
  const v2 = riverView({ board: 'Kh7d2c5s9h', hole: 'Kc9c', hero: 1, actions: [[1, 'check'], [0, 'bet', 30]] });
  const r2 = postflopMix({ view: v2, heroRange: BB_FLAT, villainRanges: [{ seat: 0, range: BTN }], timeBudgetMs: 2000 });
  assert.equal(r2.source, 'RIVER_SOLVER');
  assertLegal(r2, v2);
  const fold = r2.actions.find((a) => a.type === 'fold');
  if (fold) assert.equal(fold.ev, 0);
  // the heuristic answers when the solver is off or the budget is too small
  assert.equal(postflopMix({ view: v1, heroRange: BTN, villainRanges: [{ seat: 1, range: BB_FLAT }], solver: 'off' }).source, 'HEURISTIC');
  assert.equal(postflopMix({ view: v1, heroRange: BTN, villainRanges: [{ seat: 1, range: BB_FLAT }], timeBudgetMs: 2 }).source, 'HEURISTIC');
});
