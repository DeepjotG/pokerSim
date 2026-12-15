// Range model: preflop chart likelihoods, postflop polar/merged updates, robustness, shrinkage, showdown learning.
// preflop.js's functions are INJECTED; these tests use small fakes built from the published chart strings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCards } from '../src/core/cards.js';
import { ALL_CLASSES, parseRange, comboCount } from '../src/core/ranges.js';
import { N_COMBOS, COMBO_A, COMBO_B, comboIndex, ess } from '../src/strategy/combos.js';
import { RangeTracker, shrink, posterior, temperedUpdate, sizeClass, valueShareFor, PRIORS, priorFor } from '../src/strategy/rangemodel.js';
import { baselineMean, dealtCount, PREFLOP_KEYS } from '../src/strategy/baselines.js';

// ---------------------------------------------------------------- fakes for preflop.js's spotFromHistory / classStrategy

const CHART = {
  CO: { core: parseRange('22+, A2s+, K5s+, Q8s+, J8s+, T8s+, 97s+, 86s+, 75s+, 64s+, 54s, A8o+, KTo+, QTo+, JTo'), mix: parseRange('K4s-K2s, Q7s-Q6s, J7s, T7s, 53s, A7o, A5o, K9o') },
  BTN: { core: parseRange('22+, A2s+, K2s+, Q4s+, J6s+, T6s+, 95s+, 85s+, 74s+, 63s+, 53s+, 43s, A2o+, K8o+, Q9o+, J9o+, T9o'), mix: parseRange('Q3s-Q2s, J5s-J4s, T5s, 84s, 73s, 52s, 42s, K7o-K6o, Q8o, J8o, T8o, 98o') },
};
const BB_CONTINUE = parseRange('22+, A2s+, K2s+, Q2s+, J3s+, T4s+, 94s+, 84s+, 73s+, 62s+, 52s+, 42s+, 32s, A2o+, K5o+, Q8o+, J8o+, T8o+, 97o+, 86o+, 76o, 65o');
const BB_3BET = parseRange('99+, ATs+, KTs+, QJs, AJo+, KQo, A5s-A2s, K9s-K6s, Q9s-Q8s, J8s, T8s, 97s, 86s, 75s, 64s, 53s');
const FOUR_BET = parseRange('QQ+, AKs, AKo, A5s');

function fakeSpot({ events, positions, seat, upto }) {
  let raises = 0;
  let limpers = 0;
  for (let i = 0; i < upto; i++) {
    const e = events[i];
    if (e.type !== 'action' || e.street !== 'preflop') continue;
    if (e.action === 'raise') raises++;
    else if (e.action === 'call' && !raises) limpers++;
  }
  const kind = raises === 0 ? (limpers ? 'vsLimp' : 'RFI') : raises === 1 ? 'vsOpen' : raises === 2 ? 'vs3bet' : 'vs4bet';
  return { kind, position: positions[seat], heroKey: positions[seat], raises, limpers };
}

function fakeStrategy(spot) {
  const out = {};
  for (const l of ALL_CLASSES) {
    let raise = 0;
    let call = 0;
    if (spot.kind === 'RFI' && CHART[spot.position]) raise = CHART[spot.position].core.has(l) ? 1 : CHART[spot.position].mix.has(l) ? 0.5 : 0;
    else if (spot.kind === 'vsOpen') {
      raise = BB_3BET.has(l) ? 1 : 0;
      call = !raise && BB_CONTINUE.has(l) ? 1 : 0;
    } else if (spot.kind === 'vs3bet') {
      raise = FOUR_BET.has(l) ? 1 : 0;
      call = !raise && parseRange('JJ-88, AQs-ATs, KQs, AQo').has(l) ? 1 : 0;
    } else if (spot.kind === 'vs4bet') call = parseRange('QQ+, AKs, AKo').has(l) ? 1 : 0;
    out[l] = { fold: 1 - raise - call, call, raise, allin: 0 };
  }
  return out;
}

// ---------------------------------------------------------------- view builder (events only matter to the tracker)

