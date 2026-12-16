// Regression tests for the second review of the decision log, the Review and the Session tab (DECI-1 .. DECI-6).
// The modules that gained helpers are imported as namespaces, so that on a tree without a fix each test fails at its
// own assertion instead of the whole file failing to load.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Controller } from '../src/ui/controller.js';
import { RemoteController } from '../src/ui/remote.js';
import { Room } from '../src/net/room.js';
import { sanitizeRoomRequest, PROTOCOL_VERSION } from '../src/net/protocol.js';
import { RNG } from '../src/core/rng.js';
import { buildGame } from '../src/ui/lobby.js';
import { replayStates } from '../src/ui/replay.js';
import { keyHands } from '../src/ui/dialogs.js';
import * as log from '../src/ui/decisionlog.js';
import * as hud from '../src/ui/hud.js';
import * as overlay from '../src/ui/overlay.js';
import * as review from '../src/ui/review.js';

const BOARD = { preflop: 0, flop: 3, turn: 4, river: 5 };
const kind = (t) => (t === 'bet' || t === 'raise' || t === 'allin' ? 'raise' : t);
const BAD = ['inaccuracy', 'mistake', 'blunder'];

// ------------------------------------------------------------------ single-player harness

// Deterministic manual scheduler (as in tests/controller.test.js): runs queued callbacks in time order.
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
  };
  return api;
}

/** A 6-max cash game with a hero seat on a manual clock; hands are dealt by the test (no auto-deal). */
function newGame({ bots = ['tag', 'fish', 'station', 'abc', 'lag'], seed = 5, settings = {} } = {}) {
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'instant', autoDeal: false, ...settings } });
  c.newGame({ mode: 'cash', seats: [{ name: 'You', human: true }, ...bots.map((id) => ({ name: id, botId: id }))], smallBlind: 1, bigBlind: 2, startingStack: 200, seed });
  return { c, sch };
}

/** Run to the hero's next decision, dealing the next hand when one is over. False when the game cannot go on. */
function toHeroTurn(c, sch) {
  for (let k = 0; k < 500; k++) {
    sch.runUntil(() => c.phase === 'hero' || c.phase === 'handOver' || c.phase === 'gameOver');
    if (c.phase === 'hero') return true;
    if (c.phase !== 'handOver' || !c.deal()) return false;
  }
  return false;
}

/** Check, else call. */
const passive = (c) => c.act(c.tableState().legal.canCheck ? { type: 'check' } : { type: 'call' });

/** Play the hero's turns of the running hand until `done()` holds (no dealing). Fails instead of hanging. */
function playOn(c, sch, done, act = passive) {
  for (let n = 0; !done(); n++) {
    assert.ok(n < 500, 'the hand did not get there');
    sch.runUntil(() => c.phase === 'hero' || done());
    if (!done() && c.phase === 'hero') act(c);
  }
}

// ------------------------------------------------------------------ shared-table harness

const CODE = 'TEST23';

