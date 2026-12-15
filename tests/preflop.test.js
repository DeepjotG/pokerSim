// Preflop strategy (src/strategy/preflop.js) on real engine views: spot reconstruction for
// every kind of line a 2-9 handed table produces (including odd lines from weak bots),
// complete per-class strategies, legal action mixes, the stack-depth regimes, antes,
// open-size scaling, facing all-ins, opponent ranges and the gto-design.md reference
// decisions. Chips: small blind 5, big blind 10, so every size used here is a whole chip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../src/game/engine.js';
import { RNG } from '../src/core/rng.js';
import { parseCards } from '../src/core/cards.js';
import { ALL_CLASSES, comboCount } from '../src/core/ranges.js';
import * as C from '../src/strategy/charts.js';
import {
  initStrategy,
  preflopSpot,
  spotFromHistory,
  classStrategy,
  preflopStrategy,
  preflopMix,
  regimeOf,
  seatRange,
  toClassWeights,
} from '../src/strategy/preflop.js';

const BB = 10;
const ix = (l) => ALL_CLASSES.indexOf(l);
const pct = (v) => (100 * ALL_CLASSES.reduce((a, l, i) => a + v[i] * comboCount(l), 0)) / 1326;
const contPct = (s) => pct(s.call.map((x, i) => x + s.raise[i] + s.allin[i]));
const near = (got, want, tol, msg) => assert.ok(Math.abs(got - want) <= tol, `${msg}: got ${got}, want ${want} ± ${tol}`);
const SOURCES = new Set(['CHART', 'NASH_HU', 'JAMFOLD_APPROX', 'HEURISTIC']);

/**
 * A started hand. stacksByPos = {UTG: 8, BB: 30} (bb) overrides single seats: the positions
 * are read from an identical game first (same seed, so the same dealer).
 */
function newHand(n, { stackBB = 100, stacksByPos = null, ante = 0, anteType = 'classic', seed = 7 } = {}) {
  const make = () => new Game({ seats: Array.from({ length: n }, (_, i) => ({ name: `p${i}` })), smallBlind: BB / 2, bigBlind: BB, ante, anteType, startingStack: stackBB * BB, seed });
  let g = make();
  if (stacksByPos) {
    g.startHand();
    const pos = g.hand.positions;
    g = make();
    for (const p of g.players) if (stacksByPos[pos[p.id]] != null) p.stack = Math.round(stacksByPos[pos[p.id]] * BB);
  }
  g.startHand();
  return g;
}

/** Preflop actions in order: 'f' fold, 'c' call or check, 'j' all-in (a call when raising is closed), a number = raise to that many bb. */
function play(g, line) {
  for (const a of line) {
    const L = g.legalActions();
    if (a === 'f') g.act({ type: 'fold' });
    else if (a === 'c') g.act(L.toCall > 0 ? { type: 'call' } : { type: 'check' });
    else if (a === 'j') g.act(L.canRaise ? { type: 'raise', amount: L.maxRaiseTo } : { type: 'call' });
    else g.act({ type: 'raise', amount: Math.round(Number(a) * BB) });
  }
  return g;
}

/** Game, view and spot of the player to act after `line`. */
function at(n, line = [], o = {}) {
  const g = play(newHand(n, o), line);
  const view = g.viewFor(g.current.id);
  return { g, view, spot: preflopSpot(view) };
}

/** preflopMix for `hand` (e.g. 'AhKh') in the spot after `line`. */
function mixFor(n, line, hand, o = {}, mopts = {}) {
  const { view } = at(n, line, o);
  view.hole = parseCards(hand);
  return preflopMix(view, mopts);
}
const freq = (m, type) => m.actions.filter((a) => a.type === type).reduce((s, a) => s + a.freq, 0);

/** Legal-mix invariants for a view. */
function checkMix(m, view, msg) {
  const L = view.legal;
  near(m.actions.reduce((s, a) => s + a.freq, 0), 1, 1e-9, `${msg} frequencies`);
  assert.ok(SOURCES.has(m.source), `${msg} source ${m.source}`);
  assert.ok(Array.isArray(m.reasons) && m.reasons.length > 0 && m.reasons.every((r) => r.kind && r.text), `${msg} reasons`);
  for (const a of m.actions) {
    assert.ok(a.freq >= 0.005, `${msg} tiny action ${a.type}`);
    if (a.type === 'check') assert.ok(L.canCheck, `${msg} check illegal`);
    if (a.type === 'fold') assert.ok(!L.canCheck, `${msg} fold when check is free`);
    if (a.type === 'call') assert.ok(L.toCall > 0, `${msg} call with nothing to call`);
    if (a.type === 'raise' || a.type === 'allin') assert.ok(L.canRaise, `${msg} raise illegal`);
    if (a.type === 'raise') {
      assert.ok(Number.isInteger(a.to) && a.to >= L.minRaiseTo && a.to < L.maxRaiseTo, `${msg} raise to ${a.to} not in [${L.minRaiseTo}, ${L.maxRaiseTo})`);
    }
    if (a.type === 'allin') assert.equal(a.to, L.maxRaiseTo, `${msg} all-in amount`);
  }
}

