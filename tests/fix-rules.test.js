// Regressions for the rules fixes: big-blind ante as dead money (RULES-1), the dead button and the heads-up button
// adjustment (RULES-2, RULES-3), uncalled bets returned before the run-out (RULES-5), raise amounts that are not
// numbers (RULES-6), simultaneous busts from equal stacks (RULES-7), walks in VPIP/PFR (RULES-8), the hand history
// text (RULES-9), the rebuy toast (UI-13), and what bots can learn or change through what they are handed (BOTS-1,
// BOTS-13).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../src/game/engine.js';
import { Session } from '../src/game/session.js';
import { Tracker } from '../src/game/tracker.js';
import { formatHand } from '../src/game/handhistory.js';
import { RNG } from '../src/core/rng.js';
import { fullDeck, parseCards } from '../src/core/cards.js';
import { createBot } from '../src/bots/brain.js';
import { advise } from '../src/strategy/advisor.js';
import { Controller } from '../src/ui/controller.js';

const names = (n) => Array.from({ length: n }, (_, i) => ({ name: `S${i}` }));
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

/** Put known hole cards (seat order; '' = any) and board cards on top of the deck of the hand just dealt. */
function rig(g, holes, board = '') {
  const want = holes.map((h) => (h ? parseCards(h) : null));
  const b = board ? parseCards(board) : [];
  const used = new Set([...want.filter(Boolean).flat(), ...b]);
  const rest = g.deck.cards.filter((c) => !used.has(c));
  const dealt = [];
  g.players.forEach((p, i) => {
    if (!p.inHand) return;
    p.hole = want[i] || [rest.shift(), rest.shift()];
    dealt.push(...p.hole);
  });
  g.deck.cards = [...dealt, ...b, ...rest];
  g.deck.pos = dealt.length;
}

/** Play `script` ([type, amount?] in turn order), then check/call it down. */
function play(g, script) {
  for (const [type, amount] of script) g.act(amount === undefined ? { type } : { type, amount });
  while (!g.hand.finished) g.act(g.legalActions().toCall > 0 ? { type: 'call' } : { type: 'check' });
}

// ---------------------------------------------------------------------------------------------- RULES-1

function bbAnteGame(n, ante, stacks = null) {
  const g = new Game({ seats: names(n), smallBlind: 1, bigBlind: 2, ante, anteType: 'bb', startingStack: 200, seed: 7, autoRebuy: false });
  if (stacks) g.players.forEach((p, i) => (p.stack = stacks[i]));
  g.dealer = n - 1; // the button moves to seat 0: SB seat 1, BB seat 2
  g.startHand();
  assert.deepEqual([g.hand.dealer, g.hand.sb, g.hand.bb], [0, 1, 2]);
  return g;
}

test('RULES-1 big-blind ante: a limped pot keeps the ante, nothing goes back to the big blind', () => {
  const g = bbAnteGame(3, 2);
  rig(g, ['AsAd', '7c2d', 'KhKd'], '2s3h8dJcQh');
  play(g, [['call'], ['fold'], ['check']]); // BTN limps, SB folds, BB checks; checked down
  const h = g.hand;
  assert.deepEqual(h.events.filter((e) => e.type === 'refund'), [], 'the ante is not an uncalled bet');
  assert.equal(sum(h.result.pots.map((p) => p.amount)), 7, 'pot = SB 1 + 2 x 2 + the ante 2');
  assert.deepEqual(h.result.net, [5, -1, -4]);
  const antePost = h.events.find((e) => e.type === 'post' && e.kind === 'ante');
  assert.equal(antePost.dead, true, 'the post event marks the ante as dead money');
});

test('RULES-1 big-blind ante: an all-in big blind posts dead money for the main pot; it sets no side-pot level', () => {
  // 4-handed, ante 4: the BB (24 chips) posts 2 + 4 and calls all-in for 18 more against UTG and the button (40 each)
  const g = bbAnteGame(4, 4, [200, 200, 24, 200]);
  rig(g, ['7c2d', '8c3d', 'AsAd', '9h4s'], '2s3h8dJcQh');
  play(g, [['raise', 40], ['call'], ['fold'], ['call']]);
  const pots = g.hand.result.pots.map((p) => ({ amount: p.amount, eligible: p.eligible }));
  // main pot: ante 4 + SB 1 + 3 x 20 live; side pot: 2 x 20 (the ante is not matched by anyone)
  assert.deepEqual(pots, [{ amount: 65, eligible: [0, 2, 3] }, { amount: 40, eligible: [0, 3] }]);
  assert.deepEqual(g.hand.result.net, [0, -1, 41, -40]);
});

