// Regression tests for the second review's game-flow and saved-settings findings (FLOW-1, FLOW-2, FLOW-4, FLOW-6).
// What only exists in the browser is checked there: FLOW-3 (Mystery take-back), FLOW-5 (Watch to the end with
// auto-deal off) and FLOW-1 in the real app (the note, Rematch, an edit) in scripts/ui-smoke.js; the closed-table dialog
// of FLOW-4 and hosting without storage (FLOW-2) in scripts/ui-mp-check.js; the builder's Edit (FLOW-1) in
// scripts/ui-lobby-check.js.
//
// New exports are read through namespace imports (and seattoken.js through import()), so on code without the fix
// each test fails on its own instead of the whole file failing to load; tests that wait for a connection have a
// timeout, so they fail instead of waiting for ever.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as format from '../src/ui/format.js';
import * as dialogs from '../src/ui/dialogs.js';
import * as overlay from '../src/ui/overlay.js';
import * as lobby from '../src/ui/lobby.js';
import * as builder from '../src/ui/botbuilder.js';
import { connectRoom } from '../src/ui/remote.js';
import { Room, randomToken } from '../src/net/room.js';
import { sanitizeRoomRequest } from '../src/net/protocol.js';
import { RNG } from '../src/core/rng.js';

const PREFIX = 'pokersim.v2.';
const CODE = 'TEST23';
const seatTokens = () => import('../src/ui/seattoken.js').catch(() => ({}));

// ------------------------------------------------------------------ browser stand-ins

/** A Storage stand-in. full: every write throws (quota) while reads and removals work. */
function fakeStorage(initial = {}, { full = false } = {}) {
  const map = new Map(Object.entries(initial));
  return {
    full,
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem(k, v) {
      if (this.full) throw new Error('QuotaExceededError');
      map.set(k, String(v));
    },
    removeItem: (k) => void map.delete(k),
  };
}

const BLOCKED = Symbol('blocked'); // the browser refuses the storage: reading the property throws

/** Run fn with these browser globals (undefined = the browser has none), then put the real ones back. */
async function withBrowser({ local, session }, fn) {
  const names = { localStorage: local, sessionStorage: session };
  const before = {};
  for (const [name, value] of Object.entries(names)) {
    before[name] = Object.getOwnPropertyDescriptor(globalThis, name);
    if (value === BLOCKED)
      Object.defineProperty(globalThis, name, {
        configurable: true,
        get() {
          throw new Error('SecurityError');
        },
      });
    else Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  try {
    return await fn();
  } finally {
    for (const [name, d] of Object.entries(before)) {
      if (d) Object.defineProperty(globalThis, name, d);
      else delete globalThis[name];
    }
  }
}

const until = async (cond, ms = 4000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) return false;
    await new Promise((r) => setTimeout(r, 10));
  }
  return true;
};

// ------------------------------------------------------------------ a real Room behind a stand-in WebSocket

/** A scheduler that never fires by itself (the room's timers must not keep the test process alive). */
function idleScheduler() {
  let id = 0;
  return { schedule: () => ++id, cancel() {}, now: 5_000_000 };
}

function makeRoom(seats = [{ human: true }, { open: true }, { name: 'Tag', botId: 'tag' }], options = {}) {
  const req = sanitizeRoomRequest({ name: 'Sam', cfg: { mode: 'cash', seats }, options });
  assert.ok(req.ok, req.text);
  const sch = idleScheduler();
  return new Room({ code: CODE, cfg: req.cfg, options: req.options, hostName: req.hostName, scheduler: sch, now: () => sch.now, rng: new RNG(7), pace: 1, log: () => {} });
}

let seq = 0; // connection ids are unique across pages

