import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Controller } from '../src/ui/controller.js';
import { buildTableState, timelineFor, lastActionsFrom } from '../src/game/tablestate.js';
import { RNG } from '../src/core/rng.js';

// Deterministic manual scheduler (as in controller.test.js).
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
    runNext() {
      if (!q.length) return false;
      q.sort((a, b) => a.at - b.at || a.id - b.id);
      const t = q.shift();
      now = t.at;
      t.fn();
      return true;
    },
  };
  return api;
}

/** The options under which buildTableState must reproduce Controller.tableState() for the controller's hero. */
function optsOf(c) {
  const spectating = c.session.hero < 0;
  return {
    perspective: c.session.hero,
    phase: c.phase,
    paused: c.paused,
    lastActions: c.lastActions,
    preAction: c.preAction,
    canUndo: c.canUndo,
    revealAll: c.settings.showBotCards === true || (spectating && c.settings.showBotCards == null),
    hideBotTypes: c.settings.hideBotTypes,
    settled: c.settled,
  };
}

/**
 * Play `hands` hands with random hero decisions (including pre-actions, take-backs and pauses) and compare the two
 * builders at every event the table listens to.
 */
function playAndCompare({ cfg, settings = {}, hands, seed }) {
  const rng = new RNG(seed);
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'normal', autoDealDelay: 1500, grading: false, ...settings } });
  let checks = 0;
  const compare = (label) => {
    assert.deepStrictEqual(buildTableState(c.session, optsOf(c)), c.tableState(), `${label}: same state as Controller.tableState()`);
    checks++;
  };
  for (const ev of ['hand', 'heroTurn', 'handEnd', 'restore', 'pause', 'gameOver']) c.on(ev, () => compare(ev));
  c.on('update', (d) => {
    compare('update');
    assert.deepStrictEqual(d.state, buildTableState(c.session, optsOf(c)), 'the emitted state');
    // the multiplayer path derives last actions from the hand's events: same map, same state
    if (c.session.hand) {
      assert.deepStrictEqual(lastActionsFrom(c.session.hand.events), c.lastActions, 'last actions from events');
      assert.deepStrictEqual(buildTableState(c.session, { ...optsOf(c), lastActions: undefined }), c.tableState(), 'state with derived last actions');
    }
    const tl = timelineFor(d.events, (ms) => c._dur(ms));
    assert.deepStrictEqual(tl, { timeline: d.timeline, duration: d.duration }, 'timeline');
  });
  c.newGame(cfg);
  let steps = 0;
  while (c.session.handsPlayed < hands && !c.session.over && steps++ < 2_000_000) {
    if (c.phase === 'hero' && c.session.isHumanTurn()) {
      const L = c.session.game.legalActions();
      const r = rng.next();
      if (r < 0.03 && c.canUndo) c.undo();
      else if (r < 0.2) c.act({ type: 'fold' });
      else if (r < 0.6) c.act({ type: L.toCall > 0 ? 'call' : 'check' });
      else if (r < 0.85 && L.canRaise) c.act({ type: 'raise', amount: L.minRaiseTo + rng.int(L.maxRaiseTo - L.minRaiseTo + 1) });
      else c.act({ type: 'allin' });
      continue;
    }
    if (c.phase === 'bots' && rng.next() < 0.02) c.setPreAction(['checkFold', 'callAny', 'check', null][rng.int(4)]);
    if (rng.next() < 0.002) {
      c.setPaused(true);
      compare('paused');
      c.setPaused(false);
    }
    if (!sch.runNext()) {
      if (c.session.over) break;
      if (c.phase === 'gameOver' && c.continueWithoutHero()) continue;
      break;
    }
  }
  compare('end');
  c.destroy();
  return checks;
}

const BOTS = ['tag', 'fish', 'maniac', 'random', 'callbot'];

test('buildTableState = Controller.tableState() for the hero: cash, 6-max, many random hands', () => {
  const checks = playAndCompare({
    cfg: { mode: 'cash', seats: [{ name: 'You', human: true }, ...BOTS.map((id) => ({ name: id, botId: id }))], smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 11 },
    hands: 150,
    seed: 1,
  });
  assert.ok(checks > 1500, `compared ${checks} states`);
});

test('buildTableState = Controller.tableState(): Sit & Go with eliminations, the hero in the middle seat', () => {
  const seats = BOTS.map((id) => ({ name: id, botId: id }));
  seats.splice(3, 0, { name: 'You', human: true });
  // several tournaments: one seeded SNG can end within a few dozen hands
  let checks = 0;
  for (const seed of [5, 6, 7, 8, 9]) {
    checks += playAndCompare({
      cfg: { mode: 'tournament', seats, startingStack: 600, handsPerLevel: 4, stopWhenHeroBusts: false, seed },
      hands: 120,
      seed: seed - 3,
    });
  }
  assert.ok(checks > 300, `compared ${checks} states`);
});

test('buildTableState = Controller.tableState(): spectating bots, Mystery and show-bot-cards', () => {
  let checks = playAndCompare({ cfg: { mode: 'cash', seats: BOTS.map((id) => ({ name: id, botId: id })), seed: 9 }, hands: 60, seed: 3 });
  checks += playAndCompare({
    cfg: { mode: 'cash', seats: [{ name: 'You', human: true }, ...BOTS.map((id) => ({ name: id, botId: id }))], seed: 21, autoRebuy: false, startingStack: 80 },
    settings: { hideBotTypes: true },
    hands: 60,
    seed: 4,
  });
  checks += playAndCompare({
    cfg: { mode: 'cash', seats: [{ name: 'You', human: true }, { name: 'tag', botId: 'tag' }, { name: 'fish', botId: 'fish' }], seed: 31 },
    settings: { showBotCards: true },
    hands: 60,
    seed: 5,
  });
  assert.ok(checks > 800, `compared ${checks} states`);
});

test('per-recipient perspective: own cards always, others only when tabled; spectators see no hidden cards', () => {
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'instant', grading: false } });
  c.newGame({ mode: 'cash', seats: BOTS.map((id) => ({ name: id, botId: id })), seed: 77 });
  let tabledSeen = 0;
  for (let k = 0; k < 20000 && c.session.handsPlayed < 80; k++) {
    sch.runNext();
    const s = c.session;
    const h = s.hand;
    if (!h) continue;
    const live = s.game.players.filter((p) => p.inHand && !p.folded).length;
    const tabled = (h.finished && h.result.showdown) || !!h.allIn;
    for (let r = -1; r < s.game.players.length; r++) {
      const st = buildTableState(s, { perspective: r, revealAll: false, classify: false });
      assert.equal(st.heroSeat, r);
      assert.equal(st.spectating, r < 0);
      assert.equal(st.heroHand, null, 'no hand label when classify is off');
      for (const seat of st.seats) {
        const p = s.game.players[seat.seat];
        if (!p.inHand) {
          assert.equal(seat.cards, null);
          continue;
        }
        const mayShow = seat.seat === r || (tabled && !p.folded && live > 1);
        if (mayShow) assert.deepEqual(seat.cards, p.hole);
        else assert.deepEqual(seat.cards, [-1, -1], `seat ${seat.seat} hidden from ${r}`);
        if (mayShow && seat.seat !== r) tabledSeen++;
      }
      assert.equal(st.legal === null, !(r >= 0 && !h.finished && h.toAct === r), 'legal actions only for the seat to act');
    }
  }
  assert.ok(tabledSeen > 0, 'showdowns were checked');
  c.destroy();
});
