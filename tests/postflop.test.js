// Postflop policy (RAEH heuristic): poker math, calibrated behaviour, robustness, latency.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCards } from '../src/core/cards.js';
import { parseRange } from '../src/core/ranges.js';
import { RNG } from '../src/core/rng.js';
import { Game } from '../src/game/engine.js';
import { N_COMBOS, COMBO_A, COMBO_B, fromRange, fromClasses } from '../src/strategy/combos.js';
import { sweep, clearTableCache } from '../src/strategy/streettable.js';
import {
  mdf,
  bluffShare,
  breakEvenFold,
  requiredEquity,
  geometricSize,
  postflopMix,
  rangeMix,
  sampleAction,
  rangeBetFrequency,
} from '../src/strategy/postflop.js';

// ---------------------------------------------------------------- fixtures

const BTN = fromRange('22+, A2s+, K2s+, Q4s+, J6s+, T6s+, 95s+, 85s+, 74s+, 63s+, 53s+, 43s, A2o+, K8o+, Q9o+, J9o+, T9o');
const BB_CONTINUE = parseRange('22+, A2s+, K2s+, Q2s+, J3s+, T4s+, 94s+, 84s+, 73s+, 62s+, 52s+, 42s+, 32s, A2o+, K5o+, Q8o+, J8o+, T8o+, 97o+, 86o+, 76o, 65o');
const BB_3BET = parseRange('99+, ATs+, KTs+, QJs, AJo+, KQo, A5s-A2s, K9s-K6s, Q9s-Q8s, J8s, T8s, 97s, 86s, 75s, 64s, 53s');
const BB_FLAT = fromClasses([...BB_CONTINUE].filter((l) => !BB_3BET.has(l)));
const CO = fromRange('22+, A2s+, K5s+, Q8s+, J8s+, T8s+, 97s+, 86s+, 75s+, 64s+, 54s, A8o+, KTo+, QTo+, JTo');
const BTN_FLAT_VS_CO = fromRange('99-22, ATs-A6s, KJs-KTs, QTs+, J9s+, T8s+, 97s+, 86s+, 76s, 65s, AJo-ATo, KQo');

let handCounter = 0;

/**
 * Synthetic table view for the seat to act after replaying `preflop` [[seat, action, to]] and `post`
 * [[street, seat, action, to]] (to = raise-to total). Seat `dealer` is the button; blinds follow it.
 */