/** 6-max: seat 0 BTN (dealer), 1 SB, 2 BB, 3 UTG, 4 HJ, 5 CO. Actions: [street, seat, action, to]. */
function handView({ id = 'h1', board = '', actions, stack = 200 }) {
  const b = board ? parseCards(board) : [];
  const bet = Array(6).fill(0);
  const st = Array(6).fill(stack);
  const folded = Array(6).fill(false);
  let pot = 0;
  const events = [
    { type: 'post', player: 1, kind: 'sb', amount: 1 },
    { type: 'post', player: 2, kind: 'bb', amount: 2 },
  ];
  bet[1] = 1;
  bet[2] = 2;
  st[1] -= 1;
  st[2] -= 2;
  pot = 3;
  let current = 2;
  let street = 'preflop';
  const nb = { flop: 3, turn: 4, river: 5 };
  for (const [s, seat, action, to] of actions) {
    if (s !== street) {
      street = s;
      bet.fill(0);
      current = 0;
      events.push({ type: 'street', street, board: b.slice(0, nb[s]), pot });
    }
    const toCall = current - bet[seat];
    const potBefore = pot;
    let amount = 0;
    let type = action;
    if (action === 'fold') folded[seat] = true;
    else if (action === 'call') amount = Math.min(toCall, st[seat]);
    else if (action === 'raise' || action === 'bet') {
      amount = to - bet[seat];
      type = current === 0 ? 'bet' : 'raise';
      current = to;
    }
    st[seat] -= amount;
    bet[seat] += amount;
    pot += amount;
    events.push({ type: 'action', street: s, player: seat, toCall, potBefore, action: type, amount, to: bet[seat], allIn: st[seat] === 0 });
  }
  const positions = { 0: 'BTN', 1: 'SB', 2: 'BB', 3: 'UTG', 4: 'HJ', 5: 'CO' };
  const players = [0, 1, 2, 3, 4, 5].map((id) => ({ id, stack: st[id], bet: bet[id], inHand: true, folded: folded[id], allIn: st[id] === 0, position: positions[id] }));
  return { handId: id, board: b, street, pot, bigBlind: 2, ante: 0, dealer: 0, positions, players, events };
}

const SRP = [['preflop', 3, 'fold'], ['preflop', 4, 'fold'], ['preflop', 5, 'fold'], ['preflop', 0, 'raise', 5], ['preflop', 1, 'fold'], ['preflop', 2, 'call']];
const newTracker = (extra = {}) => new RangeTracker({ preflopStrategy: fakeStrategy, spotFromHistory: fakeSpot, ...extra });
const idx = (h) => comboIndex(...parseCards(h));
const total = (r) => r.reduce((s, w) => s + w, 0);

// ---------------------------------------------------------------- preflop

test('a CO open gives chart weights 1 / 0.5 / 0.02 (total 374 + 34 + 0.02 x 884 = 425.7)', () => {
  let core = 0;
  let mix = 0;
  for (const l of CHART.CO.core) core += comboCount(l);
  for (const l of CHART.CO.mix) mix += comboCount(l);
  assert.equal(core, 374);
  assert.equal(mix, 68);
  const rt = newTracker();
  rt.update(handView({ actions: [['preflop', 3, 'fold'], ['preflop', 4, 'fold'], ['preflop', 5, 'raise', 5]] }));
  const r = rt.range(5);
  assert.ok(Math.abs(total(r) - (374 + 34 + 0.02 * 884)) < 0.01, `total ${total(r)}`);
  assert.equal(r[idx('AcAd')], 1);
  assert.equal(r[idx('Kc4c')], 0.5);
  assert.ok(Math.abs(r[idx('7c2d')] - 0.02) < 1e-6);
  // players who have not acted keep the uniform prior
  assert.equal(total(rt.range(0)), 1326);
  // preflop.js's vector-shaped strategy ({ fold, call, raise, allin: Float64Array(169) }) gives the same range
  const toVector = (s) => {
    const out = { fold: new Float64Array(169), call: new Float64Array(169), raise: new Float64Array(169), allin: new Float64Array(169) };
    ALL_CLASSES.forEach((l, i) => {
      for (const key of Object.keys(out)) out[key][i] = s[l][key];
    });
    return out;
  };
  const rv = new RangeTracker({ preflopStrategy: (spot) => toVector(fakeStrategy(spot)), spotFromHistory: fakeSpot });
  rv.update(handView({ actions: [['preflop', 3, 'fold'], ['preflop', 4, 'fold'], ['preflop', 5, 'raise', 5]] }));
  assert.deepEqual(Array.from(rv.range(5)), Array.from(r));
});