// [players, line, options, expected spot fields]
const CASES = [
  [6, [], {}, { kind: 'RFI', position: 'UTG', heroKey: 'EP5' }],
  [6, ['f', 'f', 'f'], {}, { kind: 'RFI', position: 'BTN', heroKey: 'BTN' }],
  [6, ['f', 'f', 'f', 'f'], {}, { kind: 'RFI', position: 'SB', heroKey: 'SB' }],
  [9, [], {}, { kind: 'RFI', position: 'UTG', heroKey: 'EP8' }],
  [9, ['f', 'f', 'f'], {}, { kind: 'RFI', position: 'LJ', heroKey: 'EP5' }],
  [8, ['f'], {}, { kind: 'RFI', position: 'UTG+1', heroKey: 'EP6' }],
  [7, [], {}, { kind: 'RFI', position: 'UTG', heroKey: 'EP6' }],
  [3, [], {}, { kind: 'RFI', position: 'BTN', heroKey: 'BTN' }],
  [4, [], {}, { kind: 'RFI', position: 'CO', heroKey: 'CO' }],
  [5, [], {}, { kind: 'RFI', position: 'HJ', heroKey: 'HJ' }],
  [2, [], {}, { kind: 'RFI', position: 'SB', heroKey: 'HU_SB' }],
  [2, ['c'], {}, { kind: 'bbOption', position: 'BB', heroKey: 'HU_BB', limpers: 1 }],
  [6, ['f', 'f', 'f', 'f', 'c'], {}, { kind: 'bbOption', position: 'BB', limpers: 1, toCallBB: 0 }],
  [6, ['c', 'c', 'c', 'c', 'c'], {}, { kind: 'bbOption', limpers: 5 }],
  [6, ['c', 'f', 'f'], {}, { kind: 'vsLimp', position: 'BTN', limpers: 1 }],
  [6, ['f', 'f', 'f', '2.5', 'f'], {}, { kind: 'vsOpen', position: 'BB', openSizeBB: 2.5, openerPos: 'BTN', toCallBB: 1.5, potBB: 4 }],
  [6, ['c', 'f', 'f', '4', 'f'], {}, { kind: 'vsOpen', position: 'BB', limpers: 1, openSizeBB: 4 }],
  [6, ['2.5', 'c', 'f', 'f'], {}, { kind: 'squeeze', position: 'SB', coldCallers: 1 }],
  [9, ['2.5', 'c', 'c', 'f', 'f', 'f', 'f', 'f'], {}, { kind: 'squeeze', position: 'BB', coldCallers: 2 }],
  [4, ['2.5'], {}, { kind: 'vsOpen', position: 'BTN', openerKey: 'CO' }],
  [6, ['2.5', 'f', 'f', 'f', '9', 'f'], {}, { kind: 'vs3bet', position: 'UTG', threeBettorKey: 'SB', facingBB: 9 }],
  [6, ['2.5', 'f', 'f', 'f', '12', 'f', '25'], {}, { kind: 'vs4bet', position: 'SB', raises: 3, facingBB: 25 }],
  [6, ['2.5', 'f', '8', 'f', 'f', 'f', '20'], {}, { kind: 'vs4bet', position: 'CO' }],
  [6, ['2.5', 'f', '8'], {}, { kind: 'other', line: 'cold4bet', position: 'BTN' }],
  [6, ['2.5', '8', '20'], {}, { kind: 'other', line: 'cold5bet', position: 'BTN' }],
  [6, ['2.5', '8', '20', 'f', 'f', 'f'], {}, { kind: 'other', line: 'openerVs4bet', position: 'UTG' }],
  [6, ['2.5', 'c', 'f', 'f', '10', 'f', 'c'], {}, { kind: 'other', line: 'callerVs3bet', position: 'HJ' }],
  [6, ['2.5', 'c', '8', 'f', 'f', 'f', '20'], {}, { kind: 'other', line: 'callerVsReraise', position: 'HJ' }],
  [6, ['c', 'f', 'f', 'f', '4', 'f'], {}, { kind: 'other', line: 'limpRaised', position: 'UTG' }],
  [6, ['c', 'f', 'f', 'f', '4', '12'], {}, { kind: 'other', line: 'limpVsReraise', position: 'UTG' }],
  [6, ['c', 'f', 'f', 'f', '4', 'f', '12'], {}, { kind: 'vs3bet', position: 'SB' }],
  [6, ['2.5', 'f', '8', 'f', 'f', 'f', '20', '45'], {}, { kind: 'other', line: 'vs5bet', position: 'UTG', raises: 4 }],
  [6, ['2', '4', '6', '8', '10', '12', '14'], {}, { kind: 'other', line: 'multiRaise', position: 'HJ', raises: 7 }],
  [6, ['2.5', 'f', '8', 'f', 'f', 'f', '20', 'j'], {}, { kind: 'vsJam', line: 'vs5bet', position: 'UTG', aggressorAllIn: true }],
  [6, ['j'], {}, { kind: 'vsJam', line: 'vsOpen', position: 'HJ', facingBB: 100 }],
  [2, ['j'], { stackBB: 10 }, { kind: 'vsJam', position: 'BB', heroKey: 'HU_BB', effStackBB: 10 }],
  [6, ['2.5', 'j', 'f', 'f', 'f', 'f'], { stacksByPos: { HJ: 3 } }, { kind: 'vsJam', position: 'UTG', canRaise: false, toCallBB: 0.5 }],
  [6, ['f', 'f', 'f', 'j'], { stacksByPos: { SB: 3 } }, { kind: 'vsJam', position: 'SB', heroAllInCall: true, effStackBB: 3 }],
  [6, [], { stackBB: 10 }, { kind: 'RFI', effStackBB: 10 }],
  [6, ['f', 'f', 'f', '2.5', 'f'], { ante: 10, anteType: 'bb' }, { kind: 'vsOpen', position: 'BB', anteTotalBB: 1, potBB: 5, effStackBB: 99 }],
  [6, [], { ante: 1 }, { kind: 'RFI', anteBB: 0.1, anteTotalBB: 0.6 }],
];

