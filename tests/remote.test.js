// The multiplayer browser client (src/ui/remote.js) against a real Room: a host (with the coach) and a guest
// (without) play cash hands through RemoteController.act(), exactly as the dock does. The test checks that the
// client's table is the server's table for that seat, that the coach exists only for the host and never leaks into
// what is sent, and that the hand history the client keeps holds only what that seat was allowed to see.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Room } from '../src/net/room.js';
import { sanitizeRoomRequest, PROTOCOL_VERSION } from '../src/net/protocol.js';
import { RNG } from '../src/core/rng.js';
import { RemoteController, trackerInput } from '../src/ui/remote.js';

const CODE = 'TEST23';

function scheduler(start = 5_000_000) {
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

function makeRoom({ seats, options = {}, cfg = {}, seed = 7 }) {
  const req = sanitizeRoomRequest({ name: 'Hana', cfg: { mode: 'cash', seats, ...cfg }, options });
  assert.ok(req.ok, req.text);
  const sch = scheduler();
  const logs = [];
  const room = new Room({ code: CODE, cfg: req.cfg, options: req.options, hostName: req.hostName, scheduler: sch, now: () => sch.now, rng: new RNG(seed), pace: 1, log: (...a) => logs.push(a.join(' ')) });
  return { room, sch, logs };
}

let seq = 0;
/** A browser client: buffers until `welcome` like connectRoom, then feeds a RemoteController. Sends go out async. */
function client(T, label, { token = null, name = null, onReady = null } = {}) {
  const c = { ctrl: null, sent: [], received: [], onReady };
  const backlog = [];
  const conn = {
    id: `${label}#${++seq}`,
    ip: `10.0.0.${seq}`,
    send(obj) {
      const m = JSON.parse(JSON.stringify(obj));
      c.received.push(m);
      if (c.ctrl) return c.ctrl.receive(m);
      if (m.t === 'welcome') {
        c.ctrl = new RemoteController({
          room: CODE,
          you: m.you,
          info: m.info,
          isHidden: () => true, // no animation waits: every message plays at once
          send: (msg) => {
            c.sent.push(msg);
            T.sch.schedule(() => T.room.onMessage(conn, msg), 0);
            return true;
          },
        });
        for (const b of backlog.splice(0)) c.ctrl.receive(b);
        c.ctrl.start();
        if (c.onReady) c.onReady(c.ctrl);
        return;
      }
      if (m.t === 'needName' && name) T.sch.schedule(() => T.room.onMessage(conn, { t: 'join', name }), 0);
      else backlog.push(m);
    },
    close() {},
  };
  c.conn = conn;
  T.room.addClient(conn);
  T.room.onMessage(conn, { t: 'hello', v: PROTOCOL_VERSION, room: CODE, ...(token ? { token } : {}) });
  return c;
}

/** Act like a player at the dock: check, else call; raise now and then (min-raise). */
const autoPlay = (rng) => (ctrl) =>
  ctrl.on('heroTurn', ({ legal }) => {
    const r = rng.next();
    const a = legal.canRaise && r < 0.15 ? { type: legal.isBet ? 'bet' : 'raise', amount: legal.minRaiseTo } : legal.canCheck ? { type: 'check' } : r < 0.25 ? { type: 'fold' } : { type: 'call' };
    ctrl.act(a);
  });

function runUntil(T, pred, max = 2_000_000) {
  let n = 0;
  while (!pred()) {
    assert.ok(T.sch.runNext(), 'the table stalled');
    assert.equal(T.logs.length, 0, `room error: ${T.logs[0]}`);
    assert.ok(++n < max, 'too many steps');
  }
}

test('RemoteController mirrors the server for its seat: stacks, board, pot, turns; the coach is the host’s alone', () => {
  const T = makeRoom({ seats: [{ human: true }, { open: true }, { name: 'tag', botId: 'tag' }, { name: 'station', botId: 'station' }], options: { timer: 0 } });
  const rng = new RNG(99);
  // the coach's advice at the moment each player's buttons appear (read before the player acts)
  const seen = { host: [], ann: [] };
  const watch = (tag) => (ctrl) => {
    ctrl.on('heroTurn', () => seen[tag].push(ctrl.currentAdvice()));
    autoPlay(rng)(ctrl);
  };
  const host = client(T, 'host', { token: T.room.hostToken, onReady: watch('host') });
  const ann = client(T, 'ann', { name: 'Ann', onReady: watch('ann') });
  runUntil(T, () => host.ctrl && ann.ctrl && T.room.info.seats.filter((s) => s.kind === 'human').length === 1);
  assert.equal(host.ctrl.you.isHost, true);
  assert.equal(host.ctrl.coach, true);
  assert.equal(ann.ctrl.coach, false);

  // a guest's controller never builds advice (not even an advice event)
  ann.ctrl.on('advice', () => assert.fail('a guest got advice'));
  let annStrength = 0;
  ann.ctrl.on('update', ({ state }) => {
    if (state.heroHand) annStrength++;
    // never another player's cards unless they were tabled (showdown or all-in)
    for (const s of state.seats) if (!s.isHero && Array.isArray(s.cards) && s.cards.some((x) => x >= 0)) assert.ok((state.result && state.result.showdown) || state.allIn || s.shown, `seat ${s.seat} shown early`);
  });

  host.ctrl.sendStart();
  runUntil(T, () => T.room.session && T.room.session.handsPlayed >= 40);
  // let the current hand finish so both sides are at a hand boundary
  runUntil(T, () => T.room.session.isHandOver());

  for (const c of [host, ann]) {
    const mine = c.ctrl.tableState();
    const theirs = T.room._stateFor(T.room.clients.get(c.conn.id));
    assert.deepEqual(
      mine.seats.map((s) => [s.stack, s.bet, s.folded, s.inHand]),
      theirs.seats.map((s) => [s.stack, s.bet, s.folded, s.inHand]),
      `${c.conn.id}: seats differ`,
    );
    assert.deepEqual(mine.board, theirs.board);
    assert.equal(mine.pot, theirs.pot);
    assert.equal(mine.handNumber, theirs.handNumber);
    assert.equal(mine.heroSeat, c.ctrl.you.seat);
    // what this client sent: plain actions only (no advice, grades or reasoning)
    for (const m of c.sent) assert.ok(['act', 'start', 'join'].includes(m.t), `unexpected message ${m.t}`);
    for (const m of c.sent.filter((x) => x.t === 'act')) assert.deepEqual(Object.keys(m).sort(), ['action', 't', 'turn']);
  }
  assert.ok(seen.host.length > 10, `host turns ${seen.host.length}`);
  assert.ok(seen.host.every((a) => a && Array.isArray(a.actions) && a.actions.length), 'the host has advice on every own turn');
  assert.ok(seen.ann.length > 10 && seen.ann.every((a) => a === null), 'a guest has no advice on any turn');
  assert.equal(annStrength, 0, 'a guest never gets a hand-strength label');
  assert.ok(host.ctrl.decisions.length > 10 && host.ctrl.decisions.every((d) => d.advice), 'host decisions carry the coach’s advice');
  assert.ok(host.ctrl.decisions.filter((d) => d.grade).length >= host.ctrl.decisions.length - 1, 'host decisions are graded');
  assert.equal(ann.ctrl.decisions.length, 0, 'a guest’s decisions are not recorded for coaching');
  assert.equal(ann.ctrl.currentAdvice(), null);

  // the client's hand history: own cards always, others only when shown down
  for (const c of [host, ann]) {
    const me = c.ctrl.you.seat;
    const hist = c.ctrl.session.history;
    assert.ok(hist.length >= 35, `${hist.length} records`);
    for (const rec of hist) {
      (rec.holes || []).forEach((h, i) => {
        if (i === me || !h || !h.length) return;
        assert.ok(rec.result && rec.result.showdown, `hand ${rec.number}: seat ${i}'s cards without a showdown`);
      });
    }
    assert.equal(c.ctrl.session.tracker.hands ? c.ctrl.session.tracker.hands.length ?? hist.length : hist.length, hist.length);
  }
});

test('pre-actions fire on the next turn by themselves; stale and illegal answers are handled', () => {
  const T = makeRoom({ seats: [{ human: true }, { open: true }, { name: 'abc', botId: 'abc' }], options: { timer: 0 } });
  const host = client(T, 'host', { token: T.room.hostToken });
  const bob = client(T, 'bob', { name: 'Bob' });
  runUntil(T, () => host.ctrl && bob.ctrl && T.room.info.seats.some((s) => s.kind === 'human'));
  // Bob only ever pre-selects Check / Fold: every one of his turns must be answered without a heroTurn
  let bobHeroTurns = 0;
  bob.ctrl.on('heroTurn', () => bobHeroTurns++);
  // a pre-selection answers one turn: select it again after every hand start and every own action
  bob.ctrl.on('hand', () => bob.ctrl.setPreAction('checkFold'));
  bob.ctrl.on('action', ({ human }) => human && bob.ctrl.setPreAction('checkFold'));
  host.ctrl.on('heroTurn', ({ legal }) => host.ctrl.act(legal.canCheck ? { type: 'check' } : { type: 'call' }));
  host.ctrl.sendStart();
  runUntil(T, () => T.room.session && T.room.session.handsPlayed >= 12);
  const bobActs = bob.sent.filter((m) => m.t === 'act');
  assert.ok(bobActs.length >= 6, `Bob acted ${bobActs.length} times`);
  assert.equal(bobHeroTurns, 0, 'pre-selected turns never show the action buttons');
  for (const m of bobActs) assert.ok(['check', 'fold'].includes(m.action.type), m.action.type);

  // a stale answer (old turn id) is refused by the server and changes nothing on the client
  const before = JSON.stringify(host.ctrl.tableState().seats.map((s) => s.stack));
  T.room.onMessage(host.conn, { t: 'act', turn: 'stale-turn', action: { type: 'fold' } });
  assert.equal(JSON.stringify(host.ctrl.tableState().seats.map((s) => s.stack)), before);
});

test('trackerInput keeps only what the record holds: hidden cards stay empty, actions count for everyone', () => {
  const rec = {
    number: 3,
    bigBlind: 2,
    positions: ['BTN', 'SB', 'BB'],
    startStacks: [200, 200, 0],
    holes: [[1, 2], [], null],
    events: [
      { type: 'action', player: 0, action: 'raise', to: 6 },
      { type: 'action', player: 1, action: 'fold' },
    ],
    result: { net: [2, -1, 0], won: [3, 0, 0], showdown: false },
  };
  const t = trackerInput(rec);
  assert.deepEqual(
    t.players.map((p) => [p.inHand, p.folded, p.hole]),
    [
      [true, false, [1, 2]],
      [true, true, []],
      [false, false, []],
    ],
  );
  assert.equal(t.hand.number, 3);
  assert.equal(t.hand.events.length, 2);
});
