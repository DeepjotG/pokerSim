// Coach contract (src/strategy/advisor.js), checked on real engine views.
// - Seeded games at 2, 3, 6 and 9 players, preflop to river, with short stacks so that all-ins and side pots occur.
//   Every decision is checked against the contract (frequencies, legal amounts, bestEV, reasons, sources, key
//   numbers) in both detail levels.
// - Reference decisions (UTG AKs / 72o, heads-up 10bb K2o with the exact jam/fold EV).
// - The preflop EV model's anchor: the replies to a raise never let any two cards raise profitably (4-bet example).
// - Determinism: no RNG is touched (game, EV and bot RNGs), the same view gives the same advice.
// - gradeDecision: the engine's action shapes (all-in raise, bet as raise, all-in call), free folds, push/fold
//   thresholds, chart rings, in-mix, off-size raises.
// - Session integration (public history, tracker, showdown learning), ICM key numbers, malformed views, latency.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { Game } from '../src/game/engine.js';
import { Session, legalize } from '../src/game/session.js';
import { RNG } from '../src/core/rng.js';
import { parseCards } from '../src/core/cards.js';
import { equityMatrix } from '../src/strategy/jamfold.js';
import { classifyHand } from '../src/strategy/handinfo.js';
import { pushFoldChart } from '../src/strategy/pushfold.js';
import { advise, gradeDecision, warmUp, clearAdvisorCache, COACH } from '../src/strategy/advisor.js';

const BB = 10;
const SOURCES = new Set(['NASH_HU', 'JAMFOLD_APPROX', 'CHART', 'HEURISTIC', 'RIVER_SOLVER', 'EXPLOIT']);
const GRADES = new Set(['best', 'in-mix', 'fine', 'inaccuracy', 'mistake', 'blunder']);
const AGGRESSIVE = new Set(['bet', 'raise', 'allin']);
const fin = Number.isFinite;

warmUp();

/** A Game at 5/10 chips with `stacks` in bb (one entry per seat) or `stackBB` for everyone. */
function newGame(n, { stackBB = 100, stacks = null, ante = 0, seed = 7 } = {}) {
  const g = new Game({ seats: Array.from({ length: n }, (_, i) => ({ name: `p${i}` })), smallBlind: BB / 2, bigBlind: BB, ante, startingStack: stackBB * BB, seed, autoRebuy: true });
  if (stacks) g.players.forEach((p, i) => (p.stack = Math.round(stacks[i] * BB)));
  return g;
}

/** Preflop line: 'f' fold, 'c' call/check, 'j' all-in, a number = raise to that many bb. */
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

/** The view of the player to act, with optional replacement hole cards (preflop only). */
function viewToAct(g, hole = null) {
  const view = g.viewFor(g.current.id);
  if (hole) view.hole = parseCards(hole);
  return view;
}

const near = (got, want, tol, msg) => assert.ok(Math.abs(got - want) <= tol, `${msg}: got ${got}, want ${want} ± ${tol}`);

/** The advice contract for a decision view. */
function checkAdvice(adv, view, msg) {
  const L = view.legal;
  assert.ok(Array.isArray(adv.actions) && adv.actions.length > 0, `${msg}: actions`);
  near(adv.actions.reduce((s, a) => s + a.freq, 0), 1, 1e-9, `${msg}: frequencies sum`);
  for (const a of adv.actions) {
    const tag = `${msg}: ${a.type}${a.to != null ? ` ${a.to}` : ''}`;
    assert.ok(a.freq >= 0 && a.freq <= 1 + 1e-12, `${tag} freq ${a.freq}`);
    if (a.type === 'fold') assert.ok(L.toCall > 0, `${tag}: fold is offered only when facing a bet`);
    else if (a.type === 'check') assert.ok(L.canCheck, `${tag}: check needs canCheck`);
    else if (a.type === 'call') assert.ok(L.toCall > 0, `${tag}: call needs a bet to call`);
    else {
      assert.ok(AGGRESSIVE.has(a.type), `${tag}: known type`);
      assert.ok(L.canRaise, `${tag}: raising must be legal`);
      assert.ok(Number.isInteger(a.to), `${tag}: whole chips`);
      assert.ok(a.to >= L.minRaiseTo && a.to <= L.maxRaiseTo, `${tag}: within [${L.minRaiseTo}, ${L.maxRaiseTo}]`);
      if (a.type === 'allin') assert.equal(a.to, L.maxRaiseTo, `${tag}: all-in is the max`);
      if (a.type === 'bet') assert.ok(L.isBet, `${tag}: bet only when nothing was bet`);
      if (a.type === 'raise') assert.ok(!L.isBet || a.to < L.maxRaiseTo, `${tag}: raise vs bet naming`);
      // what the engine receives: legalize keeps the amount as is
      assert.deepEqual(legalize({ type: a.type, amount: a.to }, L), { type: 'raise', amount: a.to }, `${tag}: legalize is a no-op`);
    }
    if (a.ev != null) {
      assert.ok(fin(a.ev) && fin(a.evBB), `${tag}: finite EV`);
      near(a.evBB, a.ev / adv.bigBlind, 1e-9, `${tag}: evBB`);
      if (fin(a.evLow) && fin(a.evHigh)) assert.ok(a.evLow <= a.ev + 1e-9 && a.ev <= a.evHigh + 1e-9, `${tag}: band contains the EV`);
    }
  }
  // types are unique per size
  const keys = adv.actions.map((a) => `${a.type}:${a.to ?? ''}`);
  assert.equal(new Set(keys).size, keys.length, `${msg}: duplicate actions ${keys}`);
  // recommended = highest frequency; bestEV = argmax EV over the PLAYED actions when every played action has an EV
  // (zero-frequency alternatives carry simplified prices and are never the grading yardstick: COACH-1)
  const maxFreq = Math.max(...adv.actions.map((a) => a.freq));
  assert.equal(adv.recommended.freq, maxFreq, `${msg}: recommended`);
  if (adv.actions.every((a) => !(a.freq > 0) || fin(a.ev))) {
    const evs = adv.actions.filter((a) => a.freq > 0 && fin(a.ev)).map((a) => a.ev);
    if (evs.length) near(adv.bestEV.ev, Math.max(...evs), 1e-9, `${msg}: bestEV is the argmax of the played actions`);
    assert.ok(adv.bestEV.freq > 0, `${msg}: bestEV is a played action`);
  }
  assert.ok(adv.reasons.length >= 3 && adv.reasons.length <= 7, `${msg}: ${adv.reasons.length} reasons`);
  for (const r of adv.reasons) assert.ok(typeof r.kind === 'string' && typeof r.text === 'string' && r.text.length > 10, `${msg}: reason ${JSON.stringify(r)}`);
  assert.ok(SOURCES.has(adv.source) && SOURCES.has(adv.baseSource), `${msg}: source ${adv.source}/${adv.baseSource}`);
  assert.ok(['high', 'medium', 'low'].includes(adv.confidence), `${msg}: confidence`);
  assert.ok(Array.isArray(adv.warnings));
  assert.ok(typeof adv.spot.label === 'string' && adv.spot.label.length > 0);
  if (adv.source !== 'NASH_HU' && adv.baseSource !== 'NASH_HU') assert.ok(adv.warnings.some((w) => /model estimates/.test(w)), `${msg}: estimate warning`);
  for (const w of adv.warnings) assert.ok(!/\bsolved\b/i.test(w));
  // key numbers (MDF and required equity definitions)
  // MDF/alpha: the last bet or raise this street, as chips added vs the pot before it, the defence shared by the
  // players still answering it; preflop with only blinds and limps in there is no bet faced, no pot odds, no MDF
  const kn = adv.keyNumbers;
  const onStreet = (view.events || []).filter((e) => e.type === 'action' && e.street === view.street);
  const lastAgg = [...onStreet].reverse().find((e) => e.action === 'bet' || e.action === 'raise');
  if (L.toCall > 0 && (lastAgg || view.street !== 'preflop')) {
    const excess = Math.max(0, L.toCall - L.callAmount);
    near(kn.requiredEquity, L.callAmount / (view.pot - excess + L.callAmount), 1e-12, `${msg}: required equity`);
    if (lastAgg) {
      const alpha = lastAgg.amount / (lastAgg.potBefore + lastAgg.amount);
      const n = view.players.filter((p) => p.inHand && !p.folded && !p.allIn && p.id !== lastAgg.player).length;
      near(kn.mdf, n > 1 ? 1 - alpha ** (1 / n) : 1 - alpha, 1e-12, `${msg}: MDF`);
      near(kn.bluffBreakEven, alpha, 1e-12, `${msg}: alpha`);
    }
  } else {
    assert.equal(kn.requiredEquity, null);
    assert.equal(kn.mdf, null);
  }
  near(kn.effStackBB, adv.spot.effStackBB, 1e-9, `${msg}: effective stack`);
}

