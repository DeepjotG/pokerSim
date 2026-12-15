import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Controller, ordinal } from '../src/ui/controller.js';

// Deterministic manual scheduler: runs queued callbacks in time order.
function manualScheduler() {
  let q = [];
  let id = 0;
  let now = 0;
  const api = {
    schedule(fn, ms) {
      const t = { id: ++id, at: now + (ms || 0), fn };
      q.push(t);
      return t.id;
    },
    cancel(tid) {
      q = q.filter((t) => t.id !== tid);
    },
    runNext() {
      if (!q.length) return false;
      q.sort((a, b) => a.at - b.at || a.id - b.id);
      const t = q.shift();
      now = t.at;
      t.fn();
      return true;
    },
    runUntil(pred, max = 200000) {
      while (!pred() && max-- > 0) if (!api.runNext()) break;
      return pred();
    },
    get now() {
      return now;
    },
  };
  return api;
}

const BOTS6 = ['tag', 'fish', 'maniac', 'random', 'callbot'];
const cfg = (extra = {}) => ({
  mode: 'cash',
  seats: [{ name: 'You', human: true }, ...BOTS6.map((id) => ({ name: id, botId: id }))],
  smallBlind: 1,
  bigBlind: 2,
  seed: 99,
  ...extra,
});

test('cash game: hero decisions are graded, hands flow, events carry a timeline', () => {
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'fast', autoDealDelay: 1000 } });
  const seen = { hand: 0, heroTurn: 0, update: 0, handEnd: 0, advice: 0, graded: 0, botTurn: 0 };
  for (const k of Object.keys(seen)) c.on(k, () => seen[k]++);
  let lastTimeline = null;
  c.on('update', (d) => {
    assert.ok(d.state && Array.isArray(d.state.seats) && d.state.seats.length === 6);
    if (d.timeline.length) lastTimeline = d.timeline;
    for (let i = 1; i < d.timeline.length; i++) assert.ok(d.timeline[i].at >= d.timeline[i - 1].at, 'timeline is ordered');
  });
  c.newGame(cfg());
  let acted = 0;
  while (c.session.handsPlayed < 25) {
    const ok = sch.runUntil(() => c.phase === 'hero' || c.session.handsPlayed >= 25);
    assert.ok(ok, 'the loop never stalls');
    if (c.phase === 'hero') {
      // the coach advice arrives asynchronously right after the hero's turn starts
      const n0 = seen.advice;
      sch.runUntil(() => seen.advice > n0);
      assert.equal(c.phase, 'hero', 'still waiting for the hero after the advice arrived');
      const st = c.tableState();
      assert.ok(st.legal, 'legal actions while the hero acts');
      assert.equal(st.seats[0].cards.length, 2);
      assert.ok(st.seats[0].cards.every((x) => x >= 0), 'hero sees own cards');
      for (const seat of st.seats.slice(1)) if (seat.cards && !st.result) assert.deepEqual(seat.cards, [-1, -1], 'bot cards hidden');
      const adv = c.currentAdvice();
      const pick = adv.recommended;
      c.act({ type: pick.type, amount: pick.to });
      acted++;
    }
  }
  assert.equal(c.decisions.length, acted);
  assert.ok(c.decisions.every((d) => d.grade && typeof d.grade.grade === 'string'), 'every decision graded');
  sch.runUntil(() => c.phase === 'handOver' || c.phase === 'hero');
  assert.ok(seen.hand >= 25 && seen.handEnd >= 25, JSON.stringify(seen));
  assert.equal(seen.advice, acted, 'one advice event per hero decision');
  assert.ok(seen.botTurn > 50 && seen.heroTurn > 0);
  assert.ok(lastTimeline && lastTimeline.length > 0);
  c.destroy();
});