function buildView({ nSeats = 6, dealer = 0, board, hole, hero, preflop, post = [], stack = 200, stacks = null, bb = 2 }) {
  const b = parseCards(board);
  const sbSeat = nSeats === 2 ? dealer : (dealer + 1) % nSeats;
  const bbSeat = nSeats === 2 ? (dealer + 1) % nSeats : (dealer + 2) % nSeats;
  const st = stacks ? [...stacks] : Array(nSeats).fill(stack);
  const bet = Array(nSeats).fill(0);
  const contrib = Array(nSeats).fill(0);
  const folded = Array(nSeats).fill(false);
  const events = [];
  const pot = () => contrib.reduce((x, y) => x + y, 0);
  const put = (s, amt) => {
    st[s] -= amt;
    bet[s] += amt;
    contrib[s] += amt;
  };
  put(sbSeat, bb / 2);
  events.push({ type: 'post', player: sbSeat, kind: 'sb', amount: bb / 2 });
  put(bbSeat, bb);
  events.push({ type: 'post', player: bbSeat, kind: 'bb', amount: bb });
  let currentBet = bb;
  let lastRaise = bb;
  let raises = 1;
  const act = (street, s, action, to) => {
    const toCall = currentBet - bet[s];
    const potBefore = pot();
    let amount = 0;
    let type = action;
    if (action === 'fold') folded[s] = true;
    else if (action === 'call') {
      amount = Math.min(toCall, st[s]);
      put(s, amount);
    } else if (action === 'raise' || action === 'bet') {
      amount = to - bet[s];
      put(s, amount);
      type = currentBet === 0 ? 'bet' : 'raise';
      lastRaise = Math.max(lastRaise, to - currentBet);
      currentBet = to;
      raises++;
    }
    events.push({ type: 'action', street, player: s, toCall, potBefore, action: type, amount, to: bet[s], allIn: st[s] === 0 });
  };
  for (const [s, a, to] of preflop) act('preflop', s, a, to);
  const order = ['preflop', 'flop', 'turn', 'river'];
  const nb = { flop: 3, turn: 4, river: 5 };
  let street = 'preflop';
  const advance = (target) => {
    while (order.indexOf(street) < order.indexOf(target)) {
      street = order[order.indexOf(street) + 1];
      bet.fill(0);
      currentBet = 0;
      lastRaise = bb;
      raises = 0;
      events.push({ type: 'street', street, board: b.slice(0, nb[street]), pot: pot() });
    }
  };
  for (const [s, seat, a, to] of post) {
    advance(s);
    act(s, seat, a, to);
  }
  advance(b.length === 3 ? 'flop' : b.length === 4 ? 'turn' : 'river');
  const toCall = currentBet - bet[hero];
  const live = [...Array(nSeats).keys()].filter((s) => !folded[s]);
  const othersCanAct = live.some((s) => s !== hero && st[s] > 0);
  const legal = {
    player: hero,
    toCall,
    canCheck: toCall === 0,
    callAmount: Math.min(toCall, st[hero]),
    canRaise: st[hero] > toCall && othersCanAct,
    minRaiseTo: Math.min(currentBet + Math.max(lastRaise, bb), st[hero] + bet[hero]),
    maxRaiseTo: st[hero] + bet[hero],
    isBet: currentBet === 0,
    pot: pot(),
  };
  const names6 = ['BTN', 'SB', 'BB', 'UTG', 'HJ', 'CO'];
  const posName = (s) => (nSeats === 2 ? (s === dealer ? 'SB' : 'BB') : names6[(s - dealer + nSeats) % nSeats] || `S${s}`);
  const positions = Object.fromEntries([...Array(nSeats).keys()].map((s) => [s, posName(s)]));
  const players = [...Array(nSeats).keys()].map((id) => ({ id, name: `p${id}`, stack: st[id], bet: bet[id], contributed: contrib[id], inHand: true, folded: folded[id], allIn: !folded[id] && st[id] === 0, position: positions[id] }));
  return {
    seat: hero,
    handId: `postflop-test:${++handCounter}`,
    handNumber: handCounter,
    hole: parseCards(hole),
    board: b,
    street,
    pot: pot(),
    stack: st[hero],
    bet: bet[hero],
    currentBet,
    bigBlind: bb,
    raisesThisStreet: raises,
    opponents: live.length - 1,
    legal,
    isDealer: hero === dealer,
    position: positions[hero],
    positions,
    ante: 0,
    dealer,
    sbSeat,
    bbSeat,
    potBeforeStreet: pot() - bet.reduce((x, y) => x + y, 0),
    lastRaiseSize: lastRaise,
    players,
    events,
  };
}

// 6-max single-raised pot: BTN (seat 0) opens to 5, BB (seat 2) calls; pot 11 on the flop
const SRP = [[3, 'fold'], [4, 'fold'], [5, 'fold'], [0, 'raise', 5], [1, 'fold'], [2, 'call']];
// 3-way: CO (5) opens to 5, BTN (0) calls, BB (2) calls; pot 16
const THREE_WAY = [[3, 'fold'], [4, 'fold'], [5, 'raise', 5], [0, 'call'], [1, 'fold'], [2, 'call']];

const btnCheckedTo = (board, hole = 'AdQc') => buildView({ board, hole, hero: 0, preflop: SRP, post: [['flop', 2, 'check']] });
const sumFreq = (actions) => actions.reduce((s, a) => s + a.freq, 0);
const betShare = (rm) => Object.entries(rm.freqs).reduce((s, [t, f]) => (t === 'check' ? s : s + f), 0);

/** The BTN's betting range (range x p(bet)) from the policy itself after the BB checks. */
function btnBettingRange(board) {
  const rm = rangeMix({ view: btnCheckedTo(board), heroRange: BTN, villainRanges: [{ seat: 2, range: BB_FLAT }] });
  const pb = rm.actions.find((a) => a.type !== 'check').p;
  const V = new Float32Array(N_COMBOS);
  for (let k = 0; k < N_COMBOS; k++) V[k] = BTN[k] * (pb[k] || 0);
  return V;
}

