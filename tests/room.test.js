// Multiplayer Room: privacy, fairness and seat management, driven by fake connections and a manual clock.
//
// Every message the room sends to any client goes through the Checker, which compares it with the server's ground
// truth at the moment it is sent: other players' hole cards only when tabled, `yourTurn` only to the acting seat,
// hand records with the recipient's own and the showdown cards only, no bot reasoning / coach material anywhere,
// tokens only in the recipient's own `welcome`, and every chip on the table accounted for.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Room, recordFor, TIMING, CryptoRNG, randomRoomCode, randomToken } from '../src/net/room.js';
import { sanitizeRoomRequest, PROTOCOL_VERSION, CLOSE, CLIENT_TYPES, LIMITS, ROOM_CODE_ALPHABET } from '../src/net/protocol.js';
import { Session, payoutsFor } from '../src/game/session.js';
import { createBot } from '../src/bots/brain.js';
import { RNG } from '../src/core/rng.js';

const CODE = 'TEST23';
const HOST = { human: true, name: 'You' };
const OPEN = { open: true };
const bot = (botId, extra = {}) => ({ name: botId, botId, ...extra });

// ------------------------------------------------------------------ deterministic clock

function manualScheduler(start = 1_000_000) {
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
      const t = { id: ++id, at: now + Math.max(0, Number(ms) || 0), fn };
      q.push(t);
      return t.id;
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
    get size() {
      return q.length;
    },
  };
}

// ------------------------------------------------------------------ privacy checker

const FORBIDDEN_KEYS = new Set(['reason', 'mix', 'tag', 'advice', 'grade', 'graded', 'seed', 'deck', 'rng', 'evRng', 'drillDepth', 'saveState']);
const INFO_SEAT_KEYS = new Set(['seat', 'kind', 'name', 'connected', 'sittingOut', 'away', 'leaving', 'waitingForBB', 'botId', 'avatar', 'short', 'style', 'tier']);
const BOT_TYPE_KEYS = ['botId', 'avatar', 'short', 'style', 'tier'];

function walk(x, path, fn) {
  if (Array.isArray(x)) x.forEach((v, i) => walk(v, `${path}[${i}]`, fn));
  else if (x && typeof x === 'object') {
    for (const [k, v] of Object.entries(x)) {
      const p = path ? `${path}.${k}` : k;
      fn(k, v, p);
      walk(v, p, fn);
    }
  }
}

class Checker {
  constructor(room) {
    this.room = room;
    this.violations = [];
    this.count = 0;
    this.byType = {};
    this.tabledSeen = new Map(); // recipient seat -> other players' tabled hands seen
    this.botStatesSeen = 0;
    this.ownCardsSeen = 0;
    // hand number -> seat -> { token, hole }: who was dealt which cards, recorded when the hand is dealt. Own-card
    // checks compare against this (not against the live engine seat, which a newcomer may inherit).
    this.dealt = new Map();
  }

  /** Record the deal of the hand that just started (called right after Room._deal). */
  recordDeal() {
    const room = this.room;
    const h = room.session && room.session.hand;
    if (!h || this.dealt.has(h.number)) return;
    const m = new Map();
    room.session.game.players.forEach((p, i) => {
      if (p.inHand && p.hole.length === 2) m.set(i, { token: room.seats[i].token, hole: [...p.hole] });
    });
    this.dealt.set(h.number, m);
  }

  fail(text) {
    if (this.violations.length < 20) this.violations.push(text);
  }

  coach(r) {
    const st = r >= 0 ? this.room.seats[r] : null;
    return !!st && (st.kind === 'host' || (st.kind === 'human' && !!this.room.options.guestCoach));
  }

  check(cl, msg) {
    this.count++;
    this.byType[msg.t] = (this.byType[msg.t] || 0) + 1;
    try {
      this._check(cl, msg);
    } catch (err) {
      this.fail(`${msg.t} to ${cl.label}: ${err.message}`);
    }
  }

  _check(cl, msg) {
    const room = this.room;
    const rc = room.clients.get(cl.id);
    const r = rc ? rc.seat : -1;
    walk(msg, '', (k, v, path) => {
      assert.ok(!FORBIDDEN_KEYS.has(k), `forbidden key ${path}`);
      if (k === 'token') assert.ok(msg.t === 'welcome' && path === 'you.token', `token at ${path}`);
      if (k === 'hole') assert.ok(msg.t === 'yourTurn' && path === 'view.hole', `hole cards at ${path}`);
      if (k === 'cards') assert.ok(/^state\.seats\[\d+\]\.cards$/.test(path), `cards at ${path}`);
      if (k === 'heroHand') assert.equal(v, null, 'hand-strength labels are never sent');
      if (k === 'handId') assert.ok(typeof v === 'string' && v.startsWith(`${room.handNonce}:`), `handId ${v} is not the room's`);
    });
    if (msg.t === 'welcome') {
      assert.equal(msg.you.seat, r, 'welcome seat = the seat the room bound');
      assert.equal(msg.you.token, r >= 0 ? room.seats[r].token : null, 'own token only');
      assert.equal(msg.you.coach, this.coach(r), 'coach flag');
      assert.equal(msg.you.isHost, r >= 0 && room.seats[r].kind === 'host');
    }
    if (msg.info) this.checkInfo(msg.info);
    if (msg.state) {
      assert.equal(cl.seat, r, 'the client knows its seat (from welcome)');
      this.checkState(msg.state, r);
    }
    if (msg.t === 'yourTurn') this.checkYourTurn(msg, r, cl);
    if (msg.t === 'handEnd') this.checkRecord(msg.record, r);
    if (msg.t === 'action') {
      assert.deepEqual(Object.keys(msg.rec).sort(), ['action', 'event', 'seat', 'street']);
      assert.ok(Object.keys(msg.rec.action).every((k) => k === 'type' || k === 'amount'), 'action keys');
    }
    if (msg.t === 'turn') {
      const t = room.turn;
      assert.ok(t && t.id === msg.turn && t.seat === msg.seat, 'turn = the room turn');
      assert.equal(msg.deadline, t.deadline);
    }
    if (msg.t === 'game') assert.ok(!('seats' in msg.cfg), 'the public cfg has names, not seat configs');
  }

  checkInfo(info) {
    const room = this.room;
    const mystery = !!room.options.hideBotTypes && !info.over;
    assert.equal(info.seats.length, room.seats.length);
    for (const s of info.seats) {
      for (const k of Object.keys(s)) assert.ok(INFO_SEAT_KEYS.has(k), `info seat key ${k}`);
      if (s.kind !== 'bot' || mystery) for (const k of BOT_TYPE_KEYS) assert.ok(!(k in s), `info seat ${s.seat} has ${k}`);
    }
  }

  checkState(state, r) {
    const room = this.room;
    const s = room.session;
    const g = s.game;
    const h = g.hand;
    assert.equal(state.heroSeat, r);
    assert.equal(state.spectating, r < 0);
    assert.equal(state.preAction, null);
    assert.equal(state.canUndo, false);
    assert.equal(state.legal !== null, r >= 0 && state.toAct === r, 'legal actions only for the seat to act');
    assert.equal(state.seats.length, g.players.length);
    const live = state.seats.filter((x) => x.inHand && !x.folded).length;
    const tabled = !!(state.result && state.result.showdown);
    const coach = this.coach(r);
    const mystery = !!room.options.hideBotTypes && !state.over;
    for (const x of state.seats) {
      const p = g.players[x.seat];
      if (x.botState !== null) {
        assert.ok(coach, `bot state of seat ${x.seat} sent to a recipient without the coach`);
        this.botStatesSeen++;
      }
      if (mystery && room.seats[x.seat].kind === 'bot') {
        assert.equal(x.botId, null, 'Mystery: bot id hidden');
        assert.equal(x.style, '');
        assert.equal(x.tier, null);
        assert.equal(x.botState, null);
      }
      const kind = room.seats[x.seat].kind;
      assert.equal(x.human, kind === 'host' || kind === 'human', 'human flag');
      assert.equal(x.open, kind === 'open', 'open flag');
      if (x.cards === null) {
        assert.ok(!h || !p.inHand, `seat ${x.seat} is dealt in but has no cards`);
        continue;
      }
      assert.ok(h && p.inHand, `cards for seat ${x.seat}, not dealt in`);
      if (x.seat === r) {
        // entitlement, not equality with the engine: these must be the cards dealt to THIS person in this hand.
        // The first state of a hand is broadcast by the deal itself (a connected player is required to deal), so
        // recording at first sight captures who was seated when the cards were dealt.
        if (!this.dealt.has(h.number)) this.recordDeal();
        const d = this.dealt.get(h.number);
        const mine = d && d.get(r);
        assert.ok(mine, `seat ${r} shown cards of hand ${h.number}, which it was not dealt`);
        assert.equal(mine.token, room.seats[r].token, `seat ${r}'s new occupant shown the previous occupant's cards`);
        assert.deepEqual(x.cards, mine.hole, 'own cards are the ones dealt');
        this.ownCardsSeen++;
        continue;
      }
      if (x.cards[0] === -1) {
        assert.deepEqual(x.cards, [-1, -1]);
        continue;
      }
      assert.ok(tabled && x.inHand && !x.folded && live > 1, `seat ${x.seat}'s cards shown to seat ${r} without a showdown`);
      assert.deepEqual(x.cards, p.hole, 'tabled cards are the real ones');
      this.tabledSeen.set(r, (this.tabledSeen.get(r) || 0) + 1);
    }
    if (state.result && state.result.scores) {
      for (const k of Object.keys(state.result.scores)) {
        const x = state.seats[Number(k)];
        assert.ok(tabled && x.inHand && !x.folded, `a score for seat ${k}, not at showdown`);
      }
    }
    // every chip is accounted for: stacks (with reserved chips) + the pot = buy-ins - cash-outs
    const running = state.handNumber > 0 && !state.result;
    const total = state.seats.reduce((a, x) => a + x.stack + (running ? x.contributed : 0), 0);
    assert.equal(total, room.chipAudit().expected, 'visible chips = the ledger');
  }

  checkYourTurn(msg, r, cl) {
    const room = this.room;
    const t = room.turn;
    const g = room.session.game;
    assert.ok(r >= 0, 'yourTurn to a client without a seat');
    assert.equal(cl.seat, r);
    assert.ok(t && t.human && t.seat === r && t.id === msg.turn, 'yourTurn only for the current turn of this seat');
    assert.equal(room.session.toAct, r);
    assert.equal(msg.view.seat, r);
    assert.deepEqual(msg.view.hole, g.players[r].hole);
    assert.deepEqual(msg.legal, msg.view.legal);
    assert.ok(!msg.view.handId.includes(String(g.id)), 'no engine id');
  }