/** Extra checks for detail 'full'. */
function checkFull(adv, view, msg) {
  const e = adv.hand.equity;
  assert.ok(fin(e.vsRandom) && e.vsRandom >= 0 && e.vsRandom <= 1, `${msg}: equity vs random`);
  if (e.vsRange != null) assert.ok(e.vsRange >= 0 && e.vsRange <= 1, `${msg}: equity vs range`);
  if (view.street !== 'preflop') {
    assert.ok(adv.ranges && adv.ranges.hero && adv.ranges.villains.length === adv.spot.villains.length, `${msg}: ranges`);
    for (const v of [adv.ranges.hero, ...adv.ranges.villains]) {
      const cells = Object.keys(v.grid169);
      assert.equal(cells.length, 169, `${msg}: 13x13 grid`);
      assert.ok(Object.values(v.grid169).every((x) => x >= 0 && x <= 1 + 1e-9));
    }
    if (view.board.length < 5) assert.ok(adv.hand.outs && fin(adv.hand.outs.count), `${msg}: outs`);
  } else if (adv.baseSource === 'CHART') {
    assert.ok(adv.chart && adv.chart.name && adv.chart.range && adv.chart.heroClass, `${msg}: chart`);
  }
  // the grading of every candidate works
  for (const a of adv.actions) {
    const chosen = AGGRESSIVE.has(a.type) ? { type: 'raise', amount: a.to } : { type: a.type };
    const gr = gradeDecision(adv, chosen);
    assert.ok(GRADES.has(gr.grade), `${msg}: grade ${gr.grade}`);
    assert.ok(fin(gr.evLoss) && gr.evLoss >= 0 && typeof gr.text === 'string');
    if (a.freq >= COACH.inMix) assert.ok(gr.grade === 'best' || gr.grade === 'in-mix', `${msg}: ${a.type} in the mix graded ${gr.grade}`);
  }
}

/** Draw an action from a list of {freq}. */
function sample(actions, rng) {
  let u = rng.next();
  for (const a of actions) {
    u -= a.freq;
    if (u <= 0 && a.freq > 0) return a;
  }
  return actions.find((a) => a.freq > 0) || actions[0];
}

/** A random legal action (explores odd lines: min-raises, overbets, all-ins, calls of all-ins). */
function randomLegal(L, rng) {
  const opts = [];
  if (L.toCall > 0) opts.push({ type: 'fold' }, { type: 'call' });
  else opts.push({ type: 'check' });
  if (L.canRaise) {
    opts.push({ type: 'raise', amount: L.maxRaiseTo });
    opts.push({ type: 'raise', amount: Math.round(L.minRaiseTo + rng.next() * (L.maxRaiseTo - L.minRaiseTo)) });
  }
  return opts[rng.int(opts.length)];
}

// ---------------------------------------------------------------- reference decisions

