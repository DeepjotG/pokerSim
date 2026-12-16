// Shared tables: an action that reaches the server after its turn has passed. The server plays a turn itself when the
// clock runs out; an action the player sent for it then answers a turn that is gone.
//   - The server's echo of the turn it played was graded as the player's own decision (with the advice the player
//     saw, against an action the player never chose), and the action actually sent stayed in the decision log.
//   - The late 'stale_turn' error cleared whatever turn was pending when it came, the player's next one included.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RemoteController } from '../src/ui/remote.js';
import { Room } from '../src/net/room.js';
import { sanitizeRoomRequest, PROTOCOL_VERSION } from '../src/net/protocol.js';
import { RNG } from '../src/core/rng.js';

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

/**
 * A real cash Room with a 15 s clock, the host in one "browser" with the coach, and one calling bot. The host's
 * actions can be held back (`holding`) and let through later (`release`), as a slow connection would. `msgs` is every
 * message the host's page received.
 */
function table() {
  const req = sanitizeRoomRequest({ name: 'Sam', cfg: { mode: 'cash', seats: [{ human: true }, { open: true }, { name: 'c1', botId: 'callbot' }] }, options: { timer: 15 } });
  assert.ok(req.ok, req.text);
  const sch = scheduler();
  const logs = [];
  const room = new Room({ code: CODE, cfg: req.cfg, options: req.options, hostName: req.hostName, scheduler: sch, now: () => sch.now, rng: new RNG(5), pace: 1, log: (...a) => logs.push(a.join(' ')) });
  const T = { room, sch, ctrl: null, graded: [], held: [], holding: false, msgs: [] };
  const toServer = (msg) => sch.schedule(() => room.onMessage(conn, msg), 0);
  const conn = {
    id: 'host#1',
    ip: '10.0.0.1',
    send(obj) {
      const m = JSON.parse(JSON.stringify(obj));
      T.msgs.push(m);
      if (T.ctrl) return T.ctrl.receive(m);
      if (m.t !== 'welcome') return;
      T.ctrl = new RemoteController({
        room: CODE,
        you: m.you,
        info: m.info,
        isHidden: () => true,
        send: (msg) => {
          if (T.holding && msg.t === 'act') T.held.push(msg);
          else toServer(msg);
          return true;
        },
      });
      T.ctrl.on('graded', ({ decision }) => T.graded.push(decision));
      T.ctrl.start();
    },
    close() {},
  };
  room.addClient(conn);
  room.onMessage(conn, { t: 'hello', v: PROTOCOL_VERSION, room: CODE, token: room.hostToken });
  T.run = (pred, max = 200_000) => {
    for (let n = 0; !pred(); n++) {
      assert.ok(sch.runNext(), 'the table stalled');
      assert.equal(logs.length, 0, `room error: ${logs[0]}`);
      assert.ok(n < max, 'too many steps');
    }
  };
  T.myTurn = () => !!(T.ctrl && T.ctrl.phase === 'hero' && T.ctrl.tableState() && T.ctrl.tableState().legal);
  T.release = () => {
    T.holding = false;
    for (const msg of T.held.splice(0)) toServer(msg);
  };
  T.ownEchoes = () => T.msgs.filter((m) => m.t === 'action' && m.rec.seat === T.ctrl.you.seat);
  T.errors = () => T.msgs.filter((m) => m.t === 'error');
  T.run(() => !!T.ctrl);
  T.ctrl.sendStart();
  T.run(() => T.myTurn());
  return T;
}

const passive = (st) => (st.legal.canCheck ? { type: 'check' } : { type: 'call' });

test('the server plays a turn the player answered too late: nothing is graded for it, and the action sent is dropped', () => {
  const T = table();
  const before = T.ctrl.decisions.length;
  // the host answers, but the answer is held back until after the clock has run out
  T.holding = true;
  assert.ok(T.ctrl.act({ type: 'fold' }), 'the action was sent');
  assert.equal(T.ctrl.decisions.length, before + 1);
  T.run(() => T.ownEchoes().length === 1); // the server's clock runs out and it plays the turn itself
  assert.notEqual(T.ownEchoes()[0].rec.action.type, 'fold', 'the server checked by itself (the host\'s fold was not played)');
  T.release();
  T.run(() => T.errors().length === 1);
  assert.equal(T.errors()[0].code, 'stale_turn');
  assert.equal(T.graded.length, 0, `the turn the server played was graded as the host's own: ${JSON.stringify(T.graded.map((d) => d.chosen))}`);
  assert.equal(T.ctrl.decisions.length, before, 'the action that was never played is not in the decision log');
  // and the game goes on: the next turn is played and graded normally
  T.run(() => T.myTurn());
  const st = T.ctrl.tableState();
  assert.ok(T.ctrl.act(passive(st)));
  T.run(() => T.graded.length === 1);
  assert.equal(T.graded[0].chosen.type, passive(st).type);
});

test('a late "too late" answer about an earlier turn leaves the player\'s current turn alone', () => {
  const T = table();
  // turn A: the answer is held back; the clock runs out and the server plays A itself
  T.holding = true;
  assert.ok(T.ctrl.act({ type: 'fold' }));
  const turnA = T.held[0].turn;
  // the hand goes on to the host's next turn B
  T.run(() => T.myTurn() && T.ctrl._pending.id !== turnA);
  const st = T.ctrl.tableState();
  const heldA = T.held.splice(0);
  T.holding = true; // B's answer is held too, so that A's late error comes first
  assert.ok(T.ctrl.act(passive(st)), 'B was answered');
  const heldB = T.held.splice(0);
  T.holding = false;
  // A's answer reaches the server now: its 'stale_turn' comes back while B's answer is on its way
  T.held.push(...heldA);
  T.release();
  T.run(() => T.errors().length === 1);
  assert.equal(T.errors()[0].turn, turnA);
  assert.ok(T.ctrl._pending && T.ctrl._pending.sent, 'B is still waiting for its echo');
  // B's answer arrives: it is played and graded as the host's own decision
  T.held.push(...heldB);
  T.release();
  T.run(() => T.graded.length === 1);
  assert.equal(T.graded[0].chosen.type, passive(st).type, 'B is graded as the host played it');
  assert.equal(T.graded[0].street, st.street);
  assert.equal(T.errors().length, 1, 'B was not stale');
});

test('the stale_turn error names the turn it answers, and an auto-played turn says so in its echo', () => {
  const T = table();
  T.holding = true;
  assert.ok(T.ctrl.act({ type: 'fold' }));
  const turn = T.held[0].turn;
  T.run(() => T.ownEchoes().length === 1);
  assert.equal(T.ownEchoes()[0].auto, true, 'the room says it played the turn itself');
  T.release();
  T.run(() => T.errors().length === 1);
  assert.equal(T.errors()[0].code, 'stale_turn');
  assert.equal(T.errors()[0].turn, turn);
  // an action the host plays in time is no auto action
  T.run(() => T.myTurn());
  assert.ok(T.ctrl.act(passive(T.ctrl.tableState())));
  T.run(() => T.ownEchoes().length === 2);
  assert.equal(T.ownEchoes()[1].auto, undefined);
});