test('initStrategy resolves (API symmetry; the matrix decodes synchronously)', async () => {
  assert.equal(await initStrategy(), true);
});

test('spot reconstruction from real engine views covers every kind of line', () => {
  for (const [n, line, o, want] of CASES) {
    const { view, spot } = at(n, line, o);
    const msg = `${n}p [${line.join(' ')}]`;
    assert.equal(spot.street, 'preflop', msg);
    for (const [k, v] of Object.entries(want)) {
      if (typeof v === 'number') near(spot[k], v, 1e-9, `${msg} ${k}`);
      else assert.equal(spot[k], v, `${msg} ${k}: ${spot.label}`);
    }
    if (!('line' in want)) assert.ok(spot.kind === 'other' || spot.kind === 'vsJam' || spot.line === '', `${msg} line '${spot.line}'`);
    // consistency with the engine's own numbers
    assert.equal(spot.seat, view.seat, msg);
    assert.equal(spot.nDealt, n, msg);
    near(spot.toCallBB, Math.min(view.legal.toCall, view.stack) / BB, 1e-9, `${msg} toCall (capped by the stack)`);
    near(spot.potBB, view.pot / BB, 1e-9, `${msg} pot`);
    near(spot.heroStackBB, view.stack / BB, 1e-9, `${msg} stack`);
    assert.equal(spot.canRaise, view.legal.canRaise, `${msg} canRaise`);
    assert.ok(typeof spot.label === 'string' && spot.label.length > 5 && !/undefined|NaN/.test(spot.label), `${msg} label '${spot.label}'`);
    assert.ok(typeof spot.sig === 'string' && spot.sig.length > 0, msg);
    // the replay context is attached but hidden from serialization
    assert.ok(spot._ctx && !Object.keys(spot).includes('_ctx'), `${msg} _ctx`);
  }
  // labels read naturally
  assert.equal(at(6).spot.label, 'UTG first in (100bb effective)');
  assert.equal(at(6, ['f', 'f', 'f', '2.5', 'f']).spot.label, 'BB facing a 2.5bb BTN open (100bb)');
  assert.equal(at(6, ['f', 'f', 'f', 'f', 'c']).spot.label, 'BB option after an SB complete (100bb)');
  assert.equal(at(6, ['2.5', 'j', 'f', 'f', 'f', 'f'], { stacksByPos: { HJ: 3 } }).spot.label, 'UTG facing a 3bb all-in from HJ (0.5bb to call)');
});

test('classStrategy: all 169 classes, each a probability distribution', () => {
  for (const [n, line, o] of CASES) {
    const { spot } = at(n, line, o);
    const cs = classStrategy(spot);
    const labels = Object.keys(cs);
    assert.equal(labels.length, 169);
    for (const l of ALL_CLASSES) {
      const x = cs[l];
      assert.ok(x, `${l} missing`);
      for (const k of ['fold', 'call', 'raise', 'allin']) assert.ok(x[k] >= 0 && x[k] <= 1, `${n}p [${line}] ${l}.${k} = ${x[k]}`);
      near(x.fold + x.call + x.raise + x.allin, 1, 1e-9, `${n}p [${line}] ${l} sum`);
    }
    const s = preflopStrategy(spot);
    assert.ok(SOURCES.has(s.source), s.source);
    assert.ok(['PF', 'S20', 'S40', 'S60', 'BASE', 'DEEP'].includes(s.regime), s.regime);
    assert.equal(s.regime, regimeOf(spot));
    assert.ok(s.chart && typeof s.chart.name === 'string', 'chart name');
    if (pct(s.raise) > 0) assert.ok(s.sizing.raiseToBB > spot.facingBB, `${n}p [${line}] sizing ${s.sizing.raiseToBB}`);
  }
});

