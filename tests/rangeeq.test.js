// Range engine: combo indexing, range helpers, street tables and sweeps (exact card removal).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCards, handClass } from '../src/core/cards.js';
import { ALL_CLASSES, parseRange } from '../src/core/ranges.js';
import { evaluate } from '../src/core/evaluator.js';
import { calcEquity } from '../src/core/equity.js';
import { RNG } from '../src/core/rng.js';
import {
  N_COMBOS,
  COMBO_A,
  COMBO_B,
  CLASS_OF,
  comboIndex,
  fromClassWeights,
  fromRange,
  fromClasses,
  toCombos,
  grid169,
  rangePct,
  ess,
  mass,
  softTop,
} from '../src/strategy/combos.js';
import { buildStreetTable, sweep, sweepMulti, rangeAverage, scoreCombos, getStreetTable, ensureCombos, nowTable } from '../src/strategy/streettable.js';

const BTN = fromRange('22+, A2s+, K2s+, Q4s+, J6s+, T6s+, 95s+, 85s+, 74s+, 63s+, 53s+, 43s, A2o+, K8o+, Q9o+, J9o+, T9o');
const BB_CONTINUE = parseRange('22+, A2s+, K2s+, Q2s+, J3s+, T4s+, 94s+, 84s+, 73s+, 62s+, 52s+, 42s+, 32s, A2o+, K5o+, Q8o+, J8o+, T8o+, 97o+, 86o+, 76o, 65o');
const BB_3BET = parseRange('99+, ATs+, KTs+, QJs, AJo+, KQo, A5s-A2s, K9s-K6s, Q9s-Q8s, J8s, T8s, 97s, 86s, 75s, 64s, 53s');
const BB_FLAT = fromClasses([...BB_CONTINUE].filter((l) => !BB_3BET.has(l)));

const shares = (k, m) => COMBO_A[k] === COMBO_A[m] || COMBO_A[k] === COMBO_B[m] || COMBO_B[k] === COMBO_A[m] || COMBO_B[k] === COMBO_B[m];

test('combo index: fixed points, bijection, class mapping', () => {
  assert.equal(N_COMBOS, 1326);
  assert.equal(comboIndex(0, 1), 0);
  assert.equal(comboIndex(0, 51), 50);
  assert.equal(comboIndex(1, 2), 51);
  assert.equal(comboIndex(50, 51), 1325);
  assert.equal(comboIndex(51, 50), 1325, 'order of the cards does not matter');
  assert.equal(comboIndex(7, 7), -1);
  const seen = new Set();
  for (let a = 0; a < 52; a++) {
    for (let b = a + 1; b < 52; b++) {
      const k = comboIndex(a, b);
      assert.ok(k >= 0 && k < N_COMBOS);
      assert.ok(!seen.has(k));
      seen.add(k);
      assert.equal(COMBO_A[k], a);
      assert.equal(COMBO_B[k], b);
      assert.equal(ALL_CLASSES[CLASS_OF[k]], handClass(a, b));
    }
  }
  assert.equal(seen.size, N_COMBOS);
});

test('range helpers: class weights, combos, grid, percentages, ESS', () => {
  const r = fromClassWeights({ AA: 1, AKs: 0.5, '72o': 0.25 });
  assert.equal(mass(r), 6 + 2 + 3);
  const [c1, c2] = parseCards('AhAd');
  assert.equal(r[comboIndex(c1, c2)], 1);
  // dead cards remove combos (card removal at query time)
  const dead = parseCards('As');
  const list = toCombos(r, dead);
  assert.equal(list.filter(([a, b]) => handClass(a, b) === 'AA').length, 3);
  assert.ok(list.every(([a, b, w]) => a < b && w > 0 && !dead.includes(a) && !dead.includes(b)));
  const g = grid169(r);
  assert.equal(g.AA, 1);
  assert.equal(g.AKs, 0.5);
  assert.equal(g.KK, 0);
  assert.ok(Math.abs(rangePct(r) - 11 / 1326) < 1e-12);
  assert.ok(Math.abs(ess(new Float32Array(N_COMBOS).fill(1)) - 1326) < 1e-6);
  assert.ok(Math.abs(ess(fromClassWeights({ AA: 1 })) - 6) < 1e-9);
});