test('reference decisions: UTG AKs raises, UTG 72o folds, heads-up 10bb K2o jams (NASH_HU, exact EV)', () => {
  for (const detail of ['fast', 'full']) {
    const g = newGame(6);
    g.startHand();
    const view = viewToAct(g, 'AhKh');
    assert.equal(view.position, 'UTG');
    const ak = advise(view, { detail });
    checkAdvice(ak, view, `UTG AKs ${detail}`);
    assert.equal(ak.source, 'CHART');
    assert.equal(ak.recommended.type, 'raise');
    assert.equal(ak.recommended.freq, 1);
    assert.equal(ak.recommended.to, 25, 'opens to 2.5bb');
    view.hole = parseCards('7c2d');
    const trash = advise(view, { detail });
    checkAdvice(trash, view, `UTG 72o ${detail}`);
    assert.equal(trash.recommended.type, 'fold');
    assert.equal(trash.recommended.freq, 1);
    if (detail === 'full') {
      assert.equal(ak.bestEV.type, 'raise', 'the EV model agrees with the chart for AKs');
      assert.equal(trash.bestEV.type, 'fold', 'and for 72o');
      assert.equal(ak.chart.heroClass, 'AKs');
      assert.equal(ak.chart.action, 'raise to 2.5bb');
    }
  }
  const chart = pushFoldChart(equityMatrix(), 10);
  for (const detail of ['fast', 'full']) {
    const g = newGame(2, { stackBB: 10 });
    g.startHand();
    const view = viewToAct(g, 'Kh2c');
    assert.equal(view.position, 'SB');
    const adv = advise(view, { detail });
    checkAdvice(adv, view, `HU K2o ${detail}`);
    assert.equal(adv.source, 'NASH_HU');
    assert.equal(adv.recommended.type, 'allin');
    assert.equal(adv.recommended.freq, 1);
    assert.equal(adv.recommended.to, view.legal.maxRaiseTo);
    // the jam EV is pushfold.js's exact pushGain (EV(jam) - EV(fold), in bb)
    near(adv.recommended.evBB, chart.pushGain.K2o, 1e-9, 'pushGain K2o');
    near(adv.keyNumbers.pushFold.handMarginBB, chart.pushGain.K2o, 1e-3, 'margin');
    assert.equal(adv.bestEV.type, 'allin', 'bestEV stays on the jam/fold scale');
    assert.ok(!adv.warnings.some((w) => /model estimates/.test(w)), 'no estimate warning for the exact solution');
    // a limp is outside the jam/fold model: no EV on the solver's scale
    const limp = adv.actions.find((a) => a.type === 'call');
    assert.equal(limp.ev, null);
    if (detail === 'full') assert.ok(fin(limp.evApprox), 'the rough estimate is kept apart');
  }
});

test('preflop EV model: the replies are anchored so that raising any two cards never profits', () => {
  // The button opens 2.5bb and the big blind 3-bets to 11bb. The design's 3-bettor continued against a 4-bet with
  // 'QQ+, AK' only (about 19% of its 3-bet range), so a 4-bet with any two cards showed +7bb; the integrated charts
  // flat more (about 45% continue). Either way the worst hand must not 4-bet at a profit: when the chart replies
  // still let it, the anchor scales their folds down until it is indifferent.
  const g = newGame(6);
  g.startHand();
  play(g, ['f', 'f', 'f', 2.5, 'f', 11]);
  const view = viewToAct(g, '3c2d');
  assert.equal(view.position, 'BTN');
  const worst = advise(view, { detail: 'full' });
  checkAdvice(worst, view, 'BTN 32o vs a 3-bet');
  assert.equal(worst.recommended.type, 'fold');
  const fourBet = worst.actions.find((a) => a.type === 'raise');
  assert.ok(fourBet && fin(fourBet.ev), 'the 4-bet is priced');
  const P = view.pot;
  const A = fourBet.to - view.bet;
  assert.ok(fourBet.parts.foldEquity <= A / (P + A) + 1e-9, `reply folds ${fourBet.parts.foldEquity} <= bluff break-even ${A / (P + A)}`);
  assert.ok(fourBet.evBB <= 0.01, `the worst hand (32o) never 4-bets at a profit: ${fourBet.evBB}`);
  if (fourBet.parts.foldEquityCharts != null) {
    // anchored: the chart replies fold more than the anchor allows, and 32o ends up indifferent
    assert.ok(fourBet.parts.foldEquityCharts >= fourBet.parts.foldEquity, 'the anchor only lowers the folds');
    near(fourBet.evBB, 0, 0.01, 'anchored: the worst hand is indifferent between 4-betting and folding');
  }
  // a marginal hand: a small EV inside the estimate's uncertainty, so no EV-vs-chart conflict warning
  view.hole = parseCards('8c5d');
  const marginal = advise(view, { detail: 'full' });
  const fb = marginal.actions.find((a) => a.type === 'raise');
  assert.ok(Math.abs(fb.evBB) < 1, `8-5o 4-bet EV ${fb.evBB}`);
  assert.ok(!marginal.warnings.some((w) => /one-step EV estimate prefers/.test(w)), marginal.warnings.join(' | '));
  // value hands stay clearly profitable
  view.hole = parseCards('AhAd');
  assert.ok(advise(view, { detail: 'full' }).actions.find((a) => a.type === 'raise').evBB > 3, 'AA 4-bets for value');
  // a first-in open: the chart replies already deter any two cards, so the anchor does not apply
  const g2 = newGame(6);
  g2.startHand();
  const open = advise(viewToAct(g2, '7c2d'), { detail: 'full' });
  const raise = open.actions.find((a) => a.type === 'raise');
  assert.ok(raise && raise.parts && raise.parts.foldEquityCharts === undefined, 'no anchor on a UTG open');
  assert.ok(raise.ev < 0, `opening 72o UTG loses (${raise.evBB}bb)`);
});

// ---------------------------------------------------------------- real games

const TABLES = [
  { n: 2, stacks: [9, 60], seed: 11 },
  { n: 2, stacks: [100, 100], seed: 12 },
  { n: 3, stacks: [12, 40, 100], seed: 13, ante: 1 },
  { n: 6, stacks: [100, 7, 30, 100, 18, 60], seed: 14 },
  { n: 9, stacks: [100, 25, 6, 100, 45, 100, 12, 80, 100], seed: 15, ante: 1 },
];

