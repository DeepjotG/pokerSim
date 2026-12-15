// Jam/fold extensions: the generalized
// two-player game reproduces pushfold.js, the multiway first-in approximation matches the
// reference widths, and the facing-a-jam best response matches the worked example.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_CLASSES, comboCount } from '../src/core/ranges.js';
import { solvePushFold, pushFoldChart } from '../src/strategy/pushfold.js';
import {
  equityMatrix,
  equitiesVsRange,
  equityVsRange,
  toWeights,
  solveJamGame,
  solveJamFold,
  solveFirstIn,
  callVsJam,
  huPushFold,
  RUNTIME_TARGET,
  RUNTIME_ITERATIONS,
} from '../src/strategy/jamfold.js';

const ix = (l) => ALL_CLASSES.indexOf(l);
const share = (w) => ALL_CLASSES.reduce((a, l, i) => a + w[i] * comboCount(l), 0) / 1326;
const near = (got, want, tol, msg) => assert.ok(Math.abs(got - want) <= tol, `${msg}: got ${got}, want ${want} ± ${tol}`);

test('matrix helpers: equity vs a range, weight formats', () => {
  const E = equityMatrix();
  assert.equal(E.length, 169 * 169);
  near(equityVsRange('AA', 'KK'), 0.8198, 0.004, 'AA vs KK');
  near(equityVsRange('KK', 'AA'), 1 - 0.8198, 0.004, 'KK vs AA');
  // vs any two cards: AA ~85%, 72o ~35%
  near(equityVsRange('AA', null), 0.852, 0.01, 'AA vs random');
  near(equityVsRange('72o', null), 0.346, 0.01, '72o vs random');
  const { equity, weight } = equitiesVsRange('QQ+, AKs');
  assert.equal(equity.length, 169);
  assert.ok(weight[ix('AA')] > 0 && weight[ix('22')] > 0);
  // AA blocks AA: its weight vs {QQ+, AKs} is lower than 22's
  assert.ok(weight[ix('AA')] < weight[ix('22')]);
  const w = toWeights({ AA: 1, KK: 0.5 });
  assert.equal(w[ix('AA')], 1);
  assert.equal(w[ix('KK')], 0.5);
  assert.equal(w[ix('QQ')], 0);
  assert.equal(toWeights(null)[ix('72o')], 1);
});

test('solveJamFold with priors = 1 and a 1.5bb pot reproduces solvePushFold (per-player risk)', () => {
  const eq = equityMatrix();
  for (const S of [5, 10, 15, 20]) {
    const ref = solvePushFold(eq, S);
    // SB adds S - 0.5, BB adds S - 1, so the called pot is 2S
    const r = solveJamFold({ pot: 1.5, jamCost: S - 0.5, callCost: S - 1, risk: S - 0.5, target: 2e-5, iterations: 4000 });
    near(r.jamPct * 100, ref.pushPct * 100, 0.3, `${S}bb jam%`);
    near(r.callPct * 100, ref.callPct * 100, 0.3, `${S}bb call%`);
    assert.ok(r.exploitability < 2e-5 * 1.0001 || r.iterations === 4000);
    // the EV margins agree with pushfold's exact gains for clear hands
    for (const l of ['AA', 'K2o', '72o']) near(r.jamEV[ix(l)], ref.pushGain[l], 0.02, `${S}bb ${l} jam gain`);
  }
});

test('first-in from the SB of a 6-max table equals the heads-up solution', () => {
  const hu = pushFoldChart(equityMatrix(), 10);
  const fi = solveFirstIn(null, { nDealt: 6, seatIdx: 4, stacks: 10, target: 3e-5, iterations: 3000 });
  assert.equal(fi.source, 'JAMFOLD_APPROX');
  near(fi.jamPct * 100, hu.pushPct * 100, 0.3, 'SB jam%');
  near(fi.callers[0].callPct * 100, hu.callPct * 100, 0.3, 'BB call%');
  // heads-up with equal stacks is routed to the exact chart
  const h = solveFirstIn(null, { nDealt: 2, seatIdx: 0, stacks: 10 });
  assert.equal(h.source, 'NASH_HU');
  assert.equal(h.jamPct, hu.pushPct);
  near(h.jamEV[ix('K2o')], hu.pushGain.K2o, 1e-12, 'K2o gain');
  assert.ok(h.callers[0].callEV, 'exact callGain vector');
});