/** The WebSocket class a browser page of this room would use; every socket it opens is listed in `sockets`. */
function socketsOf(room) {
  const sockets = [];
  class FakeSocket {
    constructor() {
      this.readyState = 0;
      this.handlers = { open: [], message: [], close: [], error: [] };
      this.sent = []; // what the page sent
      this.received = []; // what the server sent to it
      this.conn = { id: `c${++seq}`, ip: `10.0.0.${seq}`, send: (obj) => this.deliver(obj), close: (code, reason) => this.ended(code, reason) };
      sockets.push(this);
      queueMicrotask(() => {
        room.addClient(this.conn);
        this.readyState = 1;
        this.emit('open', {});
      });
    }
    addEventListener(type, fn) {
      this.handlers[type].push(fn);
    }
    emit(type, e) {
      for (const fn of this.handlers[type]) fn(e);
    }
    send(text) {
      const m = JSON.parse(text);
      this.sent.push(m);
      room.onMessage(this.conn, m);
    }
    deliver(obj) {
      const m = JSON.parse(JSON.stringify(obj));
      this.received.push(m);
      this.emit('message', { data: JSON.stringify(m) });
    }
    ended(code, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      room.removeClient(this.conn);
      this.emit('close', { code, reason });
    }
    close(code = 1000, reason = '') {
      this.ended(code, reason);
    }
    /** The network dropped this connection. */
    drop() {
      this.ended(1006);
    }
  }
  return { WebSocketImpl: FakeSocket, sockets };
}

const open = (room, opts = {}) => {
  const net = socketsOf(room);
  return { ...net, joined: connectRoom(CODE, { root: null, url: 'ws://test/ws', WebSocketImpl: net.WebSocketImpl, ...opts }) };
};

// ------------------------------------------------------------------ FLOW-1

test('FLOW-1 a storage that cannot be written keeps the custom bots of this visit: built, changed and deleted', async () => {
  const old = { id: 'bold', name: 'Old Bot', base: 'tag', params: {}, created: 1, updated: 1 };
  const fresh = { id: 'bnew', name: 'New Bot', base: 'fish', params: { vpip: 0.5 }, created: 2, updated: 2 };
  const names = () => builder.loadCustomBots().map((b) => b.name);
  try {
    // a full storage: the bot saved on an earlier visit can be read, nothing can be written
    await withBrowser({ local: fakeStorage({ [`${PREFIX}customBots`]: JSON.stringify([old]) }, { full: true }) }, () => {
      assert.deepEqual(names(), ['Old Bot']);
      assert.equal(builder.saveCustomBots([...builder.loadCustomBots(), fresh]), false, 'the save fails');
      assert.deepEqual(names(), ['Old Bot', 'New Bot'], 'the list of this visit, not the older stored copy');
      // whoever reads the list gets it: the lobby when it opens again, and Quick play and Rematch, which build with it
      const g = lobby.buildGame({ mode: 'cash', size: 3, preset: 'custom', seats: [{ ref: 'tag', pinned: true }, { ref: `${builder.CUSTOM_PREFIX}bnew`, pinned: true }] });
      assert.equal(g.session.seats[2].name, 'New Bot');
      assert.equal(g.session.seats[2].bot && g.session.seats[2].bot.params.vpip, 0.5, 'seated with its own sliders');
      // the caller gets a copy: changing it does not change the list
      builder.loadCustomBots()[1].params.vpip = 0.9;
      assert.equal(builder.loadCustomBots()[1].params.vpip, 0.5);
      // a change and a delete stay as well (the stored copy still holds Old Bot)
      builder.saveCustomBots([{ ...fresh, name: 'Renamed' }]);
      assert.deepEqual(names(), ['Renamed']);
      builder.saveCustomBots([]);
      assert.deepEqual(names(), [], 'a delete is not undone by the stored copy');
    });
    // a storage the browser blocks: nothing stored, still kept for the visit
    await withBrowser({ local: BLOCKED }, () => {
      assert.equal(builder.saveCustomBots([fresh]), false);
      assert.deepEqual(names(), ['New Bot']);
    });
    // the storage works again: the saved list is the list (another tab may have changed it since)
    const s = fakeStorage();
    await withBrowser({ local: s }, () => {
      assert.equal(builder.saveCustomBots([fresh]), true);
      s.map.set(`${PREFIX}customBots`, JSON.stringify([old]));
      assert.deepEqual(names(), ['Old Bot'], 'no stale copy of this visit once saving works');
    });
  } finally {
    await withBrowser({ local: fakeStorage() }, () => builder.saveCustomBots([])); // leave no unsaved list behind
  }
});

