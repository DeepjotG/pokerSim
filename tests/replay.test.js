// Replayer frames (src/ui/replay.js replayStates): every frame of every hand must be a consistent table state, and
// the last frame must match the hand's real result. Hands come from real Sessions with the bridge's bots (cash with
// antes, short-stacked tournaments for all-ins and side pots, a hero seat with a simple policy).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../src/game/session.js';
import { createBot } from '../src/ui/bridge.js';
import { replayStates, frameBefore } from '../src/ui/replay.js';

const BOT_IDS = ['maniac', 'callbot', 'lag', 'tag', 'station', 'fish', 'nit', 'abc', 'random'];

function makeSession({ n, mode = 'cash', hero = false, seed = 1, ante = 0, anteType = 'classic', stack = 200 }) {
  const seats = [];
  for (let i = 0; i < n; i++) {
    if (hero && i === 0) seats.push({ name: 'You', human: true });
    else seats.push({ name: `Bot${i}`, botId: BOT_IDS[(i + seed) % BOT_IDS.length] });
  }
  const cfg = { mode, seats, smallBlind: mode === 'tournament' ? 10 : 1, bigBlind: mode === 'tournament' ? 20 : 2, ante, anteType, startingStack: stack, seed, stopWhenHeroBusts: false, autoRebuy: mode !== 'tournament', handsPerLevel: 3 };
  return new Session(cfg, { botFactory: (seatCfg, opts) => createBot(seatCfg, opts) });
}

/** Play `hands` hands (hero: raise sometimes, else call/check) and return the history records. */
function play(s, hands) {
  let k = 0;
  while (!s.over && k++ < hands) {
    try {
      s.startHand();
    } catch {
      // Session.startHand() does not finish a hand that the blinds alone end (everyone all-in from posting), so
      // such a tournament never sets `over`; reported to the lead. Stop playing this session.
      break;
    }
    let guard = 0;
    while (!s.isHandOver() && guard++ < 500) {
      s.runBots();
      if (s.isHumanTurn()) {
        const L = s.game.legalActions();
        const r = (s.game.hand.number * 7 + guard) % 5;
        if (r === 0 && L.canRaise) s.humanAct({ type: 'raise', amount: L.minRaiseTo });
        else if (r === 1 && L.toCall > 0) s.humanAct({ type: 'fold' });
        else s.humanAct(L.toCall > 0 ? { type: 'call' } : { type: 'check' });
      }
    }
  }
  return s.history.slice();
}

function sum(xs) {
  return xs.reduce((a, b) => a + b, 0);
}

function checkRecord(rec, { heroSeat = -1, showAll = true } = {}) {
  const frames = replayStates(rec, { heroSeat, showAll });
  assert.ok(frames.length >= 3, 'start, blinds and the result at least');
  const total = sum(rec.startStacks);
  const last = frames[frames.length - 1];
  assert.ok(last.result, 'the last frame carries the result');
  frames.forEach((f, k) => {
    const where = `hand #${rec.number} frame ${k} (${f.label})`;
    assert.equal(f.handNumber, rec.number);
    assert.equal(typeof f.label, 'string');
    assert.ok(f.label.length > 0 && !/undefined|NaN|null/.test(f.label), `${where}: readable label`);
    if (!f.result) {
      // chips are conserved seat by seat until the pot is pushed
      f.seats.forEach((s, i) => {
        assert.equal(s.stack + s.contributed, rec.startStacks[i], `${where}: seat ${i} stack + contributed = start stack`);
        assert.ok(s.stack >= 0 && s.bet >= 0 && s.bet <= s.contributed, `${where}: seat ${i} non-negative amounts`);
      });
      assert.equal(f.pot, sum(f.seats.map((s) => s.contributed)), `${where}: pot = contributions`);
    } else {
      assert.equal(sum(f.seats.map((s) => s.stack)), total, `${where}: chips conserved after the award`);
    }
    // the board matches the street
    const want = { preflop: 0, flop: 3, turn: 4, river: 5 }[f.street];
    assert.equal(f.board.length, want, `${where}: board size on the ${f.street}`);
    assert.deepEqual(f.board, rec.board.slice(0, want), `${where}: board cards`);
    // frames are plain data
    assert.deepEqual(JSON.parse(JSON.stringify(f.seats)), f.seats);
  });
  // final stacks = start + net
  last.seats.forEach((s, i) => assert.equal(s.stack, rec.startStacks[i] + rec.result.net[i], `hand #${rec.number}: final stack of seat ${i}`));
  // the pot right before the result equals the pots that were awarded, plus an uncalled bet not yet returned by then
  // (a bet nobody can call goes back when the betting ends, before an all-in run-out deals the rest of the board)
  const before = frames[frames.length - 2];
  assert.equal(before.pot, sum(rec.result.pots.map((p) => p.amount)) + sum(rec.events.filter((e, i) => e.type === 'refund' && i > before.index).map((e) => e.amount)), `hand #${rec.number}: pot before the award`);
  // one frame per action, in order
  const actionFrames = frames.filter((f) => f.event && f.event.type === 'action');
  const actions = rec.events.filter((e) => e.type === 'action');
  assert.equal(actionFrames.length, actions.length, 'one frame per action');
  actionFrames.forEach((f, i) => {
    assert.equal(f.event, actions[i]);
    assert.equal(f.actor, actions[i].player);
  });
  // indexes increase
  for (let k = 1; k < frames.length; k++) assert.ok(frames[k].index > frames[k - 1].index, 'frame indexes increase');
  return frames;
}