test('preflopMix: legal actions and amounts, frequencies sum to 1', () => {
  const hands = ['AhAd', 'KsQs', '7h2c', '5h5d', 'Ah5h', 'JcTd', 'Kh2c'];
  for (const [n, line, o] of CASES) {
    for (const h of hands) {
      const { view } = at(n, line, o);
      view.hole = parseCards(h);
      const m = preflopMix(view);
      checkMix(m, view, `${n}p [${line.join(' ')}] ${h}`);
      assert.equal(m.cls, ALL_CLASSES.find((l) => l === m.cls));
      assert.equal(Object.keys(m.chart.actions).length, 169);
    }
  }
  // malformed / minimal views degrade instead of throwing
  const bare = preflopMix({ hole: parseCards('AhKd'), bigBlind: BB, legal: { toCall: 0, canCheck: true, canRaise: false } });
  near(bare.actions.reduce((s, a) => s + a.freq, 0), 1, 1e-9, 'bare view');
  assert.ok(bare.actions.every((a) => a.type === 'check' || a.type === 'call'));
  assert.doesNotThrow(() => spotFromHistory({}));
  assert.doesNotThrow(() => classStrategy(spotFromHistory({ events: [{ type: 'action', player: 3, action: 'raise', to: 1e9 }], bigBlind: BB, seat: 1 })));
});

test('reference decisions (gto-design preflopCharts / pushFold)', () => {
  // UTG 100bb: AKs opens 2.5bb, 72o folds
  const aks = mixFor(6, [], 'AhKh');
  assert.equal(aks.actions.length, 1);
  assert.deepEqual([aks.actions[0].type, aks.actions[0].to, aks.actions[0].sizeLabel], ['raise', 25, '2.5bb']);
  assert.equal(aks.source, 'CHART');
  assert.deepEqual(mixFor(6, [], '7h2c').actions.map((a) => [a.type, a.freq]), [['fold', 1]]);
  // first-in widths equal the charts' effective widths at 100bb
  for (const [n, line, key] of [[6, [], 'EP5'], [6, ['f'], 'HJ'], [6, ['f', 'f'], 'CO'], [6, ['f', 'f', 'f'], 'BTN'], [6, ['f', 'f', 'f', 'f'], 'SB'], [9, [], 'EP8'], [9, ['f'], 'EP7'], [9, ['f', 'f'], 'EP6'], [2, [], 'HU_SB']]) {
    const s = preflopStrategy(at(n, line).spot);
    near(pct(s.raise), 100 * C.rangePct(C.chartVec(C.RFI[key])), 1e-6, `${key} width`);
  }
  near(pct(preflopStrategy(at(6).spot).raise), 19.5, 0.1, 'UTG 19.5%');
  near(pct(preflopStrategy(at(6, ['f', 'f', 'f']).spot).raise), 47.7, 0.1, 'BTN 47.7%');
  assert.equal(preflopStrategy(at(6, ['f', 'f', 'f', 'f']).spot).sizing.raiseToBB, 3, 'SB opens 3bb');
  // heads-up 10bb: K2o jams (exact Nash), 72o folds; the BB calls A2o, folds K2o
  const k2o = mixFor(2, [], 'Kh2c', { stackBB: 10 });
  assert.equal(k2o.source, 'NASH_HU');
  assert.deepEqual(k2o.actions.map((a) => [a.type, a.freq]), [['allin', 1]]);
  near(k2o.actions[0].evBB, 0.122, 0.01, 'K2o jam margin');
  assert.equal(freq(mixFor(2, [], '7h2c', { stackBB: 10 }), 'fold'), 1);
  const a2o = mixFor(2, ['j'], 'Ah2c', { stackBB: 10 });
  assert.equal(a2o.source, 'NASH_HU');
  assert.equal(freq(a2o, 'call'), 1);
  assert.ok(a2o.actions[0].evBB > 0.5);
  assert.equal(freq(mixFor(2, ['j'], 'Kh2c', { stackBB: 10 }), 'fold'), 1);
  // BB vs a 2.5bb UTG open: value 3-bets to 10bb (4x), J9s defends, 72o folds
  for (const h of ['AhAd', 'KhKd', 'QhQd', 'AhKd', 'AhKh']) {
    const m = mixFor(6, ['2.5', 'f', 'f', 'f', 'f'], h);
    assert.deepEqual(m.actions.map((a) => [a.type, a.to]), [['raise', 100]], h);
  }
  assert.equal(freq(mixFor(6, ['2.5', 'f', 'f', 'f', 'f'], 'Jh9h'), 'call'), 1);
  assert.equal(freq(mixFor(6, ['2.5', 'f', 'f', 'f', 'f'], '7h2c'), 'fold'), 1);
  // BB vs UTG: 3-bet 4.5%, flat 25.8% (design numbers)
  const bbEP = preflopStrategy(at(6, ['2.5', 'f', 'f', 'f', 'f']).spot);
  near(pct(bbEP.raise), 4.5, 0.1, 'BB 3-bet vs EP');
  near(pct(bbEP.call), 25.8, 0.1, 'BB flat vs EP');
  // EP opener vs an in-position 3-bet: continue 8.7%
  near(contPct(preflopStrategy(at(6, ['2.5', 'f', '7.5', 'f', 'f', 'f']).spot)), 8.7, 0.1, 'EP vs IP 3-bet continue');
  // 3-bettor facing a 4-bet from an EP opener: jam KK+/AKs, flat QQ-JJ/AQs/AKo (also out of
  // position at 100bb, an integration change: folding them let any two cards 4-bet profitably),
  // fold the bluffs
  const v4 = preflopStrategy(at(6, ['2.5', 'f', 'f', 'f', '12', 'f', '25']).spot);
  for (const l of ['AA', 'KK', 'AKs']) assert.equal(v4.allin[ix(l)], 1, l);
  for (const l of ['QQ', 'JJ', 'AKo', 'AQs']) assert.equal(v4.call[ix(l)], 1, l);
  assert.equal(v4.fold[ix('65s')], 1);
  // shallower than 80bb nothing flats: QQ/AKo jam, JJ folds
  const v4s = preflopStrategy(at(6, ['2.5', 'f', 'f', 'f', '12', 'f', '25'], { stackBB: 70 }).spot);
  for (const l of ['QQ', 'AKo']) assert.equal(v4s.allin[ix(l)], 1, `${l} at 70bb`);
  assert.equal(v4s.fold[ix('JJ')], 1);
});