test('RULES-1 big-blind ante: a walk gives back only the unmatched part of the blind', () => {
  const g = bbAnteGame(3, 2);
  play(g, [['fold'], ['fold']]);
  const h = g.hand;
  assert.deepEqual(h.events.filter((e) => e.type === 'refund').map((e) => [e.player, e.amount]), [[2, 1]]);
  assert.equal(sum(h.result.pots.map((p) => p.amount)), 4, 'SB 1 + 1 of the blind + the ante 2');
  assert.deepEqual(h.result.net, [0, -1, 1]);
});

// ---------------------------------------------------------------------------------- RULES-2, RULES-3

/** Fold every hand to the BB; `busts[k]` = seats whose stacks are emptied before hand k (a real elimination). */
function blindsRun(n, firstDealer, busts, hands) {
  const g = new Game({ seats: names(n), smallBlind: 1, bigBlind: 2, startingStack: 100, seed: 1, autoRebuy: false });
  g.dealer = firstDealer - 1; // the engine moves the button on before dealing
  const rows = [];
  let total = 100 * n;
  for (let k = 1; k <= hands; k++) {
    for (const s of busts[k] || []) {
      total -= g.players[s].stack;
      g.players[s].stack = 0;
    }
    g.startHand();
    const h = g.hand;
    const posts = h.events.filter((e) => e.type === 'post').map((e) => `${e.kind}:${e.player}`);
    rows.push({ k, dealer: h.dealer, sb: h.sb, bb: h.bb, posts, positions: { ...h.positions }, first: h.toAct });
    while (!h.finished) g.act({ type: g.legalActions().toCall > 0 ? 'fold' : 'check' });
    assert.equal(g.totalChips(), total, 'chips are conserved');
  }
  return rows;
}

test('RULES-2 going heads-up: the player who just posted the big blind does not post it again', () => {
  // 3-handed, button S0 / SB S1 / BB S2 in hand 1; hand 2: button S1, SB S2, BB S0; then S1 (the button) busts
  const r = blindsRun(3, 0, { 3: [1] }, 6);
  assert.deepEqual([r[1].dealer, r[1].sb, r[1].bb], [1, 2, 0]);
  assert.deepEqual([r[2].dealer, r[2].sb, r[2].bb], [0, 0, 2], 'S0 had the BB: now the button posts the SB, S2 the BB');
  for (let k = 1; k < r.length; k++) assert.notEqual(r[k].bb, r[k - 1].bb, `hand ${k + 1}: a new big blind`);
  assert.deepEqual(r.slice(3).map((x) => x.bb), [0, 2, 0], 'then the blinds alternate');
  assert.deepEqual(r[2].positions, { 0: 'SB', 2: 'BB' });
  assert.equal(r[2].first, 0, 'heads-up the button acts first preflop');
});

test('RULES-3 dead button: when the big blind busts, the next player still posts the big blind and the small blind is dead', () => {
  // 4-handed, hand 4: button S0, SB S1, BB S2; S2 busts
  const r = blindsRun(4, 1, { 5: [2] }, 10);
  assert.deepEqual([r[3].dealer, r[3].sb, r[3].bb], [0, 1, 2]);
  // hand 5: S3 (next player with chips) posts the BB; the SB would be S2's seat: dead (no small blind); the button
  // moves to S1, the last small blind
  assert.deepEqual([r[4].dealer, r[4].sb, r[4].bb], [1, -1, 3]);
  assert.deepEqual(r[4].posts, ['bb:3'], 'only the big blind is posted');
  assert.deepEqual(r[4].positions, { 0: 'CO', 1: 'BTN', 3: 'BB' });
  assert.equal(r[4].first, 0, 'the first player after the big blind acts first');
  // hand 6: the button is dead on S2's empty seat, S3 posts the SB and S0 the BB; hand 7 back to normal
  assert.deepEqual([r[5].dealer, r[5].sb, r[5].bb], [2, 3, 0]);
  assert.deepEqual(r[5].positions, { 0: 'BB', 1: 'BTN', 3: 'SB' }, 'the last live seat before the dead button acts last');
  assert.deepEqual([r[6].dealer, r[6].sb, r[6].bb], [3, 0, 1]);
  // nobody skips or repeats the big blind: one per player per orbit
  assert.deepEqual(r.map((x) => x.bb), [3, 0, 1, 2, 3, 0, 1, 3, 0, 1]);
});