test('FLOW-1 Quick play repeats the setup of this visit when it could not be saved', async () => {
  const stored = (size) => ({ [`${PREFIX}lastSetup`]: JSON.stringify({ ...lobby.DEFAULT_SETUP, size }) });
  assert.equal(typeof lobby.rememberLastSetup, 'function', 'lobby.js exports rememberLastSetup');
  try {
    // an old 6-max setup is stored, the storage is full: this visit plays 3-handed
    await withBrowser({ local: fakeStorage(stored(6), { full: true }) }, () => {
      assert.equal(lobby.quickGame().session.seats.length, 6, 'before: the stored setup');
      assert.equal(lobby.rememberLastSetup({ ...lobby.DEFAULT_SETUP, size: 3 }), false, 'not saved: the lobby says so once');
      assert.equal(lobby.quickGame().session.seats.length, 3, 'Quick play starts the table just played, not the old stored one');
    });
    // no storage at all: the same
    await withBrowser({ local: BLOCKED }, () => {
      assert.equal(lobby.rememberLastSetup({ ...lobby.DEFAULT_SETUP, size: 4 }), false);
      assert.equal(lobby.quickGame().session.seats.length, 4);
    });
    // a storage that works: the setup is saved, and a newer one saved by another tab is the one that counts
    const s = fakeStorage();
    await withBrowser({ local: s }, () => {
      assert.equal(lobby.rememberLastSetup({ ...lobby.DEFAULT_SETUP, size: 5 }), true);
      assert.equal(JSON.parse(s.map.get(`${PREFIX}lastSetup`)).size, 5, 'saved');
      assert.equal(lobby.quickGame().session.seats.length, 5);
      s.map.set(`${PREFIX}lastSetup`, stored(9)[`${PREFIX}lastSetup`]);
      assert.equal(lobby.quickGame().session.seats.length, 9, 'no copy of this visit shadows a saved setup');
    });
  } finally {
    await withBrowser({ local: fakeStorage() }, () => lobby.rememberLastSetup && lobby.rememberLastSetup(lobby.DEFAULT_SETUP));
  }
});

// ------------------------------------------------------------------ FLOW-2

/** A window stand-in: what seattoken.js uses (name, setTimeout). `timers` collects what it schedules. */
function fakeWindow(name = '') {
  const timers = [];
  return { name, timers, setTimeout: (fn, ms) => timers.push({ fn, ms }) };
}

test('FLOW-2 the lobby sends the host to the table: the token saved, or handed over in the tab, never in the link', async () => {
  const { hostArrival, takeHandover } = await seatTokens();
  assert.equal(typeof hostArrival, 'function', 'src/ui/seattoken.js exports hostArrival');
  const token = randomToken();
  const key = `${PREFIX}mp.${CODE}`;
  // storage works: saved for this device, as before; nothing handed over
  {
    const local = fakeStorage();
    const win = fakeWindow();
    await withBrowser({ local, session: fakeStorage() }, () => assert.equal(hostArrival(CODE, token, win), `/?room=${CODE}`));
    assert.equal(JSON.parse(local.map.get(key)), token);
    assert.equal(win.name, '');
  }
  // localStorage full: the tab's sessionStorage carries it to the table page (same tab); nothing handed over
  {
    const session = fakeStorage();
    const win = fakeWindow();
    await withBrowser({ local: fakeStorage({}, { full: true }), session }, () => assert.equal(hostArrival(CODE, token, win), `/?room=${CODE}`));
    assert.equal(JSON.parse(session.map.get(key)), token);
    assert.equal(win.name, '');
  }
  // nothing can be written (both full, both blocked, no storage at all): handed to the next page of this tab
  for (const env of [{ local: fakeStorage({}, { full: true }), session: fakeStorage({}, { full: true }) }, { local: BLOCKED, session: BLOCKED }, {}]) {
    const win = fakeWindow();
    const url = await withBrowser(env, () => hostArrival(CODE, token, win));
    assert.equal(url, `/?room=${CODE}`, 'the address is the plain table link: an address, a fragment too, lands in the browser history');
    assert.equal(takeHandover(CODE, win), token, 'the table page finds it');
    assert.equal(win.name, '', '... and takes it out at once');
    assert.equal(takeHandover(CODE, win), null, 'once');
  }
  // only a token is handed over
  for (const junk of [null, '', 'not a token', '<script>', 'f'.repeat(65)]) {
    const win = fakeWindow();
    assert.equal(await withBrowser({}, () => hostArrival(CODE, junk, win)), `/?room=${CODE}`);
    assert.equal(win.name, '', JSON.stringify(junk));
  }
});

