// Regression tests for the second review of hosted tables (MULT-1 .. MULT-6): what a player reads and can press
// while away, sitting out or newly seated, while the table waits or is paused, and when the game ends.
//
// A real Room on a manual clock and real RemoteController clients (as tests/remote.test.js). The dock row and its
// texts are the pure functions the dock itself uses (src/ui/controls.js), applied to shownState(tableState()) as the
// dock does; the seat tag and the menu item read the room info (controller.info), which is asserted directly.
// What only a page shows is checked in scripts/ui-mp-check.js: the line between two hands repainted when the room
// starts to wait, "I'm back" announced only when it was sent, and a seat tag that an animation must not bring back.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Room } from '../src/net/room.js';
import { sanitizeRoomRequest, PROTOCOL_VERSION } from '../src/net/protocol.js';
import { RNG } from '../src/core/rng.js';
import { RemoteController } from '../src/ui/remote.js';
import { shownState } from '../src/ui/shown.js';
import * as controls from '../src/ui/controls.js';

const { dockMode, heroOut, foldedNote, awayNote } = controls;
const CODE = 'TEST23';
const HOST = { human: true };
const OPEN = { open: true };
const bot = (botId, name = botId) => ({ name, botId });
const OUT_OF_CHIPS = 'You are out of chips.';
const WAITS_FOR_BB = 'You are dealt in when the big blind reaches you.';
const SITTING_OUT = 'You are sitting out: no cards until you are back.';
const AWAY_THIS_HAND = 'You are away: your hand is checked or folded for you.';
const AWAY = 'You are away: your hands are checked or folded for you.';

// ------------------------------------------------------------------ a real room on a manual clock

function scheduler(start = 5_000_000) {
  const q = [];
  let id = 0;
  let now = start;
  const pop = (limit = Infinity) => {
    let k = -1;
    for (let i = 0; i < q.length; i++) if (k < 0 || q[i].at < q[k].at || (q[i].at === q[k].at && q[i].id < q[k].id)) k = i;
    if (k < 0 || q[k].at > limit) return null;
    return q.splice(k, 1)[0];
  };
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
      const t = pop();
      if (!t) return false;
      now = t.at;
      t.fn();
      return true;
    },
    /** Run everything due within `ms`, then move the clock to now + ms. */
    advance(ms) {
      const end = now + ms;
      for (let t = pop(end); t; t = pop(end)) {
        now = t.at;
        t.fn();
      }
      now = end;
    },
    get now() {
      return now;
    },
  };
}

function makeRoom({ seats, mode = 'cash', options = {}, cfg = {}, seed = 7 }) {
  const req = sanitizeRoomRequest({ name: 'Hana', cfg: { mode, seats, ...cfg }, options });
  assert.ok(req.ok, req.text);
  const sch = scheduler();
  const logs = [];
  const room = new Room({ code: CODE, cfg: req.cfg, options: req.options, hostName: req.hostName, scheduler: sch, now: () => sch.now, rng: new RNG(seed), pace: 1, log: (...a) => logs.push(a.map((x) => (x && x.stack) || String(x)).join(' ')) });
  return { room, sch, logs };
}

let seq = 0;
/**
 * A browser client: buffers until `welcome` like connectRoom, then feeds a RemoteController (tab hidden: every
 * message plays at once). `drop(m)` -> true loses a server message on the way (a server that never sent it).
 */
function client(T, label, { token = null, name = null, onReady = null, drop = null } = {}) {
  const c = { ctrl: null, sent: [], received: [], toasts: [], lastHandEnd: 0, onMessage: null, conn: null };
  const backlog = [];
  const deliver = (obj) => {
    const m = JSON.parse(JSON.stringify(obj));
    if (drop && drop(m)) return;
    c.received.push(m);
    if (m.t === 'handEnd' && m.record) c.lastHandEnd = m.record.number;
    if (c.onMessage) c.onMessage(m);
    if (c.ctrl) return c.ctrl.receive(m);
    if (m.t === 'welcome') {
      c.ctrl = new RemoteController({
        room: CODE,
        you: m.you,
        info: m.info,
        isHidden: () => true,
        send: (msg) => {
          if (!c.conn) return false; // the connection is down
          const to = c.conn;
          c.sent.push(msg);
          T.sch.schedule(() => T.room.onMessage(to, msg), 0);
          return true;
        },
      });
      c.ctrl.on('toast', (d) => c.toasts.push(d.text));
      for (const b of backlog.splice(0)) c.ctrl.receive(b);
      c.ctrl.start();
      if (onReady) onReady(c.ctrl);
      return;
    }
    if (m.t === 'needName' && name) T.sch.schedule(() => T.room.onMessage(c.conn, { t: 'join', name }), 0);
    else backlog.push(m);
  };
  const connect = (hello) => {
    c.conn = { id: `${label}#${++seq}`, ip: `10.0.0.${seq}`, send: deliver, close() {} };
    T.room.addClient(c.conn);
    T.room.onMessage(c.conn, { t: 'hello', v: PROTOCOL_VERSION, room: CODE, ...(hello ? { token: hello } : {}) });
  };
  c.gone = () => T.room.removeClient(c.conn); // the tab closed
  /** The same page loses its connection (offline() ... online()): it says hello again with its seat token. */
  c.offline = () => {
    T.room.removeClient(c.conn);
    c.conn = null;
  };
  c.online = () => connect(c.ctrl.you.token);
  connect(token);
  return c;
}