function roomScheduler(start = 5_000_000) {
  const q = [];
  let id = 0;
  let now = start;
  return {
    schedule(fn, ms) {
      q.push({ id: ++id, at: now + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    cancel(tid) {
      const i = q.findIndex((t) => t.id === tid);
      if (i >= 0) q.splice(i, 1);
    },
    runNext() {
      let k = -1;
      for (let i = 0; i < q.length; i++) if (k < 0 || q[i].at < q[k].at || (q[i].at === q[k].at && q[i].id < q[k].id)) k = i;
      if (k < 0) return false;
      const t = q.splice(k, 1)[0];
      now = t.at;
      t.fn();
      return true;
    },
    get now() {
      return now;
    },
  };
}

/**
 * A real Room (cash) with its host in one "browser", as tests/remote.test.js builds it; the host has the coach.
 * connect() opens a connection with the host's seat token: with `fresh` a new RemoteController is built from the
 * welcome, like a page load; otherwise the same controller gets a new welcome, like a reconnect. drop() cuts the
 * connection. Nothing animates (isHidden), so every message plays at once.
 */
function hostTable({ bots = 2, options = {}, seed = 11 } = {}) {
  const seats = [{ human: true }, { open: true }];
  for (let i = 1; i <= bots; i++) seats.push({ name: `c${i}`, botId: 'callbot' });
  const req = sanitizeRoomRequest({ name: 'Sam', cfg: { mode: 'cash', seats }, options });
  assert.ok(req.ok, req.text);
  const sch = roomScheduler();
  const logs = [];
  const room = new Room({ code: CODE, cfg: req.cfg, options: req.options, hostName: req.hostName, scheduler: sch, now: () => sch.now, rng: new RNG(seed), pace: 1, log: (...a) => logs.push(a.join(' ')) });
  const T = { room, sch, logs, ctrl: null, conn: null, graded: 0 };
  let seq = 0;
  T.connect = ({ fresh = false } = {}) => {
    const token = T.ctrl ? T.ctrl.you.token : room.hostToken;
    if (fresh) T.ctrl = null;
    const conn = {
      id: `host#${++seq}`,
      ip: '10.0.0.1',
      dead: false,
      send(obj) {
        if (conn.dead) return;
        const m = JSON.parse(JSON.stringify(obj));
        if (T.ctrl) return T.ctrl.receive(m);
        if (m.t !== 'welcome') return;
        T.ctrl = new RemoteController({ room: CODE, you: m.you, info: m.info, isHidden: () => true, send: (msg) => (sch.schedule(() => room.onMessage(T.conn, msg), 0), true) });
        T.ctrl.on('graded', () => T.graded++);
        T.ctrl.start();
      },
      close() {},
    };
    T.conn = conn;
    room.addClient(conn);
    room.onMessage(conn, { t: 'hello', v: PROTOCOL_VERSION, room: CODE, token });
  };
  T.drop = () => {
    T.conn.dead = true;
    room.removeClient(T.conn);
  };
  T.run = (pred, max = 500_000) => {
    let n = 0;
    while (!pred()) {
      assert.ok(sch.runNext(), 'the table stalled');
      assert.equal(logs.length, 0, `room error: ${logs[0]}`);
      assert.ok(++n < max, 'too many steps');
    }
  };
  T.myTurn = () => {
    const st = T.ctrl && T.ctrl.phase === 'hero' ? T.ctrl.tableState() : null;
    return !!(st && st.legal);
  };
  /** Answer the pending turn and wait for the server's echo (the decision is graded on it). Returns the decision. */
  T.act = (action) => {
    const before = T.graded;
    assert.ok(T.ctrl.act(action), 'the action was sent');
    T.run(() => T.graded > before);
    return T.ctrl.decisions[T.ctrl.decisions.length - 1];
  };
  T.passive = () => T.act(T.ctrl.tableState().legal.canCheck ? { type: 'check' } : { type: 'call' });
  T.start = () => {
    T.connect();
    T.run(() => !!T.ctrl);
    T.ctrl.sendStart();
    T.run(() => T.myTurn());
  };
  T.kept = (n) => T.ctrl.session.history.some((r) => r.number === n);
  /** Play the host's own turns (check, else call) until `done()` holds. */
  T.playUntil = (done, play = T.passive) => {
    for (let n = 0; !done(); n++) {
      assert.ok(n < 2000, 'the game did not get there');
      T.run(() => T.myTurn() || done());
      if (!done() && T.myTurn()) play();
    }
  };
  /** Play on until hand `n` is in the client's history. */
  T.finishHand = (n, play) => T.playUntil(() => T.kept(n), play);
  return T;
}

/** Every own action of a finished hand with the decision the Review puts on it (null: none). */
function pairs(rec, seat, decs) {
  return review.heroActionIndexes(rec, seat).map((ei, k) => ({ e: rec.events[ei], d: log.decisionForAction(decs, k) }));
}

// ------------------------------------------------------------------ DECI-1

test('DECI-1: the hand being played is "live" for the Session tab; only older hands are "no longer kept"', () => {
  const H = (...ns) => ns.map((number) => ({ number }));
  assert.equal(overlay.handPlace(1, [], 1), 'live', 'hand 1 while it is played: the history is still empty');
  assert.equal(overlay.handPlace(7, H(5, 6), 7), 'live');
  assert.equal(overlay.handPlace(6, H(5, 6), 7), 'kept');
  assert.equal(overlay.handPlace(7, H(5, 6, 7), 7), 'kept', 'recorded at its end, while the table still shows it');
  assert.equal(overlay.handPlace(2, H(5, 6), 7), 'dropped', 'older than the oldest kept hand');
  assert.equal(overlay.handPlace(3, H(1, 2, 4, 5), 6), 'missing', 'a hole: its end never arrived');
  assert.equal(overlay.handPlace(3, H(1, 2), null), 'missing', 'on the table, over, but its record never arrived');
  assert.equal(overlay.handPlace(1, [], 2), 'missing');
  assert.equal(overlay.handPlace(9, H(5, 6), 7), 'missing', 'above the newest kept hand, but not the one being played');

  // a real game: a decision of the hand in play, then the same decision once the hand is over
  const { c, sch } = newGame({ seed: 12 });
  assert.ok(toHeroTurn(c, sch));
  const d = passive(c);
  assert.equal(c.session.isHandOver(), false, 'the hand goes on after the hero\'s first action');
  assert.deepEqual(c.session.history.map((r) => r.number), [], 'a hand enters the history when it ends');
  assert.equal(overlay.handPlace(d.handNumber, c.session.history, c.session.hand.number), 'live');
  playOn(c, sch, () => c.phase === 'handOver');
  assert.equal(overlay.handPlace(d.handNumber, c.session.history, null), 'kept');
});

test('DECI-1: at a shared table a hand whose end never reached the client is a hole: no link, and not "no longer kept"', () => {
  const T = hostTable({ options: { timer: 15 } });
  T.start();
  const place = (n) => overlay.handPlace(n, T.ctrl.session.history, T.ctrl.session.isHandOver() && T.ctrl.settled ? null : T.ctrl.session.hand.number);
  // the hand being played: its decision is stored before the hand is in the history
  const first = T.passive();
  assert.equal(T.ctrl.session.isHandOver(), false);
  assert.equal(place(first.handNumber), 'live');
  T.playUntil(() => T.ctrl.session.history.length >= 2);
  // the host acts, the connection is lost before the hand ends, and the room finishes the hand without the client
  let lost = null;
  for (let i = 0; i < 400 && lost === null; i++) {
    T.run(() => T.myTurn());
    const d = T.passive();
    if (!T.ctrl.session.isHandOver()) lost = d.handNumber;
  }
  assert.ok(lost !== null);
  T.drop();
  for (let n = 0; n < 100000 && T.room.session.hand.number === lost; n++) if (!T.sch.runNext()) break;
  assert.ok(T.room.session.hand.number > lost || T.room.session.isHandOver(), 'the room finished the hand');
  assert.equal(T.kept(lost), false, 'its end never reached the client');
  // back with the seat token (the same page), "I'm back", and two more hands
  T.connect();
  assert.equal(place(lost), 'missing', 'right after the reconnect: not a link to a Review that cannot show it');
  T.ctrl.sitOut(false);
  T.playUntil(() => T.ctrl.session.history.filter((r) => r.number > lost).length >= 2);
  const hist = T.ctrl.session.history.map((r) => r.number);
  assert.ok(!hist.includes(lost) && hist[0] < lost && hist[hist.length - 1] > lost, `the history has a hole at #${lost}: ${hist}`);
  assert.ok(T.ctrl.decisions.some((d) => d.handNumber === lost), 'the decision of that hand is still stored');
  assert.equal(place(lost), 'missing');
  for (const n of hist) assert.equal(place(n), 'kept');
});

// ------------------------------------------------------------------ DECI-2

test('DECI-2: a decision says which of the hero\'s own actions it is, and the lookup goes by that number', () => {
  const ev = [{ type: 'post', player: 0 }, { type: 'post', player: 1 }, { type: 'action', player: 2, action: 'call' }, { type: 'action', player: 0, action: 'check' }, { type: 'street' }, { type: 'action', player: 0, action: 'bet' }, { type: 'action', player: 2, action: 'call' }];
  assert.equal(log.ownActionNumber(ev.slice(0, 3), 0), 0);
  assert.equal(log.ownActionNumber(ev.slice(0, 5), 0), 1);
  assert.equal(log.ownActionNumber(ev, 0), 2);
  assert.equal(log.ownActionNumber(ev, 2), 2);
  assert.equal(log.ownActionNumber(ev, 1), 0, 'posting a blind is not an action');
  assert.equal(log.ownActionNumber(null, 0), 0);
  // the server played action 0 (no decision): the stored ones keep their own numbers
  const flop = { heroAct: 1, street: 'flop' };
  const turn = { heroAct: 2, street: 'turn' };
  assert.equal(log.decisionForAction([flop, turn], 0), null);
  assert.equal(log.decisionForAction([flop, turn], 1), flop);
  assert.equal(log.decisionForAction([flop, turn], 2), turn);
  assert.equal(log.decisionForAction([flop, turn], 3), null);
  assert.equal(log.decisionForAction(undefined, 0), null);
  // an action answered twice (the first answer was lost with the connection): the later one is its decision
  const lostAnswer = { heroAct: 1, grade: null };
  const again = { heroAct: 1, grade: { grade: 'best' } };
  assert.equal(log.decisionForAction([lostAnswer, again], 1), again);
  // a live list that does not start at the deal cannot number the hero's actions
  assert.equal(review.startsAtDeal(ev), true);
  assert.equal(review.startsAtDeal([{ type: 'rebuy', player: 1 }, ...ev]), true);
  assert.equal(review.startsAtDeal(ev.slice(2)), false);
  assert.equal(review.startsAtDeal([]), false);
  assert.equal(review.startsAtDeal(null), false);
});

test('DECI-2: single-player decisions are numbered by own action, also after a take-back', () => {
  const { c, sch } = newGame({ seed: 12 });
  let k = 0;
  let most = 0;
  let retaken = 0;
  for (let guard = 0; c.session.handsPlayed < 14; guard++) {
    assert.ok(guard < 2000 && toHeroTurn(c, sch), 'the game keeps going');
    const L = c.tableState().legal;
    // check or call mostly, a min-raise or a fold now and then: hands with one to several own actions
    const d = c.act(L.canRaise && k % 5 === 2 ? { type: 'raise', amount: L.minRaiseTo } : L.canCheck ? { type: 'check' } : k % 7 === 6 ? { type: 'fold' } : { type: 'call' });
    k++;
    assert.equal(d.heroAct, c.decisions.filter((x) => x.handNumber === d.handNumber).length - 1);
    if (d.heroAct === 1 && retaken < 3 && !c.session.isHandOver()) {
      // take the second decision of the hand back and make it again: the same own action, the same number
      assert.ok(c.undo());
      sch.runUntil(() => c.phase === 'hero');
      const again = passive(c);
      assert.equal(again.heroAct, 1);
      assert.equal(again.handNumber, d.handNumber);
      retaken++;
    }
  }
  sch.runUntil(() => c.phase === 'handOver');
  assert.ok(retaken > 0, 'a decision was taken back and made again');
  for (const rec of c.session.history) {
    const decs = c.decisions.filter((d) => d.handNumber === rec.number);
    const ps = pairs(rec, 0, decs);
    assert.equal(ps.length, decs.length, `hand #${rec.number}: every own action has its decision`);
    ps.forEach(({ e, d }, n) => {
      assert.equal(d, decs[n]);
      assert.equal(d.street, e.street);
      assert.equal(kind(d.chosen.type), kind(e.action));
    });
    most = Math.max(most, ps.length);
  }
  assert.ok(most >= 3, `some hand has three or more own actions (most: ${most})`);
});

test('DECI-2: at a shared table a turn the server plays stores no decision, and the later grades stay on their own actions', () => {
  const T = hostTable({ bots: 1, options: { timer: 15 }, seed: 3 });
  T.start();
  const me = T.ctrl.you.seat;
  // the host lets the 15 s clock run out once where a check is free (the big blind in a limped pot): the server checks
  let hand = null;
  for (let i = 0; i < 200 && hand === null; i++) {
    T.run(() => T.myTurn());
    const st = T.ctrl.tableState();
    if (st.street === 'preflop' && st.legal.canCheck) hand = st.handNumber;
    else T.passive();
  }
  assert.ok(hand !== null, 'a free check preflop came up');
  const before = T.ctrl.decisions.length;
  T.run(() => !T.myTurn());
  assert.equal(T.ctrl.decisions.length, before, 'the turn the server played stored no decision');
  // the later streets the host plays by hand: a bet where one is possible
  T.finishHand(hand, () => {
    const L = T.ctrl.tableState().legal;
    return T.act(L.canCheck && L.canRaise ? { type: 'bet', amount: L.minRaiseTo } : L.canCheck ? { type: 'check' } : { type: 'call' });
  });
  const rec = T.ctrl.session.history.find((r) => r.number === hand);
  const decs = T.ctrl.decisions.filter((d) => d.handNumber === hand);
  const ps = pairs(rec, me, decs);
  assert.ok(ps.length >= 3, `the host has ${ps.length} actions in the record`);
  assert.equal(decs.length, ps.length - 1, 'one own action has no decision');
  assert.deepEqual(decs.map((d) => d.heroAct), ps.slice(1).map((_, n) => n + 1), 'numbered in the server\'s full event list of each turn');
  assert.notEqual(decs[0].street, ps[0].e.street, 'counting stored decisions would put the flop\'s grade on the preflop check');
  ps.forEach(({ e, d }, n) => {
    if (n === 0) return assert.equal(d, null, 'nothing is shown on the action the server played');
    assert.ok(d, `own action ${n} (${e.street}) has its decision`);
    assert.equal(d.street, e.street);
    assert.equal(d.board.length, BOARD[e.street]);
    assert.equal(kind(d.chosen.type), kind(e.action));
    return undefined;
  });
  // the table replay numbers the hero's frames the same way
  const frames = replayStates(rec, { heroSeat: me }).filter((f) => f.heroAct >= 0);
  assert.deepEqual(
    frames.map((f) => (log.decisionForAction(decs, f.heroAct) || { street: null }).street),
    frames.map((f, n) => (n === 0 ? null : f.street)),
  );
});

test('DECI-2: after a reload in the middle of a hand, the new page numbers its decisions in the whole hand', () => {
  const T = hostTable();
  T.start();
  // play until the host has acted once in a hand and is to act again
  let hand = null;
  for (let i = 0; i < 400 && hand === null; i++) {
    T.run(() => T.myTurn());
    if (log.ownActionNumber(T.ctrl.session.hand.events, T.ctrl.you.seat) === 1) hand = T.ctrl.session.hand.number;
    else T.passive();
  }
  assert.ok(hand !== null);
  // the page is reloaded: the old one is gone, a new controller is built from the next welcome (same seat token)
  T.conn.dead = true;
  T.connect({ fresh: true });
  T.run(() => T.myTurn());
  const me = T.ctrl.you.seat;
  assert.equal(T.ctrl.decisions.length, 0, 'a new page has no decisions');
  assert.equal(T.ctrl.session.hand.number, hand);
  assert.equal(review.startsAtDeal(T.ctrl.session.hand.events), true, 'the own turn brought the whole hand');
  T.finishHand(hand);
  const rec = T.ctrl.session.history.find((r) => r.number === hand);
  const decs = T.ctrl.decisions.filter((d) => d.handNumber === hand);
  const ps = pairs(rec, me, decs);
  assert.ok(ps.length >= 2 && decs.length === ps.length - 1, `${ps.length} own actions in the record, ${decs.length} decisions in the new page`);
  assert.deepEqual(decs.map((d) => d.heroAct), ps.slice(1).map((_, n) => n + 1), 'counted from the turn\'s view, not from the mirror\'s own list');
  ps.forEach(({ e, d }, n) => {
    if (n === 0) return assert.equal(d, null, 'the action made before the reload has no decision here');
    assert.equal(d.street, e.street);
    assert.equal(d.board.length, BOARD[e.street]);
    return undefined;
  });
});

test('DECI-2: right after a reconnect the live list does not start at the deal; nothing is paired until it does', () => {
  const T = hostTable();
  T.start();
  const me = T.ctrl.you.seat;
  // the host's first action of a hand, after which a bot is to act
  let d0 = null;
  for (let i = 0; i < 400 && d0 === null; i++) {
    T.run(() => T.myTurn());
    const first = log.ownActionNumber(T.ctrl.session.hand.events, me) === 0;
    const d = T.passive();
    const st = T.ctrl.tableState();
    if (first && !T.ctrl.session.isHandOver() && st.toAct >= 0 && st.toAct !== me) d0 = d;
  }
  assert.ok(d0 && d0.heroAct === 0 && d0.street === 'preflop');
  const hand = d0.handNumber;
  // the connection drops and comes back at once: the same page, a resumed table
  T.drop();
  T.connect();
  assert.equal(T.ctrl.session.hand.number, hand);
  assert.equal(T.ctrl.session.hand.events.length, 0, 'the resumed mirror starts without the earlier events');
  T.run(() => T.ctrl.session.hand.events.length > 0 || T.myTurn());
  assert.equal(T.myTurn(), false);
  const partial = T.ctrl.session.hand.events;
  assert.equal(review.startsAtDeal(partial), false, 'only what happened since the reconnect');
  assert.equal(log.ownActionNumber(partial, me), 0, 'in this list the next own action would look like the first: d0\'s number');
  // the next own turn brings the whole hand: the earlier decision is on action 0, the new one on action 1
  T.run(() => T.myTurn());
  const whole = T.ctrl.session.hand.events;
  assert.equal(review.startsAtDeal(whole), true);
  assert.equal(log.ownActionNumber(whole, me), 1);
  const d1 = T.passive();
  assert.equal(d1.heroAct, 1);
  const decs = T.ctrl.decisions.filter((d) => d.handNumber === hand);
  assert.equal(log.decisionForAction(decs, 0), d0);
  assert.equal(log.decisionForAction(decs, 1), d1);
});

// ------------------------------------------------------------------ DECI-3

test('DECI-3: the Review\'s EV line measures against the best play in the mix, never a 0% alternative', () => {
  const bb = 2;
  const A = (type, freq, evBB, to) => ({ type, freq, ...(evBB === null ? {} : { ev: evBB * bb, evBB }), ...(to ? { to } : {}) });
  // the reviewer's hand: the coach raises 100%; the all-in it never makes has the highest one-step estimate
  const acts = [A('raise', 1, 0.74, 6), A('fold', 0, 0), A('call', 0, 0.41), A('allin', 0, 1.24, 162)];
  assert.equal(review.bestPlayed(acts, bb), acts[0]);
  const fold = { chosen: { type: 'fold' }, advice: { source: 'CHART', actions: acts }, grade: { grade: 'mistake', evLossBB: 0.74 } };
  assert.deepEqual(review.evLine(fold, bb), { mine: 0, best: 0.74, diff: -0.74 }, '0 minus 0.74 is the 0.74 the grade names');
  // a decision graded Best is not shown a better "best"
  const acts2 = [A('fold', 1, 0), A('call', 0, -1.18), A('raise', 0, -1.55, 24), A('allin', 0, 0.37, 198)];
  const best = { chosen: { type: 'fold' }, advice: { source: 'CHART', actions: acts2 }, grade: { grade: 'best', evLossBB: 0 } };
  assert.deepEqual(review.evLine(best, bb), { mine: 0, best: 0, diff: 0 });
  // the hero plays the 0% all-in: priced above the bar, it gave up nothing (never a negative difference)
  const jam = { chosen: { type: 'raise', amount: 162 }, advice: { actions: acts }, grade: { grade: 'inaccuracy', evLossBB: 0 } };
  assert.deepEqual(review.evLine(jam, bb), { mine: 1.24, best: 0.74, diff: 0 });
  assert.deepEqual(review.evLine({ ...jam, grade: null }, bb), { mine: 1.24, best: 0.74, diff: 0 }, 'not graded: the same rule');
  assert.equal(review.evLine({ ...fold, grade: null }, bb).diff, -0.74, 'not graded: mine minus best');
  // several played actions: the highest EV among them; a tie goes to the more frequent one
  const mix = [A('check', 0.6, 0.5), A('bet', 0.3, 0.9, 4), A('bet', 0.1, 0.9, 8), A('allin', 0, 3, 200)];
  assert.equal(review.bestPlayed(mix, bb), mix[1]);
  // a played action without an EV: the bar is the most frequent action (advisor pickBestEV), not the best of the rest
  const noEv = [A('raise', 0.7, null, 6), A('call', 0.3, 0.5), A('fold', 0, 0)];
  assert.equal(review.bestPlayed(noEv, bb), noEv[0]);
  assert.equal(review.evLine({ chosen: { type: 'call' }, advice: { actions: noEv }, grade: null }, bb).best, null);
  // trimmed advice (source and actions) gives the same line; without actions there is none
  assert.deepEqual(review.evLine({ ...fold, advice: { source: 'CHART', actions: acts, trimmed: true } }, bb), review.evLine(fold, bb));
  assert.deepEqual(review.evLine({ ...fold, advice: { source: 'CHART', trimmed: true } }, bb), { mine: null, best: null, diff: null });
  assert.equal(review.bestPlayed([], bb), null);
});

test('DECI-3: in a real game the line\'s "best" is the action the grade measured against', () => {
  const { c, sch } = newGame({ seed: 5 });
  let seen = 0;
  let above = 0; // decisions where a 0% alternative is priced above the bar (the old line called that one "best")
  let added = 0;
  for (let guard = 0; guard < 2000 && c.session.handsPlayed < 30; guard++) {
    if (!toHeroTurn(c, sch)) break;
    const a = c.currentAdvice();
    const L = c.tableState().legal;
    // in turn: the coach's play, a fold or check, a call, a jam
    const n = c.decisions.length % 4;
    const d = c.act(n === 0 && a && a.recommended ? { type: a.recommended.type, amount: a.recommended.to } : n === 1 ? { type: L.canCheck ? 'check' : 'fold' } : n === 2 || !L.canRaise ? { type: L.canCheck ? 'check' : 'call' } : { type: 'raise', amount: L.maxRaiseTo });
    const adv = d.advice;
    if (!adv || !Array.isArray(adv.actions) || !adv.actions.length || !adv.bestEV || !Number.isFinite(adv.bestEV.ev)) continue;
    seen++;
    const bb = d.bigBlind;
    assert.equal(review.bestPlayed(adv.actions, bb), adv.bestEV, `hand #${d.handNumber} ${d.street}: the grading's own yardstick`);
    const line = review.evLine(d, bb);
    assert.equal(line.best, hud.evBBOf(adv.bestEV, bb));
    if (Math.max(...adv.actions.map((x) => hud.evBBOf(x, bb)).filter((x) => x !== null)) > line.best + 0.005) above++;
    // a fold, check or call the coach lists: your action, best and difference add up
    if (d.grade && line.mine !== null && ['check', 'call', 'fold'].includes(d.chosen.type) && !(d.chosen.type === 'fold' && L.canCheck)) {
      assert.ok(Math.abs(Math.max(0, line.best - line.mine) + line.diff) < 1e-6, `hand #${d.handNumber} ${d.street}: ${JSON.stringify(line)}`);
      added++;
    }
    // the line survives the trimming of older advice
    assert.deepEqual(review.evLine({ ...d, advice: { source: adv.source, actions: adv.actions, trimmed: true } }, bb), line);
  }
  assert.ok(seen >= 40 && added >= 15, `${seen} decisions with EVs, ${added} checked to add up`);
  assert.ok(above >= 5, `a 0% alternative is priced above the bar in ${above} of ${seen} decisions`);
});

// ------------------------------------------------------------------ DECI-4

test('DECI-4: under "After the hand" and "Off" the Session tab leaves out the decisions of the hand being played', () => {
  const { c, sch } = newGame({ seed: 5 });
  const EXAM = { coachTiming: 'afterHand' };
  const graded = (ds) => ds.filter((d) => d.grade && d.grade.grade).length;
  // one hand played to its end
  playOn(c, sch, () => c.session.handsPlayed >= 1 && c.phase === 'handOver');
  const done = c.decisions.length;
  assert.ok(done > 0 && graded(c.decisions) === done);
  for (const t of ['live', 'afterAct', 'afterHand', 'off']) assert.equal(hud.heldHand(c, { coachTiming: t }), null, `${t}: nothing is held between hands`);
  // the next hand: the hero acts and the hand goes on
  assert.ok(c.deal());
  assert.ok(toHeroTurn(c, sch));
  const d = passive(c);
  const hand = d.handNumber;
  assert.equal(c.session.isHandOver(), false);
  d.grade = { ...d.grade, grade: 'blunder', evLossBB: 999 }; // whatever its grade was: the costliest of the session
  assert.equal(hud.heldHand(c, EXAM), hand);
  assert.equal(hud.heldHand(c, { coachTiming: 'off' }), hand);
  assert.equal(hud.heldHand(c, { coachTiming: 'live' }), null);
  assert.equal(hud.heldHand(c, { coachTiming: 'afterAct' }), null);
  assert.equal(hud.heldHand(c, {}), null);
  // what the Session tab counts and lists: the tiles and grade legend (practiceStats), the costliest decisions, the
  // leak finder (leakTable)
  const shown = hud.shownDecisions(c, EXAM);
  assert.equal(shown.length, done);
  assert.ok(shown.every((x) => x.handNumber !== hand));
  assert.equal(hud.shownDecisions(c, { coachTiming: 'off' }).length, done);
  assert.equal(hud.shownDecisions(c, { coachTiming: 'live' }), c.decisions, 'Live: the list itself');
  assert.deepEqual(overlay.practiceStats(shown, 1), overlay.practiceStats(c.decisions.slice(0, done), 1), 'the numbers of the finished hands only');
  assert.equal(overlay.leakTable(shown, 'spot').reduce((n, r) => n + r.n, 0), done);
  // the hand ends in the engine, but the table has not shown it yet: still held, like the grade toast
  playOn(c, sch, () => c.session.isHandOver(), (x) => x.act(x.tableState().legal.canCheck ? { type: 'check' } : { type: 'fold' }));
  assert.equal(c.settled, false);
  assert.equal(hud.heldHand(c, EXAM), hand, 'held until the table has shown the end of the hand');
  sch.runUntil(() => c.phase === 'handOver');
  assert.equal(hud.heldHand(c, EXAM), null);
  assert.equal(hud.shownDecisions(c, EXAM), c.decisions);
  assert.ok(overlay.practiceStats(hud.shownDecisions(c, EXAM), 2).counts.blunder >= 1, 'after the hand its decision counts');
  // a take-back puts the hand back in play: held again
  assert.ok(c.undo());
  assert.equal(hud.heldHand(c, EXAM), hand);
});

test('DECI-4: when a game is over nothing is held back (the results sheet opens only then, so it counts every decision)', () => {
  const EXAM = { coachTiming: 'afterHand' };
  // single player: a cash game without rebuys, the hero all-in at every turn until the game ends
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'instant', autoDeal: false } });
  c.newGame({ mode: 'cash', seats: [{ name: 'You', human: true }, { name: 'station', botId: 'station' }], smallBlind: 1, bigBlind: 2, startingStack: 40, autoRebuy: false, stopWhenHeroBusts: true, seed: 8 });
  for (let n = 0; c.phase !== 'gameOver'; n++) {
    assert.ok(n < 2000, 'the game ends');
    sch.runUntil(() => c.phase === 'hero' || c.phase === 'handOver' || c.phase === 'gameOver');
    if (c.phase === 'hero') {
      c.act({ type: 'allin' });
      // at every turn of a hand still being played, its decisions are held
      if (!c.session.isHandOver()) assert.equal(hud.heldHand(c, EXAM), c.session.hand.number);
    } else if (c.phase === 'handOver') assert.ok(c.deal());
  }
  assert.ok(c.decisions.length > 0);
  assert.equal(hud.heldHand(c, EXAM), null, 'the last hand is over and shown: nothing held at game over');
  assert.equal(hud.shownDecisions(c, EXAM), c.decisions);

  // a shared table the host ends in the middle of a hand: that hand is cancelled and never ends, and its decision
  // counts from then on (the overlay switches to the Session tab at game over)
  const T = hostTable({ options: { timer: 0 } });
  T.start();
  const d = T.passive();
  assert.equal(T.ctrl.session.isHandOver(), false);
  assert.ok(d.grade && d.grade.grade, 'the host\'s decision is graded');
  assert.equal(hud.heldHand(T.ctrl, EXAM), d.handNumber);
  assert.equal(hud.shownDecisions(T.ctrl, EXAM).length, 0);
  T.ctrl.end();
  T.run(() => T.ctrl.phase === 'gameOver');
  assert.equal(T.ctrl.session.isHandOver(), false, 'the hand in play is cancelled, it never finishes');
  assert.equal(hud.heldHand(T.ctrl, EXAM), null);
  assert.deepEqual(hud.shownDecisions(T.ctrl, EXAM), [d]);
});