test('every decision of seeded 2/3/6/9-player games satisfies the contract (fast and full)', (t) => {
  const rng = new RNG(2024);
  const seen = { streets: new Set(), facingAllIn: 0, sidePots: 0, allIns: 0, players: new Set(), sources: new Set(), decisions: 0 };
  for (const t of TABLES) {
    const g = newGame(t.n, { stacks: t.stacks, ante: t.ante || 0, seed: t.seed });
    for (let h = 0; h < 3; h++) {
      g.startHand();
      let guard = 0;
      while (!g.hand.finished && guard++ < 200) {
        const view = g.viewFor(g.current.id);
        const L = view.legal;
        const msg = `${t.n}p hand ${h} ${view.street} seat ${view.seat}`;
        const gs = g.rng.getState();
        const es = g.evRng.getState();
        const fast = advise(view, { detail: 'fast' });
        checkAdvice(fast, view, `${msg} fast`);
        const full = advise(view, { detail: 'full' });
        checkAdvice(full, view, `${msg} full`);
        checkFull(full, view, msg);
        assert.deepEqual(g.rng.getState(), gs, `${msg}: game RNG untouched`);
        assert.deepEqual(g.evRng.getState(), es, `${msg}: EV RNG untouched`);
        seen.decisions++;
        seen.streets.add(view.street);
        seen.players.add(t.n);
        seen.sources.add(full.source);
        if (view.players.some((p) => p.id !== view.seat && p.allIn && !p.folded) && L.toCall > 0) seen.facingAllIn++;
        // play: mostly the advice, sometimes a random legal action
        const a = rng.next() < 0.8 ? sample(fast.actions, rng) : null;
        const action = a ? legalize({ type: a.type, amount: a.to }, L) : legalize(randomLegal(L, rng), L);
        const ev = g.act(action);
        if (ev && ev.allIn) seen.allIns++;
      }
      assert.ok(g.hand.finished, 'the hand ends');
      if (g.hand.result.pots.length > 1) seen.sidePots++;
    }
  }
  t.diagnostic(`decisions ${seen.decisions}, all-ins ${seen.allIns}, facing all-in ${seen.facingAllIn}, side pots ${seen.sidePots}, sources ${[...seen.sources].join('/')}`);
  assert.deepEqual([...seen.players].sort((a, b) => a - b), [2, 3, 6, 9]);
  for (const s of ['preflop', 'flop', 'turn', 'river']) assert.ok(seen.streets.has(s), `reached the ${s}`);
  assert.ok(seen.allIns >= 3, `all-ins: ${seen.allIns}`);
  assert.ok(seen.facingAllIn >= 2, `decisions facing an all-in: ${seen.facingAllIn}`);
  assert.ok(seen.decisions >= 60, `decisions: ${seen.decisions}`);
});

test('scripted spots: facing an all-in with a side pot, short all-in that does not re-open, multiway river', () => {
  // 3 players, one with 4bb: it jams at its first turn, the others limp or call until one faces the all-in
  {
    const g = newGame(3, { stacks: [4, 100, 100], seed: 21 });
    g.startHand();
    let checked = false;
    let guard = 0;
    while (!g.hand.finished && guard++ < 10) {
      const seat = g.current.id;
      const view = g.viewFor(seat);
      const L = view.legal;
      if (seat === 0) {
        g.act(L.canRaise ? { type: 'raise', amount: L.maxRaiseTo } : { type: 'call' });
        continue;
      }
      if (view.players[0].allIn && L.toCall > 0) {
        view.hole = parseCards('AsQs');
        for (const detail of ['fast', 'full']) {
          const adv = advise(view, { detail });
          checkAdvice(adv, view, `vs all-in ${detail}`);
          if (detail === 'full') checkFull(adv, view, 'vs all-in');
          assert.ok(adv.actions.some((a) => a.type === 'call'), 'calling the all-in is offered');
        }
        checked = true;
        break;
      }
      g.act(L.toCall > 0 ? { type: 'call' } : { type: 'check' });
    }
    assert.ok(checked, 'reached a decision facing the all-in');
  }
  // side pot: the 4bb stack jams, one big stack raises over it, the other calls; every later decision sits next to
  // an all-in player (main pot + side pot) until the river
  {
    const g = newGame(3, { stacks: [4, 100, 100], seed: 24 });
    g.startHand();
    let raised = false;
    let nextToAllIn = 0;
    const streets = new Set();
    let guard = 0;
    while (!g.hand.finished && guard++ < 60) {
      const seat = g.current.id;
      const view = g.viewFor(seat);
      const L = view.legal;
      if (seat === 0) {
        g.act(L.canRaise ? { type: 'raise', amount: L.maxRaiseTo } : { type: L.toCall > 0 ? 'call' : 'check' });
        continue;
      }
      if (view.players[0].allIn) {
        for (const detail of ['fast', 'full']) {
          const adv = advise(view, { detail });
          checkAdvice(adv, view, `side pot ${view.street} ${detail}`);
          if (detail === 'full') checkFull(adv, view, `side pot ${view.street}`);
          assert.equal(adv.spot.villains.length, 2, 'the all-in player is still a live opponent');
        }
        nextToAllIn++;
        streets.add(view.street);
        if (!raised && L.canRaise && view.street === 'preflop') {
          g.act({ type: 'raise', amount: Math.min(L.maxRaiseTo, Math.max(L.minRaiseTo, 12 * BB)) });
          raised = true;
          continue;
        }
      }
      g.act(L.toCall > 0 ? { type: 'call' } : { type: 'check' });
    }
    assert.ok(g.hand.finished);
    assert.ok(g.hand.result.pots.length >= 2, `pots: ${g.hand.result.pots.length}`);
    assert.ok(nextToAllIn >= 6 && streets.has('river'), `decisions next to the all-in: ${nextToAllIn} (${[...streets]})`);
  }
  // a short all-in raise that does not re-open: the original raiser may only call or fold
  {
    const g = newGame(3, { stacks: [100, 100, 100], seed: 22 });
    g.startHand();
    const opener = g.current.id;
    g.act({ type: 'raise', amount: 3 * BB });
    // next player: shove for slightly more than a call (stack 3.5bb)
    const shover = g.current.id;
    g.players[shover].stack = Math.min(g.players[shover].stack, 35 - g.players[shover].bet);
    const L1 = g.legalActions();
    g.act(L1.canRaise ? { type: 'raise', amount: L1.maxRaiseTo } : { type: 'call' });
    if (!g.hand.finished && g.current.id !== opener) g.act({ type: 'fold' });
    assert.ok(!g.hand.finished && g.current.id === opener, 'the opener faces the short all-in');
    const view = viewToAct(g, 'KsKh');
    assert.equal(view.legal.canRaise, false, 'a short all-in does not re-open the betting');
    for (const detail of ['fast', 'full']) {
      const adv = advise(view, { detail });
      checkAdvice(adv, view, `closed action ${detail}`);
      assert.ok(adv.actions.every((a) => !AGGRESSIVE.has(a.type)), 'no raise when the betting is closed');
      assert.equal(adv.recommended.type, 'call', 'KK calls the extra half big blind');
    }
  }
  // 3-way river: everyone checks down to the river, the first player to act on the river
  {
    const g = newGame(3, { seed: 23 });
    g.startHand();
    let guard = 0;
    while (!g.hand.finished && g.hand.street !== 'river' && guard++ < 50) {
      const L = g.legalActions();
      g.act(L.toCall > 0 ? { type: 'call' } : { type: 'check' });
    }
    assert.equal(g.hand.street, 'river');
    const view = viewToAct(g);
    for (const detail of ['fast', 'full']) {
      const adv = advise(view, { detail });
      checkAdvice(adv, view, `3-way river ${detail}`);
      if (detail === 'full') checkFull(adv, view, '3-way river');
      assert.equal(adv.spot.villains.length, 2);
      assert.ok(adv.warnings.some((w) => /multiway/.test(w)));
    }
  }
});