function runUntil(T, pred, max = 2_000_000) {
  let n = 0;
  while (!pred()) {
    assert.ok(T.sch.runNext(), 'the table stalled');
    assert.equal(T.logs.length, 0, `room error: ${T.logs[0]}`);
    assert.ok(++n < max, 'too many steps');
  }
}

/** Play like a person at the dock, at once: check when free, else `facingBet`. */
const play = (facingBet) => (ctrl) => ctrl.on('heroTurn', ({ legal }) => ctrl.act(legal.canCheck ? { type: 'check' } : { type: facingBet }));
const checkCall = play('call');
const checkFold = play('fold');

/** What the action bar shows this client: the row and its line. */
function dock(c) {
  const st = shownState(c.ctrl.tableState());
  const mode = dockMode(st, { shared: true });
  return { mode, note: mode === 'folded' ? foldedNote(st, { shared: true }) : mode === 'away' ? awayNote(st) : '' };
}
/** The client's own seat as the room last described it (the seat tag and the menu item read this). */
const mine = (c) => c.ctrl.info.seats[c.ctrl.you.seat];
const hand = (T) => T.room.session.hand;
const running = (T) => !!hand(T) && !T.room.session.isHandOver();
/** The hand is finished on the server but its end has not been sent yet (the showdown is being shown). */
const beingShown = (T, c) => !!hand(T) && T.room.session.isHandOver() && c.lastHandEnd < hand(T).number;

// ------------------------------------------------------------------ MULT-1

/**
 * Sit & Go, 10 bb deep: the host checks or folds, Ann never acts (her clock runs out twice: away) and is blinded
 * out while the others play on for at least two more hands. Which deal goes that way depends on the cards and on
 * how the bots play: null when this one does not.
 */
function knockedOutWhileAway(seed) {
  const T = makeRoom({ mode: 'tournament', seats: [HOST, OPEN, bot('tag'), bot('nit'), bot('abc')], cfg: { startingStack: 200, schedule: [[10, 20, 0]], handsPerLevel: 100 }, options: { timer: 15 }, seed });
  const host = client(T, 'host', { token: T.room.hostToken, onReady: checkFold });
  const ann = client(T, 'ann', { name: 'Ann' });
  runUntil(T, () => host.ctrl && ann.ctrl && ann.ctrl.you.seat >= 0);
  const seat = ann.ctrl.you.seat;
  // every word the room says about her standing, with the last hand end her client had been sent by then
  const said = [];
  ann.onMessage = (m) => {
    if (m.t === 'room' && m.info.started) said.push({ away: m.info.seats[seat].away, after: ann.lastHandEnd });
  };
  host.ctrl.sendStart();
  const placed = () => T.room.session.places.find((p) => p.seat === seat) || null;
  runUntil(T, () => T.room.started && (mine(ann).away || T.room.over || placed()));
  if (T.room.over || placed()) return null;
  const whileAway = { dock: dock(ann).mode, hostAway: mine(host).away, tag: host.ctrl.info.seats[seat].away };
  runUntil(T, () => T.room.over || placed(), 400_000);
  if (T.room.over) return null;
  const place = placed();
  runUntil(T, () => T.room.over || (T.room.session.handsPlayed >= place.hand + 2 && running(T)), 400_000);
  return T.room.over ? null : { T, host, ann, seat, place, said, whileAway };
}