  checkRecord(record, r) {
    const room = this.room;
    const truth = room.session.history.find((x) => x.number === record.number);
    assert.ok(truth, 'record of a real hand');
    const shown = new Set(record.result && record.result.showdown ? Object.keys(record.result.scores).map(Number) : []);
    record.holes.forEach((hc, i) => {
      if (!hc.length) return;
      assert.ok(i === r || shown.has(i), `record shows seat ${i}'s cards to seat ${r}`);
      assert.deepEqual(hc, truth.holes[i]);
    });
    if (r >= 0 && truth.holes[r] && truth.holes[r].length) assert.deepEqual(record.holes[r], truth.holes[r], 'own cards in the record');
    for (const d of record.decisions) for (const k of Object.keys(d)) assert.ok(['seat', 'street', 'action', 'event', 'human'].includes(k), `decision key ${k}`);
  }
}

// ------------------------------------------------------------------ fake transport

let connSeq = 0;

class FakeConn {
  constructor(T, label) {
    this.T = T;
    this.label = label;
    this.id = `${label}#${++connSeq}`;
    this.log = [];
    this.closed = null;
    this.gone = false;
    this.seat = -1;
    this.token = null;
    this.onMsg = null;
    this.inSay = 0;
  }

  // room -> client
  send(obj) {
    if (this.closed || this.gone) {
      this.T.checker.fail(`${obj && obj.t} sent to ${this.label} after the connection ended`);
      return;
    }
    const m = JSON.parse(JSON.stringify(obj));
    if (m.t === 'welcome') {
      this.seat = m.you.seat;
      this.token = m.you.token;
    }
    this.T.checker.check(this, m);
    this.log.push(m);
    if (this.onMsg) {
      try {
        this.onMsg(m);
      } catch (err) {
        this.T.checker.fail(`client ${this.label} handler: ${err.stack}`);
      }
    }
  }

  close(code, reason) {
    if (this.closed) return;
    this.closed = { code, reason };
    // like the server: the transport's close event reaches the room later
    this.T.sch.schedule(() => this.T.room.removeClient(this), 0);
  }

  hello(token) {
    this.T.room.addClient(this);
    return this.say({ t: 'hello', v: PROTOCOL_VERSION, room: CODE, ...(token ? { token } : {}) });
  }

  /** client -> room; returns the messages this client received while the room handled it. */
  say(m) {
    const k = this.log.length;
    this.inSay++;
    try {
      this.T.room.onMessage(this, m);
    } finally {
      this.inSay--;
    }
    return this.log.slice(k);
  }

  /** The network went away (the room hears about it through removeClient). */
  drop() {
    this.gone = true;
    this.T.room.removeClient(this);
  }

  all(t) {
    return this.log.filter((m) => m.t === t);
  }

  last(t) {
    for (let i = this.log.length - 1; i >= 0; i--) if (!t || this.log[i].t === t) return this.log[i];
    return null;
  }
}

// ------------------------------------------------------------------ table + players

function makeTable({ seats, mode = 'cash', options = {}, cfg = {}, seed = 1, pace = 1, hostName = 'Hana' }) {
  const req = sanitizeRoomRequest({ name: hostName, cfg: { mode, seats, ...cfg }, options });
  assert.ok(req.ok, req.text);
  const sch = manualScheduler();
  const T = { sch, logs: [], players: [], req };
  T.room = new Room({ code: CODE, cfg: req.cfg, options: req.options, hostName: req.hostName, scheduler: sch, now: () => sch.now, rng: new RNG(seed), pace, log: (...a) => T.logs.push(a.map((x) => (x && x.stack) || String(x)).join(' ')) });
  T.checker = new Checker(T.room);
  const deal = T.room._deal.bind(T.room);
  T.room._deal = (...a) => {
    const out = deal(...a);
    T.checker.recordDeal();
    return out;
  };
  T.conn = (label, token) => {
    const c = new FakeConn(T, label);
    c.hello(token);
    return c;
  };
  return T;
}

function healthy(T) {
  if (T.checker.violations.length) throw new Error(`privacy/consistency violation: ${T.checker.violations.join('\n')}`);
  if (T.logs.length) throw new Error(`the room logged an error: ${T.logs[0]}`);
  const a = T.room.chipAudit();
  if (!a.ok) throw new Error(`chip ledger out of balance: ${JSON.stringify(a)}`);
}

/** Run the clock until pred() holds (checking the invariants after every step). */
function run(T, pred, maxSteps = 3_000_000) {
  let steps = 0;
  healthy(T);
  while (!pred()) {
    if (!T.sch.runNext()) throw new Error(`stalled (nothing scheduled): hands ${T.room.session && T.room.session.handsPlayed}, info ${JSON.stringify(T.room.info.seats)}`);
    healthy(T);
    if (++steps > maxSteps) throw new Error('too many steps');
  }
  return steps;
}

/** Run until nothing is scheduled any more. */
function drain(T, maxSteps = 100_000) {
  let steps = 0;
  while (T.sch.runNext()) {
    healthy(T);
    if (++steps > maxSteps) throw new Error('does not settle');
  }
}

function snap(room) {
  const s = room.session;
  if (!s) return 'no session';
  const g = s.game;
  const h = g.hand;
  return JSON.stringify([g.players.map((p) => [p.stack, p.bet, p.contributed, p.folded, p.allIn]), h ? [h.number, h.events.length, h.toAct, h.street] : null, room.turn && room.turn.id, s.decisions.length]);
}

function randomLegal(L, rng) {
  const r = rng.next();
  if (r < 0.12) return { type: L.toCall > 0 ? 'fold' : 'check' };
  if (r < 0.6 || !L.canRaise) return r < 0.95 ? { type: L.toCall > 0 ? 'call' : 'check' } : { type: 'allin' };
  if (r < 0.93) {
    const span = L.maxRaiseTo - L.minRaiseTo;
    const amount = span <= 0 ? L.maxRaiseTo : L.minRaiseTo + (rng.next() < 0.7 ? rng.int(Math.floor(span / 4) + 1) : rng.int(span + 1));
    return { type: rng.next() < 0.5 ? 'raise' : 'bet', amount };
  }
  return { type: 'allin' };
}

/** Tighter play (longer tournaments): folds a lot facing bets, small raises, rare all-ins. */
function tightLegal(L, rng) {
  const r = rng.next();
  if (L.toCall > 0) {
    if (r < 0.45) return { type: 'fold' };
    if (r < 0.85 || !L.canRaise) return { type: 'call' };
    if (r < 0.99) return { type: 'raise', amount: Math.min(L.maxRaiseTo, L.minRaiseTo) };
    return { type: 'allin' };
  }
  if (r < 0.75 || !L.canRaise) return { type: 'check' };
  return { type: 'bet', amount: Math.min(L.maxRaiseTo, L.minRaiseTo + rng.int(L.minRaiseTo + 1)) };
}

const CALM = { timeout: 0, stale: 0, illegal: 0, foreign: 0, disconnect: 0, sitOut: 0, delay: [200, 1500] };
const CHAOS = { timeout: 0.03, stale: 0.03, illegal: 0.03, foreign: 0.03, disconnect: 0.012, sitOut: 0.004, delay: [200, 6000] };

/** A human at the table: random legal play plus, by policy, timeouts, stale / foreign / illegal acts, drops. */
class Player {
  constructor(T, name, seed, policy = CALM) {
    this.T = T;
    this.name = name;
    this.rng = new RNG(seed);
    this.P = { ...CALM, ...policy };
    this.conn = null;
    this.token = null;
    this.seat = -1;
    this.auto = true; // answer yourTurn by itself
    this.join = true; // answer needName with join
    this.allowErrors = new Set();
    this.expectSeat = null;
    this.comeback = false;
    this.bustedAt = null;
    this.gen = 0; // bumped when the player leaves: plans made before no longer apply
    this.st = { yourTurns: 0, acts: 0, stale: 0, illegal: 0, foreign: 0, timeouts: 0, drops: 0, resumes: 0, resumedWithCards: 0, sitOuts: 0, afterBust: 0, turnsAfterBust: 0, lateAway: 0 };
    this.received = 0; // messages over every connection of this player (a reconnect starts a new connection log)
    T.players.push(this);
  }

  get room() {
    return this.T.room;
  }

  /** Schedule fn(conn) unless this connection has been replaced or closed in the meantime. */
  later(fn, ms) {
    const c = this.conn;
    const gen = this.gen;
    this.T.sch.schedule(() => {
      if (c && c === this.conn && !c.closed && !c.gone && gen === this.gen) fn(c);
    }, ms);
  }

  leave() {
    this.gen++;
    this.comeback = false;
    return this.say({ t: 'leave' });
  }

  connect(token = this.token) {
    const c = new FakeConn(this.T, this.name);
    c.onMsg = (m) => {
      if (c === this.conn) this.onMsg(c, m);
    };
    this.conn = c;
    this.comeback = false;
    c.hello(token);
    return c;
  }

  drop() {
    if (!this.conn) return;
    this.conn.drop();
    this.conn = null;
    this.st.drops++;
  }

  say(m) {
    return this.conn.say(m);
  }

  onMsg(c, m) {
    this.received++;
    if (this.bustedAt !== null) this.st.afterBust++;
    switch (m.t) {
      case 'welcome':
        if (this.expectSeat !== null) {
          if (m.you.seat !== this.expectSeat) this.T.checker.fail(`${this.name} came back to seat ${m.you.seat}, not ${this.expectSeat}`);
          this.expectSeat = null;
        }
        this.seat = m.you.seat;
        if (m.you.token) this.token = m.you.token;
        this.maybeComeBack(m.info);
        break;
      case 'needName':
        if (this.join) this.later((cc) => cc.say({ t: 'join', name: this.name }), 100 + this.rng.int(400));
        break;
      case 'yourTurn':
        this.st.yourTurns++;
        if (this.bustedAt !== null) this.st.turnsAfterBust++;
        if (this.auto) this.decide(m);
        break;
      case 'turn':
        this.maybeForeign(m);
        break;
      case 'hand':
        if (m.resume) {
          this.st.resumes++;
          const me = m.state.seats[this.seat];
          if (me && me.cards && me.cards[0] >= 0) this.st.resumedWithCards++;
        } else this.maybeDropOrSitOut();
        break;
      case 'room':
        this.maybeComeBack(m.info);
        break;
      case 'toast':
        if (m.kind === 'bad' && / finished /.test(m.text) && this.bustedAt === null) this.bustedAt = this.room.session.handsPlayed;
        break;
      case 'error':
        if (!c.inSay && !this.allowErrors.has(m.code)) this.T.checker.fail(`unexpected error to ${this.name}: ${m.code} ${m.text}`);
        break;
      default:
    }
  }