test('the BB flatting a BTN open has almost no aces (3-bet hands get the call floor 0.05)', () => {
  const rt = newTracker();
  rt.update(handView({ actions: SRP }));
  const bb = rt.range(2);
  assert.ok(bb[idx('AcAd')] <= 0.05 + 1e-6, `AA weight ${bb[idx('AcAd')]}`);
  assert.equal(bb[idx('8c7d')], 1, 'a flat-call hand keeps weight 1');
});

test('updates are incremental and keyed by handId (repeat = no-op, new hand or rewind = reset)', () => {
  const rt = newTracker();
  const v = handView({ actions: SRP });
  rt.update(v);
  const a = rt.range(0);
  rt.update(v);
  assert.deepEqual(rt.range(0), a, 'the same events are not applied twice');
  rt.update(handView({ id: 'h2', actions: SRP.slice(0, 3) }));
  assert.equal(total(rt.range(0)), 1326, 'a new hand starts from the uniform prior');
  rt.update(handView({ id: 'h2', actions: SRP }));
  rt.update(handView({ id: 'h2', actions: SRP.slice(0, 4) }));
  assert.deepEqual(rt.range(0), a, 'a rewound history is replayed from scratch');
});

// ---------------------------------------------------------------- postflop

/** Share of a range (board cards removed) made of sets, two pair, straights and overpairs on 7h6h5d. */
function strongShare(R, board) {
  const br = board.map((c) => c >> 2);
  let s = 0;
  let t = 0;
  for (let k = 0; k < N_COMBOS; k++) {
    const a = COMBO_A[k];
    const b = COMBO_B[k];
    if (board.includes(a) || board.includes(b)) continue;
    t += R[k];
    const ra = a >> 2;
    const rb = b >> 2;
    const pair = ra === rb;
    const set = pair && br.includes(ra);
    const overpair = pair && ra > Math.max(...br);
    const twoPair = !pair && br.includes(ra) && br.includes(rb);
    const ranks = new Set([...br, ra, rb]);
    let straight = false;
    for (let lo = -1; lo <= 8 && !straight; lo++) {
      let ok = true;
      for (let j = 0; j < 5 && ok; j++) ok = lo + j === -1 ? ranks.has(12) : ranks.has(lo + j);
      straight = ok;
    }
    if (set || overpair || twoPair || straight) s += R[k];
  }
  return s / t;
}

test('a 75% c-bet on 7h6h5d shifts the BTN range toward sets, two pair, straights and overpairs (>= 1.3x)', () => {
  const board = '7h6h5d';
  const rt = newTracker();
  rt.update(handView({ board, actions: [...SRP, ['flop', 2, 'check']] }));
  const before = rt.range(0);
  rt.update(handView({ board, actions: [...SRP, ['flop', 2, 'check'], ['flop', 0, 'bet', 8]] }));
  const after = rt.range(0);
  const b = parseCards(board);
  const ratio = strongShare(after, b) / strongShare(before, b);
  assert.ok(ratio >= 1.3, `strong share x${ratio.toFixed(2)}`);
  assert.ok(ess(after, b) >= 20);
  assert.deepEqual(rt.info(0).errors, []);
});