test('FLOW-2 a hand-over lasts one page load: taken out at once, used only for its table', async () => {
  const { handOver, takeHandover } = await seatTokens();
  assert.equal(typeof handOver, 'function', 'src/ui/seattoken.js exports handOver');
  const token = randomToken();
  // the reloaded table page (its address may spell the code in lower case)
  const a = fakeWindow();
  assert.equal(handOver(CODE, token, a), true);
  assert.equal(takeHandover(CODE.toLowerCase(), a), token);
  assert.equal(a.name, '');
  // another table, or the lobby (no table): not used, and still taken out
  for (const room of ['OTHER2', null]) {
    const b = fakeWindow();
    handOver(CODE, token, b);
    assert.equal(takeHandover(room, b), null);
    assert.equal(b.name, '', String(room));
  }
  // a window name that is not a hand-over is not ours: left alone
  const c = fakeWindow('my-window');
  assert.equal(takeHandover(CODE, c), null);
  assert.equal(c.name, 'my-window');
  // something that is not a token is never used
  for (const junk of ['', 'a b', 'G'.repeat(32), '1234', `${token}:x`]) {
    const d = fakeWindow(`pokersim-seat:${CODE}:${junk}`);
    assert.equal(takeHandover(CODE, d), null, JSON.stringify(junk));
    assert.equal(d.name, '');
  }
  assert.equal(handOver(CODE, 'not a token', fakeWindow()), false);
  // a navigation that never happened: the hand-over is dropped after a while, but not what the next page set since
  const e = fakeWindow();
  handOver(CODE, token, e);
  assert.equal(e.timers.length, 1);
  e.timers[0].fn();
  assert.equal(e.name, '', 'dropped');
  const f = fakeWindow();
  handOver(CODE, token, f);
  f.name = 'something else';
  f.timers[0].fn();
  assert.equal(f.name, 'something else');
  // a window whose name cannot be read
  assert.equal(
    takeHandover(CODE, {
      get name() {
        throw new Error('SecurityError');
      },
    }),
    null,
  );
});

test('FLOW-2 the seat token is kept in memory first, then in the first storage that can be written', async () => {
  const { seatKeeper } = await seatTokens();
  assert.equal(typeof seatKeeper, 'function', 'src/ui/seattoken.js exports seatKeeper');
  const [t1, t2] = [randomToken(), randomToken()];
  const key = `${PREFIX}mp.${CODE}`;
  const read = (storage) => (storage.map.has(key) ? JSON.parse(storage.map.get(key)) : null);

  // 1. storage works: saved for the device; a page that has its own seat keeps it whatever another tab saves
  {
    const local = fakeStorage();
    const session = fakeStorage({ [key]: JSON.stringify(t2) });
    await withBrowser({ local, session }, () => {
      const seat = seatKeeper(CODE);
      assert.equal(seat.kept, null, 'no seat yet');
      seat.set(t1);
      assert.equal(seat.kept, 'device');
      assert.equal(read(local), t1);
      assert.equal(read(session), null, 'what a moment with a full storage left in the tab is removed');
      local.map.set(key, JSON.stringify(t2));
      assert.equal(seat.get(), t1, 'this page reconnects to its own seat');
      assert.equal(seatKeeper(CODE).get(), t2, 'a page without a seat (a new tab, a reload) uses the saved one');
      seat.clear();
      assert.deepEqual([seat.get(), seat.kept, read(local)], [null, null, null], 'given up: forgotten everywhere');
    });
  }
  // 2. localStorage full: this tab keeps it (sessionStorage), and a reload of the tab finds it
  {
    const local = fakeStorage({ [key]: JSON.stringify(t2) }, { full: true });
    const session = fakeStorage();
    await withBrowser({ local, session }, () => {
      const seat = seatKeeper(CODE);
      seat.set(t1);
      assert.equal(seat.kept, 'tab');
      assert.equal(read(session), t1);
      assert.equal(read(local), null, 'an older token that could not be replaced is removed: it must not win after a reload');
      assert.equal(seatKeeper(CODE).get(), t1, 'after a reload');
      assert.equal(seatKeeper('OTHER2').get(), null, 'the seat of one table is not a seat at another');
      seat.clear();
      assert.equal(seatKeeper(CODE).get(), null);
    });
  }
  // 3. nothing can be written (both full, both blocked, no storage at all): the page itself still has it (a lost
  //    connection), a new page does not
  for (const env of [{ local: fakeStorage({}, { full: true }), session: fakeStorage({}, { full: true }) }, { local: BLOCKED, session: BLOCKED }, {}]) {
    await withBrowser(env, () => {
      const seat = seatKeeper(CODE);
      seat.set(t1);
      assert.equal(seat.kept, 'none');
      assert.equal(seat.get(), t1);
      assert.equal(seatKeeper(CODE).get(), null);
    });
  }
  // 4. only a token is ever kept or said
  await withBrowser({ local: fakeStorage({ [key]: JSON.stringify({ not: 'a token' }) }), session: fakeStorage({ [key]: JSON.stringify(t2) }) }, () => {
    const seat = seatKeeper(CODE);
    assert.equal(seat.get(), t2, 'damaged storage is skipped');
    seat.set('not a token!');
    assert.equal(seat.kept, null);
    assert.equal(seat.get(), t2);
  });
});