test('MULT-1: a Sit & Go player knocked out while away is out, not away: room info, seat tag, dock and menu', () => {
  let found = null;
  for (let seed = 11; seed < 51 && !found; seed++) found = knockedOutWhileAway(seed);
  assert.ok(found, 'no deal in 40 where the away player is knocked out before the last two');
  const { T, host, ann, seat, place, said, whileAway } = found;
  assert.deepEqual(whileAway, { dock: 'away', hostAway: false, tag: true }, 'away and still in: "I’m back" in her bar, the Away tag for everyone');

  const st = ann.ctrl.tableState();
  assert.deepEqual({ stack: st.seats[seat].stack, busted: st.seats[seat].busted, inHand: st.seats[seat].inHand }, { stack: 0, busted: true, inHand: false });
  assert.equal(st.over, false);
  assert.equal(mine(ann).away, false, 'her own client: no "I’m back" in the menu');
  assert.equal(host.ctrl.info.seats[seat].away, false, 'nobody paints "Away" on a seat that is out');
  assert.equal(T.room.info.seats[seat].away, false);
  assert.equal(T.room.seats[seat].away, false, 'the room itself no longer has her as away');
  assert.equal(st.seats[seat].away, false);
  assert.equal(heroOut(shownState(st)), false);
  assert.deepEqual(dock(ann), { mode: 'folded', note: OUT_OF_CHIPS });
  // the tag went when the table was told she was out, not before (no spoiler while her last hand was shown)
  const away = said.findIndex((x) => x.away);
  assert.ok(away >= 0);
  const back = said.findIndex((x, i) => i > away && !x.away);
  assert.ok(back > away, 'the room said she was no longer away');
  assert.equal(said[back].after, place.hand, 'said with the end of the hand that knocked her out');
  assert.ok(said.slice(back).every((x) => !x.away), 'and never called her away again');

  // nothing a knocked-out player can send makes her away again, and coming back is not announced
  const toasts = host.toasts.length;
  ann.ctrl.sitOut(true);
  T.sch.advance(50);
  assert.equal(host.ctrl.info.seats[seat].away, false, 'a raw "away" from a seat that is out');
  ann.ctrl.leave();
  T.sch.advance(50);
  assert.equal(host.ctrl.info.seats[seat].away, false, 'she leaves the table: still just out');
  ann.gone();
  const again = client(T, 'ann-again', { token: ann.ctrl.you.token });
  T.sch.advance(50);
  assert.equal(again.ctrl.you.seat, seat, 'her link still opens her seat (she watches the end)');
  assert.equal(mine(again).away, false);
  assert.ok(!host.toasts.slice(toasts).includes('Ann is back'), `toasts: ${host.toasts.slice(toasts).join(' | ')}`);
  assert.notEqual(dock(again).mode, 'away');
});

// ------------------------------------------------------------------ MULT-2

test('MULT-2: cash, two friends: a player who sat out and did not fold the last hand gets "I’m back" while the table waits', () => {
  const T = makeRoom({ seats: [HOST, OPEN], cfg: { smallBlind: 1, bigBlind: 2, startingStack: 200 }, options: { timer: 30 }, seed: 3 });
  const host = client(T, 'host', { token: T.room.hostToken, onReady: checkCall });
  const ann = client(T, 'ann', { name: 'Ann', onReady: checkCall });
  runUntil(T, () => host.ctrl && ann.ctrl && ann.ctrl.you.seat >= 0);
  host.ctrl.sendStart();
  runUntil(T, () => T.room.session && T.room.session.handsPlayed >= 2 && running(T));

  // she picks "Sit out" during a hand: she still plays that hand first
  const n = hand(T).number;
  ann.ctrl.sitOut(true);
  runUntil(T, () => mine(ann).sittingOut);
  assert.ok(running(T) && ann.ctrl.tableState().heroInHand);
  assert.ok(['act', 'pre'].includes(dock(ann).mode), `mid-hand: ${dock(ann).mode}`);
  // while the showdown is being shown the bar does not say the hand is over
  runUntil(T, () => beingShown(T, ann));
  assert.equal(ann.ctrl.tableState().settled, false);
  assert.equal(dock(ann).mode, 'between');
  // the hand is over and she did not fold it: the table cannot deal without her, and the bar says how to come back
  runUntil(T, () => ann.lastHandEnd === n);
  T.sch.advance(60_000);
  assert.equal(T.room.waiting, true);
  assert.equal(hand(T).number, n, 'no new hand');
  assert.equal(T.room.session.game.players[ann.ctrl.you.seat].folded, false);
  assert.equal(ann.ctrl.tableState().heroInHand, true, 'the finished hand is still on the table');
  assert.deepEqual(dock(ann), { mode: 'away', note: SITTING_OUT });
  assert.equal(dock(host).mode, 'between', 'the friend who stays waits between two hands');
  T.sch.advance(10 * 60_000);
  assert.deepEqual(dock(ann), { mode: 'away', note: SITTING_OUT }, 'ten minutes later');
  ann.ctrl.sitOut(false);
  runUntil(T, () => hand(T).number > n && running(T));
  assert.equal(T.room.session.game.players[ann.ctrl.you.seat].inHand, true, 'back: dealt in');
  assert.notEqual(dock(ann).mode, 'away');

  // "Sit out" chosen between two hands, after a hand she did not fold
  const n2 = hand(T).number;
  runUntil(T, () => ann.lastHandEnd === n2);
  assert.equal(dock(ann).mode, 'between');
  ann.ctrl.sitOut(true);
  runUntil(T, () => mine(ann).sittingOut);
  assert.equal(T.room.session.game.players[ann.ctrl.you.seat].folded, false);
  assert.deepEqual(dock(ann), { mode: 'away', note: SITTING_OUT });
});