test('stack-depth regimes: push/fold, 20/40/60bb sizes, deep stacks', () => {
  const utg = (o) => {
    const { spot } = at(6, [], o);
    return { spot, s: preflopStrategy(spot) };
  };
  // <= 12bb: jam or fold only
  const pf = utg({ stackBB: 10 });
  assert.equal(regimeOf(pf.spot), 'PF');
  assert.equal(pf.s.source, 'JAMFOLD_APPROX');
  assert.equal(pct(pf.s.raise) + pct(pf.s.call), 0);
  near(pct(pf.s.allin), 15.2, 1.5, 'UTG 10bb jam');
  // <= 15bb with an ante of >= 0.1bb is still push/fold; without antes it is S20 (2bb opens)
  assert.equal(regimeOf(utg({ stackBB: 14, ante: 1 }).spot), 'PF');
  const s20 = utg({ stackBB: 14 });
  assert.equal(regimeOf(s20.spot), 'S20');
  assert.equal(s20.s.sizing.raiseToBB, 2);
  const sizes = [[25, 0, 'S40', 2.1], [25, 1, 'S40', 2.2], [50, 0, 'S60', 2.25], [50, 1, 'S60', 2.5], [100, 0, 'BASE', 2.5], [250, 0, 'DEEP', 2.5]];
  for (const [S, ante, reg, size] of sizes) {
    const { spot, s } = utg({ stackBB: S, ante });
    assert.equal(regimeOf(spot), reg, `${S}bb`);
    assert.equal(s.sizing.raiseToBB, size, `${S}bb ante ${ante}`);
    assert.equal(pct(s.call), 0, 'no open-limps');
  }
  // deep: EP opens tighten (19.5% -> ~17.6%)
  near(pct(utg({ stackBB: 250 }).s.raise), 17.6, 0.3, 'UTG 250bb');
  // S20 button: 2bb opens plus first-in jams outside the raising range
  const btn15 = preflopStrategy(at(6, ['f', 'f', 'f'], { stackBB: 15 }).spot);
  assert.ok(pct(btn15.allin) > 0.3 && pct(btn15.raise) > 30, `BTN 15bb raise ${pct(btn15.raise)} jam ${pct(btn15.allin)}`);
  for (let i = 0; i < 169; i++) assert.ok(!(btn15.raise[i] > 0 && btn15.allin[i] > 0 && btn15.raise[i] + btn15.allin[i] > 1 + 1e-9));
  // a raise that would commit >= 40% of the stack becomes an all-in (BB 3-bet at 22bb)
  const shortBB = preflopStrategy(at(6, ['f', 'f', 'f', '2.5', 'f'], { stackBB: 22 }).spot);
  assert.equal(pct(shortBB.raise), 0, 'no small 3-bets at 22bb');
  assert.ok(pct(shortBB.allin) > 5, 're-jams');
});

test('open-size scaling: defence widens vs small opens and narrows vs big ones', () => {
  const bb = (x) => preflopStrategy(at(6, ['f', 'f', 'f', String(x), 'f']).spot);
  const s2 = bb(2);
  const s25 = bb(2.5);
  const s5 = bb(5);
  assert.ok(contPct(s2) > contPct(s25) + 5 && contPct(s25) > contPct(s5) + 5, `${contPct(s2)} / ${contPct(s25)} / ${contPct(s5)}`);
  near(contPct(s25), 100 * C.rangePct(C.vec(C.BB_DEFEND.BTN)), 0.05, '2.5bb = the chart');
  near(s2.notes.chart.m, 1.23, 0.02, 'min-raise multiplier');
  assert.ok(s5.notes.chart.m < 0.8);
  for (const s of [s2, s25, s5]) assert.equal(s.raise[ix('AA')], 1, 'value 3-bets kept');
  // 3-bet sizes follow the open (BB vs BTN 4x)
  assert.deepEqual([s2.sizing.raiseToBB, s25.sizing.raiseToBB, s5.sizing.raiseToBB], [8, 10, 20]);
});

