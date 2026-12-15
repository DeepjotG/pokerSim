import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game, positionsFor } from '../src/game/engine.js';
import { Session, legalize } from '../src/game/session.js';
import { Tracker } from '../src/game/tracker.js';
import { formatHand } from '../src/game/handhistory.js';
import { icmEquity } from '../src/strategy/icm.js';

const seats = (n) => Array.from({ length: n }, (_, i) => ({ name: `P${i}` }));

test('position names follow the dealer for every table size', () => {
  const expect = {
    2: ['SB', 'BB'],
    3: ['BTN', 'SB', 'BB'],
    6: ['BTN', 'SB', 'BB', 'UTG', 'HJ', 'CO'],
    9: ['BTN', 'SB', 'BB', 'UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO'],
  };
  for (const [n, names] of Object.entries(expect)) {
    const players = Array.from({ length: +n }, (_, id) => ({ id, inHand: true }));
    const dealer = 1;
    const pos = positionsFor(players, dealer);
    // walk clockwise from the dealer
    for (let k = 0; k < +n; k++) assert.equal(pos[(dealer + k) % +n], names[k], `${n}-handed seat ${k} from dealer`);
  }
  // busted seats are skipped
  const players = Array.from({ length: 6 }, (_, id) => ({ id, inHand: id !== 2 }));
  const pos = positionsFor(players, 0);
  assert.equal(pos[2], undefined);
  assert.deepEqual([pos[0], pos[1], pos[3], pos[4], pos[5]], ['BTN', 'SB', 'BB', 'HJ', 'CO']);
});

test('antes are dead money: posted by everyone, never count toward calling', () => {
  const g = new Game({ seats: seats(4), smallBlind: 5, bigBlind: 10, ante: 2, startingStack: 500, seed: 3 });
  g.startHand();
  assert.equal(g.pot, 4 * 2 + 5 + 10);
  const la = g.legalActions();
  assert.equal(la.toCall, 10, 'first player must call the big blind, not blind + ante');
  assert.equal(la.minRaiseTo, 20);
  // everyone folds to the big blind, who wins blinds and antes
  const bb = g.hand.bb;
  while (!g.hand.finished) g.act({ type: 'fold' });
  assert.equal(g.hand.result.net[bb], 4 * 2 + 5 + 10 - 12);
  assert.equal(g.players.reduce((s, p) => s + p.stack, 0), 2000);
});

test('a player all-in from the ante is still in the hand for the antes they matched', () => {
  const g = new Game({ seats: seats(3), smallBlind: 5, bigBlind: 10, ante: 5, startingStack: 300, seed: 9 });
  g.players[0].stack = 3; // cannot even cover the ante
  g.startHand();
  assert.equal(g.players[0].allIn, true);
  while (!g.hand.finished) {
    const la = g.legalActions();
    g.act(la.toCall > 0 ? { type: 'call' } : { type: 'check' });
  }
  const r = g.hand.result;
  // main pot: 3 from each of the three players = 9; the rest is a side pot without player 0
  assert.equal(r.pots[0].amount, 9);
  assert.ok(!r.pots[1].eligible.includes(0));
  assert.equal(g.players.reduce((s, p) => s + p.stack, 0), 603);
});

test('legalize turns any bot output into a legal action', () => {
  const legal = { toCall: 10, canCheck: false, callAmount: 10, canRaise: true, minRaiseTo: 30, maxRaiseTo: 200 };
  assert.deepEqual(legalize({ type: 'raise', amount: 5 }, legal), { type: 'raise', amount: 30 });
  assert.deepEqual(legalize({ type: 'raise', amount: 9999 }, legal), { type: 'raise', amount: 200 });
  assert.deepEqual(legalize({ type: 'allin' }, legal), { type: 'raise', amount: 200 });
  assert.deepEqual(legalize({ type: 'check' }, legal), { type: 'fold' });
  assert.deepEqual(legalize({ type: 'bogus' }, legal), { type: 'fold' });
  const free = { ...legal, toCall: 0, canCheck: true };
  assert.deepEqual(legalize({ type: 'fold' }, free), { type: 'check' }, 'never folds when checking is free');
  assert.deepEqual(legalize({ type: 'fold', allowFreeFold: true }, free), { type: 'fold' });
  assert.deepEqual(legalize({ type: 'call' }, free), { type: 'check' });
  assert.deepEqual(legalize({ type: 'raise', amount: 50 }, { ...legal, canRaise: false }), { type: 'call' });
});