test('RULES-3 dead button: when the small blind busts, the button stays on its empty seat for a hand', () => {
  const r = blindsRun(4, 1, { 5: [1] }, 8);
  assert.deepEqual([r[3].dealer, r[3].sb, r[3].bb], [0, 1, 2]);
  assert.deepEqual([r[4].dealer, r[4].sb, r[4].bb], [1, 2, 3], 'S1 busted on the small blind: dead button on its seat');
  assert.deepEqual(r[4].positions, { 0: 'BTN', 2: 'SB', 3: 'BB' });
  assert.deepEqual([r[5].dealer, r[5].sb, r[5].bb], [2, 3, 0]);
  assert.deepEqual(r.map((x) => x.bb), [3, 0, 1, 2, 3, 0, 2, 3]);
});

test('RULES-2/3 tournaments: the big blind moves one player with chips per hand, the coach and the bots play the dead-blind hands', () => {
  const BOTS = ['tag', 'lag', 'fish', 'maniac', 'station', 'nit', 'jambot', 'callbot'];
  let checked = 0;
  let deadSB = 0;
  let deadButton = 0;
  let headsUp = 0;
  let advised = 0;
  for (let seed = 1; seed <= 16; seed++) {
    const seats = [{ name: 'You', human: true }, ...Array.from({ length: 5 }, (_, i) => ({ name: `b${i}`, botId: BOTS[(seed + i) % BOTS.length] }))];
    const s = new Session({ mode: 'tournament', seats, startingStack: 400, handsPerLevel: 4, seed, stopWhenHeroBusts: false }, { botFactory: (c, o) => createBot(c, o) });
    let prev = null;
    while (!s.over && s.handsPlayed < 400) {
      s.startHand();
      const h = s.game.hand;
      const dealt = s.game.players.filter((p) => p.inHand).map((p) => p.id);
      const n = s.game.players.length;
      const dead = h.sb === -1 || !dealt.includes(h.dealer);
      const posNames = Object.values(h.positions);
      assert.equal(new Set(posNames).size, dealt.length, 'one position name per player');
      assert.equal(h.positions[h.bb], 'BB');
      if (dealt.length >= 3) assert.equal(posNames.includes('SB'), h.sb >= 0, 'an SB is named only when one is posted');
      while (!s.isHandOver()) {
        if (dead) {
          // the coach advises every decision of a dead-blind hand (the hero's or a bot's seat) without errors
          const a = advise(s.game.viewFor(s.toAct), { tracker: s.trackerView, history: s.publicHistory, mode: 'balanced' });
          assert.ok(Array.isArray(a.actions) && a.actions.length > 0, 'advice has actions');
          for (const x of a.actions) assert.ok(['fold', 'check', 'call', 'bet', 'raise', 'allin'].includes(x.type), `advice ${x.type}`);
          advised++;
        }
        if (!s.isHumanTurn()) {
          s.botAct();
          continue;
        }
        s.humanAct(s.game.legalActions().toCall > 0 ? { type: 'call' } : { type: 'check' });
      }
      if (prev && dealt.length >= 2) {
        // TDA: the big blind goes to the next player with chips after the last big blind
        let next = (prev.bb + 1) % n;
        while (!dealt.includes(next)) next = (next + 1) % n;
        assert.equal(h.bb, next, `seed ${seed} hand ${h.number}: big blind`);
        if (dealt.length >= 3 && prev.dealt >= 3) {
          assert.equal(h.sb, dealt.includes(prev.bb) ? prev.bb : -1, `seed ${seed} hand ${h.number}: small blind = last big blind, or dead`);
          assert.equal(h.dealer, prev.sbSeat, `seed ${seed} hand ${h.number}: button = last small blind's seat`);
        }
        if (dealt.length === 2) {
          assert.ok(h.sb === h.dealer && h.dealer !== h.bb && dealt.includes(h.dealer), 'heads-up the button posts the small blind');
          headsUp++;
        }
        checked++;
      }
      if (h.sb === -1) deadSB++;
      if (!dealt.includes(h.dealer)) deadButton++;
      assert.equal(sum(s.game.players.map((p) => p.stack)), 400 * 6, 'chips are conserved');
      prev = { bb: h.bb, dealt: dealt.length, sbSeat: h.sb >= 0 ? h.sb : prev && dealt.length >= 3 ? prev.bb : h.sb };
    }
  }
  assert.ok(checked > 100 && deadSB > 0 && deadButton > 0 && headsUp > 0, `scenarios covered: ${checked} hands, ${deadSB} dead SB, ${deadButton} dead button, ${headsUp} heads-up`);
  assert.ok(advised > 20, `the coach was asked in dead-blind hands (${advised})`);
});