test('antes widen first-in and defending ranges', () => {
  const utg = (o) => pct(preflopStrategy(at(6, [], o).spot).raise);
  const plain = utg({});
  assert.ok(utg({ ante: 1 }) > plain + 1, 'classic 0.1bb ante');
  assert.ok(utg({ ante: 10, anteType: 'bb' }) > utg({ ante: 1 }), 'big-blind ante (1bb of dead money)');
  const def = (o) => preflopStrategy(at(6, ['f', 'f', 'f', '2.5', 'f'], o).spot);
  const withAnte = def({ ante: 10, anteType: 'bb' });
  assert.ok(contPct(withAnte) > contPct(def({})) + 5, 'BB defends wider with antes');
  near(withAnte.notes.chart.m, 1.18, 0.01, 'ante price multiplier');
  // push/fold threshold moves to 15bb with antes, and jams widen
  const jam10 = pct(preflopStrategy(at(6, ['f', 'f'], { stackBB: 10 }).spot).allin);
  const jam10a = pct(preflopStrategy(at(6, ['f', 'f'], { stackBB: 10, ante: 1 }).spot).allin);
  assert.ok(jam10a > jam10 + 2, `CO 10bb jam ${jam10} -> ${jam10a} with antes`);
});

test('facing all-ins: best response vs the estimated jamming range', () => {
  // HJ vs a 100bb UTG open-jam (treated as UTG's raising range, 4 players behind)
  for (const [h, act] of [['AhAd', 'call'], ['KhKd', 'call'], ['QhQd', 'call'], ['7h2c', 'fold']]) {
    const m = mixFor(6, ['j'], h);
    assert.equal(freq(m, act), 1, h);
    assert.equal(m.source, 'JAMFOLD_APPROX');
    assert.equal(m.pushFold.kind, 'call');
  }
  // a 3bb all-in over a 2.5bb open does not reopen the betting: UTG may only call or fold,
  // and needs ~7% equity, so it calls with everything
  for (const h of ['7h2c', 'AhAd']) {
    const { view } = at(6, ['2.5', 'j', 'f', 'f', 'f', 'f'], { stacksByPos: { HJ: 3 } });
    view.hole = parseCards(h);
    const m = preflopMix(view);
    checkMix(m, view, h);
    assert.deepEqual(m.actions.map((a) => a.type), ['call'], h);
  }
  // with a caller in, the same short all-in still leaves UTG closed; a full-raise all-in
  // (4.5bb over 2.5bb) re-opens it and AA isolates the caller instead of calling
  const closed = mixFor(6, ['2.5', 'j', 'c', 'f', 'f', 'f'], 'AhAd', { stacksByPos: { HJ: 3 } });
  assert.equal(closed.spot.canRaise, false);
  assert.deepEqual(closed.actions.map((a) => a.type), ['call']);
  const open = mixFor(6, ['2.5', 'j', 'c', 'f', 'f', 'f'], 'AhAd', { stacksByPos: { HJ: 4.5 } });
  assert.equal(open.spot.canRaise, true);
  assert.equal(freq(open, 'raise') + freq(open, 'allin'), 1);
  // 5-bet jam after 4-betting: AA/KK call, QQ folds vs a KK+-heavy range
  for (const [h, act] of [['AhAd', 'call'], ['KhKd', 'call'], ['QhQd', 'fold'], ['AhKd', 'fold']]) {
    assert.equal(freq(mixFor(6, ['2.5', 'f', '8', 'f', 'f', 'f', '20', 'j'], h), act), 1, h);
  }
  // a 3bb SB facing a button jam calls wide (price 2.5 into 4.5 + the BB behind)
  const sb = preflopStrategy(at(6, ['f', 'f', 'f', 'j'], { stacksByPos: { SB: 3 } }).spot);
  assert.ok(pct(sb.call) > 40, `short SB call ${pct(sb.call)}`);
});