  decide(m) {
    if (this.rng.next() < this.P.timeout) {
      this.st.timeouts++;
      return; // let the clock run out
    }
    const [lo, hi] = this.P.delay;
    this.later((c) => this.actNow(c, m), lo + this.rng.int(hi - lo + 1));
  }

  actNow(c, m) {
    const room = this.room;
    const L = m.legal;
    const before = snap(room);
    // A Sit & Go player who says "sit out" is away at once: the room checks or folds the turn they were thinking
    // about, so the action planned before that arrives late and is refused like any other stale one.
    if (room.seats[this.seat].away && (!room.turn || room.turn.id !== m.turn)) {
      this.st.lateAway++;
      expectStale(c.say({ t: 'act', turn: m.turn, action: { type: 'fold' } }), before, room, `${this.name} acts after going away`);
      return;
    }
    const roll = this.rng.next();
    if (roll < this.P.stale) {
      this.st.stale++;
      const resp = c.say({ t: 'act', turn: this.rng.next() < 0.5 ? m.turn + 1 + this.rng.int(3) : Math.max(0, m.turn - 1 - this.rng.int(3)), action: { type: 'fold' } });
      expectStale(resp, before, room, `${this.name} stale id`);
      this.later((cc) => this.actNow(cc, m), 50 + this.rng.int(500)); // still our turn: now properly
      return;
    }
    if (roll < this.P.stale + this.P.illegal) {
      this.st.illegal++;
      const resp = c.say({ t: 'act', turn: m.turn, action: L.toCall > 0 ? { type: 'check' } : { type: 'call' } });
      assert.equal(resp[0] && resp[0].t, 'error', 'illegal action: an error');
      assert.equal(resp[0].code, 'illegal_action');
      assert.equal(resp[1] && resp[1].t, 'yourTurn', 'then the same turn again');
      assert.equal(resp[1].turn, m.turn);
      assert.equal(snap(room), before, 'an illegal action changes nothing');
      return; // the repeated yourTurn is answered through onMsg
    }
    const resp = c.say({ t: 'act', turn: m.turn, action: (this.P.play || randomLegal)(L, this.rng) });
    assert.ok(!resp.some((x) => x.t === 'error'), `legal action of ${this.name} (seat ${this.seat}, turn ${m.turn}) refused: ${JSON.stringify(resp.find((x) => x.t === 'error'))}; room turn ${JSON.stringify(room.turn)}, seat ${JSON.stringify(room.seats[this.seat])}`);
    assert.ok(resp.some((x) => x.t === 'action' && x.rec.seat === this.seat && x.human === true), 'the action is broadcast');
    this.st.acts++;
  }

  maybeForeign(m) {
    if (m.seat === this.seat || this.rng.next() >= this.P.foreign) return;
    this.later((c) => {
      const before = snap(this.room);
      const resp = c.say({ t: 'act', turn: m.turn, action: { type: this.rng.next() < 0.5 ? 'fold' : 'call' } });
      expectStale(resp, before, this.room, `${this.name} foreign act`);
      this.st.foreign++;
    }, 10 + this.rng.int(300));
  }

  maybeDropOrSitOut() {
    if (this.rng.next() < this.P.disconnect) {
      this.later(() => {
        this.expectSeat = this.seat;
        this.drop();
        this.T.sch.schedule(() => this.connect(this.token), 500 + this.rng.int(40_000));
      }, this.rng.int(8000));
    } else if (this.seat >= 0 && this.rng.next() < this.P.sitOut) {
      this.later((c) => {
        c.say({ t: 'sitOut', on: true });
        this.st.sitOuts++;
      }, this.rng.int(5000));
    }
  }

  maybeComeBack(info) {
    const me = info && this.seat >= 0 ? info.seats[this.seat] : null;
    if (!me || this.comeback || this.P.stayAway) return;
    if (!(me.sittingOut || me.away) || me.leaving) return;
    this.comeback = true;
    this.later((c) => {
      this.comeback = false;
      c.say({ t: 'sitOut', on: false });
    }, 3000 + this.rng.int(17_000));
  }
}

function expectStale(resp, before, room, what) {
  assert.equal(resp.length, 1, `${what}: exactly one reply (${resp.map((x) => x.t)})`);
  assert.equal(resp[0].t, 'error', what);
  assert.equal(resp[0].code, 'stale_turn', what);
  assert.equal(snap(room), before, `${what}: nothing changed`);
}

function sum(T, k) {
  return T.players.reduce((a, p) => a + p.st[k], 0);
}

// ------------------------------------------------------------------ the tests

test('privacy invariants on every message: 300+ cash hands, 3 humans (random, stale, foreign, illegal, timeouts, drops) + 3 bots + a spectator', () => {
  const T = makeTable({ seats: [HOST, OPEN, OPEN, bot('tilter'), bot('mirror'), bot('fish')], cfg: { smallBlind: 1, bigBlind: 2, startingStack: 200 }, options: { timer: 30 }, seed: 101 });
  const host = new Player(T, 'Hana', 1, CHAOS);
  host.connect(T.room.hostToken);
  const ann = new Player(T, 'Ann', 2, CHAOS);
  ann.connect();
  const bob = new Player(T, 'Bob', 3, CHAOS);
  bob.connect();
  run(T, () => ann.seat >= 0 && bob.seat >= 0);
  assert.equal(host.seat, 0);
  assert.deepEqual([ann.seat, bob.seat].sort(), [1, 2]);
  const spec = new Player(T, 'Sam', 4, { ...CHAOS, foreign: 0.05 });
  spec.connect();
  assert.equal(spec.seat, -1, 'no seat left: a spectator');
  assert.equal(spec.conn.last('welcome').you.token, null);

  const r0 = host.say({ t: 'start' });
  assert.ok(!r0.some((m) => m.t === 'error'));
  run(T, () => T.room.session.handsPlayed >= 300);

  const st = Object.fromEntries(Object.keys(host.st).map((k) => [k, sum(T, k)]));
  for (const k of ['acts', 'stale', 'illegal', 'foreign', 'timeouts', 'drops', 'resumes', 'resumedWithCards']) assert.ok(st[k] > 0, `exercised ${k}: ${JSON.stringify(st)}`);
  assert.ok(T.checker.count > 30_000, `checked ${T.checker.count} messages`);
  assert.ok((T.checker.tabledSeen.get(-1) || 0) > 0, 'the spectator saw tabled hands');
  assert.ok(T.checker.botStatesSeen > 0, 'the host (coach) received bot states');
  assert.ok(T.checker.ownCardsSeen > 1000);
  // over all their connections: the monkey reconnects them, and each reconnect starts a new connection log
  for (const p of [ann, bob, spec]) assert.ok(p.received > 1000, `${p.name} kept receiving (${p.received} messages)`);
  healthy(T);
});

test('stale and foreign actions are rejected and change nothing; illegal actions get the same turn back', () => {
  // before the start: no turn at all
  const T = makeTable({ seats: [HOST, OPEN, OPEN, bot('callbot')], options: { timer: 0 }, seed: 7 });
  const host = new Player(T, 'Hana', 1);
  const ann = new Player(T, 'Ann', 2);
  const bob = new Player(T, 'Bob', 3);
  for (const p of [host, ann, bob]) p.auto = false;
  host.connect(T.room.hostToken);
  ann.connect();
  bob.connect();
  run(T, () => ann.seat >= 0 && bob.seat >= 0);
  expectStale(ann.say({ t: 'act', turn: 0, action: { type: 'fold' } }), snap(T.room), T.room, 'act before the start');
  const watcher = T.conn('Wes'); // no open seat left: watches
  host.say({ t: 'start' });

  let checked = 0;
  let belowMin = 0;
  for (let round = 0; round < 25; round++) {
    run(T, () => T.room.turn && T.room.turn.human && T.room.session.toAct === T.room.turn.seat && [host, ann, bob].some((p) => p.seat === T.room.turn.seat && p.conn.last('yourTurn') && p.conn.last('yourTurn').turn === T.room.turn.id));
    const t = T.room.turn;
    const owner = [host, ann, bob].find((p) => p.seat === t.seat);
    const others = [host, ann, bob].filter((p) => p !== owner);
    const yt = owner.conn.last('yourTurn');
    const before = snap(T.room);
    for (const o of others) expectStale(o.say({ t: 'act', turn: t.id, action: { type: 'call' } }), before, T.room, 'foreign act');
    expectStale(watcher.say({ t: 'act', turn: t.id, action: { type: 'fold' } }), before, T.room, 'spectator act');
    expectStale(owner.say({ t: 'act', turn: t.id + 1, action: { type: 'fold' } }), before, T.room, 'future turn id');
    if (t.id > 0) expectStale(owner.say({ t: 'act', turn: t.id - 1, action: { type: 'fold' } }), before, T.room, 'old turn id');
    // illegal: check facing a bet / call with nothing to call / a raise below the minimum
    const L = yt.legal;
    const bad = [L.toCall > 0 ? { type: 'check' } : { type: 'call' }];
    if (L.canRaise && L.minRaiseTo - 1 > yt.view.currentBet && L.minRaiseTo - 1 < L.maxRaiseTo) {
      bad.push({ type: 'raise', amount: L.minRaiseTo - 1 });
      belowMin++;
    }
    for (const action of bad) {
      const resp = owner.say({ t: 'act', turn: t.id, action });
      assert.deepEqual(resp.map((m) => m.t), ['error', 'yourTurn'], JSON.stringify(action));
      assert.equal(resp[0].code, 'illegal_action');
      assert.equal(resp[1].turn, t.id, 'the same turn again');
      assert.equal(snap(T.room), before);
    }
    // the legal action goes through once; the same message again is stale
    const legal = { t: 'act', turn: t.id, action: { type: L.toCall > 0 ? 'call' : 'check' } };
    const ok = owner.say(legal);
    assert.ok(ok.some((m) => m.t === 'action' && m.rec.seat === owner.seat));
    const after = snap(T.room);
    expectStale(owner.say(legal), after, T.room, 'replayed act');
    checked++;
  }
  assert.equal(checked, 25);
  assert.ok(belowMin > 0, 'raises below the minimum were tried');
  // no clock: nothing is scheduled while a human thinks
  run(T, () => T.room.turn && T.room.turn.human);
  drain(T);
  assert.ok(T.room.turn && T.room.turn.human, 'still waiting for the human');
  assert.equal(T.room.turn.deadline, null);
  healthy(T);
});