// ---------------------------------------------------------------------------------------------- RULES-5

/** 4-handed: Dee opens, Ann (50) / Bob (120) / Cid (300) all-in, Dee folds; Ann and Bob tie (9-high straights). */
function sidePotSession() {
  const script = [];
  const s = new Session(
    { mode: 'cash', smallBlind: 1, bigBlind: 2, autoRebuy: false, seats: [{ name: 'Ann', stack: 50 }, { name: 'Bob', stack: 120 }, { name: 'Cid', stack: 300 }, { name: 'Dee', stack: 300 }], seed: 5 },
    { botFactory: () => ({ decide: () => script.shift() }) },
  );
  s.game.dealer = 3; // button Ann, SB Bob, BB Cid, UTG Dee
  s.startHand();
  rig(s.game, ['9c2d', '9h3d', '4s2h', 'AcAd'], '5d6h7c8sKh');
  script.push({ type: 'raise', amount: 10 }, { type: 'raise', amount: 50 }, { type: 'raise', amount: 120 }, { type: 'raise', amount: 300 }, { type: 'fold' });
  s.runBots();
  assert.ok(s.isHandOver());
  return s.history.at(-1);
}

test('RULES-5 an all-in nobody can call is returned when the betting ends, before the run-out', () => {
  const rec = sidePotSession();
  const ev = rec.events;
  const refund = ev.findIndex((e) => e.type === 'refund');
  const firstStreet = ev.findIndex((e) => e.type === 'street');
  assert.deepEqual([ev[refund].player, ev[refund].amount], [2, 180]);
  assert.ok(refund < firstStreet, 'the uncalled 180 goes back before the flop is dealt');
  assert.deepEqual(ev.filter((e) => e.type === 'street').map((e) => e.pot), [300, 300, 300], 'the pot is 300 on every street');
  assert.equal(sum(rec.result.pots.map((p) => p.amount)), 300);
  const text = formatHand(rec, { revealAll: true });
  assert.ok(text.indexOf('Uncalled bet (180) returned to Cid') < text.indexOf('*** FLOP ***'));
  assert.match(text, /\*\*\* FLOP \*\*\* \[5d 6h 7c\] {2}\(pot 300\)/);
});

// ---------------------------------------------------------------------------------------------- RULES-6

test('RULES-6 a raise without a number of chips is rejected and changes nothing; Infinity is an all-in', () => {
  for (const amount of [undefined, NaN, '12', null, {}]) {
    const g = new Game({ seats: names(3), smallBlind: 1, bigBlind: 2, startingStack: 100, seed: 1 });
    g.startHand();
    const before = JSON.stringify({ players: g.players, hand: g.hand });
    assert.throws(() => g.act({ type: 'raise', amount }), /must be a number/, `amount ${String(amount)}`);
    assert.equal(JSON.stringify({ players: g.players, hand: g.hand }), before, `amount ${String(amount)}: no state change`);
  }
  const g = new Game({ seats: names(3), smallBlind: 1, bigBlind: 2, startingStack: 100, seed: 1 });
  g.startHand();
  const p = g.players[g.hand.toAct];
  g.act({ type: 'raise', amount: Infinity });
  assert.deepEqual([p.stack, p.bet, p.allIn, g.totalChips()], [0, 100, true, 300]);
  // the session's 'bet' alias goes through the same check
  const s = new Session({ mode: 'cash', seats: [{ name: 'You', human: true }, { name: 'B', botId: 'x' }], seed: 1 }, { botFactory: () => ({ decide: (v) => (v.legal.toCall ? { type: 'call' } : { type: 'check' }) }) });
  s.startHand();
  s.runBots();
  assert.ok(s.isHumanTurn());
  const was = [s.game.players[s.hero].stack, s.game.pot, s.decisions.length, s.game.hand.events.length];
  assert.throws(() => s.humanAct({ type: 'bet' }), /must be a number/);
  assert.deepEqual([s.game.players[s.hero].stack, s.game.pot, s.decisions.length, s.game.hand.events.length], was);
  assert.ok(s.isHumanTurn());
});