/**
 * A 6-max hand with rigged cards: BTN (seat 0) opens to 2.5bb, only the BB (seat 2) calls; the BB check-calls the
 * flop (1.7bb) and the turn (6bb) and faces an 18bb river bet on Ah Kc 8d 3s Jc. Returns the BB's river view.
 */
function riverFacingBet(bbHole) {
  const g = newGame(6, { seed: 7 });
  g.dealer = 5; // the button moves to seat 0
  g.startHand();
  const holes = { 2: parseCards(bbHole), 0: parseCards('AsKd') };
  const board = parseCards('AhKc8d3sJc');
  const used = new Set([...holes[2], ...holes[0], ...board]);
  const rest = [];
  for (let c = 0; c < 52; c++) if (!used.has(c)) rest.push(c);
  let next = 0;
  for (const p of g.players) p.hole = holes[p.id] || [rest[next++], rest[next++]];
  g.deck.cards = [...g.deck.cards.slice(0, g.deck.pos), ...board, ...rest.slice(next)];
  const line = ['f', 'f', 'f', 25, 'f', 'c', 'k', 17, 'c', 'k', 60, 'c', 'k', 180];
  for (const a of line) g.act(a === 'f' ? { type: 'fold' } : a === 'c' ? { type: 'call' } : a === 'k' ? { type: 'check' } : { type: 'raise', amount: a });
  assert.equal(g.current.id, 2);
  return g.viewFor(2);
}

test('off-range hands: no bluff-raise against its own EV estimate (the range balance is not theirs)', () => {
  // 5c4d never gets here on this line (range weight ~4e-6): the heuristic used to rank it as the top river
  // bluff-raise (all-in 88%) although its own EV estimate prefers folding; the river solver folds it too
  const air = riverFacingBet('5c4d');
  for (const detail of ['fast', 'full']) {
    const adv = advise(air, { detail });
    checkAdvice(adv, air, `off-range air ${detail}`);
    const aggr = adv.actions.filter((a) => AGGRESSIVE.has(a.type)).reduce((s, a) => s + a.freq, 0);
    assert.equal(aggr, 0, `${detail}: no bluff-raise with an off-range hand`);
    assert.equal(adv.recommended.type, 'fold');
  }
  assert.ok(advise(air, { detail: 'fast' }).warnings.some((w) => /almost never in your range/.test(w)));
  // an in-range bluff candidate keeps the range-level mix (no guard, no warning)
  const inRange = advise(riverFacingBet('Tc9c'), { detail: 'fast' });
  assert.ok(!inRange.warnings.some((w) => /almost never in your range/.test(w)));
});

// ---------------------------------------------------------------- determinism

test('determinism: identical advice for the same view, no RNG consumed (game, EV, bot RNGs)', () => {
  const g = newGame(6, { seed: 31 });
  g.startHand();
  play(g, ['f', 'f', 2.5, 'f', 'c']); // CO opens, BB calls
  let guard = 0;
  while (!g.hand.finished && g.hand.street === 'preflop' && guard++ < 10) g.act(g.legalActions().toCall > 0 ? { type: 'call' } : { type: 'check' });
  const view = viewToAct(g);
  assert.equal(view.street, 'flop');
  const botRng = new RNG(99);
  const before = { bot: botRng.getState(), game: g.rng.getState(), ev: g.evRng.getState() };
  const tracker = { tendencies: (seat) => ({ name: `p${seat}`, hands: 60, foldToCbet: { k: 40, n: 60 }, afq: { k: 20, n: 60 } }) };
  for (const ctx of [{ detail: 'fast', rng: botRng }, { detail: 'full' }, { detail: 'fast', rng: botRng, tracker, mode: 'exploit' }, { detail: 'full', tracker, mode: 'exploit' }]) {
    const a = advise(view, ctx);
    // something else in between: another table and another view
    const other = newGame(2, { seed: 32 });
    other.startHand();
    advise(viewToAct(other), { detail: ctx.detail });
    const b = advise(view, ctx);
    assert.deepEqual(b, a, `same advice twice (${ctx.detail} ${ctx.mode || 'balanced'})`);
    assert.ok(fin(a.ms) && Object.keys(a).indexOf('ms') < 0, 'timing is informational and not enumerable');
  }
  assert.deepEqual(botRng.getState(), before.bot, 'ctx.rng is never consumed');
  assert.deepEqual(g.rng.getState(), before.game);
  assert.deepEqual(g.evRng.getState(), before.ev);
  // the hand goes on identically after advice
  const g2 = newGame(6, { seed: 31 });
  g2.startHand();
  play(g2, ['f', 'f', 2.5, 'f', 'c']);
  guard = 0;
  while (!g2.hand.finished && g2.hand.street === 'preflop' && guard++ < 10) g2.act(g2.legalActions().toCall > 0 ? { type: 'call' } : { type: 'check' });
  assert.deepEqual(g2.hand.board, g.hand.board);
  assert.deepEqual(g2.players.map((p) => p.hole), g.players.map((p) => p.hole));
});