test('ESS stays >= 20 after six strong updates (tempered update)', () => {
  // direct: six likelihoods that each keep only a handful of combos
  const r = new Float32Array(N_COMBOS).fill(1);
  for (let i = 0; i < 6; i++) {
    const L = new Float64Array(N_COMBOS).fill(0.001);
    for (let k = i * 3; k < i * 3 + 5; k++) L[k] = 1;
    const res = temperedUpdate(r, L);
    assert.ok(ess(r) >= 20 - 1e-6, `update ${i}: ESS ${ess(r)} gamma ${res.gamma}`);
  }
  // through the tracker: 4-bet pot, then bet / raise / call on every street
  const board = 'As8d3cKh2s';
  const actions = [
    ['preflop', 3, 'fold'], ['preflop', 4, 'fold'], ['preflop', 5, 'fold'], ['preflop', 0, 'raise', 5], ['preflop', 1, 'fold'],
    ['preflop', 2, 'raise', 22], ['preflop', 0, 'raise', 50], ['preflop', 2, 'call'],
    ['flop', 2, 'check'], ['flop', 0, 'bet', 30], ['flop', 2, 'raise', 90], ['flop', 0, 'call'],
    ['turn', 2, 'bet', 40], ['turn', 0, 'call'],
  ];
  const rt = newTracker();
  rt.update(handView({ board, actions, stack: 400 }));
  for (const seat of [0, 2]) assert.ok(ess(rt.range(seat), parseCards(board).slice(0, 4)) >= 20 - 1e-6, `seat ${seat} ESS ${ess(rt.range(seat), parseCards(board).slice(0, 4))}`);
});

test('likelihood helpers: size classes and value shares', () => {
  assert.equal(sizeClass(0.1).name, 'min');
  assert.equal(sizeClass(0.33).name, 'small');
  assert.equal(sizeClass(0.75).name, 'medium');
  assert.equal(sizeClass(1.2).name, 'large');
  assert.equal(sizeClass(20).name, 'overbet');
  assert.equal(sizeClass(0.5, true).name, 'allin');
  // river pot bet: value share 1/(1 + 0.5) = 2/3
  assert.ok(Math.abs(valueShareFor(1, 'river') - 2 / 3) < 1e-12);
  assert.ok(valueShareFor(1, 'flop') < valueShareFor(1, 'river'), 'more bluffs (draws) on earlier streets');
});

// ---------------------------------------------------------------- read view and shrinkage

test('shrinkage toward population priors', () => {
  assert.ok(Math.abs(shrink({ k: 10, n: 12 }, 'foldToCbet') - 0.604) < 5e-4);
  assert.ok(Math.abs(shrink({ k: 10, n: 20 }, 'vpip') - 0.356) < 5e-4);
  assert.equal(shrink(undefined, 'cbet'), 0.6);
  const p = posterior({ k: 10, n: 12 }, 'foldToCbet');
  assert.ok(Math.abs(p.a - 16.3) < 1e-9 && Math.abs(p.b - 10.7) < 1e-9);
});

test('format-aware preflop priors: 6-max = design defaults, heads-up = heads-up baseline, postflop unchanged', () => {
  // the 6-max row is the first defaults (fourBet: the measured 0.04 instead of 0.25)
  for (const k of PREFLOP_KEYS) assert.equal(baselineMean(k, 6), PRIORS[k][0], `6-max ${k}`);
  assert.equal(PRIORS.fourBet[0], 0.04);
  assert.deepEqual(priorFor('vpip'), PRIORS.vpip, 'default table size is 6-max');
  // heads-up the baseline opens 82% of its buttons and plays 72% of its hands
  assert.equal(baselineMean('rfi', 2), 0.82);
  assert.equal(baselineMean('vpip', 2), 0.72);
  assert.deepEqual(priorFor('rfi', 2), [0.82, PRIORS.rfi[1]], 'n0 comes from PRIORS');
  // 7 and 8 players interpolate between the 6 and 9 rows; out-of-range sizes clamp
  assert.ok(Math.abs(baselineMean('rfi', 7) - (0.3 + (0.21 - 0.3) / 3)) < 1e-12);
  assert.equal(baselineMean('rfi', 12), baselineMean('rfi', 9));
  assert.equal(baselineMean('rfi', 1), baselineMean('rfi', 2));
  // pooled preflop frequencies shrink as the table grows
  for (const k of ['vpip', 'pfr', 'rfi']) for (let n = 2; n < 9; n++) assert.ok(baselineMean(k, n) > baselineMean(k, n + 1), `${k} ${n} > ${n + 1}`);
  // postflop stats and unknown keys keep their defaults at every size
  assert.deepEqual(priorFor('foldToCbet', 2), PRIORS.foldToCbet);
  assert.equal(baselineMean('foldToCbet', 2), null);
  assert.deepEqual(priorFor('nonsense', 2), [0.5, 10]);
  // shrinkage uses the table size's mean
  assert.ok(Math.abs(shrink({ k: 0, n: 0 }, 'rfi', 2) - 0.82) < 1e-12);
  assert.ok(Math.abs(posterior({ k: 80, n: 100 }, 'rfi', 2).mean - (80 + 0.82 * 15) / 115) < 1e-12);
  // dealt players of a view
  assert.equal(dealtCount({ players: [{ inHand: true }, { inHand: true }, { inHand: false }] }), 2);
  assert.equal(dealtCount(null), null);
});