test('MULT-2: a table the host paused: a sitting-out player who did not fold the last hand can come back (also after a reload)', () => {
  const T = makeRoom({ seats: [HOST, OPEN, bot('callbot'), bot('callbot', 'callbot2')], cfg: { smallBlind: 1, bigBlind: 2, startingStack: 200 }, options: { timer: 30 }, seed: 12 });
  const host = client(T, 'host', { token: T.room.hostToken, onReady: checkCall });
  let ann = client(T, 'ann', { name: 'Ann', onReady: checkCall });
  runUntil(T, () => host.ctrl && ann.ctrl && ann.ctrl.you.seat >= 0);
  host.ctrl.sendStart();
  runUntil(T, () => T.room.session && T.room.session.handsPlayed >= 2 && running(T));
  const n = hand(T).number;
  ann.ctrl.sitOut(true);
  host.ctrl.setPaused(true, { explicit: true }); // Pause after this hand
  runUntil(T, () => ann.lastHandEnd === n);
  T.sch.advance(20 * 60_000);
  assert.equal(T.room.paused, true);
  assert.equal(hand(T).number, n);
  assert.equal(T.room.session.game.players[1].folded, false);
  assert.deepEqual(dock(ann), { mode: 'away', note: SITTING_OUT });
  // she reloads the page
  const token = ann.ctrl.you.token;
  ann.gone();
  ann = client(T, 'ann-reloaded', { token, onReady: checkCall });
  T.sch.advance(2000);
  assert.deepEqual(dock(ann), { mode: 'away', note: SITTING_OUT }, 'after a reload');
  ann.ctrl.sitOut(false);
  T.sch.advance(2000);
  assert.equal(dock(ann).mode, 'between', 'back: she waits for the host like everyone else');
  host.ctrl.setPaused(false, { explicit: true });
  runUntil(T, () => hand(T).number > n && running(T));
  assert.equal(T.room.session.game.players[1].inHand, true);
});

test('MULT-2: the away line speaks of "your hand" only while that hand is being played', () => {
  // cash, two friends: Ann's clock runs out twice in a row, the second time in a hand that is checked down
  const T = makeRoom({ seats: [HOST, OPEN], cfg: { smallBlind: 1, bigBlind: 2, startingStack: 200 }, options: { timer: 15 }, seed: 3 });
  const host = client(T, 'host', { token: T.room.hostToken, onReady: checkCall });
  const ann = client(T, 'ann', { name: 'Ann' });
  runUntil(T, () => host.ctrl && ann.ctrl && ann.ctrl.you.seat >= 0);
  host.ctrl.sendStart();
  const p = () => T.room.session.game.players[ann.ctrl.you.seat];
  runUntil(T, () => mine(ann).away && mine(ann).sittingOut);
  assert.ok(running(T) && !p().folded, 'her second timeout was a check: she is still in the hand');
  assert.deepEqual(dock(ann), { mode: 'away', note: AWAY_THIS_HAND });
  const n = hand(T).number;
  runUntil(T, () => ann.lastHandEnd === n);
  T.sch.advance(4000);
  assert.equal(p().folded, false, 'the hand was checked down');
  assert.equal(T.room.waiting, true);
  assert.deepEqual(dock(ann), { mode: 'away', note: SITTING_OUT }, 'the hand is over: nothing is being checked or folded');

  // Sit & Go: away with cards in a running hand, then between two hands
  const S = makeRoom({ mode: 'tournament', seats: [HOST, OPEN, bot('callbot'), bot('callbot', 'callbot2')], cfg: { startingStack: 1500 }, options: { timer: 15 }, seed: 4 });
  const h2 = client(S, 'host', { token: S.room.hostToken, onReady: checkCall });
  const bea = client(S, 'bea', { name: 'Bea', onReady: checkCall });
  runUntil(S, () => h2.ctrl && bea.ctrl && bea.ctrl.you.seat >= 0);
  h2.ctrl.sendStart();
  runUntil(S, () => S.room.session && S.room.session.handsPlayed >= 1 && running(S) && bea.ctrl.tableState().heroInHand);
  bea.ctrl.sitOut(true); // what two timeouts do in a Sit & Go
  runUntil(S, () => mine(bea).away);
  const q = () => S.room.session.game.players[bea.ctrl.you.seat];
  if (running(S) && !q().folded) assert.deepEqual(dock(bea), { mode: 'away', note: AWAY_THIS_HAND });
  // the callbots never bet, so her hands are checked down for her
  runUntil(S, () => S.room.session.isHandOver() && bea.lastHandEnd === hand(S).number && !q().folded);
  assert.deepEqual(dock(bea), { mode: 'away', note: AWAY }, 'between two hands');
});