// a deterministic scripted bot: raise first in, otherwise call or check
const scripted = () => ({
  decide(view) {
    const L = view.legal;
    if (L.toCall <= view.bigBlind && L.canRaise && view.street === 'preflop') return { type: 'raise', amount: view.bigBlind * 3 };
    if (L.toCall === 0) return { type: 'check' };
    return { type: 'call' };
  },
});

/**
 * Tournament places (TDA): of the players who bust on the same hand, the one who started it with more chips places
 * higher; equal starting stacks tie, share the group's best place ("1, 2, 2, 4" ranking, `tied` = group size) and
 * split the prizes of the places the group covers. Payouts add up to the prize pool.
 */
function assertPlaces(s, n) {
  const st = s.standings();
  assert.equal(st.length, n, 'every place is recorded');
  const start = (x) => s.history.find((r) => r.number === x.hand).startStacks[x.seat];
  for (const x of st) {
    assert.equal(x.place, 1 + st.filter((y) => y.place < x.place).length, `${x.name}: place ${x.place} = 1 + players above`);
    const group = st.filter((y) => y.place === x.place);
    assert.equal(x.tied || 1, group.length, `${x.name}: tied count on place ${x.place}`);
    for (const y of group) {
      assert.equal(y.hand, x.hand, 'tied players busted on the same hand');
      assert.equal(start(y), start(x), 'tied players started that hand with the same stack');
      assert.ok(Math.abs(y.prize - x.prize) < 1e-12, 'tied players are paid the same');
    }
    for (const y of st) if (x.place > 1 && y.place > 1 && y.hand === x.hand && start(y) > start(x)) assert.ok(y.place < x.place, 'the bigger starting stack places higher');
  }
  assert.ok(Math.abs(st.reduce((a, x) => a + x.prize, 0) - 1) < 1e-12, 'payouts add up');
  return st;
}

test('tournament: blinds rise, players bust, places and payouts add up', () => {
  const s = new Session(
    { mode: 'tournament', seats: seats(6), startingStack: 300, handsPerLevel: 3, seed: 11 },
    { botFactory: () => ({ decide: (v) => (v.legal.canRaise ? { type: 'allin' } : { type: 'call' }) }) },
  );
  let guard = 0;
  while (!s.over && guard++ < 500) {
    s.startHand();
    s.runBots();
    const chips = s.game.players.reduce((a, p) => a + p.stack, 0);
    assert.equal(chips, 1800, 'chips are conserved in a tournament');
  }
  assert.ok(s.over);
  const st = assertPlaces(s, 6);
  // everyone is all-in on hand 1 with the same 300 chips: the five losers tie for 2nd and share the 2nd-6th prizes
  // (this test expected 2, 3, 4, 5, 6 by seat number before the tie rule)
  assert.deepEqual(st.map((x) => x.place), [1, 2, 2, 2, 2, 2]);
  assert.ok(st.slice(1).every((x) => x.tied === 5 && Math.abs(x.prize - 0.07) < 1e-12), '(35% + 0 + 0 + 0 + 0) / 5 each');
});