test('timeouts: auto check/fold, two in a row sit a cash player out (chips reserved), coming back deals them in again', () => {
  const T = makeTable({ seats: [HOST, OPEN, bot('callbot'), bot('callbot')], options: { timer: 15 }, cfg: { startingStack: 300 }, seed: 3 });
  const host = new Player(T, 'Hana', 1);
  host.connect(T.room.hostToken);
  const ann = new Player(T, 'Ann', 2, { stayAway: true });
  ann.auto = false;
  ann.connect();
  run(T, () => ann.seat === 1);
  host.say({ t: 'start' });

  const timeOut = (k) => {
    run(T, () => ann.conn.all('yourTurn').length >= k);
    const yt = ann.conn.last('yourTurn');
    assert.equal(yt.deadline - yt.now, 15_000);
    assert.equal(yt.timeLeft, 15_000);
    const t0 = T.sch.now;
    const expected = yt.legal.toCall === 0 ? 'check' : 'fold';
    run(T, () => !T.room.turn || T.room.turn.id !== yt.turn);
    assert.equal(T.sch.now - t0, 15_000, 'auto-acted exactly at the deadline');
    const act = host.conn.all('action').at(-1);
    assert.equal(act.rec.seat, 1);
    assert.equal(act.rec.action.type, expected);
  };
  timeOut(1);
  assert.ok(host.conn.all('toast').some((m) => m.kind === 'warn' && m.text === 'Ann ran out of time'));
  assert.equal(T.room.seats[1].sittingOut, false);
  timeOut(2);
  assert.ok(host.conn.all('toast').some((m) => m.kind === 'warn' && m.text === 'Ann is sitting out'));
  assert.equal(T.room.seats[1].sittingOut, true);
  assert.equal(host.conn.last('room').info.seats[1].sittingOut, true);

  // from the next hand: not dealt in, the chips wait in `reserved` (and are shown in the state)
  const hn = T.room.session.hand.number;
  run(T, () => T.room.session.hand.number > hn);
  const p1 = T.room.session.game.players[1];
  assert.equal(p1.inHand, false);
  assert.equal(p1.stack, 0);
  const reserved = T.room.seats[1].reserved;
  assert.ok(reserved > 0);
  const s1 = ann.conn.last('hand').state.seats[1];
  assert.equal(s1.stack, reserved);
  assert.equal(s1.sittingOut, true);
  assert.equal(s1.cards, null);
  // a few hands without Ann
  const hn2 = T.room.session.hand.number;
  run(T, () => T.room.session.hand.number >= hn2 + 3);
  assert.equal(ann.conn.all('yourTurn').length, 2);
  // back: the big blind passed her while she was out, so she is dealt in when it reaches her seat, with the same chips
  ann.say({ t: 'sitOut', on: false });
  assert.equal(host.conn.last('room').info.seats[1].sittingOut, false);
  assert.equal(T.room.seats[1].owesBlind, true);
  assert.equal(host.conn.last('room').info.seats[1].waitingForBB, true);
  const hn3 = T.room.session.hand.number;
  run(T, () => T.room.session.game.players[1].inHand);
  const back = T.room.session.hand;
  assert.ok(back.number - hn3 <= 3, `back within one orbit (${back.number - hn3} hands)`);
  assert.equal(back.bb, 1, 'she comes back in the big blind');
  assert.equal(T.room.seats[1].reserved, 0);
  assert.equal(T.room.seats[1].owesBlind, false);
  assert.equal(p1.stack + p1.contributed, reserved);
  healthy(T);
});

test('Sit & Go: two timeouts make a player away (hands checked or folded, no turn sent); "I am back" gives the turn back', () => {
  const T = makeTable({ mode: 'tournament', seats: [HOST, OPEN, bot('callbot'), bot('callbot')], cfg: { startingStack: 1500 }, options: { timer: 15 }, seed: 4 });
  const host = new Player(T, 'Hana', 1);
  host.connect(T.room.hostToken);
  const ann = new Player(T, 'Ann', 2, { stayAway: true });
  ann.auto = false;
  ann.connect();
  run(T, () => ann.seat === 1);
  host.say({ t: 'start' });

  // the clock runs out twice in a row: away (a Sit & Go has no sitting out: she is still dealt in and pays blinds)
  for (let k = 1; k <= 2; k++) {
    run(T, () => ann.conn.all('yourTurn').length >= k);
    const yt = ann.conn.last('yourTurn');
    run(T, () => !T.room.turn || T.room.turn.id !== yt.turn);
  }
  assert.equal(T.room.seats[1].away, true);
  assert.equal(T.room.seats[1].sittingOut, false);
  assert.ok(host.conn.all('toast').some((m) => m.kind === 'warn' && m.text === 'Ann is away'));
  assert.equal(ann.conn.last('room').info.seats[1].away, true, 'her own client is told (it shows "I am back")');

  // away: her turns are played for her quickly, and she is not asked
  const acted = () => host.conn.all('action').filter((m) => m.rec.seat === 1).length;
  const a0 = acted();
  let t0 = null;
  run(T, () => {
    const t = T.room.turn;
    if (t && t.human && t.seat === 1 && t0 === null) t0 = { id: t.id, at: T.sch.now };
    return acted() >= a0 + 3;
  });
  assert.equal(ann.conn.all('yourTurn').length, 2, 'an away player gets no yourTurn');
  assert.ok(t0 !== null);
  assert.equal(T.room.session.game.players[1].inHand || T.room.session.game.players[1].stack > 0, true, 'still in the tournament');
  const auto = host.conn.all('action').filter((m) => m.rec.seat === 1).slice(a0);
  assert.ok(auto.every((m) => m.rec.action.type === 'check' || m.rec.action.type === 'fold'), 'only checks and folds for an away player');

  // back between her turns: the next turn is hers again, with the full clock
  ann.say({ t: 'sitOut', on: false });
  assert.equal(T.room.seats[1].away, false);
  assert.equal(host.conn.last('room').info.seats[1].away, false);
  run(T, () => ann.conn.all('yourTurn').length >= 3);
  let yt = ann.conn.last('yourTurn');
  assert.equal(yt.timeLeft, 15_000);
  let resp = ann.say({ t: 'act', turn: yt.turn, action: { type: yt.legal.toCall > 0 ? 'call' : 'check' } });
  assert.ok(resp.some((m) => m.t === 'action' && m.rec.seat === 1 && m.human === true), 'she plays her own hand again');

  // away while it is her own turn (a raw client: the app offers this only as "I am back"): the turn is played for
  // her after AWAY_MS, and the action she had planned is refused as stale and changes nothing
  run(T, () => ann.conn.all('yourTurn').length >= 4);
  yt = ann.conn.last('yourTurn');
  ann.say({ t: 'sitOut', on: true });
  assert.equal(T.room.seats[1].away, true);
  const at = T.sch.now;
  run(T, () => !T.room.turn || T.room.turn.id !== yt.turn);
  assert.equal(T.sch.now - at, TIMING.AWAY_MS, 'played for her after the away delay');
  expectStale(ann.say({ t: 'act', turn: yt.turn, action: { type: 'fold' } }), snap(T.room), T.room, 'the action planned before going away');

  // back exactly while the room is about to play her turn: the same turn comes back to her
  run(T, () => T.room.turn && T.room.turn.human && T.room.turn.seat === 1);
  const pending = T.room.turn.id;
  const n = ann.conn.all('yourTurn').length;
  const backAt = T.sch.now;
  resp = ann.say({ t: 'sitOut', on: false });
  assert.equal(ann.conn.all('yourTurn').length, n + 1, 'the turn is sent to her');
  assert.equal(ann.conn.last('yourTurn').turn, pending, 'the same turn');
  T.sch.advance(5 * TIMING.AWAY_MS);
  healthy(T);
  assert.equal(T.sch.now - backAt, 5 * TIMING.AWAY_MS);
  assert.equal(T.room.turn && T.room.turn.id, pending, 'and the away timer no longer plays it for her');
  resp = ann.say({ t: 'act', turn: pending, action: { type: ann.conn.last('yourTurn').legal.toCall > 0 ? 'call' : 'check' } });
  assert.ok(resp.some((m) => m.t === 'action' && m.rec.seat === 1 && m.human === true));
  healthy(T);
});

test('disconnect and resume with the token: own hole cards come back, the same turn goes on; grace auto-act; replaced', () => {
  const T = makeTable({ seats: [HOST, OPEN, bot('callbot'), bot('callbot')], options: { timer: 30 }, seed: 5 });
  const host = new Player(T, 'Hana', 1);
  host.connect(T.room.hostToken);
  const ann = new Player(T, 'Ann', 2);
  ann.auto = false;
  ann.connect();
  run(T, () => ann.seat === 1);
  const token = ann.token;
  assert.match(token, /^[0-9a-f]{32}$/);
  host.say({ t: 'start' });
  run(T, () => ann.conn.all('yourTurn').length >= 1);
  const yt = ann.conn.last('yourTurn');
  const hole = T.room.session.game.players[1].hole.slice();

  ann.drop();
  assert.equal(host.conn.last('room').info.seats[1].connected, false);
  T.sch.advance(TIMING.GRACE_MS - 500);
  assert.equal(T.room.turn.id, yt.turn, 'within the grace nothing happens');
  const c2 = ann.connect(token);
  const types = c2.log.map((m) => m.t);
  assert.deepEqual(types.slice(0, 4), ['welcome', 'game', 'hand', 'turn'], types.join());
  assert.equal(c2.log[0].you.seat, 1);
  assert.equal(c2.log[0].you.token, token);
  assert.equal(c2.log[2].resume, true);
  assert.deepEqual(c2.log[2].state.seats[1].cards, hole, 'own hole cards come back');
  const yt2 = c2.last('yourTurn');
  assert.equal(yt2.turn, yt.turn, 'the same turn');
  assert.equal(yt2.deadline, yt.deadline, 'the clock was not reset');
  assert.deepEqual(yt2.view.hole, hole);
  assert.equal(host.conn.last('room').info.seats[1].connected, true);
  const resp = ann.say({ t: 'act', turn: yt.turn, action: { type: yt.legal.toCall > 0 ? 'call' : 'check' } });
  assert.ok(resp.some((m) => m.t === 'action' && m.rec.seat === 1));

  // gone for longer than the grace: auto check/fold
  run(T, () => ann.conn.all('yourTurn').length >= 1 && ann.conn.last('yourTurn').turn !== yt.turn);
  const yt3 = ann.conn.last('yourTurn');
  ann.drop();
  const t0 = T.sch.now;
  run(T, () => !T.room.turn || T.room.turn.id !== yt3.turn);
  assert.equal(T.sch.now - t0, TIMING.GRACE_MS);
  const auto = host.conn.all('action').at(-1);
  assert.equal(auto.rec.seat, 1);
  assert.equal(auto.rec.action.type, yt3.legal.toCall === 0 ? 'check' : 'fold');
  assert.equal(T.room.seats[1].timeouts, 1);

  // the same seat opened twice: the newest connection wins
  const a1 = ann.connect(token);
  ann.allowErrors.add('replaced');
  const a2 = new FakeConn(T, 'Ann-tab2');
  a2.hello(token);
  assert.equal(a1.last('error').code, 'replaced');
  assert.deepEqual(a1.closed, { code: CLOSE.REPLACED, reason: 'Opened somewhere else' });
  assert.equal(a2.log[0].t, 'welcome');
  assert.equal(a2.log[0].you.seat, 1);
  assert.equal(T.room.seats[1].connId, a2.id);
  // an unknown token is just a newcomer
  const x = new FakeConn(T, 'guess');
  x.hello('0'.repeat(32));
  assert.notEqual(x.log[0].t, 'welcome' && x.log[0].you && x.log[0].you.seat === 1);
  assert.equal(x.seat, -1);
  healthy(T);
});