function assertLegalMix(res, view, label = '') {
  const L = view.legal;
  assert.ok(Math.abs(sumFreq(res.actions) - 1) < 1e-9, `${label} frequencies sum to 1`);
  for (const a of res.actions) {
    assert.ok(a.freq >= 0 && Number.isFinite(a.ev), `${label} ${a.type} freq/ev`);
    if (a.type === 'check') assert.ok(L.canCheck, `${label} check is legal`);
    if (a.type === 'call' || a.type === 'fold') assert.ok(L.toCall > 0, `${label} ${a.type} only facing a bet`);
    if (a.type === 'bet' || a.type === 'raise' || a.type === 'allin') {
      assert.ok(L.canRaise, `${label} raising is legal`);
      assert.ok(Number.isInteger(a.to) && a.to >= L.minRaiseTo && a.to <= L.maxRaiseTo, `${label} amount ${a.to} in [${L.minRaiseTo}, ${L.maxRaiseTo}]`);
    }
  }
}

// ---------------------------------------------------------------- 5. poker math

test('MDF, equilibrium bluff share, break-even fold rate, pot odds, geometric sizing', () => {
  const near = (x, y, tol = 5e-5) => assert.ok(Math.abs(x - y) < tol, `${x} vs ${y}`);
  near(mdf(0.33), 0.7519);
  near(mdf(0.5), 0.6667);
  near(mdf(0.75), 0.5714);
  near(mdf(1), 0.5);
  near(mdf(2), 0.3333);
  near(bluffShare(0.5), 0.25);
  near(bluffShare(0.75), 0.3);
  near(bluffShare(1), 0.3333);
  near(bluffShare(2), 0.4);
  near(breakEvenFold(0.5), 0.3333);
  near(breakEvenFold(1), 0.5);
  near(requiredEquity(4, 1.5), 0.2727); // BB vs a 2.5bb open: pot 0.5 + 1 + 2.5, call 1.5
  near(requiredEquity(3.5, 1), 0.2222); // vs a 2bb open
  near(geometricSize(10, 100, 3), 0.8795);
  near(geometricSize(10, 100, 2), 1.7913);
  near(geometricSize(10, 100, 1), 10);
  assert.ok(rangeBetFrequency({ RA: 0.5, role: 'aggressor', ip: true, street: 'flop', nOpp: 2 }) < rangeBetFrequency({ RA: 0.5, role: 'aggressor', ip: true, street: 'flop', nOpp: 1 }));
});

// ---------------------------------------------------------------- 6. policy behaviour

const CBET_TARGETS = { Kh7d2c: 0.78, AsKd5h: 0.8, '7h6h5d': 0.38, QhJhTd: 0.55, '2h2d2c': 0.85, '9s8h3s': 0.5, Ah7h2h: 0.6, Td4c4s: 0.75 };

test('flop c-bet frequency and size track published BTN-vs-BB aggregates', () => {
  const F = {};
  const size = {};
  for (const [board, target] of Object.entries(CBET_TARGETS)) {
    const rm = rangeMix({ view: btnCheckedTo(board), heroRange: BTN, villainRanges: [{ seat: 2, range: BB_FLAT }] });
    F[board] = betShare(rm);
    size[board] = rm.features.size;
    assert.ok(Math.abs(F[board] - target) <= 0.12, `${board}: bet ${F[board].toFixed(3)} vs target ${target}`);
  }
  assert.ok(F['7h6h5d'] < 0.5 && F.Kh7d2c > 0.5);
  for (const b of ['Kh7d2c', 'AsKd5h', '2h2d2c', 'Ah7h2h']) assert.ok(size[b] <= 0.4, `${b} small size (${size[b]})`);
  for (const b of ['7h6h5d', 'QhJhTd']) assert.ok(size[b] >= 0.5 && size[b] <= 0.85, `${b} medium size (${size[b]})`);
});

test('river betting range: bluff:value = s/(1+s)', () => {
  const view = buildView({ board: 'Kh7d2c5s9h', hole: 'AdQc', hero: 0, preflop: SRP, post: [['flop', 2, 'check'], ['flop', 0, 'check'], ['turn', 2, 'check'], ['turn', 0, 'check'], ['river', 2, 'check']] });
  const rm = rangeMix({ view, heroRange: BTN, villainRanges: [{ seat: 2, range: BB_FLAT }] });
  const f = rm.features;
  const s = f.size;
  assert.ok(Math.abs(f.bluffShare / f.valueShare - s / (1 + s)) <= 0.05, `b:v ${(f.bluffShare / f.valueShare).toFixed(3)} at size ${s.toFixed(2)}`);
});