test('FLOW-2 hosting with nothing writable: the creator is the host, also after a lost connection', { timeout: 10_000 }, async () => {
  const { hostArrival, takeHandover } = await seatTokens();
  assert.equal(typeof hostArrival, 'function', 'src/ui/seattoken.js exports hostArrival');
  await withBrowser({ local: BLOCKED, session: BLOCKED }, async () => {
    const room = makeRoom();
    const hostToken = room.hostToken;
    // the lobby (POST /api/rooms answered with the token) sends the host to the table page of the same tab ...
    const tab = fakeWindow();
    const url = hostArrival(CODE, hostToken, tab);
    assert.equal(url.includes(hostToken), false);
    // ... which takes the token at load and says hello with it
    const host = open(room, { token: takeHandover(new URL(url, 'http://localhost').searchParams.get('room'), tab) });
    const mp = await host.joined;
    try {
      assert.deepEqual({ seat: mp.you.seat, isHost: mp.you.isHost }, { seat: 0, isHost: true }, 'the creator sits in the host seat (not on the join form)');
      assert.equal(mp.seat.kept, 'none', 'nothing could be saved: the page itself holds the token');
      // a friend joins meanwhile; then the host's connection drops and comes back by itself
      const friend = open(room);
      assert.ok(await until(() => friend.sockets[0] && friend.sockets[0].received.some((m) => m.t === 'needName')));
      friend.sockets[0].send(JSON.stringify({ t: 'join', name: 'Ann' }));
      const ann = await friend.joined;
      host.sockets[0].drop();
      assert.ok(await until(() => host.sockets.length === 2 && mp.controller.net.status === 'connected'), 'the host reconnects');
      assert.equal(host.sockets[1].sent[0].token, hostToken, 'with its token');
      assert.deepEqual({ seat: mp.you.seat, isHost: mp.you.isHost }, { seat: 0, isHost: true }, 'still the host: the table can start');
      assert.notEqual(room.seats[0].connId, null, 'the host seat is online');
      // the token never travels to anyone else
      assert.equal(JSON.stringify(friend.sockets.map((s) => s.received)).includes(hostToken), false, 'a guest never receives the host token');
      assert.equal(ann.you.isHost, false);
      ann.conn.close();
    } finally {
      mp.conn.close();
      room.destroy();
    }
  });
});