test('no-decision and malformed views never throw', () => {
  const g = newGame(3, { seed: 41 });
  g.startHand();
  const toAct = g.current.id;
  const other = (toAct + 1) % 3;
  const idle = advise(g.viewFor(other), { detail: 'full' });
  assert.equal(idle.actions.length, 0, 'not this seat\'s turn: no mix');
  assert.equal(idle.recommended, null);
  assert.equal(gradeDecision(idle, { type: 'fold' }).grade, 'fine');
  for (const bad of [null, undefined, 42, {}, { legal: {} }, { legal: { player: 0, toCall: 0 }, seat: 0, hole: [] }, { ...g.viewFor(toAct), hole: [99, -1] }, { ...g.viewFor(toAct), board: [1, 1, 1], street: 'flop' }, { ...g.viewFor(toAct), players: null, events: null }]) {
    const adv = advise(bad, { detail: 'full' });
    assert.ok(adv && Array.isArray(adv.actions) && Array.isArray(adv.reasons) && Array.isArray(adv.warnings));
    if (adv.actions.length) near(adv.actions.reduce((s, a) => s + a.freq, 0), 1, 1e-9, 'fallback mix');
    assert.ok(GRADES.has(gradeDecision(adv, { type: 'check' }).grade));
  }
  assert.ok(GRADES.has(gradeDecision(null, null).grade));
  assert.ok(GRADES.has(gradeDecision({ actions: [{ type: 'fold' }] }, { type: 'raise' }).grade));
});

// ---------------------------------------------------------------- grading

test('gradeDecision: engine action shapes, free folds, push/fold thresholds, chart rings, in-mix, off-size raises', () => {
  // heads-up 10bb: the all-in raise is matched to the jam; folding K2o loses its exact pushGain (0.12bb)
  const hu = newGame(2, { stackBB: 10 });
  hu.startHand();
  const huView = viewToAct(hu, 'Kh2c');
  const huAdv = advise(huView, { detail: 'full' });
  const jam = gradeDecision(huAdv, { type: 'raise', amount: huView.legal.maxRaiseTo });
  assert.equal(jam.grade, 'best');
  assert.equal(jam.matched.type, 'allin');
  assert.equal(jam.freqInMix, 1);
  const fold = gradeDecision(huAdv, { type: 'fold' });
  const pushGain = pushFoldChart(equityMatrix(), 10).pushGain.K2o;
  near(fold.evLossBB, pushGain, 1e-9, 'fold loses pushGain');
  assert.equal(fold.grade, 'inaccuracy', '0.05 <= 0.12bb < 0.25bb');
  assert.match(fold.text, /Nash \(exact\)/);
  huView.hole = parseCards('AhAd');
  const aa = advise(huView, { detail: 'full' });
  assert.equal(gradeDecision(aa, { type: 'fold' }).grade, 'blunder', 'folding AA at 10bb loses > 1bb');
  const limpAA = gradeDecision(aa, { type: 'call' });
  assert.equal(limpAA.grade, 'inaccuracy', 'outside the jam/fold model: at worst an inaccuracy');
  assert.match(limpAA.text, /outside the jam\/fold model/);
  huView.hole = parseCards('7c2d');
  const trash = advise(huView, { detail: 'full' });
  const jam72 = gradeDecision(trash, { type: 'raise', amount: huView.legal.maxRaiseTo });
  near(jam72.evLossBB, -pushFoldChart(equityMatrix(), 10).pushGain['72o'], 1e-9, 'jamming 72o loses -pushGain');
  assert.equal(jam72.grade, 'mistake', '0.25 <= 0.49bb < 1bb');

  // free fold: always a blunder
  const g3 = newGame(3, { seed: 51 });
  g3.startHand();
  play(g3, ['c', 'c']); // BTN limps, SB completes: the BB can check
  const bbView = viewToAct(g3, '7c2d');
  assert.ok(bbView.legal.canCheck);
  const bbAdv = advise(bbView, { detail: 'full' });
  const freeFold = gradeDecision(bbAdv, { type: 'fold' });
  assert.equal(freeFold.grade, 'blunder');
  assert.match(freeFold.text, /checking was free/);
  assert.equal(gradeDecision(bbAdv, { type: 'check' }).grade, 'best');

  // chart rings at UTG (6-max 100bb): 72o open is far outside the chart, a hand just outside is an inaccuracy
  const g6 = newGame(6);
  g6.startHand();
  const utg = viewToAct(g6, '7c2d');
  const open72 = gradeDecision(advise(utg, { detail: 'full' }), { type: 'raise', amount: 25 });
  assert.equal(open72.grade, 'mistake');
  assert.match(open72.text, /well outside the chart/);
  utg.hole = parseCards('KdTc');
  const kto = advise(utg, { detail: 'full' });
  const openKTo = gradeDecision(kto, { type: 'raise', amount: 25 });
  assert.equal(openKTo.grade, 'inaccuracy');
  assert.match(openKTo.text, /just outside the chart/);
  // a pure chart answer is high confidence
  assert.equal(kto.source, 'CHART');
  assert.equal(kto.confidence, 'high');
  // QJo is a 50/50 chart hand whose one-step EV estimate prefers the raise: the coach says which to trust, and the
  // disagreement does not lower the chart's confidence below 'medium'
  utg.hole = parseCards('QdJc');
  const qjo = advise(utg, { detail: 'full' });
  assert.equal(qjo.source, 'CHART');
  assert.notEqual(qjo.bestEV.type, qjo.recommended.type);
  assert.ok(qjo.warnings.some((w) => /chart is the better guide/.test(w)), qjo.warnings.join(' | '));
  assert.equal(qjo.confidence, 'medium');
  // chart spots ignore the raise size; in-mix actions are 'best' or 'in-mix'
  utg.hole = parseCards('AhKh');
  const akAdv = advise(utg, { detail: 'full' });
  const big = gradeDecision(akAdv, { type: 'raise', amount: 40 });
  assert.equal(big.grade, 'best');
  assert.match(big.text, /usual size/);
  utg.hole = parseCards('6h5h');
  const mixed = advise(utg, { detail: 'full' });
  const mixFreq = mixed.actions.find((a) => a.type === 'raise').freq;
  if (mixFreq >= COACH.inMix && mixFreq < 1) {
    const both = [gradeDecision(mixed, { type: 'raise', amount: 25 }).grade, gradeDecision(mixed, { type: 'fold' }).grade];
    assert.ok(both.every((x) => x === 'best' || x === 'in-mix'), both.join());
  }

  // postflop: a bet arrives as { type: 'raise' } with legal.isBet; an off-size bet is matched to the nearest size
  const gp = newGame(2, { seed: 52 });
  gp.startHand();
  play(gp, ['c', 'c']); // SB limps, BB checks
  const flop = viewToAct(gp);
  assert.equal(flop.street, 'flop');
  assert.ok(flop.legal.isBet);
  const fAdv = advise(flop, { detail: 'full' });
  const bets = fAdv.actions.filter((a) => a.type === 'bet');
  assert.ok(bets.length >= 2, 'the coach prices several sizes');
  for (const b of bets) {
    const gr = gradeDecision(fAdv, { type: 'raise', amount: b.to });
    assert.equal(gr.matched.type, 'bet');
    assert.equal(gr.matched.to, b.to);
    if (b.freq >= COACH.inMix) assert.ok(gr.grade === 'best' || gr.grade === 'in-mix');
  }
  const offTo = Math.min(flop.legal.maxRaiseTo - 1, Math.max(flop.legal.minRaiseTo, Math.round(bets[0].to * 1.7) + 1));
  const off = gradeDecision(fAdv, { type: 'raise', amount: offTo });
  assert.ok(GRADES.has(off.grade) && fin(off.evLoss));
  assert.ok(off.matched && off.matched.type === 'bet' || off.matched.type === 'allin');
  const shove = gradeDecision(fAdv, { type: 'raise', amount: flop.legal.maxRaiseTo });
  assert.equal(shove.matched.type, 'allin', 'an all-in raise is matched to the all-in');

  // an all-in call arrives as { type: 'call' }
  const gc = newGame(2, { stacks: [8, 100], seed: 53 });
  gc.startHand();
  let guard = 0;
  while (!gc.hand.finished && guard++ < 6) {
    const L = gc.legalActions();
    if (gc.players[gc.current.id].stack + gc.players[gc.current.id].bet <= 8 * BB) {
      gc.act(L.canRaise ? { type: 'raise', amount: L.maxRaiseTo } : { type: 'call' });
      continue;
    }
    if (gc.livePlayers().some((p) => p.allIn)) break;
    gc.act(L.toCall > 0 ? { type: 'call' } : { type: 'check' });
  }
  assert.ok(!gc.hand.finished, 'the big stack faces the 8bb all-in');
  {
    const v = viewToAct(gc, 'AsAd');
    const adv = advise(v, { detail: 'full' });
    const call = gradeDecision(adv, { type: 'call' });
    assert.equal(call.matched.type, 'call');
    assert.equal(call.grade, 'best');
  }
});