test('session tracker: c-bet, 3-bet and steal stats are counted', () => {
  const s = new Session({ mode: 'cash', seats: seats(3), seed: 5 }, { botFactory: scripted });
  for (let k = 0; k < 30; k++) {
    s.startHand();
    s.runBots();
  }
  for (let i = 0; i < 3; i++) {
    const t = s.tracker.tendencies(i);
    assert.equal(t.hands, 30);
    assert.ok(t.rfi.n > 0 && t.rfi.p === 1, 'scripted bot always raises first in');
    assert.ok(t.vpip.p > 0.3);
  }
  const text = formatHand(s.history.at(-1), { heroSeat: 0, revealAll: true });
  assert.match(text, /\*\*\* HOLE CARDS \*\*\*/);
  assert.match(text, /\*\*\* SUMMARY \*\*\*/);
});

test('tracker win rate uses the big blind of each hand', () => {
  const g = new Game({ seats: seats(2), smallBlind: 1, bigBlind: 2, seed: 1 });
  const t = new Tracker(g.players, 2);
  g.startHand();
  g.act({ type: 'fold' }); // SB folds: loses 1 chip = 0.5bb
  t.record(g);
  g.setStakes({ smallBlind: 50, bigBlind: 100 });
  g.startHand();
  g.act({ type: 'fold' });
  t.record(g);
  const total = t.players[0].results.reduce((a, b) => a + b, 0) + t.players[1].results.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total) < 1e-9, 'zero-sum in bb');
  assert.deepEqual(
    t.hands.map((h) => h.bb),
    [2, 100],
  );
});

test('ICM: textbook three-player example', () => {
  const e = icmEquity([5000, 3000, 2000], [50, 30, 20]);
  assert.deepEqual(
    e.map((x) => +x.toFixed(2)),
    [38.39, 32.75, 28.86],
  );
  const f = icmEquity([1000, 2000, 3000, 4000, 5000, 1500, 2500, 3500, 4500], [50, 30, 20]);
  assert.ok(Math.abs(f.reduce((a, b) => a + b, 0) - 100) < 1e-9);
});

test('snapshot / restore: retrying a decision replays the same cards', () => {
  const mk = () => new Session({ mode: 'cash', seats: [{ name: 'Hero', human: true }, ...seats(3).slice(1)], seed: 21 }, { botFactory: scripted });
  const s = mk();
  s.startHand();
  s.runBots();
  assert.ok(s.isHumanTurn());
  const snap = s.snapshot();
  s.humanAct({ type: 'fold' });
  s.runBots();
  const board1 = s.game.hand.board.slice();
  s.restore(snap);
  assert.ok(s.isHumanTurn(), 'back to the same decision');
  assert.equal(s.game.players[0].folded, false);
  const la = s.game.legalActions();
  s.humanAct(la.toCall ? { type: 'call' } : { type: 'check' });
  while (!s.isHandOver()) {
    s.runBots();
    if (s.isHumanTurn()) s.humanAct(s.game.legalActions().toCall ? { type: 'call' } : { type: 'check' });
  }
  // the deck order was restored, so the community cards dealt so far match
  const board2 = s.game.hand.board;
  assert.deepEqual(board2.slice(0, board1.length), board1);
  assert.equal(s.game.players.reduce((a, p) => a + p.stack, 0), 600, "3 seats x 200 chips");
});