test('FLOW-2 a guest whose storage cannot be written keeps the seat when the connection drops', { timeout: 10_000 }, async () => {
  for (const env of [{ local: fakeStorage({}, { full: true }), session: fakeStorage({}, { full: true }) }, { local: BLOCKED, session: BLOCKED }]) {
    await withBrowser(env, async () => {
      const room = makeRoom();
      const guest = open(room);
      assert.ok(await until(() => guest.sockets[0] && guest.sockets[0].received.some((m) => m.t === 'needName')), 'asked for a name');
      guest.sockets[0].send(JSON.stringify({ t: 'join', name: 'Ann' })); // what the join form sends
      const mp = await guest.joined;
      try {
        assert.deepEqual({ seat: mp.you.seat, name: mp.you.name }, { seat: 1, name: 'Ann' });
        guest.sockets[0].drop();
        assert.ok(await until(() => guest.sockets.length === 2 && guest.sockets[1].received.some((m) => m.t === 'welcome' || m.t === 'needName')), 'reconnected');
        assert.deepEqual(guest.sockets[1].received.filter((m) => m.t === 'welcome' || m.t === 'needName').map((m) => m.t), ['welcome'], 'welcomed back (not asked for a name)');
        assert.deepEqual({ seat: mp.you.seat, name: mp.you.name }, { seat: 1, name: 'Ann' }, 'the same seat (not a watcher, not a second seat)');
        assert.notEqual(room.seats[1].connId, null, 'the seat is online again');
      } finally {
        mp.conn.close();
        room.destroy();
      }
    });
  }
});

test('FLOW-2 a seat kept nowhere is handed to the page that reloads for a new role (the coach comes with the seat)', { timeout: 10_000 }, async () => {
  const { handOver, takeHandover } = await seatTokens();
  assert.equal(typeof handOver, 'function', 'src/ui/seattoken.js exports handOver');
  await withBrowser({ local: BLOCKED, session: BLOCKED }, async () => {
    const room = makeRoom(undefined, { guestCoach: true });
    const page1 = open(room);
    assert.ok(await until(() => page1.sockets[0] && page1.sockets[0].received.some((m) => m.t === 'needName')));
    page1.sockets[0].send(JSON.stringify({ t: 'join', name: 'Ann' }));
    const mp = await page1.joined;
    assert.equal(mp.you.coach, true, 'the seat comes with the coach (a watcher page has none: app.js reloads)');
    assert.equal(mp.seat.kept, 'none');
    // app.js welcome handler: kept nowhere, so handed to the reloaded page
    const tab = fakeWindow();
    assert.equal(handOver(mp.room, mp.you.token, tab), true);
    page1.sockets[0].drop(); // the old page goes away
    mp.conn.close();
    const page2 = open(room, { token: takeHandover(CODE, tab) });
    const mp2 = await page2.joined;
    try {
      assert.deepEqual({ seat: mp2.you.seat, name: mp2.you.name, coach: mp2.you.coach }, { seat: 1, name: 'Ann', coach: true }, 'the reloaded page has the seat');
    } finally {
      mp2.conn.close();
      room.destroy();
    }
  });
});

test('FLOW-2 a made-up token opens no seat and is not kept; a kept seat is not replaced by a handed one', { timeout: 10_000 }, async () => {
  const { seatKeeper } = await seatTokens();
  assert.equal(typeof seatKeeper, 'function', 'src/ui/seattoken.js exports seatKeeper');
  // a guess: the room answers as to any newcomer
  const local = fakeStorage();
  await withBrowser({ local, session: fakeStorage() }, async () => {
    const room = makeRoom();
    const guess = open(room, { token: 'f'.repeat(32) });
    assert.ok(await until(() => guess.sockets[0] && guess.sockets[0].received.length > 0));
    assert.equal(guess.sockets[0].sent[0].token, 'f'.repeat(32));
    assert.deepEqual(guess.sockets[0].received.map((m) => m.t).filter((t) => t === 'welcome' || t === 'needName'), ['needName'], 'no seat, no host');
    assert.equal(local.map.size, 0, 'nothing handed over is kept before the server accepts it');
    guess.sockets[0].send(JSON.stringify({ t: 'join', name: 'Eve' }));
    const mp = await guess.joined;
    try {
      assert.deepEqual({ seat: mp.you.seat, isHost: mp.you.isHost }, { seat: 1, isHost: false }, 'an ordinary guest');
      guess.sockets[0].drop();
      assert.ok(await until(() => guess.sockets.length === 2 && mp.controller.net.status === 'connected'));
      assert.equal(guess.sockets[1].sent[0].token, mp.you.token, 'later hellos use the real token, not the made-up one');
    } finally {
      mp.conn.close();
      room.destroy();
    }
  });
  // a browser that already has a seat at this table keeps it when a token is handed to one of its pages
  await withBrowser({ local: fakeStorage(), session: fakeStorage() }, async () => {
    const room = makeRoom([{ human: true }, { open: true }, { open: true }]);
    const first = open(room);
    assert.ok(await until(() => first.sockets[0] && first.sockets[0].received.some((m) => m.t === 'needName')));
    first.sockets[0].send(JSON.stringify({ t: 'join', name: 'Ann' }));
    const ann = await first.joined;
    const again = open(room, { token: room.hostToken });
    const mp = await again.joined;
    try {
      assert.equal(again.sockets[0].sent[0].token, ann.you.token, 'the hello uses the seat this browser has');
      assert.deepEqual({ seat: mp.you.seat, isHost: mp.you.isHost }, { seat: ann.you.seat, isHost: false });
    } finally {
      mp.conn.close();
      ann.conn.close();
      room.destroy();
    }
  });
});