// ------------------------------------------------------------------ MULT-3

test('MULT-3: a friend who sits down at a running cash table reads that she waits for the big blind, never "out of chips"', () => {
  const T = makeRoom({ seats: [HOST, OPEN, bot('callbot'), bot('callbot', 'callbot2'), bot('callbot', 'callbot3')], cfg: { smallBlind: 1, bigBlind: 2, startingStack: 200 }, options: { timer: 30 }, seed: 5 });
  let hostPlays = true;
  const host = client(T, 'host', { token: T.room.hostToken, onReady: (ctrl) => ctrl.on('heroTurn', ({ legal }) => hostPlays && ctrl.act(legal.canCheck ? { type: 'check' } : { type: 'call' })) });
  runUntil(T, () => host.ctrl);
  host.ctrl.sendStart();
  runUntil(T, () => T.room.session && T.room.session.handsPlayed >= 2 && running(T));
  // the host is thinking about a decision; Ann opens the invite link and takes the open seat
  hostPlays = false;
  runUntil(T, () => T.room.turn && T.room.turn.human && host.ctrl.phase === 'hero');
  const n = hand(T).number;
  const ann = client(T, 'ann', { name: 'Ann' });
  T.sch.advance(10);
  const seat = ann.ctrl.you.seat;
  const me = () => ann.ctrl.tableState().seats[seat];
  assert.ok(seat >= 0 && running(T) && hand(T).number === n, 'she sat down during a hand');
  assert.deepEqual({ stack: me().stack, inHand: me().inHand, waitingForBB: me().waitingForBB }, { stack: 0, inHand: false, waitingForBB: true }, 'her buy-in comes in between hands');
  assert.deepEqual(dock(ann), { mode: 'folded', note: WAITS_FOR_BB }, 'the first thing she reads');
  T.sch.advance(20_000);
  assert.equal(hand(T).number, n, 'the host is still thinking');
  assert.deepEqual(dock(ann), { mode: 'folded', note: WAITS_FOR_BB });
  // the hand ends, the next one is dealt without her: the same line, now with her chips on the table
  hostPlays = true;
  host.ctrl.act(host.ctrl.tableState().legal.canCheck ? { type: 'check' } : { type: 'call' });
  runUntil(T, () => hand(T).number > n && running(T));
  if (!me().inHand) {
    assert.equal(me().stack, 200);
    assert.deepEqual(dock(ann), { mode: 'folded', note: WAITS_FOR_BB });
  }
  runUntil(T, () => running(T) && me().inHand, 400_000);
  assert.equal(hand(T).bb, seat, 'dealt in on the big blind');
});

test('MULT-3: the folded row still tells a broke player, a folded player and a player back from sitting out apart', () => {
  const seat = (o) => ({ seat: 0, stack: 200, inHand: false, folded: false, waitingForBB: false, sittingOut: false, away: false, ...o });
  const st = (o) => ({ heroSeat: 0, heroInHand: false, seats: [seat(o)] });
  assert.equal(foldedNote(st({ stack: 0 }), { shared: true }), OUT_OF_CHIPS);
  assert.equal(foldedNote(st({ stack: 0, waitingForBB: true }), { shared: true }), WAITS_FOR_BB, 'not bought in yet');
  assert.equal(foldedNote(st({ waitingForBB: true }), { shared: true }), WAITS_FOR_BB);
  assert.equal(foldedNote(st({}), { shared: true }), 'You are dealt in from the next hand.');
  assert.equal(foldedNote(st({ inHand: true, folded: true }), { shared: true }), 'You folded. The hand plays on.');
  // single-player practice has no waiting for the big blind
  assert.equal(foldedNote(st({ stack: 0 })), OUT_OF_CHIPS);
  assert.equal(foldedNote(st({ inHand: true, folded: true })), 'You folded. The hand plays on.');
});

// ------------------------------------------------------------------ MULT-4