test('multiway first-in reference widths, monotone toward the button', () => {
  const six = [15.2, 19.4, 24.9, 32.5];
  const got = [];
  for (let p = 0; p < 4; p++) {
    const r = solveFirstIn(null, { nDealt: 6, seatIdx: p, stacks: 10 });
    got.push(r.jamPct * 100);
    near(r.jamPct * 100, six[p], 1.5, `6-max 10bb seat ${p}`);
  }
  for (let p = 1; p < got.length; p++) assert.ok(got[p] > got[p - 1], 'wider toward the button');
  const nine = solveFirstIn(null, { nDealt: 9, seatIdx: 0, stacks: 10 });
  near(nine.jamPct * 100, 9.2, 1.5, '9-max UTG 10bb');
  // 15bb 6-max reference: UTG 10.6, BTN 27.3
  near(solveFirstIn(null, { nDealt: 6, seatIdx: 0, stacks: 15 }).jamPct * 100, 10.6, 1.5, '6-max UTG 15bb');
  near(solveFirstIn(null, { nDealt: 6, seatIdx: 3, stacks: 15 }).jamPct * 100, 27.3, 1.5, '6-max BTN 15bb');
  // 9-max LJ plays the same game as 6-max UTG (5 players behind): one cached solve
  const lj = solveFirstIn(null, { nDealt: 9, seatIdx: 3, stacks: 10 });
  const utg6 = solveFirstIn(null, { nDealt: 6, seatIdx: 0, stacks: 10 });
  assert.equal(lj.jamPct, utg6.jamPct);
  assert.deepEqual(lj.callers.map((c) => c.seatIdx), [4, 5, 6, 7, 8]);
  assert.deepEqual(utg6.callers.map((c) => c.seatIdx), [1, 2, 3, 4, 5]);
});

test('antes and short callers change the first-in ranges in the right direction', () => {
  const plain = solveFirstIn(null, { nDealt: 6, seatIdx: 2, stacks: 10 }).jamPct;
  const ante = solveFirstIn(null, { nDealt: 6, seatIdx: 2, stacks: 10, ante: 0.125 }).jamPct;
  assert.ok(ante > plain + 0.02, `antes widen the CO jam range (${plain} -> ${ante})`);
  // a 3bb big blind can call anything: the jam range tightens to hands that beat a random hand
  const shortBB = solveFirstIn(null, { nDealt: 6, seatIdx: 3, stacks: [10, 10, 10, 10, 10, 3] });
  const normal = solveFirstIn(null, { nDealt: 6, seatIdx: 3, stacks: 10 });
  assert.equal(shortBB.callers.length, 2);
  assert.ok(shortBB.callers[1].callPct > normal.callers[1].callPct, 'short BB calls wider');
});

test('solveJamGame: deterministic, callers best-respond, priors restrict the jammer', () => {
  const game = { pot: 3.5, jamCost: 15, callers: [{ cost: 14.5, risk: 15 }, { cost: 14, risk: 15 }, { prior: 'TT+, AQs+, AKo', cost: 12.5, risk: 15 }] };
  const a = solveJamGame({ ...game, target: 1e-3, iterations: 300 });
  const b = solveJamGame({ ...game, target: 1e-3, iterations: 300 });
  assert.deepEqual(Array.from(a.jam), Array.from(b.jam));
  assert.equal(a.iterations, b.iterations);
  assert.ok(a.jam[ix('AA')] > 0.99 && a.jam[ix('72o')] < 0.01);
  // a caller only ever calls with classes whose call EV is positive (up to mixing at the edge)
  for (let g = 0; g < a.calls.length; g++) {
    for (let j = 0; j < 169; j++) if (a.calls[g][j] > 0.9) assert.ok(!(a.callEV[g][j] < -0.05), `group ${g} class ${ALL_CLASSES[j]}`);
  }
  // callPcts are shares of each caller's own prior: the TT+/AQs+/AKo caller calls a large part of it
  assert.equal(a.callPcts.length, 3);
  assert.ok(a.callPcts[2] > a.callPcts[0], `${a.callPcts[2]} vs ${a.callPcts[0]}`);
  assert.ok(a.calls[2][ix('AA')] > 0.99);
  const r = solveJamGame({ jamPrior: 'QQ+, AKs', pot: 3, jamCost: 20, callers: [{ cost: 19, risk: 20 }] });
  assert.ok(r.jam[ix('AA')] > 0.99);
  near(r.jamPct, 1, 0.02, 'a premium prior jams everything');
});