test('restore after the hand ended rolls back history, stats, places and bot state', () => {
  // heads-up tournament: the hero's river/all-in decision can end the hand and even the tournament
  const saved = [];
  const statefulBot = (cfg, { rng }) => {
    const bot = scripted(cfg, { rng });
    bot.seen = 0;
    bot.observe = () => { bot.seen++; };
    bot.saveState = () => ({ seen: bot.seen });
    bot.loadState = (st) => { bot.seen = st.seen; };
    saved.push(bot);
    return bot;
  };
  const s = new Session({ mode: 'tournament', seats: [{ name: 'Hero', human: true }, { name: 'B' }], startingStack: 300, seed: 5 }, { botFactory: statefulBot });
  // play a couple of hands normally
  for (let i = 0; i < 2; i++) {
    s.startHand();
    while (!s.isHandOver()) {
      s.runBots();
      if (s.isHumanTurn()) s.humanAct(s.game.legalActions().toCall ? { type: 'call' } : { type: 'check' });
    }
  }
  s.startHand();
  s.runBots();
  assert.ok(!s.isHandOver(), "seed 5: the hero gets a decision in hand 3");
  const before = { hist: s.history.length, hands: s.tracker.hands.length, played: s.handsPlayed, seen: saved[0].seen, vpip: s.tracker.players[0].vpip };
  const snap = s.snapshot();
  s.humanAct({ type: 'allin' });
  while (!s.isHandOver()) s.runBots();
  assert.equal(s.history.length, before.hist + 1);
  assert.equal(saved[0].seen, before.seen + 1);
  s.restore(snap);
  assert.equal(s.history.length, before.hist, 'history rolled back');
  assert.equal(s.tracker.hands.length, before.hands, 'tracker hands rolled back');
  assert.equal(s.tracker.players[0].vpip, before.vpip, 'tracker counters rolled back');
  assert.equal(s.tracker.players[0].results.length, before.hands, 'per-hand results truncated');
  assert.equal(s.handsPlayed, before.played);
  assert.equal(saved[0].seen, before.seen, 'bot state rolled back');
  assert.equal(s.over, false);
  assert.ok(s.isHumanTurn(), 'back at the same decision');
  // same decision again -> identical outcome (same deck, same bot RNG)
  const stacksA = (() => {
    const s2 = snap;
    s.humanAct({ type: 'allin' });
    while (!s.isHandOver()) s.runBots();
    const out = s.game.players.map((p) => p.stack);
    s.restore(s2);
    return out;
  })();
  s.humanAct({ type: 'allin' });
  while (!s.isHandOver()) s.runBots();
  assert.deepEqual(s.game.players.map((p) => p.stack), stacksA);
  assert.equal(s.game.players.reduce((a, p) => a + p.stack, 0), 600);
});

test('bots never see hidden hole cards (only showdown hands are public)', () => {
  const seen = [];
  const spy = (cfg, { table, session }) => {
    assert.equal(table, session, 'one facade');
    assert.ok(!(table instanceof Session), 'no Session handle');
    assert.equal(table.game, undefined, 'no engine access');
    return {
      decide(view, ctx) {
        // the view: own cards only
        for (const p of view.players) assert.equal(p.hole, undefined);
        for (const rec of ctx.history) seen.push(rec);
        // odd seats fold to any bet, even seats call: plenty of hidden (folded) hands and some showdowns
        if (view.legal.toCall > 0) return view.seat % 2 ? { type: 'fold' } : { type: 'call' };
        return view.street === 'flop' && view.seat === 2 && view.legal.canRaise ? { type: 'raise', amount: view.legal.minRaiseTo } : { type: 'check' };
      },
      observe(rec, t) {
        assert.equal(t, table);
        seen.push(rec);
      },
    };
  };
  const s = new Session({ mode: 'cash', seats: seats(4), seed: 31 }, { botFactory: spy });
  for (let i = 0; i < 120; i++) {
    s.startHand();
    s.runBots();
  }
  assert.ok(seen.length > 100);
  let folded = 0;
  for (const rec of seen) {
    const shown = new Set(rec.result.showdown ? Object.keys(rec.result.scores).map(Number) : []);
    rec.holes.forEach((h, i) => {
      if (!shown.has(i)) {
        assert.deepEqual(h, [], `hand ${rec.number}: seat ${i} cards must be hidden`);
        folded++;
      }
    });
    for (const d of rec.decisions) assert.equal(d.reason, undefined, 'no bot reasoning in public records');
  }
  assert.ok(folded > 100, 'hidden hands were present and masked');
  // the raw history (for the UI after the hand) still has every card
  assert.ok(s.history.every((r) => r.holes.every((h, i) => !s.game.players[i] || h.length === 2 || h.length === 0)));
  assert.equal(s.publicHistory.length, s.history.length);
});