// ---------------------------------------------------------------------------------------------- RULES-7

function shoveSNG(stacks, holes) {
  const s = new Session(
    { mode: 'tournament', startingStack: 1000, handsPerLevel: 100, seats: stacks.map((st, i) => ({ name: `P${i}`, stack: st })), seed: 9, stopWhenHeroBusts: false },
    // seats 1-3 shove, seat 0 calls, the rest fold
    { botFactory: () => ({ decide: (v) => ([1, 2, 3].includes(v.seat) ? { type: 'allin' } : v.seat === 0 ? { type: v.legal.toCall ? 'call' : 'check' } : { type: 'fold' }) }) },
  );
  s.game.dealer = stacks.length > 4 ? 3 : 0;
  s.startHand();
  rig(s.game, holes, 'AhKd2s3c7s');
  s.runBots();
  return s;
}

test('RULES-7 equal stacks busting on the same hand tie for the place and share its prizes', () => {
  // 7 entrants (50/30/20): seats 1 and 2 (100 each) and 3 (50) shove into seat 0's aces and lose
  const s = shoveSNG([1000, 100, 100, 50, 1000, 1000, 1000], ['AsAd', '7c2d', '8c3d', '9c4d', 'KcQd', 'JcTd', '6h5h']);
  const by = Object.fromEntries(s.places.map((x) => [x.seat, x]));
  assert.equal(by[3].place, 7, 'the smaller stack places lower');
  assert.deepEqual([by[1].place, by[1].tied, by[2].place, by[2].tied], [5, 2, 5, 2], 'not 6th and 5th by seat number');
  // 4 entrants (65/35): two equal stacks bust together with three left: they share 2nd and 3rd (35% + 0)
  const t = shoveSNG([400, 100, 100, 50], ['AsAd', '7c2d', '8c3d', '9c4d']);
  assert.ok(t.over);
  const st = t.standings();
  assert.deepEqual(st.map((x) => [x.seat, x.place, x.tied || 1]), [[0, 1, 1], [1, 2, 2], [2, 2, 2], [3, 4, 1]]);
  assert.deepEqual(st.map((x) => +x.prize.toFixed(6)), [0.65, 0.175, 0.175, 0]);
});

// ---------------------------------------------------------------------------------------------- RULES-8

test('RULES-8 a walk is not a preflop decision: VPIP and PFR leave it out', () => {
  const g = new Game({ seats: names(3), smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 3 });
  const tr = new Tracker(g.players, 2);
  g.dealer = 2;
  g.startHand(); // button S0, SB S1, BB S2: everyone folds to S2
  play(g, [['fold'], ['fold']]);
  tr.record(g);
  g.startHand(); // button S1, SB S2, BB S0: S1 opens, S2 calls, S0 folds
  assert.deepEqual([g.hand.dealer, g.hand.sb, g.hand.bb], [1, 2, 0]);
  play(g, [['raise', 6], ['call'], ['fold']]);
  tr.record(g);
  const t2 = tr.tendencies(2);
  assert.deepEqual([t2.hands, t2.walks, t2.vpip.k, t2.vpip.n, t2.pfr.n], [2, 1, 1, 1, 1], 'S2 had one decision in two hands');
  assert.equal(t2.vpip.p, 1);
  const t0 = tr.tendencies(0);
  assert.deepEqual([t0.hands, t0.walks, t0.vpip.n], [2, 0, 2]);
});

// ---------------------------------------------------------------------------------------------- RULES-9