// ------------------------------------------------------------------ DECI-5 (the rule the README now states)

test('DECI-5: only the hand just played can be retried, until the next hand is dealt, and only with take-backs on', () => {
  // the README's Review row states this rule (it promised a retry from any decision of every kept hand)
  const row = readFileSync(new URL('../README.md', import.meta.url), 'utf8')
    .split('\n')
    .find((l) => l.startsWith('| **Review** |'));
  assert.ok(row, 'the README has a Review row');
  assert.doesNotMatch(row, /retry from any decision/i);
  assert.match(row, /The hand just played can be retried from any of its decisions until the next deal, if take-backs are on/);
  assert.match(row, /off in Exam, a standard Sit & Go and at a shared table/);
  assert.match(row, /Replay on the table \(not at a shared table\)/);
  const play = (settings) => {
    const { c, sch } = newGame({ seed: 12, settings });
    for (let n = 0; c.session.handsPlayed < 2 || c.phase !== 'handOver'; n++) {
      assert.ok(n < 500, 'two hands are played');
      sch.runUntil(() => c.phase === 'hero' || c.phase === 'handOver');
      if (c.phase === 'hero') passive(c);
      else if (c.session.handsPlayed < 2) c.deal();
    }
    return c;
  };
  const c = play({});
  const of = (n) => c.decisions.filter((d) => d.handNumber === n);
  assert.ok(of(1).length > 0 && of(2).length > 0);
  assert.ok(of(1).every((d) => !c.canRetry(d.index)), 'an earlier hand cannot be retried');
  assert.ok(of(2).every((d) => c.canRetry(d.index)), 'the hand just played: from any of its decisions');
  assert.ok(c.deal());
  assert.ok(c.decisions.every((d) => !c.canRetry(d.index)), 'not after the next hand is dealt');
  const noUndo = play({ allowUndo: false });
  assert.ok(noUndo.decisions.every((d) => !noUndo.canRetry(d.index)), 'take-backs off (Exam, a standard Sit & Go): no retry');
  const T = hostTable({ options: { timer: 0 } });
  T.start();
  const d = T.passive();
  assert.equal(T.ctrl.canRetry(d.index), false, 'a shared table has no retry');
});

