// The multiplayer additions to Session and Tracker (additive: single-player behaviour is covered by session.test.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../src/game/session.js';
import { Tracker } from '../src/game/tracker.js';
import { createBot } from '../src/bots/brain.js';

const callbot = () => ({ decide: (v) => (v.legal.toCall > 0 ? { type: 'call' } : { type: 'check' }) });

test('humans and cfg.hero: every human seat is listed, the hero is the first human unless cfg.hero names another', () => {
  const seats = [{ name: 'B1', botId: 'tag' }, { name: 'Ann', human: true }, { name: 'B2', botId: 'fish' }, { name: 'Bob', human: true }];
  const a = new Session({ mode: 'cash', seats, seed: 1 }, { botFactory: callbot });
  assert.deepEqual(a.humans, [1, 3]);
  assert.equal(a.hero, 1);
  const b = new Session({ mode: 'cash', seats, seed: 1, hero: 3 }, { botFactory: callbot });
  assert.equal(b.hero, 3);
  const c = new Session({ mode: 'cash', seats, seed: 1, hero: 2 }, { botFactory: callbot });
  assert.equal(c.hero, 1, 'a bot seat cannot be the hero');
  for (const s of [a, b]) {
    assert.equal(s.isHumanSeat(1), true);
    assert.equal(s.isHumanSeat(3), true);
    assert.equal(s.isHumanSeat(0), false);
    assert.equal(s.isHumanSeat(2), false);
    assert.equal(s.isHumanSeat(9), false);
    assert.equal(s.isHumanSeat(-1), false);
    assert.equal(s.isHumanSeat('1'), false);
  }
});

test('actAs: any human seat on its turn; aliases; illegal actions change nothing', () => {
  const seats = [{ name: 'Ann', human: true }, { name: 'Bob', human: true }, { name: 'Cat', human: true }];
  const s = new Session({ mode: 'cash', seats, seed: 3, bigBlind: 2, smallBlind: 1, startingStack: 200 }, { botFactory: callbot });
  s.startHand();
  const snap = () => JSON.stringify([s.game.players.map((p) => [p.stack, p.bet, p.folded]), s.game.hand.events.length, s.decisions.length]);
  let guard = 0;
  let sawAllin = false;
  let sawBet = false;
  while (s.handsPlayed < 30 && guard++ < 5000) {
    if (s.isHandOver()) {
      s.startHand();
      continue;
    }
    const seat = s.toAct;
    const other = (seat + 1) % 3;
    const before = snap();
    assert.throws(() => s.actAs(other, { type: 'fold' }), /not your turn/);
    assert.throws(() => s.actAs(seat, null), /Unknown action/);
    assert.throws(() => s.actAs(seat, { type: 'raise', amount: NaN }), /needs an amount/);
    assert.throws(() => s.actAs(seat, { type: 'raise' }), /needs an amount/);
    assert.throws(() => s.actAs(seat, { type: 'dance' }));
    const L = s.game.legalActions();
    assert.throws(() => s.actAs(seat, L.toCall > 0 ? { type: 'check' } : { type: 'call' }));
    assert.equal(snap(), before, 'nothing changed');
    const r = (guard * 7) % 10;
    let rec;
    if (r === 0 && L.canRaise) {
      rec = s.actAs(seat, { type: 'allin' });
      assert.deepEqual(rec.action, { type: 'raise', amount: L.maxRaiseTo });
      sawAllin = true;
    } else if (r === 1 && L.canRaise) {
      rec = s.actAs(seat, { type: 'bet', amount: L.minRaiseTo + 0.4 });
      assert.deepEqual(rec.action, { type: 'raise', amount: L.minRaiseTo });
      sawBet = true;
    } else rec = s.actAs(seat, { type: L.toCall > 0 ? 'call' : 'check', note: 'ignored' }, { mine: 1 });
    assert.equal(rec.seat, seat);
    assert.equal(rec.human, true);
    assert.ok(!('note' in rec.action), 'only the action fields are kept');
  }
  assert.ok(sawAllin && sawBet);
  assert.equal(s.handsPlayed, 30);
  assert.equal(s.game.totalChips(), 600 + s.game.players.reduce((a, p) => a + p.rebuys * 200, 0), 'chips: stacks + rebuys');
  // humanAct still works for the hero
  if (s.isHandOver()) s.startHand();
  while (!s.isHumanTurn() || s.toAct !== s.hero) {
    const seat = s.toAct;
    s.actAs(seat, { type: s.game.legalActions().toCall > 0 ? 'call' : 'check' });
    if (s.isHandOver()) s.startHand();
  }
  const rec = s.humanAct({ type: 'fold' });
  assert.equal(rec.seat, s.hero);
});

test('externalRebuys: a multiplayer cash session is never over because players ran out of chips', () => {
  const allin = () => ({ decide: (v) => (v.legal.canRaise ? { type: 'allin' } : { type: 'call' }) });
  const mk = (extra) => new Session({ mode: 'cash', seats: [{ name: 'A', botId: 'tag' }, { name: 'B', botId: 'tag' }], seed: 4, autoRebuy: false, ...extra }, { botFactory: allin });
  const plain = mk({});
  for (let k = 0; k < 50 && !plain.over; k++) {
    plain.startHand();
    plain.runBots();
  }
  assert.equal(plain.over, true, 'single-player: over when one player has every chip');
  const mp = mk({ externalRebuys: true });
  let busted = false;
  for (let k = 0; k < 50; k++) {
    mp.startHand();
    mp.runBots();
    assert.equal(mp.over, false);
    if (mp.game.players.some((p) => p.stack === 0)) {
      busted = true;
      break;
    }
  }
  assert.ok(busted, 'somebody went broke and the session was not over');
});

test('Tracker.resetSeat: a new player in a seat starts with fresh stats under the new name', () => {
  const s = new Session({ mode: 'cash', seats: ['tag', 'fish', 'maniac'].map((id) => ({ name: id, botId: id })), seed: 8, autoRebuy: true }, { botFactory: createBot });
  for (let k = 0; k < 40; k++) {
    s.startHand();
    s.runBots();
  }
  const t = s.tracker;
  assert.ok(t.tendencies(1).hands > 0);
  const other = JSON.stringify(t.players[0]);
  t.resetSeat(1, 'Newcomer');
  assert.equal(t.players[1].name, 'Newcomer');
  assert.equal(t.tendencies(1).hands, 0);
  assert.ok(t.showdowns.every((x) => x.player !== 1));
  assert.equal(JSON.stringify(t.players[0]), other, 'other seats untouched');
  t.resetSeat(2);
  assert.equal(t.players[2].name, 'maniac', 'the name stays when none is given');
  t.resetSeat(7, 'x');
  t.resetSeat('1', 'x');
  assert.equal(t.players[1].name, 'Newcomer', 'invalid seats are ignored');
  const fresh = new Tracker([{ name: 'a' }, { name: 'b' }], 2);
  fresh.resetSeat(0, 'c');
  assert.equal(fresh.players[0].name, 'c');
});