test('RULES-9 hand history: all-in posts, no empty posts, the big-blind ante, split shares, the dead button', () => {
  // classic ante 2; the BB has 2 chips: all-in from the ante, so there is no big blind line at all
  const s = new Session({ mode: 'cash', smallBlind: 1, bigBlind: 2, ante: 2, autoRebuy: false, seats: [{ name: 'Ann', stack: 100 }, { name: 'Bob', stack: 100 }, { name: 'Cid', stack: 2 }], seed: 1 }, { botFactory: () => ({ decide: (v) => ({ type: v.legal.toCall ? 'call' : 'check' }) }) });
  s.game.dealer = 2;
  s.startHand();
  s.runBots();
  const a = formatHand(s.history.at(-1), { revealAll: true });
  assert.match(a, /Cid posts the ante 2 and is all-in/);
  assert.doesNotMatch(a, /posts big blind 0/);
  // big-blind ante
  const b = new Session({ mode: 'cash', smallBlind: 1, bigBlind: 2, ante: 2, anteType: 'bb', seats: names(3), seed: 1 }, { botFactory: () => ({ decide: () => ({ type: 'fold' }) }) });
  b.startHand();
  b.runBots();
  const bt = formatHand(b.history.at(-1));
  assert.match(bt, /No-Limit Hold'em {2}1\/2 BB ante 2/);
  assert.match(bt, /posts the big blind ante 2/);
  // split pot shares
  assert.match(formatHand(sidePotSession(), { revealAll: true }), /Main pot 160 split: Ann 80, Bob 80\nSide pot 1 140 won by Bob/);
  // dead button: the small blind of the last hand busted
  const d = new Session({ mode: 'cash', autoRebuy: false, seats: names(4), seed: 1 }, { botFactory: () => ({ decide: (v) => ({ type: v.legal.toCall ? 'fold' : 'check' }) }) });
  d.game.dealer = 3;
  d.startHand(); // button S0, SB S1, BB S2
  d.runBots();
  d.game.players[1].stack = 0;
  d.startHand();
  d.runBots();
  assert.equal(d.history.at(-1).dealer, 1);
  assert.match(formatHand(d.history.at(-1)), /Button: seat 2 \(dead button\)/);
});

// ---------------------------------------------------------------------------------------------- UI-13

function manualScheduler() {
  let q = [];
  let id = 0;
  let now = 0;
  const api = {
    schedule(fn, ms) {
      q.push({ id: ++id, at: now + (ms || 0), fn });
      return id;
    },
    cancel(tid) {
      q = q.filter((t) => t.id !== tid);
    },
    runUntil(pred, max = 200000) {
      while (!pred() && max-- > 0 && q.length) {
        q.sort((a, b) => a.at - b.at || a.id - b.id);
        const t = q.shift();
        now = t.at;
        t.fn();
      }
      return pred();
    },
  };
  return api;
}

test('UI-13 rebuy toast: "You rebuy" in the table units', () => {
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'instant', autoDeal: false } });
  const toasts = [];
  c.on('toast', (t) => toasts.push(t.text));
  c.newGame({ mode: 'cash', smallBlind: 1, bigBlind: 2, startingStack: 200, seats: [{ name: 'You', human: true }, { name: 'Tess', botId: 'tag' }, { name: 'Cal', botId: 'callbot' }], seed: 4 });
  const finish = () => {
    for (let guard = 0; guard < 200; guard++) {
      sch.runUntil(() => c.phase === 'hero' || c.phase === 'handOver');
      if (c.phase !== 'hero') break;
      const L = c.session.game.legalActions();
      c.act(L.toCall > 0 ? { type: 'fold' } : { type: 'check' });
    }
    assert.equal(c.phase, 'handOver');
  };
  finish();
  c.session.game.players[0].stack = 0;
  c.session.game.players[1].stack = 0;
  c.deal();
  assert.ok(toasts.includes('You rebuy for 100 bb'), toasts.join(' | '));
  assert.ok(toasts.includes('Tess rebuys for 100 bb'), toasts.join(' | '));
  finish();
  c.updateSettings({ units: 'chips' });
  c.session.game.players[0].stack = 0;
  c.deal();
  assert.ok(toasts.includes('You rebuy for 200'), toasts.join(' | '));
});

// ---------------------------------------------------------------------------------------------- BOTS-1