test('heads-up read view: normal heads-up stats read as normal (not erratic, flats not widened)', () => {
  // SB (seat 0, button) opens to 5, BB (seat 1) calls; the fake heads-up charts are wide
  const SB_OPEN = parseRange('22+, A2s+, K2s+, Q2s+, J2s+, T2s+, 92s+, 82s+, 72s+, 62s+, 52s+, 42s+, 32s, A2o+, K2o+, Q2o+, J4o+, T5o+, 96o+, 86o+, 75o+, 65o, 54o');
  const BB_FLAT = parseRange('22-99, A2s-A9s, K2s+, Q2s+, J4s+, T5s+, 95s+, 85s+, 74s+, 64s+, 53s+, 43s, A2o-ATo, K5o+, Q7o+, J7o+, T7o+, 97o+, 87o, 76o');
  const huStrategy = (spot) => {
    const out = {};
    for (const l of ALL_CLASSES) {
      const raise = spot.kind === 'RFI' ? (SB_OPEN.has(l) ? 1 : 0) : 0;
      const call = spot.kind === 'vsOpen' ? (BB_FLAT.has(l) ? 1 : 0) : 0;
      out[l] = { fold: 1 - raise - call, call, raise, allin: 0 };
    }
    return out;
  };
  const huView = (id) => {
    const events = [
      { type: 'post', player: 0, kind: 'sb', amount: 1 },
      { type: 'post', player: 1, kind: 'bb', amount: 2 },
      { type: 'action', street: 'preflop', player: 0, toCall: 1, potBefore: 3, action: 'raise', amount: 4, to: 5, allIn: false },
      { type: 'action', street: 'preflop', player: 1, toCall: 3, potBefore: 7, action: 'call', amount: 3, to: 5, allIn: false },
    ];
    const positions = { 0: 'SB', 1: 'BB' };
    const players = [0, 1].map((pid) => ({ id: pid, stack: 195, bet: 5, inHand: true, folded: false, allIn: false, position: positions[pid] }));
    return { handId: id, board: [], street: 'preflop', pot: 10, bigBlind: 2, ante: 0, dealer: 0, positions, players, events };
  };
  // gto self-play heads-up: VPIP 72%, PFR 47%, RFI 82%, AF 1.8 over 300 hands
  const huReg = () => ({ hands: 300, vpip: { k: 216, n: 300 }, pfr: { k: 141, n: 300 }, rfi: { k: 123, n: 150 }, limp: { k: 0, n: 150 }, af: 1.8 });
  const rt = new RangeTracker({ preflopStrategy: huStrategy, spotFromHistory: fakeSpot, stats: huReg });
  rt.update(huView('hu1'));
  assert.equal(rt.info(1).erratic, false, 'a normal heads-up player is not erratic');
  for (const seat of [0, 1]) {
    const ratio = total(rt.range(seat, 'read')) / total(rt.range(seat, 'baseline'));
    assert.ok(ratio > 0.85 && ratio < 1.2, `seat ${seat}: read/baseline mass ${ratio.toFixed(3)}`);
  }
  // the same numbers at a 6-max table are a maniac
  const six = newTracker({ stats: huReg });
  six.update(handView({ actions: SRP }));
  assert.equal(six.info(2).erratic, true, 'VPIP 72% at 6-max is erratic');
});