test('BB defence vs c-bets: MDF anchored, check-raise 4-18%, guardrails', () => {
  const Vbet = btnBettingRange('Kh7d2c');
  for (const [bet, lo, hi] of [[4, 0.677, 0.9], [8, 0.5, 0.75]]) {
    const view = buildView({ board: 'Kh7d2c', hole: 'Kc9c', hero: 2, preflop: SRP, post: [['flop', 2, 'check'], ['flop', 0, 'bet', bet]] });
    const rm = rangeMix({ view, heroRange: BB_FLAT, villainRanges: [{ seat: 0, range: Vbet }] });
    const defend = 1 - (rm.freqs.fold || 0);
    assert.ok(defend >= lo && defend <= hi, `bet ${bet}: defend ${defend.toFixed(3)} not in [${lo}, ${hi}]`);
    const raise = (rm.freqs.raise || 0) + (rm.freqs.allin || 0);
    if (bet === 4) assert.ok(raise >= 0.04 && raise <= 0.18, `check-raise ${raise.toFixed(3)}`);
    // never fold the strongest hands
    const e = sweep(rm.table, Vbet);
    const pFold = rm.actions.find((a) => a.type === 'fold').p;
    for (const k of rm.table.liveList) if (BB_FLAT[k] > 0 && e[k] >= 0.85) assert.ok(pFold[k] < 1e-6, `folds e=${e[k].toFixed(3)}`);
  }
  // river: never call with e < 0.4 req (pot-size bet: req 1/3)
  const post = [['flop', 2, 'check'], ['flop', 0, 'check'], ['turn', 2, 'check'], ['turn', 0, 'check'], ['river', 2, 'check'], ['river', 0, 'bet', 11]];
  const view = buildView({ board: 'Kh7d2c5s9h', hole: 'Kc9c', hero: 2, preflop: SRP, post });
  const rm = rangeMix({ view, heroRange: BB_FLAT, villainRanges: [{ seat: 0, range: BTN }] });
  const e = sweep(rm.table, BTN);
  const pCall = rm.actions.find((a) => a.type === 'call').p;
  const req = 11 / 33;
  let checked = 0;
  for (const k of rm.table.liveList) {
    if (BB_FLAT[k] > 0 && e[k] < 0.4 * req) {
      assert.ok(pCall[k] < 1e-6, `calls with e=${e[k].toFixed(3)}`);
      checked++;
    }
  }
  assert.ok(checked > 10);
});

test('toy river game: polar range bets nuts + 1/3 bluffs, bluff-catcher calls 50%', () => {
  // OOP (seat 1, big blind) holds nuts (JT) or air (65); IP (seat 0, button) holds 99. Pot 10, stacks 10.
  const board = 'AsKsQd7h2c';
  const toyPre = [[0, 'raise', 5], [1, 'call']]; // pot 10, 10 behind: a pot-size bet is all-in
  const r1 = fromRange('JT, 65');
  const r0 = fromRange('99');
  const view = buildView({ nSeats: 2, dealer: 0, board, hole: 'JhTh', hero: 1, preflop: toyPre, stack: 15 });
  assert.equal(view.pot, 10);
  const rm = rangeMix({ view, heroRange: r1, villainRanges: [{ seat: 0, range: r0 }] });
  const pb = rm.actions.find((a) => a.type !== 'check').p;
  let nut = 0;
  let nutW = 0;
  let air = 0;
  for (let k = 0; k < N_COMBOS; k++) {
    if (!r1[k] || !rm.table.live[k]) continue;
    const isNut = COMBO_A[k] >> 2 === 9 || COMBO_B[k] >> 2 === 9 || COMBO_A[k] >> 2 === 8;
    if (isNut) {
      nut += pb[k];
      nutW++;
    } else air += pb[k];
  }
  assert.ok(nut / nutW >= 0.95, `nuts bet ${(nut / nutW).toFixed(3)}`);
  assert.ok(Math.abs(air / (air + nut) - 1 / 3) <= 0.03, `bluff share ${(air / (air + nut)).toFixed(3)}`);
  // IP with 99 facing a pot-size all-in from a balanced range (nuts 1 : air 0.5)
  const Vbet = new Float32Array(N_COMBOS);
  for (let k = 0; k < N_COMBOS; k++) if (r1[k]) Vbet[k] = COMBO_A[k] >> 2 === 9 || COMBO_B[k] >> 2 === 9 || COMBO_A[k] >> 2 === 8 ? 1 : 0.5;
  const v2 = buildView({ nSeats: 2, dealer: 0, board, hole: '9h9d', hero: 0, preflop: toyPre, post: [['river', 1, 'bet', 10]], stack: 15 });
  const res = postflopMix({ view: v2, heroRange: r0, villainRanges: [{ seat: 1, range: Vbet }], solver: 'off' });
  const call = res.actions.filter((a) => a.type === 'call').reduce((s, a) => s + a.freq, 0);
  assert.ok(Math.abs(call - 0.5) <= 0.05, `call ${call}`);
});