// ------------------------------------------------------------------ DECI-6

test('DECI-6: Key hands call a loss graded against the heads-up Nash solution exact, any other an estimate', () => {
  const nash = { index: 0, handNumber: 7, street: 'preflop', chosen: { type: 'fold' }, advice: { source: 'NASH_HU', trimmed: true }, grade: { grade: 'blunder', evLossBB: 4.19 } };
  const chart = { index: 1, handNumber: 8, street: 'preflop', chosen: { type: 'call' }, advice: { source: 'CHART', trimmed: true }, grade: { grade: 'mistake', evLossBB: 1.5 } };
  const inMix = { index: 2, handNumber: 7, street: 'flop', chosen: { type: 'check' }, advice: { source: 'HEURISTIC' }, grade: { grade: 'in-mix', evLossBB: 0.3 } };
  assert.deepEqual(
    keyHands({ decisions: [nash, chart], session: null }).map((k) => k.text),
    ['Hand #7 · preflop: blunder (fold), −4.2 bb exact', 'Hand #8 · preflop: mistake (call), −1.5 bb est.'],
  );
  // the Review's total for one hand: exact only when every loss in it is
  assert.equal(review.lossWord([nash]), 'exact');
  assert.equal(review.lossWord([nash, inMix]), 'exact', 'a play inside the mix loses nothing');
  assert.equal(review.lossWord([nash, chart]), 'est.');
  assert.equal(review.lossWord([chart]), 'est.');
  assert.equal(review.lossWord([]), 'est.');

  // a real heads-up game at 8 bb: the coach answers from the jam-or-fold Nash solution; the hero folds or checks
  const game = buildGame({ mode: 'hu', huFormat: 'cash', huDepth: 8, assist: 'clean', seed: 'deci6' });
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'instant', autoDeal: false } });
  c.newGame(game.session);
  for (let guard = 0; guard < 2000 && c.session.handsPlayed < 25 && !c.session.over; guard++) {
    if (!toHeroTurn(c, sch)) break;
    c.act(c.tableState().legal.canCheck ? { type: 'check' } : { type: 'fold' });
  }
  const top = c.decisions.filter((d) => d.grade && BAD.includes(d.grade.grade) && Number.isFinite(d.grade.evLossBB)).sort((a, b) => b.grade.evLossBB - a.grade.evLossBB).slice(0, 3);
  assert.ok(top.length === 3 && top.some((d) => d.advice.source === 'NASH_HU'), 'losses against the Nash solution lead the list');
  const lines = keyHands(c).map((k) => k.text);
  top.forEach((d, n) => {
    assert.ok(lines[n].startsWith(`Hand #${d.handNumber} · `), lines[n]);
    assert.ok(lines[n].endsWith(hud.lossIsExact(d) ? ' bb exact' : ' bb est.'), `${lines[n]} (source ${d.advice.source})`);
  });
});