test('Sit & Go to completion: unfilled seats removed, eliminations, busted humans keep watching, standings', () => {
  const schedule = [
    [10, 20, 0],
    [15, 30, 0],
    [25, 50, 5],
    [50, 100, 10],
    [75, 150, 20],
    [150, 300, 40],
    [300, 600, 75],
  ];
  const T = makeTable({ mode: 'tournament', seats: [OPEN, OPEN, OPEN, HOST, bot('tag'), bot('nit'), bot('station')], cfg: { startingStack: 1500, handsPerLevel: 6, schedule }, options: { timer: 15 }, seed: 9 });
  const SNG = { ...CHAOS, disconnect: 0.01, sitOut: 0.01, delay: [200, 3000], play: tightLegal };
  const host = new Player(T, 'Hana', 1, SNG);
  host.connect(T.room.hostToken);
  assert.equal(host.seat, 3);
  const ann = new Player(T, 'Ann', 2, SNG);
  ann.connect();
  const bob = new Player(T, 'Bob', 3, SNG);
  bob.connect();
  run(T, () => ann.seat >= 0 && bob.seat >= 0);
  assert.deepEqual([ann.seat, bob.seat].sort(), [0, 1]);
  host.say({ t: 'start' });
  // seat 2 nobody took is gone; the host moved from seat 3 to seat 2 (a fresh welcome says so)
  assert.equal(host.seat, 2);
  assert.equal(host.conn.last('welcome').you.token, host.token);
  const game = host.conn.last('game').cfg;
  assert.equal(game.size, 6);
  assert.deepEqual([...game.names.slice(0, 2)].sort(), ['Ann', 'Bob']);
  assert.equal(game.names[2], 'Hana');
  assert.deepEqual(game.payouts, payoutsFor(6));
  assert.ok(T.room.seats.every((s) => s.kind !== 'open'));
  // nobody can join a running Sit & Go: a late visitor watches
  const late = new Player(T, 'Late', 4);
  late.connect();
  assert.equal(late.seat, -1);
  assert.equal(late.conn.log[0].t, 'welcome');

  run(T, () => T.room.over, 5_000_000);
  // a player the chaos monkey had just disconnected comes back after the end: the resume replays the result
  for (const p of [host, ann, bob, late]) if (!p.conn) p.connect();
  const standings = host.conn.last('gameOver').standings;
  assert.equal(standings.length, 6);
  // competition ranking: players who bust on the same hand with equal starting stacks share a place (1,2,2,4...)
  const places = standings.map((x) => x.place);
  assert.equal(places[0], 1);
  places.forEach((pl, i) => assert.equal(pl, 1 + places.filter((q) => q < pl).length, `place ${pl} at ${i}`));
  assert.equal(standings[0].chips, 6 * 1500, 'the winner has every chip');
  const prizes = standings.map((x) => x.prize);
  if (new Set(places).size === places.length) assert.deepEqual(prizes, payoutsFor(6).concat([0, 0, 0, 0, 0, 0]).slice(0, 6));
  assert.ok(Math.abs(prizes.reduce((a, b) => a + b, 0) - 1) < 1e-9, 'the prizes add up to the pool');
  for (const p of [host, ann, bob, late]) assert.equal(p.conn.all('gameOver').length, 1, `${p.name} got the result`);
  // busted humans: told privately ('bad'), never asked to act again, kept receiving the table
  const busted = [host, ann, bob].filter((p) => p.bustedAt !== null);
  assert.ok(busted.length >= 2, 'humans busted');
  for (const p of busted) {
    assert.equal(p.st.turnsAfterBust, 0, `${p.name} acted after busting`);
    const place = standings.find((x) => x.seat === p.seat).place;
    assert.ok(place > 1);
    assert.ok(p.st.afterBust > 0, `${p.name} kept watching`);
  }
  assert.ok(T.room.session.handsPlayed >= 15, `${T.room.session.handsPlayed} hands`);
  assert.ok(T.checker.count > 2000, `${T.checker.count} messages checked`);
  // the room closes a minute after the end
  host.allowErrors.add('over');
  assert.equal(late.say({ t: 'join', name: 'x' })[0].code, 'over');
  T.sch.advance(TIMING.CLOSE_AFTER_OVER_MS);
  assert.ok(T.room.destroyed);
  for (const p of [host, ann, bob, late]) assert.equal(p.conn.closed && p.conn.closed.code, CLOSE.ROOM_CLOSED);
});

test('cash seats: join mid-game (dealt in on the big blind), leave and kick between hands, sit out and back, the ledger balances', () => {
  const T = makeTable({ seats: [HOST, OPEN, OPEN, OPEN, bot('callbot'), bot('callbot')], options: { timer: 30 }, cfg: { startingStack: 500, smallBlind: 5, bigBlind: 10 }, seed: 11 });
  const host = new Player(T, 'Hana', 1);
  host.connect(T.room.hostToken);
  const ann = new Player(T, 'Ann', 2);
  ann.connect();
  run(T, () => ann.seat === 1);
  // before the start a duplicate name gets a suffix, control characters are dropped
  const dup = new Player(T, '‮Ann\u0007', 3);
  dup.connect();
  run(T, () => dup.seat === 2);
  assert.equal(T.room.seats[2].name, 'Ann 2');
  // ... and a guest leaving before the start frees the seat
  dup.leave();
  assert.equal(dup.seat, -1);
  assert.equal(T.room.seats[2].kind, 'open');
  assert.equal(T.room.seats[2].token, null);
  host.say({ t: 'start' });
  assert.equal(T.room.ledger.buyIns, 4 * 500);

  // Bob arrives during hand 2: seated now, dealt in when the big blind reaches his seat (no free hands)
  run(T, () => T.room.session.hand && T.room.session.hand.number === 2 && !T.room.session.isHandOver());
  const bob = new Player(T, 'Bob', 4);
  bob.connect();
  run(T, () => bob.seat >= 0);
  assert.equal(bob.seat, 2);
  assert.equal(T.room.seats[2].pendingJoin, true);
  assert.equal(T.room.seats[2].owesBlind, true);
  assert.equal(T.room.session.game.players[2].inHand, false);
  assert.equal(T.room.session.game.players[2].name, 'Bob');
  const g = T.room.session.game;
  run(T, () => g.players[2].inHand);
  assert.ok(T.room.session.hand.number <= 2 + 6, `dealt in within one orbit (hand ${T.room.session.hand.number})`);
  assert.equal(T.room.session.hand.bb, 2, 'Bob comes in on the big blind');
  assert.equal(g.players[2].stack + g.players[2].contributed, 500);
  assert.equal(T.room.seats[2].buyIns, 500);
  assert.equal(T.room.ledger.buyIns, T.room.seats.reduce((a, st) => a + st.buyIns, 0), 'every buy-in is on the ledger');
  assert.equal(T.room.session.tracker.players[2].name, 'Bob');

  // Ann leaves on her turn: auto-folded at once, watches, the seat opens after the hand and her chips leave
  run(T, () => T.room.turn && T.room.turn.human && T.room.turn.seat === 1 && T.room.session.game.players[1].inHand);
  const handOfLeave = T.room.session.hand.number;
  const annToken = ann.token;
  ann.leave();
  assert.equal(ann.seat, -1, 'Ann watches now');
  assert.equal(ann.conn.last('welcome').you.token, null);
  assert.equal(host.conn.last('room').info.seats[1].leaving, true);
  run(T, () => !T.room.turn || T.room.turn.seat !== 1);
  assert.ok(['fold', 'check'].includes(host.conn.all('action').at(-1).rec.action.type));
  run(T, () => T.room.session.hand.number > handOfLeave);
  const annChips = T.room.ledger.cashOuts;
  assert.ok(annChips >= 0);
  assert.equal(T.room.seats[1].kind, 'open');
  assert.equal(g.players[1].stack, 0);
  assert.equal(g.players[1].inHand, false);
  // the old link no longer opens the seat
  const back = new FakeConn(T, 'Ann-again');
  back.hello(annToken);
  assert.equal(back.log[0].t, 'needName');

  // Cleo takes the free seat; then sits out (chips reserved) and comes back
  // Cleo only checks or folds: she keeps her chips for the sit-out below
  const cleo = new Player(T, 'Cleo', 5, { stayAway: true, play: (L) => ({ type: L.toCall > 0 ? 'fold' : 'check' }) });
  cleo.connect();
  run(T, () => cleo.seat >= 0);
  assert.equal(cleo.seat, 1);
  run(T, () => T.room.session.game.players[1].inHand);
  cleo.say({ t: 'sitOut', on: true });
  let hn = T.room.session.hand.number;
  run(T, () => T.room.session.hand.number > hn);
  assert.equal(g.players[1].inHand, false);
  assert.ok(T.room.seats[1].reserved > 0);
  assert.equal(cleo.conn.last('hand').state.seats[1].stack, T.room.seats[1].reserved);
  assert.equal(T.room.seats[1].owesBlind, true, 'her small blind went dead while she sat out');
  cleo.say({ t: 'sitOut', on: false });
  run(T, () => g.players[1].inHand);
  assert.equal(T.room.session.hand.bb, 1, 'back on the big blind');
  assert.equal(T.room.seats[1].reserved, 0);

  // the host removes Bob: closed with 4001, token revoked, the seat opens after the hand, chips cashed out
  const bobToken = bob.token;
  const cashOutsBefore = T.room.ledger.cashOuts;
  bob.allowErrors.add('kicked');
  host.say({ t: 'kick', seat: 2 });
  assert.equal(bob.conn.last('error').code, 'kicked');
  assert.deepEqual(bob.conn.closed, { code: CLOSE.KICKED, reason: 'Removed by the host' });
  assert.ok(host.conn.all('toast').some((m) => m.text === 'Bob was removed by the host'));
  hn = T.room.session.hand.number;
  run(T, () => T.room.session.hand.number > hn);
  assert.equal(T.room.seats[2].kind, 'open');
  assert.ok(T.room.ledger.cashOuts > cashOutsBefore, 'Bob cashed out');
  const bobAgain = new FakeConn(T, 'Bob-again');
  bobAgain.hello(bobToken);
  assert.equal(bobAgain.log[0].t, 'needName', 'a revoked token does not reopen the seat');
  // what the host cannot remove
  for (const seat of [0, 4, 2]) assert.equal(host.say({ t: 'kick', seat })[0].code, 'not_allowed');
  // the host stepping away keeps the room going (cash: sitting out); back with sitOut off
  host.P.stayAway = true;
  host.leave();
  assert.equal(T.room.seats[0].kind, 'host');
  assert.equal(T.room.seats[0].sittingOut, true);
  hn = T.room.session.hand.number;
  run(T, () => T.room.session.hand.number > hn + 1);
  assert.equal(g.players[0].inHand, false);
  const hostOwes = T.room.seats[0].owesBlind;
  host.say({ t: 'sitOut', on: false });
  hn = T.room.session.hand.number;
  run(T, () => g.players[0].inHand);
  if (hostOwes) assert.equal(T.room.session.hand.bb, 0, 'the host comes back on the big blind');
  else assert.equal(T.room.session.hand.number, hn + 1);
  const a = T.room.chipAudit();
  assert.ok(a.ok);
  assert.equal(a.inPlay + a.reserved, a.buyIns - a.cashOuts);
  healthy(T);
});