// ---------------------------------------------------------------- session integration

test('session integration: tracker, public history and showdown learning, coach leaves the session untouched', () => {
  const botFactory = (seatCfg, { rng }) => ({
    decide(view, ctx) {
      const adv = advise(view, { tracker: ctx.tracker, rng, mode: 'balanced', detail: 'fast' });
      const a = sample(adv.actions, rng);
      return { type: a.type, amount: a.to };
    },
  });
  const seats = [{ name: 'Hero', human: true }, { name: 'Bot A' }, { name: 'Bot B' }, { name: 'Bot C' }];
  const s = new Session({ mode: 'cash', seats, smallBlind: 5, bigBlind: 10, startingStack: 600, seed: 77 }, { botFactory });
  const rng = new RNG(5);
  let graded = 0;
  for (let h = 0; h < 8; h++) {
    s.startHand();
    let guard = 0;
    while (!s.isHandOver() && guard++ < 100) {
      s.runBots();
      if (s.isHandOver()) break;
      const view = s.game.viewFor(s.hero);
      const states = [s.rng.getState(), s.botRng.getState(), s.game.rng.getState(), s.game.evRng.getState()];
      const ctx = { tracker: s.tracker, history: s.publicHistory, level: s.levelInfo, mode: h % 2 ? 'exploit' : 'balanced', lambda: 0.7, detail: 'full', seat: s.hero };
      const adv = advise(view, ctx);
      checkAdvice(adv, view, `session hand ${h} ${view.street}`);
      assert.deepEqual(advise(view, ctx), adv, 'the overlay shows stable advice');
      assert.deepEqual([s.rng.getState(), s.botRng.getState(), s.game.rng.getState(), s.game.evRng.getState()], states, 'the coach never touches the session RNGs');
      const a = rng.next() < 0.7 ? adv.recommended : sample(adv.actions, rng);
      const action = legalize({ type: a.type, amount: a.to }, view.legal);
      const gr = gradeDecision(adv, action);
      assert.ok(GRADES.has(gr.grade));
      graded++;
      s.humanAct(action);
    }
  }
  assert.ok(graded >= 5, `graded decisions: ${graded}`);
  assert.equal(s.publicHistory.length, 8);
  // public records hide the hole cards of players who did not show down
  for (const r of s.publicHistory) for (const [i, hole] of r.holes.entries()) if (hole.length) assert.ok(r.result.showdown && r.result.scores[i] != null);
});