test('undo restores the decision, even when it ended the hand', () => {
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'instant', autoDeal: false } });
  c.newGame(cfg({ seats: [{ name: 'You', human: true }, { name: 'tag', botId: 'tag' }], seed: 3 }));
  let tested = 0;
  for (let hand = 0; hand < 40 && tested < 3; hand++) {
    sch.runUntil(() => c.phase === 'hero' || c.phase === 'handOver');
    if (c.phase === 'hero') {
      const hole = c.tableState().seats[0].cards.slice();
      const before = { decisions: c.decisions.length, history: c.session.history.length, stack: c.session.game.players[0].stack };
      c.act({ type: 'fold' }); // heads-up fold ends the hand
      sch.runUntil(() => c.phase === 'handOver');
      assert.equal(c.session.history.length, before.history + 1);
      assert.ok(c.canUndo);
      c.undo();
      sch.runUntil(() => c.phase === 'hero');
      assert.equal(c.phase, 'hero');
      assert.deepEqual(c.tableState().seats[0].cards, hole, 'same hole cards');
      assert.equal(c.decisions.length, before.decisions, 'graded decision removed');
      assert.equal(c.session.history.length, before.history, 'hand record removed');
      assert.equal(c.session.game.players[0].stack, before.stack);
      tested++;
      c.act({ type: c.tableState().legal.canCheck ? 'check' : 'call' });
    }
    sch.runUntil(() => c.phase === 'handOver' || c.phase === 'hero');
    while (c.phase === 'hero') {
      c.act({ type: c.tableState().legal.canCheck ? 'check' : 'call' });
      sch.runUntil(() => c.phase === 'handOver' || c.phase === 'hero');
    }
    if (c.session.over) break;
    c.deal();
    assert.equal(c.canUndo, false, 'a new deal clears the undo stack');
  }
  assert.ok(tested >= 1, 'exercised undo');
  c.destroy();
});

test('pre-actions, fast-forward and spectator mode', () => {
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'normal', autoDeal: false } });
  c.newGame(cfg({ seed: 12 }));
  // pre-action: check/fold is applied automatically when the hero's turn comes
  let auto = 0;
  for (let i = 0; i < 10; i++) {
    if (c.phase !== 'hero') c.setPreAction('checkFold');
    sch.runUntil(() => c.phase === 'handOver' || c.decisions.length > auto);
    if (c.decisions.length > auto) {
      assert.ok(c.decisions[auto].pre, 'decision came from the pre-action');
      assert.ok(['check', 'fold'].includes(c.decisions[auto].chosen.type));
      auto = c.decisions.length;
    }
    if (c.phase === 'handOver') {
      c.deal();
    }
  }
  assert.ok(auto > 0);
  // fast-forward after folding: the hand finishes with no waiting and the next one is dealt
  for (let k = 0; k < 30 && c.phase !== 'hero'; k++) {
    if (c.phase === 'handOver') c.deal();
    sch.runUntil(() => c.phase === 'hero' || c.phase === 'handOver');
  }
  assert.equal(c.phase, 'hero');
  const n = c.session.hand.number;
  c.act({ type: c.tableState().legal.canCheck ? 'check' : 'fold' });
  if (c.session.game.players[0].folded) {
    const t0 = sch.now;
    c.fastForward();
    sch.runUntil(() => c.session.hand.number > n);
    assert.ok(sch.now - t0 < 1500, `fast-forward took ${sch.now - t0} ms of game time`);
  }
  c.destroy();

  // spectator mode: no hero, all cards visible by default, hands keep coming
  const s2 = manualScheduler();
  const w = new Controller({ scheduler: s2, settings: { speed: 'instant' } });
  w.newGame({ mode: 'cash', seats: BOTS6.map((id) => ({ name: id, botId: id })), seed: 5 });
  s2.runUntil(() => w.session.handsPlayed >= 30);
  assert.equal(w.session.handsPlayed >= 30, true);
  const st = w.tableState();
  assert.equal(st.spectating, true);
  assert.ok(st.seats.filter((x) => x.cards).every((x) => x.cards.every((cc) => cc >= 0)), 'spectators see every hand');
  w.destroy();
});

test('cash game without rebuys ends when one player has the chips', () => {
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'instant' } });
  let over = null;
  c.on('gameOver', (d) => (over = d));
  c.newGame({ mode: 'cash', autoRebuy: false, seats: [{ name: 'a', botId: 'maniac' }, { name: 'b', botId: 'callbot' }, { name: 'c', botId: 'random' }], seed: 8, startingStack: 60 });
  sch.runUntil(() => !!over, 500000);
  assert.ok(over, 'session ended');
  const chips = c.session.game.players.reduce((a, p) => a + p.stack, 0);
  assert.equal(chips, 180, 'chips conserved');
  assert.equal(ordinal(1), '1st');
  assert.equal(ordinal(2), '2nd');
  assert.equal(ordinal(3), '3rd');
  assert.equal(ordinal(11), '11th');
  assert.equal(ordinal(22), '22nd');
});