test('BOTS-1 nothing a bot is handed gives back the session seed (its RNG, the hand id)', () => {
  const seed = 123456789;
  const peeks = [];
  const spy = (cfg, ctx) => {
    const inner = createBot({ name: cfg.name, botId: 'abc' }, ctx);
    const { rng, seat } = ctx;
    return {
      def: inner.def,
      rng: inner.rng,
      decide(view, c) {
        // every seed this bot could derive: its RNG seed, the old seeding formula undone, numbers in the hand id
        const cands = new Set([rng.seed, (rng.seed - 7919 * (seat + 1)) >>> 0]);
        const id = String(view.handId).split(':')[0].replace(/^g/, '');
        for (let cut = 1; cut <= id.length; cut++) cands.add(parseInt(id.slice(0, cut), 36) >>> 0);
        peeks.push({ hand: view.handNumber, cands: [...cands], n: view.players.length });
        return inner.decide(view, c);
      },
    };
  };
  const seats = [{ name: 'You', human: true }, ...Array.from({ length: 5 }, (_, i) => ({ name: `b${i}`, botId: 'station' }))];
  const s = new Session({ mode: 'cash', seats, seed }, { botFactory: (cfg, ctx) => (ctx.seat === 2 ? spy(cfg, ctx) : createBot(cfg, ctx)) });
  for (let k = 0; k < 40; k++) {
    s.startHand();
    while (!s.isHandOver()) {
      if (s.isHumanTurn()) s.humanAct(s.game.legalActions().toCall > 0 ? { type: 'call' } : { type: 'check' });
      else s.botAct();
    }
  }
  let hits = 0;
  for (const pk of peeks) {
    assert.ok(!pk.cands.includes(seed), 'the session seed is not among them');
    // every hole card of the hand, in deal order (seat order): what the deck would have to reproduce
    const truth = s.history.find((r) => r.number === pk.hand).holes.flat();
    for (const cand of pk.cands) {
      // replay the deck the way the engine deals it: dealer draw, then one shuffle per hand
      const r = new RNG(cand);
      r.int(pk.n);
      let deck;
      for (let h = 1; h <= pk.hand; h++) r.shuffle((deck = fullDeck()));
      if (deck.slice(0, truth.length).join() === truth.join()) hits++;
    }
  }
  assert.ok(peeks.length > 40);
  assert.equal(hits, 0, 'no candidate seed replays the deck');
  // still deterministic: the same seed gives every bot the same private stream, and each seat its own
  const botSeeds = (sd) => new Session({ mode: 'cash', seats, seed: sd }, { botFactory: (cfg, ctx) => ({ decide: () => ({ type: 'fold' }), rng: ctx.rng }) }).bots.slice(1).map((b) => b.rng.seed);
  const seeds = botSeeds(seed);
  assert.deepEqual(botSeeds(seed), seeds);
  assert.equal(new Set(seeds).size, seeds.length);
  assert.notDeepEqual(botSeeds(seed + 1), seeds);
});

// ---------------------------------------------------------------------------------------------- BOTS-13