test('FLOW-2 a storage that works behaves as before: the saved token opens the seat on a later visit', { timeout: 10_000 }, async () => {
  const local = fakeStorage();
  await withBrowser({ local, session: fakeStorage() }, async () => {
    const room = makeRoom();
    local.map.set(`${PREFIX}mp.${CODE}`, JSON.stringify(room.hostToken)); // what the lobby saved
    const host = open(room);
    const mp = await host.joined;
    try {
      assert.equal(mp.you.isHost, true);
      assert.equal(host.sockets[0].sent[0].token, room.hostToken);
      if (mp.seat) assert.equal(mp.seat.kept, 'device');
      // a reload (another page of the same browser) gets the seat back from the saved token
      const reload = open(room);
      const mp2 = await reload.joined;
      assert.equal(mp2.you.isHost, true);
      assert.equal(mp.controller.net.status, 'closed', 'the older page is told that the seat was opened again');
      // the table closes: the saved token is forgotten
      room.destroy();
      assert.ok(await until(() => mp2.controller.net.status === 'closed'));
      assert.equal(local.map.has(`${PREFIX}mp.${CODE}`), false);
    } finally {
      mp.conn.close();
      room.destroy();
    }
  });
});

// ------------------------------------------------------------------ FLOW-4

// The regression test for FLOW-4 is the browser step in scripts/ui-mp-check.js (the guest is told, once). This one
// guards what app.js keys that message on: a guest page that is sent the end of a table that never started.
test('FLOW-4 a table closed before its first hand: what a guest page receives (the app says so from this)', { timeout: 10_000 }, async () => {
  // two pages are two browsers: the host's has the saved token, the guest's has no storage
  const room = makeRoom();
  const host = await withBrowser({ local: fakeStorage({ [`${PREFIX}mp.${CODE}`]: JSON.stringify(room.hostToken) }) }, () => open(room).joined);
  await withBrowser({}, async () => {
    assert.equal(host.you.isHost, true);
    const closes = [];
    const guestPage = open(room, { onClose: (code, text) => closes.push({ code, text }) });
    assert.ok(await until(() => guestPage.sockets[0] && guestPage.sockets[0].received.some((m) => m.t === 'needName')));
    guestPage.sockets[0].send(JSON.stringify({ t: 'join', name: 'Ann' }));
    const guest = await guestPage.joined;
    try {
      const over = [];
      guest.controller.on('gameOver', (d) => over.push(d));
      guest.controller.start();
      host.controller.end(); // waiting room > Close table
      assert.ok(await until(() => over.length === 1), 'the guest is sent gameOver');
      // app.js tells the guest 'The host closed the table.' on exactly this: over, never started
      assert.deepEqual({ over: guest.controller.info.over, started: guest.controller.info.started }, { over: true, started: false });
      // ... because nothing else can: there is no game, so no results sheet
      assert.equal(guest.controller.session, null);
      assert.equal(guest.controller.tableState(), null);
      assert.equal(guest.controller.phase, 'gameOver');
      // a minute later the server closes the room: an ordinary 'closed' for a guest who was already told
      room.destroy();
      assert.deepEqual(closes, [{ code: 4000, text: 'The table has closed.' }]);
    } finally {
      host.conn.close();
      guest.conn.close();
      room.destroy();
    }
  });
});