test('odd lines from weak bots degrade to the matrix heuristic, never fold the nuts', () => {
  // limp-reraise: the iso-raiser prices it against the limper's trap-heavy range
  const lrr = (h) => mixFor(6, ['c', 'f', 'f', 'f', '4', 'f', '12'], h);
  assert.equal(lrr('AhAd').source, 'HEURISTIC');
  assert.ok(freq(lrr('AhAd'), 'raise') + freq(lrr('AhAd'), 'allin') === 1);
  assert.equal(freq(lrr('7h2c'), 'fold'), 1);
  // the limper facing an iso-raise
  const lr = (h) => mixFor(6, ['c', 'f', 'f', 'f', '4', 'f'], h);
  assert.ok(freq(lr('AhAd'), 'raise') === 1 && freq(lr('7h2c'), 'fold') === 1);
  // a min-3-bet is priced by equity, not folded by the chart
  const min3 = (h) => mixFor(6, ['2.5', 'f', 'f', 'f', '5', 'f'], h);
  assert.equal(min3('Ah2c').source, 'HEURISTIC');
  assert.ok(freq(min3('Ah2c'), 'call') > 0.5, 'A2o continues vs a min 3-bet');
  assert.ok(freq(min3('7h2c'), 'fold') > 0.9, '72o folds');
  assert.equal(freq(min3('AhAd'), 'raise'), 1);
  // a seven-raise min-raise war
  for (const h of ['AhAd', 'KhKd']) assert.equal(freq(mixFor(6, ['2', '4', '6', '8', '10', '12', '14'], h), 'allin'), 1, h);
  assert.equal(freq(mixFor(6, ['2', '4', '6', '8', '10', '12', '14'], '7h2c'), 'fold'), 1);
  // iso-raise over a limp: squeeze-style sets, 4x + 1bb per limper out of position
  const iso = preflopStrategy(at(6, ['c', 'f', 'f', '4', 'f']).spot);
  assert.match(iso.chart.name, /iso-raise over a limp/);
  assert.equal(iso.sizing.raiseToBB, 17);
  assert.equal(iso.raise[ix('AA')], 1);
  // a 100bb open-jam with an all-in caller already in: AA still calls (multiway all-in)
  const multi = mixFor(9, ['j', 'j'], 'AhAd');
  assert.equal(multi.spot.kind, 'vsJam');
  assert.equal(multi.spot.callers, 1);
  assert.equal(freq(multi, 'call'), 1);
});

test('spotFromHistory replays any seat at any point, also after the hand', () => {
  const g = play(newHand(6), ['2.5', 'f', '8', 'f', 'f', 'f', '20']);
  const view = g.viewFor(g.current.id);
  const live = preflopSpot(view);
  assert.equal(live.kind, 'vs4bet');
  const ctx = { events: view.events, positions: view.positions, players: view.players, bigBlind: BB, ante: 0 };
  const acts = view.events.map((e, k) => ({ e, k })).filter(({ e }) => e.type === 'action');
  const pos = (s) => view.positions[s];
  const kindAt = ({ e, k }) => {
    const sp = spotFromHistory({ ...ctx, seat: e.player, upto: k });
    return `${pos(e.player)}:${sp.kind}${sp.line ? '/' + sp.line : ''}`;
  };
  assert.deepEqual(acts.map(kindAt), ['UTG:RFI', 'HJ:vsOpen', 'CO:vsOpen', 'BTN:other/cold4bet', 'SB:other/cold4bet', 'BB:other/cold4bet', 'UTG:vs3bet']);
  const coSpot = spotFromHistory({ ...ctx, seat: acts[2].e.player, upto: acts[2].k });
  assert.equal(coSpot.openSizeBB, 2.5);
  assert.equal(coSpot.openerPos, 'UTG');
  // finish the hand (CO folds), then rebuild the CO's last decision from the stored log
  g.act({ type: 'fold' });
  assert.equal(g.current, null);
  const h = g.hand;
  const after = spotFromHistory({ events: h.events, positions: h.positions, bigBlind: BB, startStacks: h.startStacks, seat: view.seat, upto: view.events.length });
  assert.equal(after.sig, live.sig);
  assert.equal(after.label, live.label);
});

test('push/fold coach numbers: jam range, hand margin, flip stack', () => {
  const k2o = mixFor(2, [], 'Kh2c', { stackBB: 10 }, { detail: 'full' });
  const pf = k2o.pushFold;
  assert.equal(pf.kind, 'jam');
  assert.equal(pf.source, 'NASH_HU');
  near(pf.jamPct, 0.584, 0.002, 'HU 10bb jam share');
  near(pf.handMarginBB, 0.122, 0.01, 'K2o margin');
  near(pf.flipStackBB, 11.5, 0.5, 'K2o stops jamming above ~11.5bb');
  near(mixFor(2, [], '7h2c', { stackBB: 10 }, { detail: 'full' }).pushFold.flipStackBB, 1.5, 0.5, '72o jams only below ~1.5bb');
  assert.equal(mixFor(2, [], 'Kh2c', { stackBB: 10 }).pushFold.flipStackBB, null, "'fast' detail skips the search");
  const btn = mixFor(6, ['f', 'f', 'f'], 'Ah5c', { stackBB: 10 });
  assert.equal(btn.pushFold.source, 'JAMFOLD_APPROX');
  near(btn.pushFold.jamPct, 0.325, 0.015, 'BTN 10bb jam share');
  assert.ok(btn.pushFold.handMarginBB > 0 && freq(btn, 'allin') === 1);
});