test('determinism: the same inputs give the same mix and the same sampled action', () => {
  // flop runouts are sampled with an RNG seeded from handId + board, so a rebuilt table is identical
  const view = btnCheckedTo('9s8h3s', 'Ts9c');
  const mk = () => postflopMix({ view, heroRange: BTN, villainRanges: [{ seat: 2, range: BB_FLAT }] });
  const a = mk();
  clearTableCache();
  const b = mk();
  assert.deepEqual(a.actions, b.actions);
  assert.deepEqual(sampleAction(a.actions, new RNG(42)), sampleAction(b.actions, new RNG(42)));
});

// ---------------------------------------------------------------- robustness

test('odd spots: facing all-in, min-bets, huge overbets, no raise allowed, multiway, every street', () => {
  const spots = [];
  // facing an all-in shove on the flop (call or fold only)
  spots.push(buildView({ board: 'Kh7d2c', hole: 'Ah7h', hero: 2, preflop: SRP, post: [['flop', 2, 'check'], ['flop', 0, 'bet', 195]] }));
  // facing a min-bet (1bb into 11)
  spots.push(buildView({ board: 'Kh7d2c', hole: 'Qh7c', hero: 2, preflop: SRP, post: [['flop', 2, 'check'], ['flop', 0, 'bet', 2]] }));
  // facing a 20x pot overbet with deep stacks
  spots.push(buildView({ board: 'Kh7d2c', hole: 'KcQc', hero: 2, preflop: SRP, post: [['flop', 2, 'check'], ['flop', 0, 'bet', 220]], stack: 1000 }));
  // facing a check-raise of our c-bet
  spots.push(buildView({ board: 'Jh8d3c', hole: 'AhJc', hero: 0, preflop: SRP, post: [['flop', 2, 'check'], ['flop', 0, 'bet', 4], ['flop', 2, 'raise', 14]] }));
  // short stack: min raise = max raise (all-in only)
  spots.push(buildView({ board: 'Kh7d2c', hole: 'AhKd', hero: 2, preflop: SRP, post: [['flop', 2, 'check'], ['flop', 0, 'bet', 8]], stacks: [200, 200, 12, 200, 200, 200] }));
  // turn and river, probe and donk lines
  spots.push(buildView({ board: 'Kh7d2c5s', hole: '6h5h', hero: 2, preflop: SRP, post: [['flop', 2, 'check'], ['flop', 0, 'check']] }));
  spots.push(buildView({ board: 'Kh7d2c5s9h', hole: 'Td9d', hero: 0, preflop: SRP, post: [['flop', 2, 'check'], ['flop', 0, 'bet', 4], ['flop', 2, 'call'], ['turn', 2, 'check'], ['turn', 0, 'check'], ['river', 2, 'bet', 30]] }));
  // three-way: BB donks, CO raises, BTN to act
  spots.push(buildView({ board: 'Qs9s4d', hole: 'JsTs', hero: 0, preflop: THREE_WAY, post: [['flop', 2, 'bet', 6], ['flop', 5, 'raise', 20]] }));
  spots.push(buildView({ board: 'Qs9s4d3h', hole: '4c4s', hero: 2, preflop: THREE_WAY, post: [['flop', 2, 'check'], ['flop', 5, 'bet', 8], ['flop', 0, 'call'], ['flop', 2, 'call']] }));
  for (const [i, view] of spots.entries()) {
    const villainRanges = view.players.filter((p) => !p.folded && p.id !== view.seat).map((p) => ({ seat: p.id, range: p.id === 5 ? CO : p.id === 0 ? (view.players[5].folded ? BTN : BTN_FLAT_VS_CO) : BB_FLAT }));
    const heroRange = view.seat === 0 ? BTN : view.seat === 5 ? CO : BB_FLAT;
    const res = postflopMix({ view, heroRange, villainRanges, detail: i % 2 ? 'full' : 'fast' });
    assert.ok(!res.details.fallback, `spot ${i}: ${res.details.warnings}`);
    assertLegalMix(res, view, `spot ${i}`);
    if (i === 0) assert.ok(res.actions.every((a) => a.type === 'call' || a.type === 'fold'), 'facing all-in: call/fold only');
  }
});