test('softTop selects the requested weight with tie groups treated alike', () => {
  const ids = [];
  const score = new Float64Array(N_COMBOS);
  const w = new Float64Array(N_COMBOS);
  for (let k = 0; k < 400; k++) {
    ids.push(k);
    score[k] = Math.floor(k / 4); // groups of 4 equal scores
    w[k] = 1;
  }
  const out = new Float64Array(N_COMBOS);
  const sel = softTop(ids, score, w, 100, 4, out);
  let tot = 0;
  for (const k of ids) tot += out[k];
  assert.ok(Math.abs(sel - 100) < 1, `selected ${sel}`);
  assert.ok(Math.abs(tot - sel) < 1e-9);
  for (let g = 0; g < 100; g++) for (let i = 1; i < 4; i++) assert.equal(out[4 * g + i], out[4 * g], 'equal scores get equal membership');
  assert.ok(out[399] > 0.99 && out[0] < 0.01, 'the best combos are selected first');
});

test('fast table scoring equals evaluate() on random flops, turns and rivers', () => {
  const rng = new RNG(11);
  let checked = 0;
  for (let it = 0; it < 120; it++) {
    const n = 3 + (it % 3);
    let full;
    if (it % 4 === 0) {
      // flush-heavy boards: 3-5 cards of one suit
      const s = rng.int(4);
      const ranks = rng.shuffle([...Array(13).keys()]).slice(0, n);
      full = ranks.map((r, i) => r * 4 + (i < 3 + (it % 3) ? s : rng.int(4)));
      if (new Set(full).size !== n) continue;
    } else full = rng.shuffle([...Array(52).keys()]).slice(0, n);
    const ids = [];
    for (let k = 0; k < N_COMBOS; k++) if (!full.includes(COMBO_A[k]) && !full.includes(COMBO_B[k])) ids.push(k);
    const r = scoreCombos(full, ids);
    assert.equal(r.n, ids.length);
    for (let i = 0; i < r.n; i++) {
      const k = r.ids[i];
      assert.equal(r.sc[i], evaluate([COMBO_A[k], COMBO_B[k], ...full]));
      if (i) assert.ok(r.sc[i] >= r.sc[i - 1]);
      checked++;
    }
  }
  assert.ok(checked > 100000);
});

test('river sweep equals brute-force pairwise equity (20 random boards and ranges)', () => {
  const rng = new RNG(3);
  let maxErr = 0;
  for (let it = 0; it < 20; it++) {
    const board = rng.shuffle([...Array(52).keys()]).slice(0, 5);
    const H = new Float32Array(N_COMBOS);
    const V = new Float32Array(N_COMBOS);
    for (let k = 0; k < N_COMBOS; k++) {
      if (rng.next() < 0.3) H[k] = rng.next();
      if (rng.next() < 0.3) V[k] = 0.1 + rng.next();
    }
    const table = buildStreetTable(board, [H, V]);
    const e = sweep(table, V);
    const sc = new Int32Array(N_COMBOS);
    for (const k of table.liveList) sc[k] = evaluate([COMBO_A[k], COMBO_B[k], ...board]);
    for (const k of table.liveList) {
      if (!(H[k] > 0)) continue;
      let num = 0;
      let den = 0;
      for (const m of table.liveList) {
        if (!(V[m] > 0) || shares(k, m)) continue;
        num += V[m] * (sc[k] > sc[m] ? 1 : sc[k] === sc[m] ? 0.5 : 0);
        den += V[m];
      }
      if (den > 0) maxErr = Math.max(maxErr, Math.abs(num / den - e[k]));
    }
  }
  assert.ok(maxErr < 1e-9, `max error ${maxErr}`);
});