test('information policy: Mystery mode scrubs bot types; live actions carry no bot reasoning', () => {
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'instant', autoDeal: false, hideBotTypes: true } });
  const live = [];
  c.on('action', (d) => live.push(d.rec));
  c.newGame(cfg({ seed: 4 }));
  sch.runUntil(() => c.phase === 'hero' || c.phase === 'handOver');
  const st = c.tableState();
  for (const seat of st.seats.filter((x) => !x.isHero)) {
    assert.equal(seat.botId, null);
    assert.equal(seat.style, '');
    assert.equal(seat.tier, null);
    assert.equal(seat.botState, null);
  }
  assert.ok(live.length > 0);
  for (const rec of live) {
    assert.equal(rec.reason, undefined, 'no live reasoning');
    assert.equal(rec.mix, undefined, 'no live mix');
  }
  c.updateSettings({ hideBotTypes: false });
  assert.ok(c.tableState().seats.some((x) => x.botId), 'types visible when Mystery is off');
  c.destroy();
});

test('undo with a new run-out reshuffles only the undealt cards; exact replay keeps them', () => {
  for (const newRunout of [true, false]) {
    const sch = manualScheduler();
    const c = new Controller({ scheduler: sch, settings: { speed: 'instant', autoDeal: false, retryNewRunout: newRunout } });
    c.newGame(cfg({ seats: [{ name: 'You', human: true }, { name: 'callbot', botId: 'callbot' }], seed: 77 }));
    let checked = false;
    for (let hand = 0; hand < 30 && !checked; hand++) {
      sch.runUntil(() => c.phase === 'hero' || c.phase === 'handOver');
      while (c.phase === 'hero') {
        const g = c.session.game;
        if (g.hand.street === 'flop') {
          c.act({ type: c.tableState().legal.canCheck ? 'check' : 'call' });
          const dealt = g.deck.cards.slice(0, g.deck.pos);
          c.undo();
          const g2 = c.session.game;
          const restoredPos = g2.deck.pos;
          assert.deepEqual(g2.hand.board.length, 3, 'back on the flop');
          const tailAfter = g2.deck.cards.slice(restoredPos).join();
          // the dealt cards (holes + flop) never change
          assert.deepEqual(g2.deck.cards.slice(0, restoredPos), dealt.slice(0, restoredPos));
          // compare with a fresh undo of the same decision to see whether the tail moves
          c.act({ type: c.tableState().legal.canCheck ? 'check' : 'call' });
          c.undo();
          const tail2 = c.session.game.deck.cards.slice(restoredPos).join();
          if (newRunout) assert.notEqual(tail2, tailAfter, 'reshuffled again');
          else assert.equal(tail2, tailAfter, 'exact replay');
          checked = true;
          break;
        }
        c.act({ type: c.tableState().legal.canCheck ? 'check' : 'call' });
        sch.runUntil(() => c.phase === 'hero' || c.phase === 'handOver');
      }
      if (!checked && c.phase === 'handOver') c.deal();
    }
    assert.ok(checked, 'reached a flop decision');
    c.destroy();
  }
});

test('changing the coach lens recomputes the pending advice', () => {
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'fast' } });
  const got = [];
  const ctxSeen = [];
  const realAdvise = c.api.advise;
  c.api = { ...c.api, advise: (view, ctx) => (ctxSeen.push(ctx.mode), realAdvise(view, ctx)) };
  c.on('advice', (d) => got.push(d.advice));
  c.newGame(cfg());
  assert.ok(sch.runUntil(() => c.phase === 'hero'));
  sch.runUntil(() => got.length > 0);
  const n = got.length;
  c.updateSettings({ coachMode: c.settings.coachMode === 'exploit' ? 'balanced' : 'exploit' });
  sch.runUntil(() => got.length > n);
  assert.equal(got.length, n + 1, 'a fresh advice event after the lens change');
  // unchanged value: no recompute
  c.updateSettings({ coachMode: c.settings.coachMode });
  sch.runUntil(() => false, 50);
  assert.equal(got.length, n + 1);
});