/** Watch seat `i` at every deal: was it owing a blind just before, and is it dealt in / posting? */
function watchEntries(T, i, onDeal = () => {}) {
  const stats = { hands: 0, dealt: 0, posted: 0, owedEntries: 0, badEntries: 0 };
  const deal = T.room._deal;
  let last = 0;
  let owed = false; // the seat owed a blind after some earlier deal and has not been dealt in since
  T.room._deal = (...a) => {
    const out = deal(...a);
    const h = T.room.session && T.room.session.hand;
    if (out && h && h.number !== last) {
      last = h.number;
      stats.hands++;
      if (T.room.session.game.players[i].inHand) {
        stats.dealt++;
        if (h.sb === i || h.bb === i) stats.posted++;
        if (owed) {
          stats.owedEntries++;
          if (h.bb !== i) stats.badEntries++;
        }
        owed = false;
      }
      if (T.room.seats[i].owesBlind) owed = true;
      onDeal(h);
    }
    return out;
  };
  return stats;
}

const checkFold = (L) => ({ type: L.toCall > 0 ? 'fold' : 'check' });

test('blind dodging: sitting out exactly when a blind is due saves nothing (she is never dealt in again for free)', () => {
  const T = makeTable({ seats: [HOST, OPEN, OPEN, bot('callbot'), bot('callbot')], options: { timer: 30 }, cfg: { startingStack: 1000, smallBlind: 5, bigBlind: 10 }, seed: 21 });
  const host = new Player(T, 'Hana', 1, { play: checkFold });
  host.connect(T.room.hostToken);
  const ann = new Player(T, 'Ann', 2, { play: checkFold, stayAway: true });
  ann.connect();
  run(T, () => ann.seat === 1);
  const bob = new Player(T, 'Bob', 3, { play: checkFold });
  bob.connect();
  run(T, () => bob.seat === 2);
  // the dodger reads the coming hand's blinds and sits out whenever she would post one
  const stats = watchEntries(T, 1, () => {
    const active = T.room.seats.map((st, k) => k === 1 || (st.kind !== 'open' && !st.sittingOut));
    const next = T.room.session.game.previewBlinds(active);
    const due = next && (next.sb === 1 || next.bb === 1);
    if (due !== T.room.seats[1].sittingOut) ann.say({ t: 'sitOut', on: due });
  });
  const bobStats = watchEntries(T, 2);
  host.say({ t: 'start' });
  run(T, () => stats.hands >= 150);
  assert.equal(stats.badEntries, 0);
  assert.ok(stats.dealt <= 5, `dealt into ${stats.dealt} hands (only before her first missed blind)`);
  assert.equal(bobStats.dealt, 150, 'the honest player plays every hand');
  assert.ok(bobStats.posted >= 2 * Math.floor(150 / 4) - 2, `Bob posted ${bobStats.posted} blinds`);
  healthy(T);
});

test('sitting out at random: every return after a missed blind is on the big blind, and honest breaks cost at most an orbit', () => {
  const T = makeTable({ seats: [HOST, OPEN, bot('callbot'), bot('tag'), bot('callbot')], options: { timer: 30 }, cfg: { startingStack: 5000, smallBlind: 5, bigBlind: 10 }, seed: 5 });
  const host = new Player(T, 'Hana', 1, { play: checkFold });
  host.connect(T.room.hostToken);
  const ann = new Player(T, 'Ann', 2, { play: checkFold, stayAway: true });
  ann.connect();
  run(T, () => ann.seat === 1);
  const rng = new RNG(99);
  let waitStart = null;
  let longestWait = 0;
  const stats = watchEntries(T, 1, (h) => {
    const st = T.room.seats[1];
    if (!st.sittingOut && !T.room.session.game.players[1].inHand) waitStart ??= h.number;
    else if (waitStart !== null) {
      longestWait = Math.max(longestWait, h.number - waitStart);
      waitStart = null;
    }
    if (rng.next() < 0.2) ann.say({ t: 'sitOut', on: !st.sittingOut });
  });
  host.say({ t: 'start' });
  run(T, () => stats.hands >= 250);
  assert.ok(stats.owedEntries >= 5, `the rule was exercised (${stats.owedEntries} returns after a missed blind)`);
  assert.equal(stats.badEntries, 0, 'never back for free');
  assert.ok(longestWait <= 5, `back within one orbit of asking (longest wait ${longestWait} hands)`);
  healthy(T);
});

test('waiting for the big blind never stalls a table: with nobody else playing, a newcomer comes straight in', () => {
  const T = makeTable({ seats: [HOST, OPEN, bot('callbot'), bot('callbot')], options: { timer: 30 }, cfg: { startingStack: 1000 }, seed: 8 });
  const host = new Player(T, 'Hana', 1, { play: checkFold });
  host.connect(T.room.hostToken);
  host.say({ t: 'start' });
  run(T, () => T.room.session.handsPlayed >= 3);
  host.say({ t: 'sitOut', on: true });
  run(T, () => T.room.waiting);
  const hn = T.room.session.hand.number;
  const ann = new Player(T, 'Ann', 2, { play: checkFold });
  ann.connect();
  run(T, () => T.room.session.game.players[1].inHand);
  assert.equal(T.room.session.hand.number, hn + 1, 'dealt in at once: there was no game to dodge blinds in');
  assert.equal(T.room.seats[1].owesBlind, false);
  healthy(T);
});

test('a removed player cannot come back from the same address for a while; idle newcomers never keep friends from a seat', () => {
  const T = makeTable({ seats: [HOST, OPEN, OPEN, bot('callbot')], options: { timer: 30 }, seed: 4 });
  const host = new Player(T, 'Hana', 1);
  host.connect(T.room.hostToken);
  const at = (label, ip) => {
    const c = new FakeConn(T, label);
    c.ip = ip;
    c.hello();
    return c;
  };
  const named = (c) => c.log.some((m) => m.t === 'needName');
  const troll = at('Troll', '10.0.0.5');
  assert.ok(named(troll));
  troll.say({ t: 'join', name: 'Troll' });
  assert.equal(troll.seat, 1);
  host.say({ t: 'kick', seat: 1 });
  assert.equal(troll.closed.code, CLOSE.KICKED);
  // straight back from the same address: refused before taking a seat
  const again = at('Troll-again', '10.0.0.5');
  assert.equal(again.last('error').code, 'kicked');
  assert.equal(again.closed.code, CLOSE.KICKED);
  assert.equal(T.room.seats[1].kind, 'open');
  // someone else is welcome
  const ann = at('Ann', '10.0.0.6');
  ann.say({ t: 'join', name: 'Ann' });
  assert.equal(ann.seat, 1);
  // the ban lapses
  T.sch.advance(TIMING.KICK_BAN_MS);
  const later = at('Troll-later', '10.0.0.5');
  assert.ok(named(later) && !later.closed);
  later.drop();

  // sixteen connections that never choose a name do not count as spectators ...
  const idle = Array.from({ length: LIMITS.maxSpectators }, (_, k) => at(`idle${k}`, '10.0.0.9'));
  assert.ok(idle.every((c) => named(c) && !c.closed));
  assert.equal(T.room.info.spectators, 0);
  // ... so a friend still reaches the open seat
  const friend = at('Friend', '10.0.0.7');
  assert.ok(named(friend));
  friend.say({ t: 'join', name: 'Friend' });
  assert.equal(friend.seat, 2);
  // after PENDING_MS they become spectators (the table is full now): watching, still connected
  T.sch.advance(TIMING.PENDING_MS);
  assert.equal(T.room.info.spectators, LIMITS.maxSpectators);
  assert.ok(idle.every((c) => !c.closed));
  // no seat and no place to watch: refused
  const late = at('Late', '10.0.0.8');
  assert.equal(late.last('error').code, 'room_full');
  assert.equal(late.closed.code, CLOSE.ROOM_FULL);
  // a newcomer who still has not chosen a name when places run out is let go after PENDING_MS
  host.say({ t: 'kick', seat: 2 });
  const slow = at('Slow', '10.0.0.10');
  assert.ok(named(slow));
  T.sch.advance(TIMING.PENDING_MS);
  assert.equal(slow.closed && slow.closed.code, CLOSE.ROOM_FULL);
  healthy(T);
});