test('push/fold drill: drillSeat keeps the hero on the chosen blind', () => {
  for (const [want, pos] of [['sb', 'SB'], ['bb', 'BB']]) {
    const s = new Session(
      { mode: 'pushfold', seats: [{ name: 'You', human: true }, { name: 'Bot' }], drillSeat: want, drillStacks: [8, 10], seed: 5 },
      { botFactory: () => ({ decide: () => ({ type: 'fold' }) }) },
    );
    for (let h = 0; h < 6; h++) {
      s.startHand();
      assert.equal(s.game.hand.positions[s.hero], pos, `${want}: hand ${h + 1}`);
      while (!s.isHandOver()) {
        if (s.isHumanTurn()) s.humanAct({ type: 'fold' });
        else s.runBots();
      }
    }
  }
  // default keeps rotating
  const s = new Session(
    { mode: 'pushfold', seats: [{ name: 'You', human: true }, { name: 'Bot' }], seed: 5 },
    { botFactory: () => ({ decide: () => ({ type: 'fold' }) }) },
  );
  const seen = new Set();
  for (let h = 0; h < 4; h++) {
    s.startHand();
    seen.add(s.game.hand.positions[s.hero]);
    while (!s.isHandOver()) {
      if (s.isHumanTurn()) s.humanAct({ type: 'fold' });
      else s.runBots();
    }
  }
  assert.deepEqual([...seen].sort(), ['BB', 'SB']);
});

test('a hand that posting alone ends is closed: places stay complete, no stuck session', () => {
  // tiny stacks + antes: players are regularly all-in from the blinds/antes before anyone acts
  let postingEnded = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const s = new Session(
      { mode: 'tournament', seats: seats(9), startingStack: 30, handsPerLevel: 1, seed, schedule: [[1, 2, 0], [5, 10, 2], [10, 20, 5], [25, 50, 10]] },
      // calling stations: every hand reaches showdown, so stacks shrink and posting regularly puts players all-in
      { botFactory: () => ({ decide: (v) => (v.legal.toCall > 0 ? { type: 'call' } : { type: 'check' }) }) },
    );
    let k = 0;
    while (!s.over && k++ < 400) {
      s.startHand();
      if (s.isHandOver()) postingEnded++;
      s.runBots();
    }
    assert.ok(s.over, `seed ${seed}: the tournament finishes`);
    assert.equal(s.places.length, 9, `seed ${seed}: every place is recorded`);
    // places 1..9, except that equal stacks busting on the same hand tie (was: always 1..9, ties broken by seat)
    assertPlaces(s, 9);
  }
  assert.ok(postingEnded > 0, 'the scenario actually happened');
});

test('continueWithoutHero: a busted hero can watch the rest without touching the caller cfg', () => {
  const cfg = { mode: 'tournament', seats: [{ name: 'You', human: true }, ...seats(3)], startingStack: 40, handsPerLevel: 2, seed: 4 };
  const s = new Session(cfg, { botFactory: () => ({ decide: (v) => (v.legal.canRaise ? { type: 'allin' } : { type: 'call' }) }) });
  let k = 0;
  while (!s.over && k++ < 300) {
    s.startHand();
    while (!s.isHandOver()) {
      if (s.isHumanTurn()) s.humanAct({ type: 'allin' });
      else s.runBots();
    }
  }
  assert.ok(s.over);
  const alive = s.game.players.filter((p) => p.stack > 0).length;
  if (s.game.players[0].stack > 0 || alive < 2) return; // hero won or busted last: nothing to continue
  assert.equal(s.continueWithoutHero(), true);
  assert.equal(cfg.stopWhenHeroBusts, undefined, 'caller cfg untouched');
  while (!s.over && k++ < 600) {
    s.startHand();
    s.runBots();
  }
  assert.ok(s.over);
  assert.equal(s.places.length, 4);
});