// The repaint itself (the dock reads this again whenever the room info changes) is a page's: scripts/ui-mp-check.js,
// "two friends, no bots", checks the line of the friend who is still there.
test('MULT-4: what the line between two hands says, and why it has to follow the room info after the hand', () => {
  const { nextDealNote } = controls;
  const WAITING = 'Waiting for players: the next hand starts when 2 can play.';
  assert.deepEqual(nextDealNote({ left: 4000 }), { text: 'Next hand in 4 s', ms: 4000 });
  assert.deepEqual(nextDealNote({ left: 300 }), { text: 'Next hand in 1 s', ms: 300 });
  assert.deepEqual(nextDealNote({ left: 0 }), { text: 'Next hand in a moment.', ms: 0 });
  assert.deepEqual(nextDealNote({ left: null }), { text: 'Next hand in a moment.', ms: 0 }, 'after a reload between two hands');
  assert.deepEqual(nextDealNote({ waiting: true, left: 2500 }), { text: WAITING, ms: 0 }, 'no countdown while the table waits');
  assert.deepEqual(nextDealNote({ paused: true, waiting: true, left: 2500 }), { text: 'The host paused the game: the next hand waits.', ms: 0 });
  assert.deepEqual(nextDealNote({ paused: true, host: true }), { text: 'Paused: press P to resume.', ms: 0 });

  // why it cannot be decided once, at the end of the hand: the room only learns that it waits when the next deal fails
  const T = makeRoom({ seats: [HOST, OPEN], cfg: { smallBlind: 1, bigBlind: 2, startingStack: 200 }, options: { timer: 30 }, seed: 3 });
  const host = client(T, 'host', { token: T.room.hostToken, onReady: checkCall });
  const ann = client(T, 'ann', { name: 'Ann', onReady: checkCall });
  runUntil(T, () => host.ctrl && ann.ctrl && ann.ctrl.you.seat >= 0);
  host.ctrl.sendStart();
  runUntil(T, () => T.room.session && T.room.session.handsPlayed >= 2 && running(T));
  const n = hand(T).number;
  ann.ctrl.sitOut(true);
  const note = (c, now) => nextDealNote({ paused: c.ctrl.serverPaused, waiting: c.ctrl.info.waiting, host: c.ctrl.you.isHost, left: c.ctrl.nextDealAt === null ? null : c.ctrl.nextDealAt - now }).text;
  let atHandEnd = null;
  let roomSaidWaiting = 0;
  host.ctrl.on('handEnd', () => (atHandEnd = { waiting: host.ctrl.info.waiting, left: host.ctrl.nextDealAt - performance.now() }));
  host.ctrl.on('room', ({ info }) => atHandEnd && info.waiting && roomSaidWaiting++);
  runUntil(T, () => host.lastHandEnd === n);
  assert.equal(atHandEnd.waiting, false, 'at the end of the hand the room does not know yet');
  assert.match(nextDealNote({ waiting: atHandEnd.waiting, left: atHandEnd.left }).text, /^Next hand in \d+ s$/);
  T.sch.advance(60_000);
  assert.equal(hand(T).number, n);
  assert.ok(roomSaidWaiting > 0, 'the room says so later, in its info (the dock repaints from it)');
  assert.equal(note(host, performance.now() + 60_000), WAITING, 'the friend who is still there');
  assert.equal(dock(host).mode, 'between');
});

test('MULT-4 (found with it): the line follows the room’s pause, also after a resume missed while offline and when the game ends paused', () => {
  const T = makeRoom({ seats: [HOST, OPEN, bot('callbot'), bot('callbot', 'callbot2')], cfg: { smallBlind: 1, bigBlind: 2, startingStack: 200 }, options: { timer: 30 }, seed: 12 });
  const host = client(T, 'host', { token: T.room.hostToken, onReady: checkCall });
  const ann = client(T, 'ann', { name: 'Ann', onReady: checkCall });
  runUntil(T, () => host.ctrl && ann.ctrl && ann.ctrl.you.seat >= 0);
  const told = []; // what Ann's page is told: the 'pause' events (the felt's Paused sign, the line between two hands)
  ann.ctrl.on('pause', ({ paused }) => told.push(paused));
  const line = (c) => controls.nextDealNote({ paused: c.ctrl.serverPaused, waiting: c.ctrl.info.waiting, left: null }).text;
  host.ctrl.sendStart();
  runUntil(T, () => T.room.session && T.room.session.handsPlayed >= 1 && running(T));
  host.ctrl.setPaused(true, { explicit: true }); // after this hand
  const n = hand(T).number;
  runUntil(T, () => ann.lastHandEnd === n);
  T.sch.advance(5000);
  assert.deepEqual({ room: T.room.paused, client: ann.ctrl.serverPaused, shown: ann.ctrl.paused, sign: told.at(-1) }, { room: true, client: true, shown: true, sign: true });
  assert.equal(line(ann), 'The host paused the game: the next hand waits.');

  // her connection drops, the host resumes meanwhile (she misses that 'pause'), she is back on the same page
  ann.offline();
  host.ctrl.setPaused(false, { explicit: true });
  T.sch.advance(50);
  assert.equal(T.room.paused, false);
  ann.online();
  T.sch.advance(50);
  assert.equal(ann.ctrl.serverPaused, false, 'she is told the table is paused while it deals');
  assert.equal(told.at(-1), false, 'the Paused sign goes');
  assert.equal(line(ann), 'Next hand in a moment.');
  runUntil(T, () => hand(T).number > n && ann.lastHandEnd === hand(T).number);
  assert.equal(told.at(-1), false, 'no Paused sign after the next hand');
  assert.equal(ann.ctrl.paused, false);

  // the host pauses again and ends the game while it is paused: nothing is paused any more
  host.ctrl.setPaused(true, { explicit: true });
  T.sch.advance(50);
  assert.equal(T.room.paused, true);
  assert.equal(ann.ctrl.serverPaused, true);
  host.ctrl.end();
  T.sch.advance(1000);
  assert.equal(T.room.over, true);
  for (const c of [host, ann]) assert.equal(c.ctrl.serverPaused, false, 'still paused after the end');
  assert.equal(told.at(-1), false);
});