test('read view: a loose-passive station flats wider and keeps premiums; no stats = baseline', () => {
  const station = () => ({ hands: 200, vpip: { k: 120, n: 200 }, pfr: { k: 10, n: 200 }, rfi: { k: 5, n: 150 }, limp: { k: 60, n: 150 }, foldToCbet: { k: 5, n: 60 }, ftb: { k: 20, n: 100 }, afq: { k: 20, n: 200 }, af: 0.4 });
  const rt = newTracker({ stats: station });
  rt.update(handView({ actions: SRP }));
  const base = rt.range(2, 'baseline');
  const read = rt.range(2, 'read');
  assert.ok(total(read) > total(base) * 1.2, `read ${total(read).toFixed(0)} vs baseline ${total(base).toFixed(0)}`);
  assert.ok(read[idx('AcAd')] >= 0.3 - 1e-6, 'passive players flat premiums');
  const plain = newTracker();
  plain.update(handView({ actions: SRP }));
  assert.deepEqual(plain.range(2, 'read'), plain.range(2, 'baseline'));
  // a station that calls the c-bet: the read view keeps more of its range than the baseline
  const board = 'Kh7d2c';
  rt.update(handView({ board, actions: [...SRP, ['flop', 2, 'check'], ['flop', 0, 'bet', 4], ['flop', 2, 'call']] }));
  const keepBase = total(rt.range(2, 'baseline')) / total(base);
  const keepRead = total(rt.range(2, 'read')) / total(read);
  assert.ok(keepRead > keepBase, `kept: read ${keepRead.toFixed(3)} vs baseline ${keepBase.toFixed(3)}`);
});

test('robustness: no injected preflop model, throwing injections and unknown seats never throw', () => {
  const crude = new RangeTracker();
  crude.update(handView({ board: 'Kh7d2c', actions: [...SRP, ['flop', 2, 'check'], ['flop', 0, 'bet', 6]] }));
  assert.equal(crude.info(0).model, 'fallback-percentile');
  assert.ok(total(crude.range(0)) < 1326);
  const broken = new RangeTracker({ preflopStrategy: () => { throw new Error('boom'); }, spotFromHistory: fakeSpot, stats: () => { throw new Error('stats down'); } });
  broken.update(handView({ board: 'Kh7d2c', actions: [...SRP, ['flop', 2, 'check']] }));
  assert.ok(broken.info(0).errors.some((e) => e.includes('boom')));
  assert.equal(broken.range(9).length, N_COMBOS);
  broken.update(null);
  broken.update({ handId: 'x' });
});

// ---------------------------------------------------------------- showdown learning

test('showdown counters: river bluffs and light calls are classified and counted', () => {
  const board = 'Kh7d2c5s3h';
  const actions = [...SRP, ['flop', 2, 'check'], ['flop', 0, 'bet', 4], ['flop', 2, 'call'], ['turn', 2, 'check'], ['turn', 0, 'check'], ['river', 2, 'check'], ['river', 0, 'bet', 14], ['river', 2, 'call']];
  const store = {};
  const rt = newTracker({ showdownStore: store });
  rt.update(handView({ id: 'sd1', board, actions }));
  const n = rt.observeShowdown({ holes: { 0: parseCards('QcJc'), 2: parseCards('Kc9c') } });
  assert.equal(n, 4, 'two BTN bets and two BB calls were classified');
  const btn = rt.showdownStats(0);
  assert.equal(btn.bets, 2);
  assert.equal(btn.riverBets, 1);
  assert.equal(btn.riverBluffs, 1, 'queen-high river bet = bluff');
  assert.equal(btn.by['river:medium'].bluffs, 1);
  const bb = rt.showdownStats(2);
  assert.equal(bb.calls, 2);
  assert.equal(bb.lightCalls, 0, 'top pair is not a light call');
  assert.equal(rt.observeShowdown({ holes: { 0: parseCards('QcJc') } }), 0, 'each action is counted once');
  // a value hand in the next hand: counters accumulate across hands (shared store)
  const rt2 = newTracker({ showdownStore: store });
  rt2.update(handView({ id: 'sd2', board, actions }));
  rt2.observeShowdown({ holes: { 0: parseCards('KsKd'), 2: parseCards('QdTd') } });
  const btn2 = rt2.showdownStats(0);
  assert.equal(btn2.riverBets, 2);
  assert.equal(btn2.riverBluffs, 1, 'a set is not a bluff');
  assert.equal(rt2.showdownStats(2).calls, 4);
  assert.ok(rt2.showdownStats(2).lightCalls >= 1, 'calling the river with queen high is a light call');
});