test('turn sweep (every river) equals exact calcEquity vs a weighted range', () => {
  const board = parseCards('Kh7d2c5s');
  const W = new Float32Array(N_COMBOS);
  for (let k = 0; k < N_COMBOS; k++) W[k] = BB_FLAT[k] ? 0.3 + (0.7 * ((k * 7919) % 13)) / 13 : 0;
  const heroes = ['AhKd', '7c7s', 'QsJs', '6h4h', 'Ad2d'].map((h) => parseCards(h));
  const table = buildStreetTable(board, [BTN, W], null, { include: heroes.map(([a, b]) => comboIndex(a, b)) });
  assert.equal(table.nRunouts, 48, 'every river card (each combo uses the 46 that do not collide with it)');
  const e = sweep(table, W);
  for (const hc of heroes) {
    const r = calcEquity({ players: [{ cards: hc }, { combos: toCombos(W, [...hc, ...board]) }], board }, { mode: 'exact' });
    const k = comboIndex(hc[0], hc[1]);
    assert.ok(Math.abs(r.players[0].equity - e[k]) < 1e-9, `${hc}: ${r.players[0].equity} vs ${e[k]}`);
  }
});

test('sampled flop sweep is within 3 standard errors of Monte Carlo calcEquity', () => {
  const board = parseCards('Kh7d2c');
  const heroes = ['AhKd', '8h8s', 'QsJs', '6h5h'].map((h) => parseCards(h));
  const runouts = 300;
  const table = buildStreetTable(board, [BTN, BB_FLAT], new RNG(5), { runouts, include: heroes.map(([a, b]) => comboIndex(a, b)) });
  const m = sweepMulti(table, [BB_FLAT], { vol: true });
  const single = sweep(table, BB_FLAT);
  for (const hc of heroes) {
    const k = comboIndex(hc[0], hc[1]);
    assert.ok(Math.abs(m.eq[k] - single[k]) < 1e-9, 'sweepMulti with one range equals sweep');
    const mc = calcEquity({ players: [{ cards: hc }, { combos: toCombos(BB_FLAT, [...hc, ...board]) }], board }, { mode: 'mc', iterations: 200000, rng: new RNG(9) });
    const p = mc.players[0];
    const seSweep = m.vol[k] / Math.sqrt(runouts); // runout sampling error of the table
    const seMc = p.se;
    const se = Math.sqrt(seSweep * seSweep + seMc * seMc);
    assert.ok(Math.abs(p.equity - m.eq[k]) < 3 * se + 1e-3, `${hc}: mc ${p.equity.toFixed(4)} sweep ${m.eq[k].toFixed(4)} se ${se.toFixed(4)}`);
  }
});

test('BTN core vs BB flat on Kh7d2c: range equity 55.9% +- 1.5', () => {
  const board = parseCards('Kh7d2c');
  const table = buildStreetTable(board, [BTN, BB_FLAT], new RNG(1), { runouts: 60 });
  const ra = rangeAverage(table, BTN, sweep(table, BB_FLAT));
  assert.ok(Math.abs(ra - 0.559) < 0.015, `RA = ${ra}`);
});

test('table cache adds missing combos in place; the now-table ranks made hands', () => {
  const board = parseCards('Kh7d2c');
  const t1 = getStreetTable({ key: 'rangeeq-test', board, ranges: [fromRange('AA')] });
  const k = comboIndex(...parseCards('7s7c'));
  assert.equal(t1.live[k], 0);
  const t2 = getStreetTable({ key: 'rangeeq-test', board, ranges: [fromRange('AA')], include: [k] });
  assert.equal(t2, t1, 'same key and board: the cached table is returned');
  assert.equal(t2.live[k], 1);
  for (const rt of t2.runouts) for (let i = 1; i < rt.n; i++) assert.ok(rt.sc[i] >= rt.sc[i - 1]);
  ensureCombos(t2, [comboIndex(...parseCards('KsQs'))]);
  const now = nowTable(t2);
  const eNow = sweep(now, fromRange('AA'));
  assert.equal(eNow[k], 1, 'a set beats aces on the flop right now');
  assert.equal(eNow[comboIndex(...parseCards('KsQs'))], 0, 'top pair loses to the overpair right now');
});