test('call vs jam: 100bb 4-bet pot (needs 38.7%) vs QQ+/AK', () => {
  const r = callVsJam({ jamRange: 'QQ+, AKs, AKo', pot: 123.5, toCall: 78, softness: 0 });
  near(r.required, 78 / 201.5, 1e-12, 'required equity');
  near(r.equity[ix('AA')], 0.841, 0.01, 'AA');
  near(r.equity[ix('KK')], 0.572, 0.01, 'KK');
  near(r.equity[ix('QQ')], 0.402, 0.008, 'QQ');
  near(r.equity[ix('AKs')], 0.419, 0.008, 'AKs');
  near(r.equity[ix('JJ')], 0.363, 0.008, 'JJ');
  near(r.equity[ix('AQs')], 0.286, 0.01, 'AQs');
  for (const l of ['AA', 'KK', 'QQ', 'AKs']) assert.equal(r.call[ix(l)], 1, `${l} calls`);
  for (const l of ['JJ', 'TT', 'AQs', '72o']) assert.equal(r.call[ix(l)], 0, `${l} folds`);
  // EV is pure pot arithmetic: equity x (pot + call) - call
  near(r.evCall[ix('QQ')], r.equity[ix('QQ')] * 201.5 - 78, 1e-9, 'QQ EV');
  // a player behind raises the bar; overcallers multiply equities (more folds)
  const behind = callVsJam({ jamRange: 'QQ+, AKs, AKo', pot: 123.5, toCall: 78, extraReq: 0.03, softness: 0 });
  assert.equal(behind.call[ix('QQ')], 0);
  const multi = callVsJam({ jamRange: 'QQ+, AKs, AKo', pot: 201.5, toCall: 78, others: ['TT+, AQs+'] });
  assert.ok(multi.equity[ix('KK')] < r.equity[ix('KK')]);
});

test('huPushFold exposes the exact chart and gains in vector form', () => {
  const h = huPushFold(10);
  const ref = pushFoldChart(equityMatrix(), 10);
  assert.equal(h.jamPct, ref.pushPct);
  assert.equal(h.call[ix('A2o')], ref.call.A2o);
  near(h.jamEV[ix('AA')], ref.pushGain.AA, 1e-12, 'AA gain');
  near(h.callEV[ix('A2o')], ref.callGain.A2o, 1e-12, 'A2o call gain');
  // robust 10bb anchors
  for (const l of ['AA', '22', 'A2o', 'K2s', 'K2o', '96s', '54s']) assert.ok(h.jam[ix(l)] > 0.99, `${l} jams`);
  for (const l of ['72o', '32o', 'Q5o']) assert.ok(h.jam[ix(l)] < 0.01, `${l} folds`);
});

test('runtime first-in solves are fast and cached', () => {
  solveFirstIn(null, { nDealt: 7, seatIdx: 0, stacks: 9.5 }); // JIT warm-up
  const times = [];
  for (const [n, p, S] of [[6, 0, 11], [6, 1, 11], [6, 2, 11], [6, 3, 11], [9, 0, 7], [9, 1, 7], [8, 2, 14]]) {
    const t = performance.now();
    const c0 = process.cpuUsage();
    const r = solveFirstIn(null, { nDealt: n, seatIdx: p, stacks: S });
    const cpu = process.cpuUsage(c0);
    times.push(Math.min(performance.now() - t, (cpu.user + cpu.system) / 1000)); // CPU time: no wait for a core
    assert.ok(r.iterations <= RUNTIME_ITERATIONS);
    assert.ok(r.exploitability < RUNTIME_TARGET || r.iterations === RUNTIME_ITERATIONS);
  }
  const mean = times.reduce((a, x) => a + x, 0) / times.length;
  assert.ok(mean < 60, `mean ${mean.toFixed(1)} ms`);
  assert.ok(Math.max(...times) < 250, `max ${Math.max(...times).toFixed(1)} ms`);
  // a cache hit hands back the stored arrays (and the stored solve time): no clock needed to tell it from a new solve
  const again = { nDealt: 6, seatIdx: 0, stacks: 11 };
  const [h1, h2] = [solveFirstIn(null, again), solveFirstIn(null, again)];
  assert.ok(h1.jam === h2.jam && h1.jamEV === h2.jamEV && h1.ms === h2.ms, 'cache hit');
  // stacks snap to the 0.5bb grid: 11.1bb reuses the 11bb solve
  assert.equal(solveFirstIn(null, { nDealt: 6, seatIdx: 0, stacks: 11.1 }).jamPct, solveFirstIn(null, { nDealt: 6, seatIdx: 0, stacks: 11 }).jamPct);
});