test('showdown learning: shown river bluffs become an exploit read (from public history only)', () => {
  // the villain (seat 1) checks to the river and then bets pot with air only; the hero calls everything
  const factory = (seatCfg, { seat }) => ({
    decide(view) {
      const L = view.legal;
      const air = classifyHand(view.hole, view.board).tier === 'air';
      if (seat === 1 && view.street === 'river' && L.canRaise && L.toCall === 0 && air) return { type: 'raise', amount: Math.min(L.maxRaiseTo, Math.max(L.minRaiseTo, view.pot)) };
      return L.toCall > 0 ? { type: 'call' } : { type: 'check' };
    },
  });
  const s = new Session({ mode: 'cash', seats: [{ name: 'Hero', human: true }, { name: 'Villain' }], smallBlind: 5, bigBlind: 10, startingStack: 2000, seed: 9, resetStacks: true }, { botFactory: factory });
  let checked = false;
  for (let h = 0; h < 60 && !checked; h++) {
    s.startHand();
    let guard = 0;
    while (!s.isHandOver() && guard++ < 50) {
      s.runBots();
      if (s.isHandOver()) break;
      const view = s.game.viewFor(0);
      const shown = s.publicHistory.filter((r) => r.events.some((e) => e.street === 'river' && (e.action === 'bet' || e.action === 'raise') && e.player === 1) && r.holes[1].length === 2).length;
      if (view.street === 'river' && view.legal.toCall > 0 && shown >= 12) {
        const ctx = { tracker: s.tracker, history: s.publicHistory, mode: 'exploit', detail: 'full' };
        // the learning replays at most COACH.replaysPerCall hands per call, then it is stable
        let adv = null;
        for (let k = 0; k < 10; k++) {
          adv = advise(view, ctx);
          if (adv.exploit.notes.some((n) => n.stat === 'riverBluffShare')) break;
        }
        const note = adv.exploit.notes.find((n) => n.stat === 'riverBluffShare');
        assert.ok(note, `river bluff read after ${shown} shown river bets`);
        assert.ok(note.n >= 10 && note.value >= 0.5, note.text);
        assert.match(note.text, /call river bets with every bluff-catcher/);
        assert.ok(!adv.exploit.notes.some((n) => /value-heavy/.test(n.effect)), 'the showdown evidence overrides the passive read');
        assert.deepEqual(advise(view, ctx), adv, 'stable once learned');
        const call = adv.actions.find((a) => a.type === 'call');
        const baseCall = adv.exploit.baselineActions.find((a) => a.type === 'call');
        assert.ok(call.freq >= baseCall.freq - 0.05, 'does not fold more against a proven bluffer');
        checked = true;
        break;
      }
      s.humanAct(view.legal.toCall > 0 ? { type: 'call' } : { type: 'check' });
    }
  }
  assert.ok(checked, 'reached a river decision with enough shown bluffs');
});

test('ICM key numbers and warning with ctx.icm', () => {
  const g = newGame(4, { stacks: [10, 25, 40, 60], seed: 61 });
  g.startHand();
  // let everybody before the 25bb player fold, then decide
  let guard = 0;
  while (!g.hand.finished && g.current.id !== 1 && guard++ < 4) g.act({ type: 'fold' });
  if (g.hand.finished) return;
  const view = viewToAct(g, 'AsJd');
  const adv = advise(view, { detail: 'full', icm: { payouts: [0.5, 0.3, 0.2] } });
  checkAdvice(adv, view, 'icm');
  assert.ok(adv.warnings.some((w) => /ICM pressure near the money is not modelled/.test(w)));
  const icm = adv.keyNumbers.icm;
  assert.ok(icm && fin(icm.bubbleFactor) && icm.bubbleFactor >= 1, JSON.stringify(icm));
  const plain = advise(view, { detail: 'full' });
  assert.equal(plain.keyNumbers.icm, undefined);
  assert.ok(!plain.warnings.some((w) => /ICM/.test(w)));
});

// ---------------------------------------------------------------- latency

test('latency: heads-up flop p95 < 30 ms (fast) and < 150 ms (full)', (t) => {
  // Each decision is measured in two identical passes (fresh advisor caches) and the faster one is kept. A decision's
  // time is min(wall clock, process CPU time): the CPU time leaves out the wait for a core while other test files or
  // programs run (the load average, which lags by a minute, used to decide a slack and missed short bursts), and the
  // wall clock caps the CPU time where V8's parallel GC threads add to it.
  const timed = (fn) => {
    const t0 = performance.now();
    const c0 = process.cpuUsage();
    const out = fn();
    const cpu = process.cpuUsage(c0);
    return { out, ms: Math.min(performance.now() - t0, (cpu.user + cpu.system) / 1000) };
  };
  const measure = () => {
    const fast = [];
    const full = [];
    for (let seed = 100; seed < 116; seed++) {
      clearAdvisorCache();
      const g = newGame(2, { seed });
      g.startHand();
      // a realistic flow: both lenses advised every preflop decision of the hand before the flop
      for (const a of [2.5, 'c']) {
        const v = viewToAct(g);
        advise(v, { detail: 'fast' });
        advise(v, { detail: 'full' });
        play(g, [a]);
      }
      if (g.hand.finished || g.hand.street !== 'flop') continue;
      const view = viewToAct(g);
      fast.push(timed(() => advise(view, { detail: 'fast' })).ms);
      const b = timed(() => advise(view, { detail: 'full' }));
      full.push(b.ms);
      checkAdvice(b.out, view, `latency seed ${seed}`);
    }
    return { fast, full };
  };
  const r1 = measure();
  const r2 = measure();
  const fast = r1.fast.map((x, k) => Math.min(x, r2.fast[k]));
  const full = r1.full.map((x, k) => Math.min(x, r2.full[k]));
  const p95 = (xs) => xs.slice().sort((x, y) => x - y)[Math.min(xs.length - 1, Math.floor(0.95 * xs.length))];
  t.diagnostic(`heads-up flop p95: fast ${p95(fast).toFixed(1)} ms, full ${p95(full).toFixed(1)} ms (CPU time; load ${os.loadavg()[0].toFixed(2)} on ${os.cpus().length} cores)`);
  assert.ok(fast.length >= 10 && fast.every(fin) && full.every(fin));
  assert.ok(p95(fast) < 30, `fast p95 ${p95(fast).toFixed(1)} ms`);
  assert.ok(p95(full) < 150, `full p95 ${p95(full).toFixed(1)} ms`);
});
