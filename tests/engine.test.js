import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../src/game/engine.js';
import { Session } from '../src/game/session.js';
import { createBot } from '../src/bots/brain.js';
import { Tracker } from '../src/game/tracker.js';
import { RNG } from '../src/core/rng.js';
import { parseCards } from '../src/core/cards.js';

const seats = (n) => Array.from({ length: n }, (_, i) => ({ name: `P${i}` }));

test('heads-up blinds and action order', () => {
  const g = new Game({ seats: seats(2), seed: 1 });
  g.startHand();
  const h = g.hand;
  assert.equal(h.sb, h.dealer, 'dealer posts the small blind heads-up');
  assert.equal(h.toAct, h.dealer, 'dealer acts first preflop heads-up');
  g.act({ type: 'call' });
  assert.equal(h.toAct, h.bb, 'big blind gets the option');
  g.act({ type: 'check' });
  assert.equal(h.street, 'flop');
  assert.equal(h.toAct, h.bb, 'big blind acts first postflop');
  assert.equal(g.pot, 4);
});

test('3-handed: first to act preflop is left of the big blind; min-raise rules', () => {
  const g = new Game({ seats: seats(3), seed: 2 });
  g.startHand();
  const h = g.hand;
  assert.equal(h.toAct, h.dealer, 'UTG = dealer when 3-handed');
  let la = g.legalActions();
  assert.equal(la.minRaiseTo, 4);
  g.act({ type: 'raise', amount: 10 }); // raise of 8
  la = g.legalActions();
  assert.equal(la.minRaiseTo, 18, 'next raise must be at least the last raise size (8)');
  assert.throws(() => g.act({ type: 'raise', amount: 15 }));
  g.act({ type: 'fold' });
  g.act({ type: 'call' });
  assert.equal(h.street, 'flop');
  assert.equal(g.pot, 21);
});

test('everyone folds: uncalled bet returned, winner takes blinds', () => {
  const g = new Game({ seats: seats(3), seed: 3 });
  g.startHand();
  const before = g.players.map((p) => p.startStack);
  g.act({ type: 'raise', amount: 50 });
  g.act({ type: 'fold' });
  g.act({ type: 'fold' });
  const r = g.hand.result;
  assert.equal(r.showdown, false);
  const winner = g.hand.dealer;
  assert.equal(r.net[winner], 3, 'wins only the blinds');
  assert.equal(g.players.reduce((s, p) => s + p.stack, 0), before.reduce((a, b) => a + b, 0));
});

test('side pots with three different stack sizes', () => {
  const g = new Game({ seats: seats(3), seed: 4, startingStack: 100 });
  g.startHand();
  g.players[0].contributed = 0;
  // craft contributions directly to test pot math
  g.players.forEach((p, i) => {
    p.contributed = [30, 100, 100][i];
    p.folded = false;
    p.inHand = true;
  });
  const pots = g.computePots();
  assert.deepEqual(pots, [
    { amount: 90, eligible: [0, 1, 2] },
    { amount: 140, eligible: [1, 2] },
  ]);
  g.players[2].folded = true;
  assert.deepEqual(g.computePots(), [
    { amount: 90, eligible: [0, 1] },
    { amount: 140, eligible: [1] },
  ]);
});

test('short all-in raise does not reopen betting', () => {
  const g = new Game({ seats: seats(3), seed: 5, startingStack: 200 });
  g.startHand();
  const h = g.hand;
  const order = [h.toAct];
  // UTG raises to 20 (raise size 18)
  g.act({ type: 'raise', amount: 20 });
  // SB has only 30 total: re-raise all-in to 30 is a short raise (10 < 18)
  const sb = g.players[h.toAct];
  sb.stack = 30 - sb.bet;
  g.act({ type: 'raise', amount: 30 });
  // BB may still raise (has not acted yet)
  assert.equal(g.legalActions().canRaise, true);
  g.act({ type: 'call' });
  // back to UTG who already acted: may only call or fold
  assert.equal(h.toAct, order[0]);
  const la = g.legalActions();
  assert.equal(la.canRaise, false);
  assert.equal(la.toCall, 10);
});

test('all-in EV: equity x pot replaces actual result', () => {
  const g = new Game({ seats: seats(2), seed: 6, startingStack: 100 });
  g.startHand();
  const h = g.hand;
  const sbP = g.players[h.sb];
  const bbP = g.players[h.bb];
  sbP.hole = parseCards('AsAh');
  bbP.hole = parseCards('KsKh');
  g.act({ type: 'raise', amount: 100 });
  g.act({ type: 'call' });
  const r = h.result;
  assert.ok(h.allIn && h.allIn.street === 'preflop');
  assert.equal(r.net[h.sb] + r.net[h.bb], 0);
  // AA's EV ≈ 0.8264 * 200 - 100 ≈ +65
  assert.ok(Math.abs(r.evNet[h.sb] - 65.3) < 2.5, String(r.evNet[h.sb]));
});

test('2000 catalogue-bot hands: chips are conserved, no stack goes negative, styles separate', () => {
  const ids = ['tag', 'fish', 'station', 'nit', 'maniac', 'lag'];
  const s = new Session(
    { mode: 'cash', seats: ids.map((botId) => ({ name: botId, botId })), startingStack: 200, smallBlind: 1, bigBlind: 2, seed: 42 },
    { botFactory: (cfg, o) => createBot(cfg, o) },
  );
  for (let k = 0; k < 2000; k++) {
    s.startHand();
    s.runBots();
    assert.ok(s.isHandOver(), 'every hand terminates');
    const g = s.game;
    for (const p of g.players) assert.ok(p.stack >= 0);
    const net = g.hand.result.net.reduce((a, b) => a + b, 0);
    assert.equal(net, 0, 'zero-sum: every chip won was lost by someone');
  }
  const g = s.game;
  const rebuys = g.players.reduce((a, p) => a + p.rebuys, 0);
  const total = g.players.reduce((a, p) => a + p.stack, 0);
  assert.equal(total, 6 * 200 + rebuys * 200);
  // styles separate: the nit plays far fewer hands than the maniac
  const nit = s.tracker.tendencies(3).vpip.p;
  const maniac = s.tracker.tendencies(4).vpip.p;
  assert.ok(nit < 0.15 && maniac > 0.5, `nit ${nit} maniac ${maniac}`);
  const wr = s.tracker.winrate(0);
  assert.equal(wr.hands, 2000);
  assert.ok(Number.isFinite(wr.sd100));
});