test('replay frames are consistent for cash games of every size, with antes', () => {
  let hands = 0;
  for (const n of [2, 3, 6, 9]) {
    for (const [ante, anteType] of [[0, 'classic'], [1, 'classic'], [2, 'bb']]) {
      const s = makeSession({ n, seed: n * 10 + ante, ante, anteType, stack: 100 });
      for (const rec of play(s, 25)) {
        checkRecord(rec);
        hands++;
      }
    }
  }
  assert.ok(hands > 200);
});

test('all-ins, side pots and run-outs replay correctly (short-stacked tournaments)', () => {
  let sidePots = 0;
  let runouts = 0;
  for (const n of [3, 6, 9]) {
    for (const seed of [1, 2, 3]) {
      const s = makeSession({ n, mode: 'tournament', seed: seed * 31 + n, stack: 120 });
      for (const rec of play(s, 200)) {
        const frames = checkRecord(rec);
        if (rec.result.pots.length > 1) sidePots++;
        if (rec.events.some((e) => e.type === 'allin-runout')) {
          runouts++;
          const k = frames.findIndex((f) => f.tabled);
          assert.ok(k > 0, 'the all-in table-up has a frame');
          const live = frames[k].seats.filter((x) => x.inHand && !x.folded);
          assert.ok(live.every((x) => x.cards && x.cards[0] >= 0), 'every live hand is face up once the hands are tabled');
        }
      }
    }
  }
  assert.ok(sidePots > 0, 'some hands had side pots');
  assert.ok(runouts > 0, 'some hands had all-in run-outs');
});

test('hero view: hidden cards stay hidden, hero decisions are numbered, frameBefore finds the decision moment', () => {
  const s = makeSession({ n: 6, hero: true, seed: 5, stack: 150 });
  const recs = play(s, 60);
  let decisions = 0;
  for (const rec of recs) {
    const frames = checkRecord(rec, { heroSeat: 0, showAll: false });
    const shown = new Set(rec.result.showdown ? Object.keys(rec.result.scores).map(Number) : []);
    for (const f of frames) {
      for (const seat of f.seats) {
        if (!seat.cards || seat.isHero || shown.has(seat.seat) || f.tabled) continue;
        assert.deepEqual(seat.cards, [-1, -1], `hand #${rec.number}: seat ${seat.seat} stays face down`);
      }
      const hero = f.seats[0];
      if (hero.cards) assert.deepEqual(hero.cards, rec.holes[0], 'the hero always sees their cards');
    }
    const heroFrames = frames.filter((f) => f.heroAct >= 0);
    heroFrames.forEach((f, i) => assert.equal(f.heroAct, i, 'hero decisions are numbered in order'));
    decisions += heroFrames.length;
    rec.events.forEach((e, idx) => {
      if (e.type !== 'action' || e.player !== 0) return;
      const k = frameBefore(frames, idx);
      assert.ok(frames[k].index < idx, 'frameBefore stops before the decision');
      assert.equal(frames[k + 1].event, e, 'the next frame is the decision itself');
    });
  }
  assert.ok(decisions > 20);
});