test('random engine games: every postflop decision returns a legal, finite mix', () => {
  const rng = new RNG(2024);
  let decisions = 0;
  for (let g = 0; g < 4; g++) {
    const nSeats = 2 + g;
    const game = new Game({ seats: Array.from({ length: nSeats }, (_, i) => ({ name: `p${i}` })), seed: 100 + g, startingStack: [40, 200, 600, 120][g] });
    for (let h = 0; h < 8; h++) {
      game.startHand();
      let guard = 0;
      while (game.current && guard++ < 200) {
        const view = game.viewFor(game.current.id);
        const L = view.legal;
        if (view.street !== 'preflop') {
          const villainRanges = view.players.filter((q) => q.id !== view.seat && q.inHand && !q.folded).map((q) => ({ seat: q.id, range: BTN }));
          const res = postflopMix({ view, heroRange: BB_FLAT, villainRanges });
          assert.ok(!res.details.fallback, String(res.details.warnings));
          assertLegalMix(res, view, `${view.street}`);
          decisions++;
        }
        const r = rng.next();
        let action;
        if (L.toCall > 0 && r < 0.2) action = { type: 'fold' };
        else if (L.canRaise && r > 0.7) {
          const pick = rng.int(4);
          let to = pick === 0 ? L.minRaiseTo : pick === 1 ? L.maxRaiseTo : Math.round(view.currentBet + view.pot * (pick === 2 ? 0.1 : 3 + rng.next() * 10));
          to = Math.max(L.minRaiseTo, Math.min(L.maxRaiseTo, to));
          action = { type: 'raise', amount: to };
        } else action = L.toCall > 0 ? { type: 'call' } : { type: 'check' };
        game.act(action);
      }
    }
  }
  assert.ok(decisions > 30, `${decisions} decisions`);
});

// ---------------------------------------------------------------- latency

// Each decision's time is min(wall clock, process CPU time): the CPU time leaves out the time the process waits for a
// core while other test files run in parallel (the wall-clock p95 failed under the full suite only), and the wall
// clock caps the CPU time where V8's parallel GC threads add to it.
test('latency p95: < 30 ms heads-up flop, < 45 ms three-way flop (after warm-up, fresh tables)', () => {
  const hu = ['Kh7d2c', '7h6h5d', 'QhJhTd', 'Ah7h2h', '9s8h3s', 'Td4c4s', 'AsKd5h', '2h2d2c'];
  const holes = ['AdQc', 'Jc9c'];
  const run = (mk) => {
    const times = [];
    for (let rep = 0; rep < 3; rep++) {
      for (const b of hu) {
        for (const h of holes) {
          const t0 = performance.now();
          const c0 = process.cpuUsage();
          mk(b, h);
          const cpu = process.cpuUsage(c0);
          times.push(Math.min(performance.now() - t0, (cpu.user + cpu.system) / 1000));
        }
      }
    }
    const warm = times.slice(holes.length * 2).sort((x, y) => x - y);
    return warm[Math.floor(warm.length * 0.95)];
  };
  const p95hu = run((b, h) => postflopMix({ view: btnCheckedTo(b, h), heroRange: BTN, villainRanges: [{ seat: 2, range: BB_FLAT }] }));
  const p95mw = run((b, h) => {
    const view = buildView({ board: b, hole: h, hero: 5, preflop: THREE_WAY, post: [['flop', 2, 'check']] });
    return postflopMix({ view, heroRange: CO, villainRanges: [{ seat: 2, range: BB_FLAT }, { seat: 0, range: BTN_FLAT_VS_CO }] });
  });
  assert.ok(p95hu < 30, `heads-up flop p95 ${p95hu.toFixed(1)} ms`);
  assert.ok(p95mw < 45, `three-way flop p95 ${p95mw.toFixed(1)} ms`);
});