test("a newcomer in a just-vacated cash seat never sees the previous occupant's cards (leave and kick)", () => {
  for (const how of ['leave', 'kick']) {
    const T = makeTable({ seats: [HOST, OPEN, bot('callbot')], options: { timer: 0 }, cfg: { startingStack: 200, smallBlind: 1, bigBlind: 2 }, seed: 3 });
    const host = T.conn('host', T.room.hostToken);
    const ann = T.conn('ann');
    ann.say({ t: 'join', name: 'Ann' });
    const reply = (c, play) => (m) => {
      if (m.t !== 'yourTurn') return;
      T.sch.schedule(() => {
        if (T.room.turn && T.room.turn.id === m.turn && !c.gone) c.say({ t: 'act', turn: m.turn, action: play(m.legal) });
      }, 0);
    };
    host.onMsg = reply(host, (L) => (L.canRaise ? { type: 'raise', amount: L.minRaiseTo } : { type: L.toCall > 0 ? 'call' : 'check' }));
    ann.onMsg = reply(ann, (L) => ({ type: L.toCall > 0 ? 'fold' : 'check' }));
    host.say({ t: 'start' });
    const g = () => T.room.session.game;
    // a finished hand in which Ann was dealt in and her cards were never shown
    run(T, () => {
      const h = T.room.session && T.room.session.hand;
      const p = h && g().players[1];
      return !!(h && h.finished && T.room._endedHand === h.number && p.inHand && !(h.result.showdown && !p.folded));
    });
    const hand = T.room.session.hand.number;
    const annCards = [...g().players[1].hole];
    assert.equal(annCards.length, 2);
    if (how === 'leave') ann.say({ t: 'leave' });
    else host.say({ t: 'kick', seat: 1 });
    // the host steps away: nobody can be dealt in, so the table waits with that hand on the felt and seat 1 open
    host.drop();
    run(T, () => T.room.seats[1].kind === 'open' && T.room.waiting);
    assert.equal(T.room.session.hand.number, hand, 'the finished hand is still the current one');
    const bob = T.conn('bob');
    bob.say({ t: 'join', name: 'Bob' });
    assert.equal(bob.seat, 1, `${how}: Bob took the vacated seat`);
    const states = bob.log.filter((m) => m.state && m.state.handNumber === hand).map((m) => m.state);
    assert.ok(states.length > 0, 'Bob was sent the table');
    for (const st of states) {
      assert.equal(st.seats[1].cards, null, `${how}: no cards for Bob's seat in hand ${hand}`);
      assert.equal(st.heroInHand, false);
    }
    assert.ok(!JSON.stringify(bob.log).includes(JSON.stringify(annCards)), `${how}: Ann's cards never reach Bob`);
    healthy(T);
  }
});

test('before the start: kick frees the seat, the host cannot leave, start needs two players', () => {
  const T = makeTable({ seats: [HOST, OPEN], seed: 2 });
  const host = new Player(T, 'Hana', 1);
  host.connect(T.room.hostToken);
  assert.equal(host.say({ t: 'start' })[0].code, 'not_enough_players');
  assert.equal(host.leave()[0].code, 'not_allowed');
  assert.equal(host.say({ t: 'pause', on: true })[0].code, 'not_started');
  const ann = new Player(T, 'Ann', 2);
  ann.connect();
  run(T, () => ann.seat === 1);
  ann.allowErrors.add('kicked');
  host.say({ t: 'kick', seat: 1 });
  assert.equal(ann.conn.closed.code, CLOSE.KICKED);
  assert.equal(T.room.seats[1].kind, 'open');
  const ann2 = new Player(T, 'Ann', 3);
  ann2.connect(ann.token);
  run(T, () => ann2.seat === 1);
  assert.notEqual(ann2.token, ann.token, 'a fresh token');
  assert.deepEqual(ann2.say({ t: 'join', name: 'again' }).map((m) => m.code), ['already_seated']);
  const r = host.say({ t: 'start' });
  assert.ok(r.some((m) => m.t === 'game'));
  assert.equal(host.say({ t: 'start' })[0].code, 'already_started');
});

test('host-only commands are rejected from guests, spectators and newcomers; pause and end', () => {
  const T = makeTable({ seats: [HOST, OPEN, bot('callbot'), bot('fish')], options: { timer: 30 }, seed: 4 });
  const host = new Player(T, 'Hana', 1);
  host.connect(T.room.hostToken);
  const ann = new Player(T, 'Ann', 2);
  ann.connect();
  run(T, () => ann.seat === 1);
  const spec = T.conn('spec'); // no open seat: spectator
  const fresh = new FakeConn(T, 'fresh');
  T.room.addClient(fresh); // no hello yet
  for (const c of [ann.conn, spec]) {
    for (const m of [{ t: 'music', track: 0 }, { t: 'start' }, { t: 'pause', on: true }, { t: 'kick', seat: 1 }, { t: 'end' }]) {
      const resp = c.say(m);
      assert.equal(resp.length, 1);
      assert.equal(resp[0].code, 'not_host', `${c.label} ${m.t}`);
    }
  }
  assert.equal(fresh.say({ t: 'start' })[0].code, 'bad_message', 'hello first');
  assert.equal(T.room.started, false);
  host.say({ t: 'start' });
  // pause: the hand in progress finishes, then nothing is dealt
  run(T, () => T.room.session.hand && T.room.session.hand.number === 2 && !T.room.session.isHandOver());
  host.say({ t: 'pause', on: true });
  assert.equal(ann.conn.last('pause').paused, true);
  drain(T);
  assert.equal(T.room.session.hand.number, 2);
  assert.ok(T.room.session.isHandOver());
  host.say({ t: 'pause', on: false });
  run(T, () => T.room.session.hand.number === 3);
  // end: standings for everyone, then closed
  host.say({ t: 'end' });
  for (const c of [host.conn, ann.conn, spec]) {
    const go = c.last('gameOver');
    assert.equal(go.ended, true);
    assert.equal(go.standings.length, 4);
    assert.deepEqual(go.standings.map((x) => x.place), [1, 2, 3, 4]);
    assert.equal(go.standings.reduce((a, x) => a + x.net, 0), 0, 'cash: the results sum to zero');
  }
  assert.equal(host.conn.last('room').info.over, true);
  assert.equal(ann.say({ t: 'act', turn: T.room.turnSeq, action: { type: 'fold' } })[0].code, 'stale_turn');
  assert.equal(ann.say({ t: 'sitOut', on: true })[0].code, 'over');
  drain(T);
  assert.ok(T.room.destroyed);
  assert.equal(spec.closed.code, CLOSE.ROOM_CLOSED);
  healthy(T);
});

test('Mystery bots: types hidden from every message (even from the host) until the game is over', () => {
  const requested = ['tag', 'fish', 'maniac', 'tilter'];
  const T = makeTable({ seats: [HOST, OPEN, ...requested.map((id) => bot(id))], options: { hideBotTypes: true, timer: 30 }, seed: 21 });
  const host = new Player(T, 'Hana', 1);
  host.connect(T.room.hostToken);
  const ann = new Player(T, 'Ann', 2);
  ann.connect();
  run(T, () => ann.seat === 1);
  // the room shuffled the bots over the bot seats; seats named after bots got neutral names
  assert.deepEqual(T.room.seats.slice(2).map((s) => s.def.id).sort(), [...requested].sort());
  for (const st of T.room.seats.slice(2)) assert.ok(!requested.includes(st.name.toLowerCase()), st.name);
  host.say({ t: 'start' });
  assert.ok(!JSON.stringify(host.conn.last('game')).match(/botId|tilter|maniac/));
  run(T, () => T.room.session.handsPlayed >= 40);
  assert.equal(T.checker.botStatesSeen, 0, 'no bot state while hidden');
  host.say({ t: 'end' });
  const info = ann.conn.last('room').info;
  assert.equal(info.over, true);
  info.seats.slice(2).forEach((s, k) => assert.equal(s.botId, T.room.seats[k + 2].def.id, 'revealed at the end'));
  const last = ann.conn.last('update').state;
  assert.ok(last.seats.slice(2).every((s) => s.botId));
  healthy(T);
});

test('hello: version, room code, spectator limit, hello twice, names', () => {
  const T = makeTable({ seats: [HOST, OPEN, bot('callbot')], seed: 6 });
  const v = new FakeConn(T, 'old');
  T.room.addClient(v);
  v.say({ t: 'hello', v: PROTOCOL_VERSION + 1, room: CODE });
  assert.equal(v.log[0].code, 'version');
  assert.equal(v.closed.code, CLOSE.VERSION);
  const w = new FakeConn(T, 'wrong');
  T.room.addClient(w);
  w.say({ t: 'hello', v: PROTOCOL_VERSION, room: 'ZZZZZZ' });
  assert.equal(w.log[0].code, 'no_room');
  assert.equal(w.closed.code, CLOSE.NO_ROOM);
  const host = new Player(T, 'Hana', 1);
  host.connect(T.room.hostToken);
  assert.equal(host.say({ t: 'hello', v: PROTOCOL_VERSION, room: CODE })[0].code, 'bad_message');
  // a name is sanitised: bidi/control characters removed, 20 characters at most
  const n = T.conn('n');
  assert.equal(n.log[0].t, 'needName');
  n.say({ t: 'join', name: '  ‮Zo\u0000e   the\tgreat and powerful wizard of poker ' });
  assert.equal(T.room.seats[1].name, 'Zoe the great and po');
  // spectators (including newcomers still choosing a name) are limited
  const watchers = [];
  for (let i = 0; i < LIMITS.maxSpectators; i++) watchers.push(T.conn(`w${i}`));
  assert.ok(watchers.every((c) => !c.closed));
  const extra = T.conn('extra');
  assert.equal(extra.log[0].code, 'room_full');
  assert.equal(extra.closed.code, CLOSE.ROOM_FULL);
  // a seated player is never refused (the older connection of that seat is replaced)
  host.allowErrors.add('replaced');
  const again = T.conn('host-again', T.room.hostToken);
  assert.equal(again.log[0].t, 'welcome');
  assert.equal(again.log[0].you.isHost, true);
  healthy(T);
});