test('BOTS-8 cash: a short buy-in seat that grows past its cap cashes out and sits back down short', () => {
  const s = new Session(
    { mode: 'cash', seats: [{ name: 'Short', stack: 40, maxStack: 100 }, { name: 'Deep' }, { name: 'Deep 2' }], startingStack: 200, smallBlind: 1, bigBlind: 2, seed: 8 },
    { botFactory: () => ({ decide: (v) => (v.legal.canRaise ? { type: 'allin' } : { type: 'call' }) }) },
  );
  const restacks = [];
  let maxStart = 0;
  for (let h = 0; h < 120; h++) {
    s.startHand();
    restacks.push(...s.game.hand.events.filter((e) => e.type === 'restack'));
    maxStart = Math.max(maxStart, s.game.players[0].startStack);
    s.runBots();
  }
  assert.ok(restacks.length > 0, 'it doubled up past 100 at least once');
  assert.ok(restacks.every((e) => e.player === 0 && e.amount === 40 && e.cashedOut > 60), JSON.stringify(restacks));
  assert.ok(maxStart <= 100, `it started a hand with ${maxStart}`);
  // chips: stacks + cash-outs = buy-ins + rebuys
  const g = s.game;
  const bought = 40 + 400 + g.players.reduce((a, p) => a + p.rebuys * (p.buyIn || 200), 0);
  assert.equal(g.totalChips() + g.players.reduce((a, p) => a + p.cashedOut, 0), bought);
});

test('BOTS-8 lobby: short-stack bots sit short and stay short; their shove habit is for short stacks only', async () => {
  const { buildGame } = await import('../src/ui/lobby.js');
  const refs = ['shortstack', 'limp-shover', 'abc', 'tag', 'nit'];
  const g = buildGame({ mode: 'cash', size: 6, stacks: 'rebuy', depth: 100, preset: 'custom', seats: refs.map((ref) => ({ ref, pinned: true })) }, { customBots: [] });
  const seats = g.session.seats.filter((x) => x.botId === 'shortstack' || x.botId === 'limp-shover');
  assert.equal(seats.length, 2, JSON.stringify(g.session.seats));
  for (const st of seats) assert.ok(st.stack > 0 && st.maxStack === Math.round(2.5 * st.stack), JSON.stringify(st));
  const { paramsFor, getBot } = await import('../src/bots/catalog.js');
  assert.equal(paramsFor(getBot('shortstack'))._jamMaxBB, 50);
  assert.equal(paramsFor(getBot('abc'))._jamMaxBB, undefined);
});

test('cash: a seat with its own stack also rebuys for that amount', () => {
  const s = new Session(
    { mode: 'cash', seats: [{ name: 'Short', stack: 40 }, { name: 'Deep' }, { name: 'Deep 2' }], startingStack: 200, smallBlind: 1, bigBlind: 2, seed: 8 },
    { botFactory: () => ({ decide: (v) => (v.legal.canRaise ? { type: 'allin' } : { type: 'call' }) }) },
  );
  assert.equal(s.game.players[0].stack, 40);
  const rebuys = [];
  for (let h = 0; h < 60; h++) {
    s.startHand();
    rebuys.push(...s.game.hand.events.filter((e) => e.type === 'rebuy'));
    s.runBots();
  }
  const short = rebuys.filter((e) => e.player === 0);
  const deep = rebuys.filter((e) => e.player !== 0);
  assert.ok(short.length > 0 && deep.length > 0, 'both kinds of seat busted at least once');
  assert.ok(short.every((e) => e.amount === 40), 'the short seat rebuys for its own 40');
  assert.ok(deep.every((e) => e.amount === 200), 'the others rebuy for the table stack');
});