test('opponent ranges: replayed actions, read-view stats, explicit ranges', () => {
  const { spot } = at(6, ['2.5', 'f', 'f', 'f', 'f']);
  const open = seatRange(spot, spot.openerSeat);
  near(open.pct * 100, 19.5, 0.1, 'UTG opening range');
  assert.match(open.desc, /UTG raising range/);
  const { spot: sj } = at(6, ['j']);
  const jam = sj.lastAggressorSeat;
  near(seatRange(sj, jam).pct * 100, 19.5, 0.1, 'a 100bb open-jam falls back to the raising range');
  const stat = (k) => (seat) => (seat === jam ? { rfi: { k, n: 100 }, vpip: { k: k + 5, n: 100 }, pfr: { k, n: 100 } } : null);
  const tight = seatRange(sj, jam, { stats: stat(5) }).pct;
  const loose = seatRange(sj, jam, { stats: stat(60) }).pct;
  assert.ok(tight < 0.1 && loose > 0.4, `tight ${tight} loose ${loose}`);
  const callBase = pct(preflopStrategy(sj).call);
  const callTight = pct(preflopStrategy(sj, { stats: stat(5) }).call);
  const callLoose = pct(preflopStrategy(sj, { stats: stat(60) }).call);
  assert.ok(callTight < callBase && callBase < callLoose, `${callTight} < ${callBase} < ${callLoose}`);
  // an explicit range overrides everything: nothing calls an AA-only jam
  const vsAA = preflopStrategy(sj, { ranges: { [jam]: { AA: 1 } } });
  near(contPct(vsAA), 0, 1e-6, 'continue vs an AA-only jam');
  // range formats
  const w = new Float32Array(1326).fill(0);
  w[0] = 1; // the first combo is a pair of deuces (cards 0 and 1)
  const cw = toClassWeights(w);
  assert.equal(cw[ix('22')], 1);
  assert.equal(pct(cw), (100 * 6) / 1326);
  assert.equal(toClassWeights({ AKs: 0.5 })[ix('AKs')], 0.5);
  assert.equal(toClassWeights(null)[ix('72o')], 1);
});

test('determinism and caching', () => {
  const a = at(6, ['2.5', 'f', 'f', 'f', 'f'], { seed: 3 });
  const b = at(6, ['2.5', 'f', 'f', 'f', 'f'], { seed: 11 });
  assert.equal(a.spot.sig, b.spot.sig);
  assert.equal(preflopStrategy(a.spot), preflopStrategy(b.spot), 'same spot, same cached object');
  assert.notEqual(preflopStrategy(a.spot, { ranges: {} }), preflopStrategy(a.spot), 'opts.ranges bypasses the cache');
  a.view.hole = parseCards('Jh9h');
  b.view.hole = parseCards('Jh9h');
  assert.deepEqual(preflopMix(a.view).actions, preflopMix(b.view).actions);
  assert.ok(!JSON.stringify(a.spot).includes('_ctx'));
});

test('seeded fuzz: random 2-9 handed lines never throw and stay legal', () => {
  const rng = new RNG(20261215);
  let decisions = 0;
  const kinds = new Set();
  for (let hand = 0; hand < 50; hand++) {
    const n = 2 + rng.int(8);
    const ante = [0, 0, 1, 2][rng.int(4)];
    const g = new Game({ seats: Array.from({ length: n }, (_, i) => ({ name: `p${i}` })), smallBlind: BB / 2, bigBlind: BB, ante, anteType: ante && rng.int(3) === 0 ? 'bb' : 'classic', startingStack: 1000, seed: 500 + hand });
    for (const p of g.players) p.stack = [4, 9, 14, 25, 45, 100, 180][rng.int(7)] * BB + rng.int(30);
    g.startHand();
    for (let guard = 0; g.current && g.hand.street === 'preflop' && guard < 30; guard++) {
      const view = g.viewFor(g.current.id);
      const m = preflopMix(view);
      const spot = preflopSpot(view);
      checkMix(m, view, `hand ${hand} ${spot.label}`);
      assert.equal(spot.canRaise, view.legal.canRaise, `hand ${hand} ${spot.label}: re-opening rule`);
      assert.ok(Math.abs(spot.toCallBB - view.legal.callAmount / BB) < 1e-9, `hand ${hand} ${spot.label}: to call`);
      assert.ok(!m.reasons.some((r) => /unavailable|fallback after error/.test(r.text)), `hand ${hand}: ${m.reasons.map((r) => r.text).join(' | ')}`);
      kinds.add(spot.kind);
      decisions++;
      const L = view.legal;
      const u = rng.next();
      let act;
      if (u < 0.3) act = L.toCall > 0 ? { type: 'fold' } : { type: 'check' };
      else if (u < 0.6 || !L.canRaise) act = L.toCall > 0 ? { type: 'call' } : { type: 'check' };
      else if (u < 0.72) act = { type: 'raise', amount: L.minRaiseTo };
      else if (u < 0.82) act = { type: 'raise', amount: L.maxRaiseTo };
      else {
        const pick = m.actions[rng.int(m.actions.length)];
        act = pick.type === 'raise' || pick.type === 'allin' ? { type: 'raise', amount: pick.to } : { type: pick.type };
      }
      if (act.type === 'raise') act.amount = Math.min(Math.max(Math.ceil(act.amount), Math.ceil(L.minRaiseTo)), L.maxRaiseTo);
      g.act(act);
    }
  }
  assert.ok(decisions > 150, `${decisions} decisions`);
  for (const k of ['RFI', 'vsOpen', 'vsJam']) assert.ok(kinds.has(k), k);
});