test('fuzz: 5,000 random and garbage messages never throw, never leak, never corrupt the game', () => {
  const T = makeTable({ seats: [HOST, OPEN, OPEN, bot('tag'), bot('fish'), bot('callbot')], options: { timer: 30 }, cfg: { startingStack: 300 }, seed: 31 });
  const host = new Player(T, 'Hana', 1, { delay: [200, 2000] });
  host.connect(T.room.hostToken);
  const ann = new Player(T, 'Ann', 2, { delay: [200, 2000] });
  ann.connect();
  const bob = new Player(T, 'Bob', 3, { delay: [200, 2000] });
  bob.connect();
  run(T, () => ann.seat >= 0 && bob.seat >= 0);
  host.say({ t: 'start' });
  const spec = T.conn('spec');
  const pending = new FakeConn(T, 'pending');
  T.room.addClient(pending);
  const rng = new RNG(99);
  const anyValue = (d = 0) => {
    const r = rng.int(16);
    if (d > 2) return rng.int(3) - 1;
    switch (r) {
      case 0:
        return null;
      case 1:
        return undefined;
      case 2:
        return rng.next() < 0.5;
      case 3:
        return [0, -1, 1.5, 2 ** 53, -(2 ** 60), 1e308, NaN, Infinity, -0][rng.int(9)];
      case 4:
        return rng.int(1000);
      case 5:
        return 'x'.repeat(rng.int(3) === 0 ? 5000 : rng.int(30));
      case 6:
        return ['', 'TEST23', 'test23', 'AAAAAA', '\u0000‮', '🂡'.repeat(30), '__proto__', 'constructor'][rng.int(8)];
      case 7:
        return Array.from({ length: rng.int(5) }, () => anyValue(d + 1));
      case 8:
        return JSON.parse('{"__proto__": {"polluted": true}, "t": "act"}');
      case 9:
        return { type: ['fold', 'check', 'call', 'bet', 'raise', 'allin', 'cheat', ''][rng.int(8)], amount: anyValue(d + 1) };
      default: {
        const o = {};
        for (let k = rng.int(4); k > 0; k--) o[['t', 'v', 'room', 'token', 'turn', 'action', 'name', 'on', 'seat', 'x'][rng.int(10)]] = anyValue(d + 1);
        return o;
      }
    }
  };
  const garbage = () => {
    const r = rng.next();
    if (r < 0.25) return anyValue();
    const t = rng.next() < 0.9 ? CLIENT_TYPES[rng.int(CLIENT_TYPES.length)] : anyValue(2);
    const m = { t };
    for (const k of ['v', 'room', 'token', 'turn', 'action', 'name', 'on', 'seat']) if (rng.next() < 0.4) m[k] = anyValue(1);
    if (t === 'act' && rng.next() < 0.5) m.turn = T.room.turnSeq - rng.int(2);
    if (t === 'hello' && rng.next() < 0.5) Object.assign(m, { v: PROTOCOL_VERSION, room: CODE });
    return m;
  };
  const senders = [host, ann, bob];
  let sent = 0;
  while (sent < 5000) {
    const pick = rng.int(6);
    let msg = garbage();
    if (pick < 3) {
      const p = senders[pick];
      if (!p.conn || p.conn.closed) continue;
      // keep the table playing: no leaving, and the host does not end, pause or kick
      if (msg && typeof msg === 'object' && (msg.t === 'leave' || (pick === 0 && ['end', 'pause', 'kick'].includes(msg.t)))) continue;
      if (msg && typeof msg === 'object' && msg.t === 'sitOut') msg = { ...msg, on: false };
      p.allowErrors.add('bad_message').add('stale_turn').add('illegal_action').add('not_host').add('already_seated').add('not_allowed').add('already_started');
      T.room.onMessage(p.conn, msg);
    } else {
      const c = [spec, pending, spec, pending][pick - 3] || spec;
      if (c.closed) continue;
      T.room.onMessage(c, msg);
    }
    sent++;
    if (sent % 10 === 0) for (let k = 0; k < 5; k++) if (T.sch.runNext()) healthy(T);
    healthy(T);
  }
  assert.equal(Object.prototype.polluted, undefined, 'no prototype pollution');
  assert.equal({}.polluted, undefined);
  const h0 = T.room.session.handsPlayed;
  for (const p of senders) p.allowErrors.clear();
  run(T, () => T.room.session.handsPlayed >= h0 + 20);
  assert.equal(T.room.seats.filter((s) => s.kind === 'host' || s.kind === 'human').length, 3);
  healthy(T);
});

test('recordFor: own hole cards and showdown cards only, decisions without reasoning, input untouched', () => {
  const s = new Session({ mode: 'cash', seats: ['tag', 'nit', 'maniac', 'fish', 'weaktight'].map((id) => ({ name: id, botId: id })), seed: 12, autoRebuy: true }, { botFactory: createBot });
  let showdowns = 0;
  let folds = 0;
  for (let k = 0; k < 120; k++) {
    s.startHand();
    s.runBots();
    const rec = s.history.at(-1);
    assert.ok(rec.decisions.some((d) => 'reason' in d), 'raw records carry bot reasoning');
    const copy = JSON.stringify(rec);
    const shown = new Set(rec.result.showdown ? Object.keys(rec.result.scores).map(Number) : []);
    if (rec.result.showdown) showdowns++;
    else folds++;
    for (let r = -1; r < 5; r++) {
      const out = recordFor(rec, r);
      out.holes.forEach((h, i) => {
        if (i === r || shown.has(i)) assert.deepEqual(h, rec.holes[i]);
        else assert.deepEqual(h, []);
      });
      walk(out, '', (key) => assert.ok(!FORBIDDEN_KEYS.has(key), key));
      assert.equal(out.decisions.length, rec.decisions.length);
    }
    assert.equal(JSON.stringify(rec), copy, 'the record is not modified');
    // frozen input (another branch freezes public records): still fine
    const frozen = JSON.parse(copy);
    const deepFreeze = (o) => {
      if (o && typeof o === 'object') {
        Object.freeze(o);
        Object.values(o).forEach(deepFreeze);
      }
      return o;
    };
    assert.doesNotThrow(() => recordFor(deepFreeze(frozen), 0));
  }
  assert.ok(showdowns > 5 && folds > 5);
  assert.equal(recordFor(null, 0), null);
});

test('room lifecycle: idle and empty rooms expire, destroy closes every connection, timers stop', () => {
  const T = makeTable({ seats: [HOST, OPEN, bot('callbot')], seed: 8 });
  let destroyed = 0;
  T.room.onDestroy = () => destroyed++;
  const t0 = T.sch.now;
  assert.equal(T.room.expired(t0 + TIMING.UNSTARTED_EMPTY_MS - 1), false);
  assert.equal(T.room.expired(t0 + TIMING.UNSTARTED_EMPTY_MS), true, 'nobody ever came: a table that never started goes after 2 minutes');
  const host = new Player(T, 'Hana', 1);
  host.connect(T.room.hostToken);
  assert.equal(T.room.expired(t0 + TIMING.EMPTY_ROOM_MS), false, 'somebody is here');
  assert.equal(T.room.expired(t0 + TIMING.IDLE_ROOM_MS), true, 'but nothing happened for hours');
  host.say({ t: 'start' });
  run(T, () => T.room.session.handsPlayed >= 3);
  const t1 = T.sch.now;
  host.drop();
  assert.equal(T.room.clientCount, 0);
  assert.equal(T.room.expired(t1 + TIMING.EMPTY_ROOM_MS - 1), false);
  assert.equal(T.room.expired(t1 + TIMING.EMPTY_ROOM_MS), true);
  const c = host.connect(host.token);
  T.room.destroy();
  T.room.destroy();
  assert.equal(destroyed, 1);
  assert.equal(c.closed.code, CLOSE.ROOM_CLOSED);
  assert.equal(T.room.addClient(new FakeConn(T, 'late')), false);
  const hands = T.room.session.handsPlayed;
  drain(T);
  assert.equal(T.room.session.handsPlayed, hands, 'no timer runs after destroy');
});

test('randomness: crypto RNG, tokens and room codes', () => {
  const r = new CryptoRNG();
  const counts = new Array(7).fill(0);
  for (let i = 0; i < 70_000; i++) counts[r.int(7)]++;
  for (const c of counts) assert.ok(c > 9000 && c < 11_000, `uniform: ${counts}`);
  for (let i = 0; i < 1000; i++) {
    const x = r.next();
    assert.ok(x >= 0 && x < 1);
  }
  const deck = Array.from({ length: 52 }, (_, i) => i);
  r.shuffle(deck);
  assert.deepEqual([...deck].sort((a, b) => a - b), Array.from({ length: 52 }, (_, i) => i));
  assert.equal(r.int(0), 0);
  const tokens = new Set(Array.from({ length: 200 }, () => randomToken()));
  assert.equal(tokens.size, 200);
  for (const t of tokens) assert.match(t, /^[0-9a-f]{32}$/);
  for (let i = 0; i < 200; i++) {
    const code = randomRoomCode();
    assert.equal(code.length, 6);
    for (const ch of code) assert.ok(ROOM_CODE_ALPHABET.includes(ch));
  }
  // the deck of a room's session shuffles with the room's RNG, not the seeded session RNG
  const T = makeTable({ seats: [HOST, OPEN, bot('callbot')], seed: 1 });
  const host = new Player(T, 'Hana', 1);
  host.connect(T.room.hostToken);
  host.say({ t: 'start' });
  assert.equal(T.room.session.game.deck.rng, T.room.rng);
  const def = new Room({ code: CODE, cfg: T.req.cfg, options: T.req.options, log: null });
  assert.ok(def.rng instanceof CryptoRNG);
  def.destroy();
});

test('table music is shared before play, survives start and can be stopped', () => {
  const T = makeTable({ seats: [HOST, OPEN, bot('fish')] });
  const host = T.conn('host', T.room.hostToken);
  assert.equal(host.say({ t: 'music', track: 999 })[0].code, 'bad_message');
  assert.equal(host.say({ t: 'music', track: 2 })[0].info.music.track, 2);
  const late = T.conn('late');
  assert.ok(late.log.some(m => m.info?.music?.track === 2));
  host.say({ t: 'start' });
  assert.equal(T.room.info.music.track, 2);
  host.say({ t: 'music', track: null });
  assert.equal(T.room.info.music, undefined);
});

test('jukebox advances and wraps on the room clock', async () => {
  const { position, tracks } = await import('../src/net/jukebox.js');
  const end = tracks.length - 1;
  assert.deepEqual(position(end, 500), { index: end, seconds: 0.5 });
  const after = position(end, tracks[end].duration * 1000 + 2500);
  assert.equal(after.index, 0);
  assert.ok(Math.abs(after.seconds - 2.5) < 0.001);
});

test('song sharing is host-only and independent of the jukebox queue', () => {
  const T = makeTable({ seats: [HOST, OPEN, bot('fish')] });
  const host = T.conn('host', T.room.hostToken);
  const guest = T.conn('guest');
  const track = { id: 123, title: 'Example', artist: 'Example Artist' };
  const share = { t: 'music', action: 'share', track };
  assert.equal(guest.say(share)[0].code, 'not_host');
  assert.equal(host.say({ ...share, track: { ...track, id: 'https://example.org' } })[0].code, 'bad_message');
  host.say({ t: 'music', track: 0 });
  host.say({ t: 'music', action: 'add', track: 4 });
  host.say(share);
  assert.deepEqual(T.room.info.pick, track);
  assert.deepEqual(T.room.info.music.queue, [4]);
  host.say({ t: 'music', action: 'next' });
  assert.equal(T.room.info.music.track, 4);
  host.say({ ...share, track: null });
  assert.equal(T.room.info.pick, undefined);
  assert.equal(T.room.info.music.track, 4);
});