// ------------------------------------------------------------------ MULT-5

for (const mode of ['cash', 'tournament']) {
  test(`MULT-5 (${mode}): the host ends the game while a showdown is being shown: the hand's end is sent first and every dock shows the game as over`, () => {
    const T = makeRoom({ mode, seats: [HOST, OPEN, bot('callbot'), bot('callbot', 'callbot2')], cfg: mode === 'cash' ? { smallBlind: 1, bigBlind: 2, startingStack: 200 } : { startingStack: 1500 }, options: { timer: 30 }, seed: 5 });
    const host = client(T, 'host', { token: T.room.hostToken, onReady: checkCall });
    const ann = client(T, 'ann', { name: 'Ann', onReady: checkFold });
    const watcher = client(T, 'watcher', {}); // never takes a seat
    runUntil(T, () => host.ctrl && ann.ctrl && ann.ctrl.you.seat >= 0);
    host.ctrl.sendStart();
    runUntil(T, () => T.room.session && T.room.session.handsPlayed >= 1 && running(T));
    ann.ctrl.sitOut(true); // cash: sitting out; Sit & Go: away (what two timeouts do)
    runUntil(T, () => (mode === 'cash' ? mine(ann).sittingOut : mine(ann).away) && running(T) && dock(ann).mode === 'away');
    // a hand that goes to a showdown is finished on the server; its end has not been sent yet
    runUntil(T, () => beingShown(T, host) && !!hand(T).result.showdown);
    const n = hand(T).number;
    assert.equal(host.ctrl.settled, false);
    host.ctrl.end();
    T.sch.advance(5000);
    assert.equal(T.room.over, true);

    for (const c of [host, ann, watcher]) {
      const types = c.received.map((m) => m.t);
      const end = c.received.findLastIndex((m) => m.t === 'handEnd');
      assert.ok(end >= 0 && c.received[end].record.number === n, `the end of hand ${n} was sent`);
      assert.ok(end < types.indexOf('gameOver'), 'before the game-over message');
      assert.equal(c.received[end].nextIn, null, 'no next deal');
      assert.equal(c.received[end].state.over, true);
    }
    for (const c of [host, ann]) {
      const st = c.ctrl.tableState();
      assert.equal(c.ctrl.settled, true);
      assert.deepEqual({ phase: st.phase, over: st.over, shownOver: shownState(st).over }, { phase: 'gameOver', over: true, shownOver: true });
      assert.equal(dock(c).mode, 'over', 'Review / Leave table / Results');
      assert.equal(c.ctrl.session.history.at(-1).number, n, 'the last hand is in the hand history');
    }
    // the game is over: nobody is sitting out, away or waiting for the big blind any more (seat tags, menu item)
    for (const s of host.ctrl.info.seats) assert.deepEqual({ sittingOut: s.sittingOut, away: s.away, waitingForBB: s.waitingForBB }, { sittingOut: false, away: false, waitingForBB: false }, `seat ${s.seat}`);
    assert.equal(heroOut(ann.ctrl.tableState()), false);
    // the result of the last hand counts: every chip is in the standings
    const standings = host.received.findLast((m) => m.t === 'gameOver').standings;
    assert.equal(standings.reduce((a, x) => a + x.chips, 0), T.room.chipAudit().expected);
    // coming back after the end is not announced to anyone
    const toasts = host.toasts.length;
    const token = ann.ctrl.you.token;
    ann.gone();
    client(T, 'ann-again', { token });
    T.sch.advance(50);
    assert.ok(!host.toasts.slice(toasts).includes('Ann is back'), `toasts: ${host.toasts.slice(toasts).join(' | ')}`);
  });
}