test('BOTS-13 a bot cannot rewrite the hand history or the HUD it is handed', () => {
  const blocked = new Set();
  let unfrozen = 0;
  const attempt = (what, f) => {
    try {
      f();
    } catch {
      blocked.add(what);
    }
  };
  const seats = [{ name: 'You', human: true }, { name: 'evil', botId: 'abc' }, { name: 'abc', botId: 'abc' }];
  const run = (hostile) => {
    const factory = (cfg, ctx) => {
      const b = createBot(cfg, ctx);
      if (!hostile || ctx.seat !== 1) return b;
      const decide = b.decide.bind(b);
      const observe = b.observe.bind(b);
      b.decide = (v, c) => {
        attempt('tracker.players', () => (c.tracker.players[0].vpip = 0));
        attempt('tracker.tendencies', () => (c.tracker.tendencies = () => ({})));
        attempt('history.push', () => c.history.push({}));
        attempt('history[0].result', () => c.history.length && (c.history[0].result.net[0] = 1));
        return decide(v, c);
      };
      b.observe = (rec, tbl) => {
        if (!(Object.isFrozen(rec) && Object.isFrozen(rec.events[0]) && Object.isFrozen(rec.result.net))) unfrozen++;
        attempt('rec.result.net', () => (rec.result.net[0] = -999999));
        attempt('rec.events', () => (rec.events.length = 1));
        attempt('rec.board', () => (rec.board.length = 0));
        attempt('tbl.tracker', () => (tbl.tracker.players[0].hands = 1));
        return observe(rec, tbl);
      };
      return b;
    };
    const s = new Session({ mode: 'cash', seats, seed: 3 }, { botFactory: factory });
    for (let k = 0; k < 30; k++) {
      s.startHand();
      while (!s.isHandOver()) {
        if (s.isHumanTurn()) s.humanAct(s.game.legalActions().toCall > 0 ? { type: 'call' } : { type: 'check' });
        else s.botAct();
      }
    }
    return s;
  };
  const clean = run(false);
  const hostile = run(true);
  const strip = (r) => ({ ...r, decisions: r.decisions.map((d) => ({ seat: d.seat, action: d.action })) });
  assert.deepEqual(hostile.history.map(strip), clean.history.map(strip), 'the private history (Review) is untouched');
  for (let i = 0; i < 3; i++) assert.deepEqual(hostile.tracker.tendencies(i), clean.tracker.tendencies(i), `HUD of seat ${i}`);
  assert.deepEqual([...blocked].sort(), ['history.push', 'history[0].result', 'rec.board', 'rec.events', 'rec.result.net', 'tbl.tracker', 'tracker.players', 'tracker.tendencies']);
  assert.equal(unfrozen, 0, 'every record a bot observes is frozen');
});

// ---------------------------------------------------------------------------------------------- RULES-4

test('RULES-4 a taken-back line leaves no trace: after undo the bot answers like a fresh twin with the same RNG and memory', () => {
  let retries = 0;
  let differ = 0;
  let controls = 0;
  for (const botId of ['lag', 'tag']) {
    for (let seed = 1; seed <= 3; seed++) {
      const cfg = { mode: 'cash', smallBlind: 1, bigBlind: 2, startingStack: 200, seats: [{ name: 'Hero', human: true }, { name: 'Bot', botId }], seed };
      const s = new Session(cfg, { botFactory: (c, o) => createBot(c, o) });
      const bot = s.bots[1];
      const twinOf = () => {
        const t = createBot(cfg.seats[1], { rng: new RNG(1), seat: 1, session: s.publicView, table: s.publicView });
        t.rng.setState(bot.rng.getState());
        const st = bot.saveState();
        if (st) t.loadState(st);
        return t;
      };
      let mode = null; // 'retry' | 'control'
      const orig = bot.decide.bind(bot);
      bot.decide = (view, ctx) => {
        if (!mode) return orig(view, ctx);
        const dT = twinOf().decide(JSON.parse(JSON.stringify(view)), ctx);
        const d = orig(view, ctx);
        const same = d.type === dT.type && (d.amount || 0) === (dT.amount || 0);
        if (mode === 'retry') {
          retries++;
          if (!same) differ++;
        } else {
          controls++;
          assert.ok(same, `seed ${seed} ${botId}: without a take-back the twin agrees`);
        }
        mode = null;
        return d;
      };
      for (let h = 0; h < 10; h++) {
        s.startHand();
        while (!s.isHandOver()) {
          s.runBots();
          if (s.isHandOver() || !s.isHumanTurn()) continue;
          const L = s.game.legalActions();
          const passive = L.toCall > 0 ? { type: 'call' } : { type: 'check' };
          if (s.game.hand.street !== 'preflop' && L.canRaise && L.toCall === 0) {
            // bet, let the bot answer (it narrows the hero's range), take it back, check instead
            const snap = s.snapshot();
            s.humanAct({ type: 'raise', amount: Math.min(L.maxRaiseTo, Math.max(L.minRaiseTo, s.game.pot)) });
            s.runBots();
            s.restore(snap);
            mode = 'retry';
            s.humanAct(passive);
            continue;
          }
          if (s.game.hand.street !== 'preflop') mode = 'control';
          s.humanAct(passive);
        }
      }
    }
  }
  assert.ok(retries >= 40 && controls >= 20, `${retries} retried and ${controls} control decisions inspected`);
  assert.equal(differ, 0, `${differ} of ${retries} retried decisions used the taken-back line`);
});