// ------------------------------------------------------------------ FLOW-6

test('FLOW-6 one signed format: a real minus, a plus, and no sign on what rounds to zero', () => {
  const f = format.fmtSigned;
  assert.equal(typeof f, 'function', 'format.js exports fmtSigned');
  assert.equal(f(-2000, 1), '−2,000');
  assert.equal(f(-20, 1), '−20');
  assert.equal(f(12.34, 1), '+12.3');
  assert.equal(f(480, 0), '+480');
  assert.equal(f(-13.4, 0), '−13');
  // the sign follows the rounded number: never '-0', '−0' or '+0'
  for (const [x, d] of [[0, 1], [-0, 1], [-0.04, 1], [0.04, 1], [-0.3, 0], [0.49, 0]]) assert.equal(f(x, d), '0', `${x} at ${d} decimals`);
  for (const x of [null, undefined, NaN, Infinity]) assert.equal(f(x), '–');
  for (const x of [-2000, -0.5, -1e-9, -13.4]) assert.equal(/-/.test(f(x, 1)), false, 'no ASCII hyphen as a minus');
});

test('FLOW-6 results sheet: Result and bb / 100 are signed the same way', () => {
  assert.equal(typeof dialogs.winrateTiles, 'function', 'dialogs.js exports winrateTiles');
  // a cash bust without rebuys on the first hand (the reviewer's case): both a real minus
  assert.deepEqual(dialogs.winrateTiles({ netBB: -20, bb100: -2000, hands: 1 }), [
    { label: 'Result', value: '−20 bb', tone: 'neg' },
    { label: 'bb / 100', value: '−2,000', tone: null },
  ]);
  // a winning session: both a plus
  assert.deepEqual(dialogs.winrateTiles({ netBB: 12.3, bb100: 12.3, hands: 100 }), [
    { label: 'Result', value: '+12.3 bb', tone: 'pos' },
    { label: 'bb / 100', value: '+12.3', tone: null },
  ]);
  // break-even: neither a sign nor a colour; no rate before the first hand
  assert.deepEqual(dialogs.winrateTiles({ netBB: 0, bb100: 0, hands: 4 }), [
    { label: 'Result', value: '0 bb', tone: null },
    { label: 'bb / 100', value: '0', tone: null },
  ]);
  assert.deepEqual(dialogs.winrateTiles({ netBB: 0, bb100: NaN, hands: 0 }), [{ label: 'Result', value: '0 bb', tone: null }]);
});

test('FLOW-6 Watch bots leaderboard: the result and the rate are signed the same way', () => {
  assert.equal(typeof overlay.leaderboardResult, 'function', 'overlay.js exports leaderboardResult');
  // the verifier's two rows: before, '−2 bb' beside '-13 bb/100' and '+72 bb' beside '480 bb/100'
  assert.deepEqual(overlay.leaderboardResult({ netBB: -2, bb100: -13.3, hands: 15 }), { net: '−2 bb', tone: 'neg', rate: '−13 bb/100' });
  assert.deepEqual(overlay.leaderboardResult({ netBB: 72, bb100: 480, hands: 15 }), { net: '+72 bb', tone: 'pos', rate: '+480 bb/100' });
  // what rounds to zero has no sign, and no colour
  assert.deepEqual(overlay.leaderboardResult({ netBB: 0.5, bb100: 0.3, hands: 150 }), { net: '+0.5 bb', tone: 'pos', rate: '0 bb/100' });
  assert.deepEqual(overlay.leaderboardResult({ netBB: -0.04, bb100: -0.02, hands: 200 }), { net: '0 bb', tone: 'zero', rate: '0 bb/100' });
  // one hand is not a rate; a seat without numbers yet shows a plain zero
  assert.deepEqual(overlay.leaderboardResult({ netBB: -1, bb100: -100, hands: 1 }), { net: '−1 bb', tone: 'neg', rate: '' });
  assert.deepEqual(overlay.leaderboardResult({}), { net: '0 bb', tone: 'zero', rate: '' });
  assert.deepEqual(overlay.leaderboardResult(null), { net: '0 bb', tone: 'zero', rate: '' });
});