test('MULT-5: a client that is told the game is over without the last hand’s end still shows it as over', () => {
  // the message order a room sent before the fix: the pending handEnd was dropped, only gameOver followed
  const T = makeRoom({ seats: [HOST, OPEN, bot('callbot'), bot('callbot', 'callbot2')], cfg: { smallBlind: 1, bigBlind: 2, startingStack: 200 }, options: { timer: 30 }, seed: 5 });
  let cut = Infinity;
  const lose = (m) => m.t === 'handEnd' && m.record.number >= cut;
  const host = client(T, 'host', { token: T.room.hostToken, onReady: checkCall, drop: lose });
  const ann = client(T, 'ann', { name: 'Ann', onReady: checkFold, drop: lose });
  runUntil(T, () => host.ctrl && ann.ctrl && ann.ctrl.you.seat >= 0);
  host.ctrl.sendStart();
  runUntil(T, () => T.room.session && T.room.session.handsPlayed >= 1 && running(T));
  ann.ctrl.sitOut(true);
  runUntil(T, () => mine(ann).sittingOut && running(T) && dock(ann).mode === 'away');
  runUntil(T, () => T.room.session.isHandOver() && T.room.session.history.at(-1).number === hand(T).number && host.lastHandEnd < hand(T).number);
  cut = hand(T).number;
  host.ctrl.end();
  T.sch.advance(5000);
  for (const c of [host, ann]) {
    assert.ok(c.received.some((m) => m.t === 'gameOver') && c.lastHandEnd < cut, 'gameOver without the hand end');
    assert.equal(c.ctrl.settled, true, 'nothing more will be shown for this hand');
    assert.equal(dock(c).mode, 'over');
  }
});

test('MULT-5: ended during a hand (the hand is cancelled) and between two hands: over as before', () => {
  for (const when of ['during', 'between']) {
    const T = makeRoom({ seats: [HOST, OPEN, bot('callbot'), bot('callbot', 'callbot2')], cfg: { smallBlind: 1, bigBlind: 2, startingStack: 200 }, options: { timer: 30 }, seed: 5 });
    const host = client(T, 'host', { token: T.room.hostToken, onReady: checkCall });
    const ann = client(T, 'ann', { name: 'Ann', onReady: checkFold });
    runUntil(T, () => host.ctrl && ann.ctrl && ann.ctrl.you.seat >= 0);
    host.ctrl.sendStart();
    runUntil(T, () => T.room.session && T.room.session.handsPlayed >= 2 && (when === 'during' ? running(T) : host.lastHandEnd === hand(T).number));
    const ends = host.received.filter((m) => m.t === 'handEnd').length;
    host.ctrl.end();
    T.sch.advance(5000);
    assert.equal(host.received.filter((m) => m.t === 'handEnd').length, ends, `${when}: no hand end is sent twice or invented`);
    for (const c of [host, ann]) assert.equal(dock(c).mode, 'over', when);
    const standings = host.received.findLast((m) => m.t === 'gameOver').standings;
    assert.equal(standings.reduce((a, x) => a + x.chips, 0), T.room.chipAudit().expected, when);
  }
});

// ------------------------------------------------------------------ MULT-6

test('MULT-6: "I’m back" or "Sit out" while the connection is down: nothing is sent, and the player is told', () => {
  let online = false;
  const sent = [];
  const ctrl = new RemoteController({
    room: CODE,
    you: { seat: 0, token: 't', isHost: true, name: 'Hana', coach: true },
    info: null,
    send: (m) => {
      if (!online) return false;
      sent.push(m);
      return true;
    },
  });
  const toasts = [];
  ctrl.on('toast', (d) => toasts.push(d));
  assert.equal(ctrl.sitOut(false), false, 'the caller learns that nothing went out (so it announces nothing)');
  assert.equal(ctrl.sitOut(true), false);
  assert.deepEqual(sent, []);
  assert.equal(toasts.length, 2);
  for (const t of toasts) assert.deepEqual(t, { kind: 'warn', text: 'Not connected: try again in a moment.' });
  online = true;
  assert.equal(ctrl.sitOut(false), true);
  assert.deepEqual(sent, [{ t: 'sitOut', on: false }]);
  assert.equal(toasts.length, 2, 'no message when it was sent');
});
