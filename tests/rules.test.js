import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../src/game/engine.js';

// 4-handed preflop: UTG opens, BTN and SB move all-in for less than a full raise each.
function setup(btnTotal, sbTotal) {
  const g = new Game({ seats: ['A', 'B', 'C', 'D'].map((name) => ({ name })), smallBlind: 1, bigBlind: 2, startingStack: 1000, seed: 3 });
  g.startHand();
  const h = g.hand;
  const order = [3, 0, 1, 2].map((k) => (h.dealer + k) % 4); // UTG, BTN, SB, BB
  const [utg, btn, sb, bb] = order;
  g.players[btn].stack = btnTotal;
  g.players[sb].stack = sbTotal - 1; // the SB already posted 1
  assert.equal(g.legalActions().player, utg);
  g.act({ type: 'raise', amount: 100 }); // a raise of 98
  assert.equal(g.legalActions().player, btn);
  g.act({ type: 'raise', amount: btnTotal }); // short all-in
  assert.equal(g.legalActions().player, sb);
  g.act({ type: 'raise', amount: sbTotal }); // short all-in
  assert.equal(g.legalActions().player, bb);
  g.act({ type: 'call' }); // the BB stays in with chips behind, so a re-raise can still be called
  return { g, utg };
}

test('cumulative short all-ins that add up to a full raise re-open the betting', () => {
  const { g, utg } = setup(150, 200);
  const la = g.legalActions();
  assert.equal(la.player, utg);
  assert.equal(la.toCall, 100);
  assert.equal(la.canRaise, true, 'UTG faces +100 >= the last full raise of 98');
  assert.equal(la.minRaiseTo, 298);
  g.act({ type: 'raise', amount: 400 });
  assert.equal(g.players[utg].bet, 400);
  // the BB may now re-raise too (it faces a full raise)
  assert.equal(g.legalActions().canRaise, true);
});

test('short all-ins totalling less than a full raise do not re-open the betting', () => {
  const { g, utg } = setup(150, 190);
  const la = g.legalActions();
  assert.equal(la.player, utg);
  assert.equal(la.toCall, 90);
  assert.equal(la.canRaise, false, 'UTG faces only +90 < 98: call or fold');
  assert.throws(() => g.act({ type: 'raise', amount: 400 }));
  g.act({ type: 'call' });
  // the BB already called 190 and faces nothing more: the betting round is closed
  assert.ok(g.hand.finished || g.hand.street !== 'preflop');
});

test('a player who has not acted yet may always raise a short all-in', () => {
  const g = new Game({ seats: ['A', 'B', 'C', 'D'].map((name) => ({ name })), smallBlind: 1, bigBlind: 2, startingStack: 1000, seed: 3 });
  g.startHand();
  const h = g.hand;
  const [utg, btn] = [3, 0].map((k) => (h.dealer + k) % 4);
  g.players[utg].stack = 3; // UTG all-in for 3: a short raise over the 2 bb
  g.act({ type: 'raise', amount: 3 });
  const la = g.legalActions();
  assert.equal(la.player, btn);
  assert.equal(la.canRaise, true);
  assert.equal(la.minRaiseTo, 5);
});

test('big-blind ante: only the BB posts it, after the blind, as dead money', async () => {
  const { Session } = await import('../src/game/session.js');
  const g = new Game({ seats: ['A', 'B', 'C'].map((name) => ({ name })), smallBlind: 1, bigBlind: 2, ante: 2, anteType: 'bb', startingStack: 100, seed: 1 });
  g.startHand();
  const posts = g.hand.events.filter((e) => e.type === 'post');
  assert.deepEqual(posts.map((e) => e.kind), ['sb', 'bb', 'ante']);
  assert.equal(posts[2].player, g.hand.bb);
  assert.equal(g.pot, 5);
  assert.equal(g.players[g.hand.bb].bet, 2, 'the ante does not count toward calling');
  const v = g.viewFor(g.hand.toAct);
  assert.equal(v.anteTotal, 2);
  assert.ok(Math.abs(v.ante * 3 - 2) < 1e-9, 'per-player-equivalent ante');
  // classic antes for comparison
  const c = new Game({ seats: ['A', 'B', 'C'].map((name) => ({ name })), smallBlind: 1, bigBlind: 2, ante: 1, startingStack: 100, seed: 1 });
  c.startHand();
  assert.equal(c.pot, 6);
  assert.equal(c.viewFor(c.hand.toAct).anteTotal, 3);
  // session plumbing + resetStacks + per-seat stacks
  const s = new Session({ mode: 'cash', anteType: 'bb', ante: 2, resetStacks: true, seats: [{ name: 'a', stack: 50 }, { name: 'b' }, { name: 'c' }], seed: 2 }, { botFactory: () => ({ decide: (vw) => (vw.legal.canRaise ? { type: 'allin' } : { type: 'call' }) }) });
  for (let i = 0; i < 5; i++) {
    s.startHand();
    assert.deepEqual(s.hand.startStacks, [50, 200, 200], 'stacks reset every hand');
    s.runBots();
  }
});
