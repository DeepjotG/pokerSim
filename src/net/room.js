import { playing, tracks } from './jukebox.js';
// Multiplayer room: the authoritative game loop of one table, with per-recipient redaction.
//
// Transport-agnostic: a connection is { id, send(obj), close(code, reason) } (src/net/server.js wraps a WebSocket;
// tests use fakes). Everything that varies is injectable so tests are deterministic: scheduler {schedule, cancel},
// clock now(), rng (deck shuffles, think times, the session seed; default: a cryptographic RNG) and createBot.
//
//   const room = new Room({ code, cfg, options, hostName });   // cfg/options from protocol.sanitizeRoomRequest
//   room.addClient(conn); room.onMessage(conn, msg); room.removeClient(conn); room.info; room.destroy();
//
// The loop mirrors the single-player Controller: deal -> (bot: 'turn', think, act | human: 'turn' + 'yourTurn',
// wait for 'act' or the clock) -> 'action' + 'update' -> wait for the animation -> ... -> 'handEnd' -> pause -> deal.
//
// PRIVACY: a client only ever receives what its seat may know. States are built per recipient seat (spectators:
// -1); 'yourTurn' goes to the acting seat only; hand records carry the recipient's own hole cards and showdown cards
// only; bot reasoning, mixes and tags never leave the room; view.handId is replaced (the engine's id embeds the
// session seed, from which the bots' RNG seeds derive). Coach material is never computed here: no hand-strength
// label (state.heroHand is null), and the bots' UI states (moods, reads of the host) go only to recipients who have
// the coach (the host; guests only with the guestCoach option). Mystery tables hide the bot types from everyone,
// the host included, until the game is over.
//
// SEATS: { kind: 'host' | 'human' | 'open' | 'bot', name, token, connId, sittingOut, away, timeouts, ... }.
// Cash games keep every seat; open and sitting-out seats hold 0 chips in the engine (skipped like busted players)
// and the room keeps a sitting-out player's chips in `reserved` (shown in the state). Joins, leaves, kicks, sit-outs
// and rebuys apply between hands; the chip ledger (buy-ins - cash-outs = chips in play + reserved) always balances.
// A Sit & Go drops its unfilled open seats at the start (the seats are renumbered and every seated client gets a
// fresh `welcome`), keeps timed-out or absent players dealt in (blinded out) and ends with `gameOver` standings.

// Node's Web Crypto object: the same as globalThis.crypto on Node 19+, and also there on Node 18, where that global is missing.
import { webcrypto } from 'node:crypto';
import { Session, publicRecord, payoutsFor } from '../game/session.js';
import { createBot as catalogueBot, resolveDef } from '../bots/brain.js';
import { tellScale } from '../bots/policy.js';
import { buildTableState, timelineFor } from '../game/tablestate.js';
import { PROTOCOL_VERSION, CLOSE, ERRORS, LIMITS, HOST_COMMANDS, ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH, sanitizeName, uniqueName, validateClientMessage } from './protocol.js';

/** Pacing (ms). Cosmetic delays are multiplied by the room's `pace`; rule clocks (action timer, grace) are not. */
export const TIMING = Object.freeze({
  HAND_END_MS: 2500, // after a hand, before the next deal
  SHOWDOWN_EXTRA_MS: 1500, // ... plus this after a showdown
  DEAL_MS: 500, // after the deal, before the first decision
  START_MS: 800, // after `start`, before the first deal
  RESUME_MS: 1000, // after a resume / when a waiting table becomes playable
  THINK_MS: Object.freeze({ normal: [600, 1600], fast: [250, 600] }), // bot "thinking" (cards matter only through timing tells)
  ANIM_SCALE: Object.freeze({ normal: 1, fast: 0.4 }), // street / showdown animation lengths (Controller timeline)
  AWAY_MS: 400, // an away player's turn is auto-played after this
  GRACE_MS: 3000, // a disconnected player's turn is auto-played after this (not scaled)
  CLOSE_AFTER_OVER_MS: 60_000, // the room closes this long after the game is over (not scaled)
  EMPTY_ROOM_MS: 15 * 60_000, // destroyed this long after the last client left
  UNSTARTED_EMPTY_MS: 2 * 60_000, // ... or after this, if the game never started (abandoned or never-joined tables)
  PENDING_MS: 2 * 60_000, // a newcomer still choosing a name after this becomes a spectator (or is let go if none fit)
  KICK_BAN_MS: 30 * 60_000, // a removed player's address cannot come back to the table for this long
  IDLE_ROOM_MS: 3 * 3600_000, // destroyed after this long without any action
});

const OPEN_NAME = 'Open seat';

// ------------------------------------------------------------------ randomness

/** Uniform randomness from the platform CSPRNG (WebCrypto), with the methods the Deck and the room use. */
export class CryptoRNG {
  constructor() {
    this._buf = new Uint32Array(256);
    this._i = this._buf.length;
  }

  _u32() {
    if (this._i >= this._buf.length) {
      webcrypto.getRandomValues(this._buf);
      this._i = 0;
    }
    return this._buf[this._i++];
  }

  /** Float in [0, 1) with 53 random bits. */
  next() {
    return (this._u32() * 2 ** 21 + (this._u32() >>> 11)) / 2 ** 53;
  }

  /** Uniform integer in [0, n) (rejection sampling: no modulo bias). */
  int(n) {
    n = Math.floor(n);
    if (!(n > 0)) return 0;
    if (n > 2 ** 32) return Math.floor(this.next() * n);
    const limit = 2 ** 32 - (2 ** 32 % n);
    let x;
    do x = this._u32();
    while (x >= limit);
    return x % n;
  }

  chance(p) {
    return this.next() < p;
  }

  pick(arr) {
    return arr[this.int(arr.length)];
  }

  /** In-place Fisher-Yates shuffle. */
  shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = this.int(i + 1);
      const t = arr[i];
      arr[i] = arr[j];
      arr[j] = t;
    }
    return arr;
  }

  // a CSPRNG has no state worth saving (snapshots of a game that uses it are never replayed)
  getState() {
    return null;
  }

  setState() {}
}

/** 128-bit random hex token. */
export function randomToken(bytes = 16) {
  const b = new Uint8Array(bytes);
  webcrypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

/** Random room code from the unambiguous alphabet. */
export function randomRoomCode(rng = new CryptoRNG()) {
  let s = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) s += ROOM_CODE_ALPHABET[rng.int(ROOM_CODE_ALPHABET.length)];
  return s;
}

function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ------------------------------------------------------------------ redaction

/**
 * A finished hand's record as seat `seat` may see it: publicRecord (showdown hole cards only, decisions without
 * reasoning) plus the seat's own hole cards. Spectators (-1) get the public record. Fields are whitelisted, so a
 * private field added to records later can never leak through here.
 */
export function recordFor(record, seat = -1) {
  if (!record) return null;
  const pub = publicRecord(record);
  const r = record.result;
  const shown = new Set(r && r.showdown && r.scores ? Object.keys(r.scores).map(Number) : []);
  const holes = (record.holes || []).map((h, i) => (Array.isArray(h) && (shown.has(i) || (seat >= 0 && i === seat)) ? [...h] : []));
  const decisions = (pub.decisions || []).map((d) => {
    const o = { seat: d.seat, street: d.street, action: d.action ? { type: d.action.type, ...(d.action.amount !== undefined ? { amount: d.action.amount } : {}) } : null, event: d.event };
    if (d.human) o.human = true;
    return o;
  });
  const out = {
    number: pub.number,
    dealer: pub.dealer,
    sb: pub.sb,
    bb: pub.bb,
    smallBlind: pub.smallBlind,
    bigBlind: pub.bigBlind,
    ante: pub.ante,
    positions: pub.positions,
    startStacks: pub.startStacks,
    holes,
    names: pub.names,
    board: pub.board,
    events: pub.events,
    result: pub.result,
    decisions,
    level: pub.level,
  };
  if (pub.anteType !== undefined) out.anteType = pub.anteType;
  return out;
}

// ------------------------------------------------------------------ seats

function seatRecord(kind, name, extra = {}) {
  return { kind, name, token: null, connId: null, ip: null, sittingOut: false, away: false, timeouts: 0, pendingJoin: false, owesBlind: false, vacate: null, reserved: 0, buyIns: 0, botCfg: null, def: null, ...extra };
}

const isPerson = (st) => !!st && (st.kind === 'host' || st.kind === 'human');

// ------------------------------------------------------------------ the room

export class Room {
  /**
   * @param {object} o
   * @param {string} o.code
   * @param {object} o.cfg       sanitised cfg (protocol.sanitizeRoomRequest): seats {human:true} (host) / {open:true} / bots
   * @param {object} [o.options] { timer, guestCoach, hideBotTypes, botSpeed, autoRebuy }
   * @param {string} [o.hostName]
   * @param {{schedule:Function, cancel:Function}} [o.scheduler]  default setTimeout / clearTimeout
   * @param {Function} [o.now]  clock (ms), default Date.now
   * @param {object} [o.rng]    { next, int, shuffle } for the deck, think times and the session seed (default CryptoRNG)
   * @param {Function} [o.createBot]  bot factory (default the catalogue's createBot)
   * @param {number} [o.pace]   multiplier of the cosmetic delays (1 = normal, 0 = as fast as possible)
   * @param {Function|null} [o.log]  error logger (default console.error)
   * @param {Function} [o.onDestroy]
   */
  constructor({ code, cfg, options = {}, hostName = 'Host', scheduler = null, now = null, rng = null, createBot = null, pace = 1, log, onDestroy = null } = {}) {
    if (!cfg || !Array.isArray(cfg.seats)) throw new Error('Room needs a sanitised cfg');
    this.code = code;
    this.mode = cfg.mode === 'tournament' ? 'tournament' : 'cash';
    this.cfg = cfg;
    this.options = { timer: 30, guestCoach: false, hideBotTypes: false, botSpeed: 'normal', autoRebuy: this.mode === 'cash', ...options };
    if (this.mode !== 'cash') this.options.autoRebuy = false;
    this.hostName = hostName;
    this.scheduler = scheduler || { schedule: (fn, ms) => setTimeout(fn, ms), cancel: (t) => clearTimeout(t) };
    this.now = now || (() => Date.now());
    this.rng = rng || new CryptoRNG();
    this.createBot = createBot || catalogueBot;
    this.pace = Number.isFinite(pace) && pace >= 0 ? pace : 1;
    this.log = log === undefined ? (...a) => console.error('[room]', ...a) : log || (() => {});
    this.onDestroy = onDestroy;

    // Mystery: the bots are shuffled over the bot seats (names stay with the seats), so not even the host's browser
    // knows which bot sits where. A short buy-in bot's stack and cash-out cap are its own: they move with it.
    const bots = cfg.seats.filter((s) => !s.human && !s.open).map((s) => ({ botId: s.botId, bot: s.bot, stack: s.stack, maxStack: s.maxStack }));
    if (this.options.hideBotTypes) this.rng.shuffle(bots);
    let k = 0;
    this.seats = cfg.seats.map((s) => {
      if (s.human) return seatRecord('host', s.name || hostName, { token: randomToken() });
      if (s.open) return seatRecord('open', OPEN_NAME);
      const b = bots[k++];
      const botCfg = { name: s.name, botId: b.botId };
      if (b.bot) botCfg.bot = b.bot;
      if (b.stack) {
        botCfg.stack = b.stack;
        if (b.maxStack > b.stack) botCfg.maxStack = b.maxStack;
      }
      let def = null;
      try {
        def = resolveDef(botCfg);
      } catch {
        def = null;
      }
      // cashedOut: chips a short buy-in bot took off the table between hands (they count in its result)
      return seatRecord('bot', s.name, { botCfg, def, cashedOut: 0 });
    });

    this.clients = new Map(); // conn.id -> { conn, seat, role: 'pending' | 'seated' | 'spectator', hello }
    this.bans = new Map(); // address -> time until which a player the host removed may not come back
    this.session = null;
    this.started = false;
    this.over = false;
    this.ended = false; // the host ended the game early
    this.paused = false;
    this.waiting = false; // cash: not enough players to deal
    this.destroyed = false;
    this.standings = null;
    this.turn = null; // { id, seat, human, deadline }
    this.turnSeq = 0;
    this._timer = null;
    this._turnTimer = null;
    this._graceTimer = null;
    this._closeTimer = null;
    this._eventIdx = 0;
    this._endedHand = -1;
    this.ledger = { buyIns: 0, cashOuts: 0 };
    this.handNonce = randomToken(6);
    this.createdAt = this.now();
    this.lastActivity = this.createdAt;
    this.emptySince = this.createdAt;
  }

  // ------------------------------------------------------------------ public surface

  get hostSeat() {
    return this.seats.findIndex((s) => s.kind === 'host');
  }

  get hostToken() {
    const i = this.hostSeat;
    return i >= 0 ? this.seats[i].token : null;
  }

  get clientCount() {
    return this.clients.size;
  }

  /** Public lobby info (identical for every client). */
  get info() {
    const hide = !!this.options.hideBotTypes && !this.over;
    const c = this.cfg;
    return {
      room: this.code,
      mode: this.mode,
      started: this.started,
      ...(this.pick && !this.over ? { pick: this.pick } : {}),
      ...(this.music && !this.over ? { music: { track: this.music.track, queue: this.music.queue, elapsed: this.now() - this.music.start } } : {}),
      paused: this.paused,
      over: this.over,
      waiting: this.waiting,
      hostName: this.hostName,
      handsPlayed: this.session ? this.session.handsPlayed : 0,
      stakes: { smallBlind: c.smallBlind, bigBlind: c.bigBlind, ante: c.ante || 0, startingStack: c.startingStack },
      options: { timer: this.options.timer, guestCoach: !!this.options.guestCoach, hideBotTypes: !!this.options.hideBotTypes, botSpeed: this.options.botSpeed, autoRebuy: !!this.options.autoRebuy },
      spectators: this._spectators(),
      seats: this.seats.map((st, i) => {
        const o = { seat: i, kind: st.kind, name: st.kind === 'open' ? OPEN_NAME : st.name, connected: st.kind === 'bot' || st.connId !== null, ...this._standing(i), leaving: !!st.vacate };
        if (st.kind === 'bot' && !hide && st.def) Object.assign(o, { botId: st.def.id, avatar: st.def.avatar, short: st.def.short, style: st.def.style, tier: st.def.tier });
        return o;
      }),
    };
  }

  /** Summary for GET /api/rooms/:code. */
  summary() {
    return {
      room: this.code,
      mode: this.mode,
      started: this.started,
      over: this.over,
      hostName: this.hostName,
      open: this.seats.filter((s) => s.kind === 'open').length,
      players: this.seats.filter(isPerson).length,
      size: this.seats.length,
    };
  }

  /** Public game config (the `game` message). */
  publicCfg() {
    const c = this.cfg;
    const out = {
      mode: this.mode,
      size: this.seats.length,
      smallBlind: c.smallBlind,
      bigBlind: c.bigBlind,
      ante: c.ante || 0,
      anteType: c.anteType || 'classic',
      startingStack: c.startingStack,
      autoRebuy: !!this.options.autoRebuy,
      timer: this.options.timer,
      names: this.seats.map((st) => (st.kind === 'open' ? OPEN_NAME : st.name)),
      animScale: (TIMING.ANIM_SCALE[this.options.botSpeed] ?? 1) * this.pace, // the client paces its table animations by this
    };
    if (this.mode === 'tournament') {
      out.schedule = c.schedule.map((l) => [...l]);
      out.handsPerLevel = c.handsPerLevel;
      out.payouts = payoutsFor(this.seats.length);
    }
    return out;
  }

  /** Should the registry drop this room (idle or abandoned)? */
  expired(now = this.now()) {
    if (this.destroyed) return true;
    if (this.clients.size === 0 && this.emptySince !== null && now - this.emptySince >= (this.started ? TIMING.EMPTY_ROOM_MS : TIMING.UNSTARTED_EMPTY_MS)) return true;
    return now - this.lastActivity >= TIMING.IDLE_ROOM_MS;
  }

  /** Chip ledger: chips in play + reserved must equal buy-ins - cash-outs. */
  chipAudit() {
    const reserved = this.seats.reduce((a, st) => a + (st.reserved || 0), 0);
    const inPlay = this.session ? this.session.game.totalChips() : 0;
    const expected = this.ledger.buyIns - this.ledger.cashOuts;
    return { ok: !this.session || inPlay + reserved === expected, inPlay, reserved, expected, buyIns: this.ledger.buyIns, cashOuts: this.ledger.cashOuts };
  }

  addClient(conn) {
    if (this.destroyed || !conn || conn.id === undefined || conn.id === null) return false;
    if (!this.clients.has(conn.id)) this.clients.set(conn.id, { conn, seat: -1, role: 'pending', hello: false });
    this.emptySince = null;
    return true;
  }

  /** The transport closed: the seat is kept (reconnect with the token); its pending turn is auto-played after a grace. */
  removeClient(conn) {
    try {
      const c = conn && this.clients.get(conn.id);
      if (!c) return;
      this._detach(c);
      if (!this.destroyed) this._broadcastInfo();
    } catch (err) {
      this.log('removeClient failed', err);
    }
  }

  onMessage(conn, raw) {
    try {
      if (this.destroyed || !conn) return;
      const c = this.clients.get(conn.id);
      if (!c) return;
      const v = validateClientMessage(raw);
      if (!v.ok) return this._error(c, 'bad_message', v.text);
      const msg = v.msg;
      this.lastActivity = this.now();
      if (msg.t === 'hello') return this._hello(c, msg);
      if (!c.hello) return this._error(c, 'bad_message', 'Say hello first.');
      if (HOST_COMMANDS.includes(msg.t) && !this._isHost(c)) return this._error(c, 'not_host');
      switch (msg.t) {
        case 'join':
          return this._join(c, msg);
        case 'start':
          return this._start(c);
        case 'act':
          return this._act(c, msg);
        case 'sitOut':
          return this._sitOut(c, msg.on);
        case 'leave':
          return this._leave(c);
        case 'music':
          if (this.over) return;
          return this._music(c, msg);
        case 'pause':
          return this._pause(c, msg.on);
        case 'kick':
          return this._kick(c, msg.seat);
        case 'end':
          return this._end();
        default:
          return this._error(c, 'bad_message');
      }
    } catch (err) {
      this.log('message handler failed', err);
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this._clearAllTimers();
    for (const c of [...this.clients.values()]) {
      try {
        c.conn.close(CLOSE.ROOM_CLOSED, 'The table has closed');
      } catch {
        /* already gone */
      }
    }
    this.clients.clear();
    this.turn = null;
    if (this.onDestroy) {
      try {
        this.onDestroy(this);
      } catch (err) {
        this.log('onDestroy failed', err);
      }
    }
  }

  // ------------------------------------------------------------------ messaging

  _send(c, msg) {
    try {
      c.conn.send(msg);
    } catch (err) {
      this.log('send failed', err && err.message);
    }
  }

  _broadcast(build) {
    for (const c of [...this.clients.values()]) {
      if (!c.hello) continue;
      let m;
      try {
        m = build(c);
      } catch (err) {
        this.log('could not build a message', err);
        continue;
      }
      if (m) this._send(c, m);
    }
  }

  _error(c, code, text, extra = null) {
    this._send(c, { t: 'error', code, text: text || ERRORS[code] || code, ...(extra || {}) });
  }

  _toast(text, kind = 'info') {
    this._broadcast(() => ({ t: 'toast', kind, text }));
  }

  _music(c, { action, track }) {
    const now = this.now();
    if (action === 'share') {
      this.pick = track;
      return this._broadcastInfo();
    }
    const live = this.music && playing(this.music, now - this.music.start);
    const queue = live?.queue || [];
    if (action === 'next' || action === 'clear') {
      if (!live) return;
      if (action === 'clear') this.music = { track: live.track, start: now - live.seconds * 1000, queue: [] };
      else {
        const next = queue.shift() ?? (live.track + 1) % tracks.length;
        this.music = { track: next, start: now, queue };
      }
    } else if (action === 'add' && live) {
      if (queue.length >= 15) return this._error(c, 'not_allowed', 'The music queue is full.');
      this.music = { track: live.track, start: now - live.seconds * 1000, queue: [...queue, track] };
    } else {
      this.music = track === null ? null : { track, start: now, queue };
    }
    this._broadcastInfo();
  }

  _broadcastInfo() {
    const info = this.info;
    this._broadcast(() => ({ t: 'room', info }));
  }

  /** A full state to everyone, without new events (seat changes between hands, game over). */
  _broadcastState() {
    if (!this.session) return;
    const cache = new Map();
    this._broadcast((c) => ({ t: 'update', events: [], state: this._stateFor(c, cache) }));
  }

  _welcome(c) {
    const st = c.seat >= 0 ? this.seats[c.seat] : null;
    this._send(c, {
      t: 'welcome',
      v: PROTOCOL_VERSION,
      room: this.code,
      you: { seat: st ? c.seat : -1, token: st ? st.token : null, isHost: !!st && st.kind === 'host', name: st ? st.name : '', coach: this._coachFor(st ? c.seat : -1) },
      info: this.info,
    });
  }

  /** Everything a (re)connecting client needs to draw the table now. */
  _sync(c) {
    if (!this.started || !this.session) return;
    const s = this.session;
    this._send(c, { t: 'game', cfg: this.publicCfg(), places: this._places() });
    if (s.hand) this._send(c, { t: 'hand', number: s.hand.number, state: this._stateFor(c), resume: true });
    if (this.turn) this._send(c, this._turnMsg(this.turn));
    if (this.paused) this._send(c, { t: 'pause', paused: true });
    if (this.over && this.standings) this._send(c, { t: 'gameOver', standings: this.standings, ended: this.ended });
  }

  _turnMsg(t) {
    const now = this.now();
    return { t: 'turn', seat: t.seat, turn: t.id, deadline: t.deadline, timeLeft: t.deadline ? Math.max(0, t.deadline - now) : null, now };
  }

  /** May this seat use the Coach & Stats overlay (the host; guests only with the guestCoach option)? */
  _coachFor(seat) {
    const st = seat >= 0 ? this.seats[seat] : null;
    return !!st && (st.kind === 'host' || (st.kind === 'human' && !!this.options.guestCoach));
  }

  _stateFor(c, cache = null) {
    if (!this.session) return null;
    const seat = c && c.seat >= 0 ? c.seat : -1;
    if (cache && cache.has(seat)) return cache.get(seat);
    let meta = cache ? cache.get('meta') : null;
    if (!meta) {
      meta = this._seatMeta();
      if (cache) cache.set('meta', meta);
    }
    const state = buildTableState(this.session, {
      perspective: seat,
      phase: this._phaseFor(seat),
      paused: this.paused,
      preAction: null,
      canUndo: false,
      revealAll: false,
      hideBotTypes: !!this.options.hideBotTypes,
      classify: false, // the hand-strength label is a coach feature: computed in the browser, never sent
      botStates: this._coachFor(seat), // bot moods / reads (overlay material) only for coach users
      seatMeta: meta,
    });
    const h = this.session.hand;
    const st = seat >= 0 ? this.seats[seat] : null;
    if (h && st && (st.since || 0) > h.number && state.seats[seat]) {
      // the seat's cards in this hand belonged to the previous occupant
      state.seats[seat].cards = null;
      state.heroInHand = false;
    }
    if (cache) cache.set(seat, state);
    return state;
  }

  _seatMeta() {
    return this.seats.map((st, i) => ({ human: isPerson(st), connected: st.kind === 'bot' || st.connId !== null, ...this._standing(i), open: st.kind === 'open', leaving: !!st.vacate, reserved: st.reserved || 0 }));
  }

  /**
   * Is seat i still taking part in a running game? Not once the game is over, and not after a Sit & Go has knocked
   * it out: from the end of that hand, when the table is told (not earlier: a seat tag that changes while the last
   * hand is still being shown would give its result away).
   */
  _inGame(i) {
    if (this.over) return false;
    const s = this.session;
    return !(s && this.mode === 'tournament' && s.places.some((p) => p.seat === i && p.hand <= this._endedHand));
  }

  /**
   * What everyone is told about how seat i stands: sitting out, away, waiting for the big blind. These only mean
   * something for a seat that is still in a running game, so for any other seat they are never told: a player who is
   * out, or whose game is over, has nothing to come back to (no "Away" tag, no "I'm back").
   */
  _standing(i) {
    const st = this.seats[i];
    const on = this._inGame(i);
    return { sittingOut: on && !!st.sittingOut, away: on && !!st.away, waitingForBB: on && !!(st.owesBlind && !st.sittingOut && !st.vacate && (st.reserved > 0 || st.pendingJoin)) };
  }

  _phaseFor(seat) {
    const s = this.session;
    if (!s) return 'idle';
    if (this.over || s.over) return 'gameOver';
    if (s.isHandOver()) return 'handOver';
    if (seat >= 0 && this.turn && this.turn.human && this.turn.seat === seat) return 'hero';
    return 'bots';
  }

  /** Clients watching without a seat. Newcomers still choosing a name ('pending') do not count, so idle
   *  connections can never keep a friend away from an open seat; they become spectators after PENDING_MS. */
  _spectators() {
    let n = 0;
    for (const c of this.clients.values()) if (c.hello && c.seat < 0 && c.role === 'spectator') n++;
    return n;
  }

  _banned(c) {
    const ip = c.conn.ip;
    if (ip === undefined || ip === null) return false;
    const until = this.bans.get(ip);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.bans.delete(ip);
    return false;
  }

  /** A newcomer who never chose a name: watch if there is room, else let the connection go. */
  _pendingExpired(id) {
    const c = this.clients.get(id);
    if (!c || c.role !== 'pending' || c.seat >= 0) return;
    if (this._spectators() < LIMITS.maxSpectators) {
      c.role = 'spectator'; // it can still send `join` while a seat is open
      this._broadcastInfo();
    } else {
      this._error(c, 'room_full');
      this._drop(c, CLOSE.ROOM_FULL, 'The table is full');
    }
  }

  _isHost(c) {
    const st = c.seat >= 0 ? this.seats[c.seat] : null;
    return !!st && st.kind === 'host' && st.connId === c.conn.id;
  }

  _clientOfSeat(i) {
    const st = this.seats[i];
    return st && st.connId !== null ? this.clients.get(st.connId) || null : null;
  }

  /** Forget a client (its seat is kept); close its connection when `code` is given. */
  _drop(c, code, reason) {
    this._detach(c);
    try {
      c.conn.close(code, reason);
    } catch {
      /* already closed */
    }
  }

  _detach(c) {
    if (!this.clients.has(c.conn.id)) return;
    this.clients.delete(c.conn.id);
    if (c.seat >= 0) {
      const st = this.seats[c.seat];
      if (st && st.connId === c.conn.id) {
        st.connId = null;
        const t = this.turn;
        if (t && t.human && t.seat === c.seat && !this._graceTimer) this._graceTimer = this._later(() => this._autoAct(t.id, 'disconnected'), TIMING.GRACE_MS);
      }
    }
    c.seat = -1;
    if (!this.clients.size) this.emptySince = this.now();
  }

  // ------------------------------------------------------------------ client messages

  _hello(c, msg) {
    if (c.hello) return this._error(c, 'bad_message', 'Already connected.');
    if (msg.v !== PROTOCOL_VERSION) {
      this._error(c, 'version');
      return this._drop(c, CLOSE.VERSION, 'Protocol version mismatch');
    }
    if (msg.room !== this.code) {
      this._error(c, 'no_room');
      return this._drop(c, CLOSE.NO_ROOM, 'No such room');
    }
    const i = msg.token ? this.seats.findIndex((s) => s.token && sameToken(s.token, msg.token)) : -1;
    if (i >= 0) {
      c.hello = true;
      return this._bind(c, i);
    }
    if (this._banned(c)) {
      this._error(c, 'kicked');
      return this._drop(c, CLOSE.KICKED, 'Removed by the host');
    }
    const seatFree = this._openSeat() >= 0;
    if (!seatFree && this._spectators() >= LIMITS.maxSpectators) {
      this._error(c, 'room_full');
      return this._drop(c, CLOSE.ROOM_FULL, 'The table is full');
    }
    c.hello = true;
    if (seatFree) {
      c.role = 'pending';
      const id = c.conn.id;
      this._later(() => this._pendingExpired(id), TIMING.PENDING_MS);
      this._send(c, { t: 'needName', room: this.code, info: this.info });
    } else {
      c.role = 'spectator';
      this._welcome(c);
    }
    this._sync(c);
    this._broadcastInfo();
    this._maybeResume(); // a Sit & Go that stopped when everyone left goes on for its watchers
  }

  _openSeat() {
    if (this.over || (this.started && this.mode !== 'cash')) return -1;
    return this.seats.findIndex((s) => s.kind === 'open');
  }

  _bind(c, i) {
    const st = this.seats[i];
    if (st.connId !== null && st.connId !== c.conn.id) {
      // the same seat opened again (reload, another tab or device): the newest connection wins
      const old = this.clients.get(st.connId);
      st.connId = null;
      if (old) {
        old.seat = -1;
        this._error(old, 'replaced');
        this._drop(old, CLOSE.REPLACED, 'Opened somewhere else');
      }
    }
    st.connId = c.conn.id;
    st.ip = c.conn.ip ?? null; // last known address of the occupant (a kick bans it)
    c.seat = i;
    c.role = 'seated';
    const wasAway = st.away && !st.vacate;
    if (wasAway) st.away = false; // back: plays its own turns again
    st.timeouts = 0;
    this._welcome(c);
    this._sync(c);
    this._broadcastInfo();
    if (wasAway && !st.sittingOut && this._inGame(i)) this._toast(`${st.name} is back`); // back to playing: not for a seat that is out
    this._reissueTurn(i); // their turn: yourTurn again (same turn id, same clock)
    this._maybeResume();
  }

  /**
   * The seat to act is reachable again (reconnected, or back from away): re-arm its turn with the same id and the
   * same deadline, so coming and going never extends the clock.
   */
  _reissueTurn(i) {
    const t = this.turn;
    if (!t || !t.human || t.seat !== i) return;
    this._armTurn();
  }

  _join(c, msg) {
    if (c.seat >= 0) return this._error(c, 'already_seated');
    if (this.over) return this._error(c, 'over');
    const i = this._openSeat();
    if (i < 0) {
      // no seat left: watch instead, if there is room to watch
      if (c.role !== 'spectator' && this._spectators() >= LIMITS.maxSpectators) {
        this._error(c, 'room_full');
        return this._drop(c, CLOSE.ROOM_FULL, 'The table is full');
      }
      c.role = 'spectator';
      this._welcome(c);
      this._broadcastInfo();
      return;
    }
    const taken = this.seats.filter((s, k) => k !== i && s.kind !== 'open').map((s) => s.name);
    const name = uniqueName(sanitizeName(msg.name, `Player ${i + 1}`), taken);
    // `since`: the first hand this occupant is dealt into; the seat's cards of any earlier hand were someone else's
    const since = this.started && this.session ? this.session.game.handNumber + 1 : 0;
    // joining a cash game already under way: dealt in when the big blind reaches the seat (no free hands)
    const owesBlind = this.mode === 'cash' && since > 1;
    Object.assign(this.seats[i], seatRecord('human', name, { token: randomToken(), pendingJoin: this.started, since, owesBlind }));
    if (this.session) this.session.game.players[i].name = name; // an open seat is never in the hand
    this._toast(`${name} joined the table`);
    this._bind(c, i);
    this._applyIdleChanges();
  }

  _start(c) {
    if (this.started) return this._error(c, 'already_started');
    if (this.over) return this._error(c, 'over');
    if (this.seats.filter((s) => s.kind !== 'open').length < 2) return this._error(c, 'not_enough_players', 'At least two players are needed: wait for a friend to join.');
    const compacted = this.mode === 'tournament' ? this._compactSeats() : false;
    const hero = this.hostSeat;
    const cfg = this.cfg;
    const sessionCfg = {
      mode: this.mode,
      seats: this.seats.map((st) => (st.kind === 'bot' ? { ...st.botCfg } : { name: st.kind === 'open' ? OPEN_NAME : st.name, human: true })),
      smallBlind: cfg.smallBlind,
      bigBlind: cfg.bigBlind,
      ante: cfg.ante || 0,
      anteType: cfg.anteType || 'classic',
      startingStack: cfg.startingStack,
      autoRebuy: false, // cash rebuys are managed by the room (between hands, with toasts)
      resetStacks: false,
      stopWhenHeroBusts: false,
      externalRebuys: this.mode === 'cash',
      hero,
      seed: this.rng.int(0x100000000),
    };
    if (this.mode === 'tournament') {
      sessionCfg.schedule = cfg.schedule.map((l) => [...l]);
      sessionCfg.handsPerLevel = cfg.handsPerLevel;
    }
    let session;
    try {
      session = new Session(sessionCfg, { botFactory: (seatCfg, opts) => this.createBot(seatCfg, opts) });
    } catch (err) {
      this.log('could not create the session', err);
      return this._error(c, 'not_allowed', 'This table could not be started.');
    }
    session.hero = hero; // the host: adaptive bots study the host, as in single-player
    session.game.deck.rng = this.rng; // shuffles that cannot be predicted from a 32-bit seed
    this.session = session;
    const g = session.game;
    this.seats.forEach((st, i) => {
      const p = g.players[i];
      if (st.kind === 'open') {
        p.stack = 0; // nobody bought in yet
        return;
      }
      st.buyIns = p.stack;
      st.pendingJoin = false;
      this.ledger.buyIns += p.stack;
    });
    this.started = true;
    this.lastActivity = this.now();
    if (compacted) for (const cl of this.clients.values()) if (cl.hello && cl.seat >= 0) this._welcome(cl);
    this._broadcast(() => ({ t: 'game', cfg: this.publicCfg(), places: this._places() }));
    this._broadcastInfo();
    this._setTimer(() => this._deal(), TIMING.START_MS * this.pace);
  }

  /** Sit & Go: drop the open seats nobody took; seat numbers change. */
  _compactSeats() {
    const remap = new Map();
    const kept = [];
    this.seats.forEach((st, i) => {
      if (st.kind === 'open') return;
      remap.set(i, kept.length);
      kept.push(st);
    });
    if (kept.length === this.seats.length) return false;
    this.seats = kept;
    for (const cl of this.clients.values()) if (cl.seat >= 0) cl.seat = remap.has(cl.seat) ? remap.get(cl.seat) : -1;
    return true;
  }

  _act(c, msg) {
    const s = this.session;
    const t = this.turn;
    const seat = c.seat;
    if (seat < 0 || !s || !t || !t.human || t.seat !== seat || msg.turn !== t.id || s.isHandOver() || s.toAct !== seat || this.seats[seat].connId !== c.conn.id) {
      // says which turn it answers: the player may be on a later turn by the time it arrives
      return this._error(c, 'stale_turn', null, { turn: msg.turn });
    }
    const err = this._applyHuman(seat, msg.action);
    if (err) {
      this._error(c, 'illegal_action', err.message || ERRORS.illegal_action);
      this._sendYourTurn(c);
      return;
    }
    const st = this.seats[seat];
    st.timeouts = 0;
  }

  _sitOut(c, on) {
    const i = c.seat;
    const st = i >= 0 ? this.seats[i] : null;
    if (!isPerson(st)) return this._error(c, 'not_seated');
    if (this.over) return this._error(c, 'over');
    if (st.vacate) return this._error(c, 'not_allowed');
    const wasAway = st.away;
    if (this.mode === 'cash') {
      st.sittingOut = on; // applies from the next hand
      if (!on) {
        st.away = false;
        st.timeouts = 0;
      }
    } else {
      st.away = on; // a Sit & Go player stays dealt in: away = auto check/fold
      if (!on) st.timeouts = 0;
    }
    this._broadcastInfo();
    if (on && this.mode !== 'cash') this._autoActIfAway(i);
    if (!on && wasAway) this._reissueTurn(i);
    this._applyIdleChanges();
  }

  _leave(c) {
    const i = c.seat;
    const st = i >= 0 ? this.seats[i] : null;
    if (!isPerson(st)) return this._error(c, 'not_seated');
    if (this.over) return this._error(c, 'over');
    const name = st.name;
    if (st.kind === 'host') {
      // the host keeps the seat and the room: away (cash: sitting out)
      if (!this.started) return this._error(c, 'not_allowed', 'As the host, end the table instead.');
      st.away = true;
      if (this.mode === 'cash') st.sittingOut = true;
      this._toast(`${name} stepped away`);
      this._broadcastInfo();
      this._autoActIfAway(i);
      this._applyIdleChanges();
      return;
    }
    if (!this.started) {
      Object.assign(st, seatRecord('open', OPEN_NAME));
      this._toSpectator(c);
      this._toast(`${name} left the table`);
      this._broadcastInfo();
      return;
    }
    if (this.mode === 'cash') {
      // the seat opens after this hand; the chips leave with the player
      st.token = null;
      st.vacate = 'leave';
      st.away = true;
      st.connId = null;
      this._toSpectator(c);
      this._toast(`${name} left the table`);
      this._broadcastInfo();
      this._autoActIfAway(i);
      this._applyIdleChanges();
      return;
    }
    // Sit & Go: blinded out; the token still opens the seat to come back
    st.away = true;
    this._toast(`${name} left the table`);
    this._broadcastInfo();
    this._autoActIfAway(i);
  }

  _toSpectator(c) {
    c.seat = -1;
    c.role = 'spectator';
    this._welcome(c);
    this._sync(c);
  }

  _pause(c, on) {
    if (!this.started) return this._error(c, 'not_started');
    if (this.over) return this._error(c, 'over');
    if (this.paused === on) return;
    this.paused = on; // takes effect after the current hand
    this._broadcast(() => ({ t: 'pause', paused: on }));
    this._broadcastInfo();
    if (!on) this._maybeResume();
  }

  _kick(c, i) {
    const st = this.seats[i];
    if (!st || st.kind !== 'human') return this._error(c, 'not_allowed', 'Only a guest can be removed.');
    if (this.started && this.mode !== 'cash') return this._error(c, 'not_allowed', 'Players cannot be removed during a Sit & Go.');
    if (this.over) return this._error(c, 'over');
    if (st.vacate) return;
    const name = st.name;
    const victim = st.connId !== null ? this.clients.get(st.connId) : null;
    const ip = (victim && victim.conn.ip) ?? st.ip ?? null;
    if (ip !== null && ip !== undefined) this.bans.set(ip, this.now() + TIMING.KICK_BAN_MS); // no coming straight back as a newcomer
    st.token = null; // revoked: the old link no longer opens this seat
    st.connId = null;
    if (!this.started) Object.assign(st, seatRecord('open', OPEN_NAME));
    else {
      st.vacate = 'kick';
      st.away = true;
    }
    if (victim) {
      victim.seat = -1;
      this._error(victim, 'kicked');
      this._drop(victim, CLOSE.KICKED, 'Removed by the host');
    }
    this._toast(`${name} was removed by the host`);
    this._broadcastInfo();
    if (this.started) {
      this._autoActIfAway(i);
      this._applyIdleChanges();
    }
  }

  _end() {
    if (this.over) return;
    this._gameOver(true);
  }

  // ------------------------------------------------------------------ the loop

  _later(fn, ms) {
    return this.scheduler.schedule(() => {
      if (this.destroyed) return;
      try {
        fn();
      } catch (err) {
        this.log('timer callback failed', err);
      }
    }, Math.max(0, Math.round(ms) || 0));
  }

  /** The main loop timer (one at a time). */
  _setTimer(fn, ms) {
    this._clearTimer();
    const id = this._later(() => {
      if (this._timer === id) this._timer = null;
      fn();
    }, ms);
    this._timer = id;
  }

  _clearTimer() {
    if (this._timer !== null) this.scheduler.cancel(this._timer);
    this._timer = null;
  }

  _cancelGrace() {
    if (this._graceTimer !== null) this.scheduler.cancel(this._graceTimer);
    this._graceTimer = null;
  }

  _clearTurnTimers() {
    if (this._turnTimer !== null) this.scheduler.cancel(this._turnTimer);
    this._turnTimer = null;
    this._cancelGrace();
  }

  _clearAllTimers() {
    this._clearTimer();
    this._clearTurnTimers();
    if (this._closeTimer !== null) this.scheduler.cancel(this._closeTimer);
    this._closeTimer = null;
  }

  _dur(ms) {
    return Math.round(ms * (TIMING.ANIM_SCALE[this.options.botSpeed] ?? 1) * this.pace);
  }

  /**
   * How long a bot "thinks": one draw from THINK_MS (exactly one draw from the room's RNG per bot turn, whatever the
   * bot), stretched or shortened by its decision's timing tell (`thinkMs`, the Timing tells slider; tellScale keeps it
   * within 0.4x - 2.5x). Bots without the slider keep a tempo that never depends on their cards.
   */
  _thinkMs(thinkMs = null) {
    const [lo, hi] = TIMING.THINK_MS[this.options.botSpeed] || TIMING.THINK_MS.normal;
    const h = this.session && this.session.hand;
    // degenerate raise wars are compressed, as in single-player
    const war = h && h.raisesThisStreet >= 6 ? Math.min(1, 6 / h.raisesThisStreet) * 0.25 : 1;
    return Math.round((lo + this.rng.next() * (hi - lo)) * war * tellScale(thinkMs) * this.pace);
  }

  /** The timing tell of the decision the bot to act has just made (Session.botThinkMs), or null. */
  _botTell() {
    const s = this.session;
    if (!s || s.isHandOver() || s.isHumanSeat(s.toAct)) return null;
    try {
      return s.botThinkMs();
    } catch (err) {
      this.log('bot decision failed', err);
      return null;
    }
  }

  /** A deal can happen now: no hand running, not paused/over, nothing already scheduled. */
  _maybeResume() {
    const s = this.session;
    if (!s || this.over || this.paused || this.destroyed) return;
    if (!s.isHandOver() || this._timer !== null) return;
    if (s.hand && this._endedHand !== s.hand.number) return; // the hand's end is still being shown
    this._setTimer(() => this._deal(), TIMING.RESUME_MS * this.pace);
  }

  /** Cash: apply seat changes now when no hand is running (otherwise they wait for the next deal). */
  _applyIdleChanges() {
    const s = this.session;
    if (!s || this.over || this.mode !== 'cash') return;
    if (s.hand && !(s.isHandOver() && this._endedHand === s.hand.number)) return;
    if (this._betweenHands()) {
      this._broadcastInfo();
      this._broadcastState();
    }
    this._maybeResume();
  }

  /** Cash seat management between hands. Returns true when anything changed. */
  _betweenHands() {
    const s = this.session;
    const g = s.game;
    let changed = false;
    this.seats.forEach((st, i) => {
      const p = g.players[i];
      if (st.vacate) {
        // left or removed: the chips leave with the player and the seat opens
        this.ledger.cashOuts += p.stack + st.reserved;
        p.stack = 0;
        // the leaver's cards go with them: the finished hand stays on the felt, and a newcomer may take this seat
        p.hole = [];
        p.inHand = false;
        p.folded = true;
        p.name = OPEN_NAME;
        p.buyIn = null;
        p.rebuys = 0;
        Object.assign(st, seatRecord('open', OPEN_NAME));
        changed = true;
        return;
      }
      if (st.kind === 'open') return;
      if (st.pendingJoin) {
        p.name = st.name;
        p.buyIn = null;
        p.rebuys = 0;
        const amount = this._buyIn(i);
        if (st.owesBlind) st.reserved += amount; // waits for the big blind (below)
        else p.stack = amount;
        st.buyIns += amount;
        st.pendingJoin = false;
        this.ledger.buyIns += amount;
        s.tracker.resetSeat(i, st.name);
        changed = true;
      }
      if (isPerson(st)) {
        if (st.sittingOut && p.stack > 0) {
          st.reserved += p.stack;
          p.stack = 0;
          changed = true;
        } else if (!st.sittingOut && st.reserved > 0 && !st.owesBlind) {
          p.stack += st.reserved;
          st.reserved = 0;
          changed = true;
        }
      }
      if (this.options.autoRebuy && !st.sittingOut && p.stack <= 0 && st.reserved <= 0 && !st.pendingJoin) {
        const amount = this._buyIn(i);
        p.stack = amount;
        p.rebuys++;
        st.buyIns += amount;
        this.ledger.buyIns += amount;
        this._toast(`${st.name} rebuys for ${amount}`);
        changed = true;
      } else if (this.options.autoRebuy && st.kind === 'bot' && p.maxStack > 0 && p.buyIn > 0 && p.stack > p.maxStack) {
        // a short buy-in bot that has grown deep cashes out and sits back down with its buy-in, as in single-player
        // (the engine does that only with its own auto-rebuy, which the room keeps off)
        const out = p.stack - p.buyIn;
        p.stack = p.buyIn;
        p.cashedOut += out;
        st.cashedOut = (st.cashedOut || 0) + out;
        this.ledger.cashOuts += out;
        this._toast(`${st.name} cashes out ${out} and sits back down with ${p.buyIn}`);
        changed = true;
      }
    });
    if (this._seatWaitingPlayers()) changed = true;
    return changed;
  }

  /**
   * Cash players back from sitting out (or new to a game under way) who missed a blind are dealt in when the big
   * blind reaches their seat, so sitting out around the blinds never saves chips. If the table cannot play without
   * them (fewer than two stacks, or nobody connected dealt in) they come in at once: there is no blind to dodge.
   */
  _seatWaitingPlayers() {
    const g = this.session.game;
    const waiting = [];
    this.seats.forEach((st, i) => {
      if (isPerson(st) && st.owesBlind && !st.sittingOut && !st.vacate && st.reserved > 0 && g.players[i].stack <= 0) waiting.push(i);
    });
    if (!waiting.length) return false;
    const active = g.players.map((p) => p.stack > 0);
    const playing = this.seats.some((st, i) => isPerson(st) && st.connId !== null && !st.sittingOut && !st.vacate && active[i]);
    const free = active.filter(Boolean).length < 2 || !playing;
    let changed = false;
    for (const i of waiting) {
      const trial = active.slice();
      trial[i] = true;
      const next = g.previewBlinds(trial);
      if (!free && !(next && next.bb === i)) continue;
      const st = this.seats[i];
      g.players[i].stack += st.reserved;
      st.reserved = 0;
      st.owesBlind = false;
      active[i] = true;
      changed = true;
    }
    return changed;
  }

  /**
   * After a cash deal: a seated person who was not dealt in owes a blind when the big blind passed their seat, or
   * when theirs was the dead small blind. They come back with the big blind (_seatWaitingPlayers).
   */
  _markMissedBlinds(prev, h) {
    const g = this.session.game;
    const n = this.seats.length;
    const owe = (i) => {
      const st = this.seats[i];
      if (isPerson(st) && !st.vacate && !g.players[i].inHand) st.owesBlind = true;
    };
    if (prev && prev.bb >= 0 && h.bb >= 0 && prev.bb !== h.bb) for (let i = (prev.bb + 1) % n; i !== h.bb; i = (i + 1) % n) owe(i);
    if (h.sb < 0 && g.lastBlinds && g.lastBlinds.sbSeat >= 0) owe(g.lastBlinds.sbSeat);
  }

  _buyIn(i) {
    const p = this.session.game.players[i];
    return p.buyIn > 0 ? p.buyIn : this.cfg.startingStack;
  }

  _canDeal() {
    const g = this.session.game;
    if (g.players.filter((p) => p.stack > 0).length < 2) return false;
    if (this.mode === 'cash') {
      // somebody has to be playing: a connected person who is dealt in
      return this.seats.some((st, i) => isPerson(st) && st.connId !== null && !st.sittingOut && !st.vacate && g.players[i].stack > 0);
    }
    // a Sit & Go goes on while anyone is there (busted players watch the end)
    for (const c of this.clients.values()) if (c.hello) return true;
    return false;
  }

  _deal() {
    const s = this.session;
    if (!s || this.over || this.paused || this.destroyed) return false;
    if (s.hand && !s.isHandOver()) return false;
    let changed = this.mode === 'cash' ? this._betweenHands() : false;
    if (!this._canDeal()) {
      if (!this.waiting || changed) {
        this.waiting = true;
        this._broadcastInfo();
        if (changed) this._broadcastState();
      }
      return false;
    }
    if (this.waiting) {
      this.waiting = false;
      changed = true;
    }
    if (changed) this._broadcastInfo();
    const levelBefore = s.levelInfo ? s.levelInfo.level : null;
    const prevHand = s.hand || null;
    try {
      s.startHand();
      if (this.mode === 'cash') this._markMissedBlinds(prevHand, s.hand);
    } catch (err) {
      this.log('could not deal', err && err.message);
      this.waiting = true;
      this._broadcastInfo();
      return false;
    }
    this._eventIdx = 0;
    this.turn = null;
    this.lastActivity = this.now();
    if (s.levelInfo && levelBefore !== null && s.levelInfo.level !== levelBefore) {
      const L = s.levelInfo;
      this._toast(`Blinds up: level ${L.level} — ${L.sb}/${L.bb}${L.ante ? ` ante ${L.ante}` : ''}`);
    }
    const cache = new Map();
    this._broadcast((c) => ({ t: 'hand', number: s.hand.number, state: this._stateFor(c, cache) }));
    const { duration } = this._flush();
    this._step(Math.max(this._dur(TIMING.DEAL_MS), duration));
    return true;
  }

  _step(delay = 0) {
    this._clearTimer();
    const s = this.session;
    if (!s || this.over || this.destroyed) return;
    if (s.isHandOver()) {
      this._setTimer(() => this._onHandOver(), delay);
      return;
    }
    const seat = s.toAct;
    if (s.isHumanSeat(seat)) {
      this._setTimer(() => this._humanTurn(), delay);
      return;
    }
    this._setTimer(() => {
      const id = ++this.turnSeq;
      this.turn = { id, seat, human: false, deadline: null };
      this._broadcast(() => this._turnMsg(this.turn));
      // The bot decides now and plays that decision when its think time is over, so a timing tell can pace it. The
      // time spent deciding is taken off the wait: how long a bot takes never shows how hard it had to think (a
      // near-optimal bot computes far longer than a simple one, which would give it away at a Mystery table).
      const t0 = this.now();
      const tell = this._botTell();
      this._setTimer(() => this._botStep(), Math.max(0, this._thinkMs(tell) - Math.max(0, this.now() - t0)));
    }, delay);
  }

  _botStep() {
    const s = this.session;
    if (!s || this.over) return;
    if (s.isHandOver() || s.isHumanSeat(s.toAct)) return this._step(0);
    const rec = this._safeBotAct();
    this.turn = null;
    this.lastActivity = this.now();
    // live actions never carry the bot's reasoning, mix or tag (they would leak its hand)
    if (rec) this._broadcast(() => ({ t: 'action', rec: { seat: rec.seat, street: rec.street, action: rec.action, event: rec.event }, human: false }));
    const { duration } = this._flush();
    this._step(duration);
  }

  _safeBotAct() {
    const s = this.session;
    try {
      return s.botAct();
    } catch (err) {
      // Session.botAct already turns bot errors into a legal action; this is the last resort
      this.log('bot action failed', err);
      const seat = s.toAct;
      if (seat < 0) return null;
      const L = s.game.legalActions();
      const event = s.game.act(L && L.toCall === 0 ? { type: 'check' } : { type: 'fold' });
      const rec = { seat, street: event.street, action: { type: event.action }, event };
      s.decisions.push(rec);
      if (s.game.hand.finished) s._finishHand();
      return rec;
    }
  }

  _humanTurn() {
    const s = this.session;
    if (!s || this.over) return;
    if (s.isHandOver() || !s.isHumanSeat(s.toAct)) return this._step(0);
    const seat = s.toAct;
    const id = ++this.turnSeq;
    const timerMs = this.options.timer > 0 ? this.options.timer * 1000 : 0;
    this.turn = { id, seat, human: true, deadline: timerMs ? this.now() + timerMs : null };
    this._broadcast(() => this._turnMsg(this.turn));
    this._armTurn();
  }

  /** Timers of the current human turn: away -> quick auto-play; else the clock, and yourTurn (or a grace if offline). */
  _armTurn() {
    const t = this.turn;
    if (!t || !t.human) return;
    const st = this.seats[t.seat];
    const id = t.id;
    this._clearTurnTimers();
    if (st.away || st.vacate) {
      this._turnTimer = this._later(() => this._autoAct(id, 'away'), TIMING.AWAY_MS * this.pace);
      return;
    }
    if (t.deadline !== null) this._turnTimer = this._later(() => this._autoAct(id, 'timeout'), Math.max(0, t.deadline - this.now()));
    const c = this._clientOfSeat(t.seat);
    if (c) this._sendYourTurn(c);
    else this._graceTimer = this._later(() => this._autoAct(id, 'disconnected'), TIMING.GRACE_MS);
  }

  _sendYourTurn(c) {
    const t = this.turn;
    const s = this.session;
    if (!t || !t.human || c.seat !== t.seat || !s || s.isHandOver() || s.toAct !== t.seat) return;
    const view = s.game.viewFor(t.seat);
    view.handId = `${this.handNonce}:${view.handNumber}`; // never the engine id: it embeds the session seed
    const now = this.now();
    this._send(c, { t: 'yourTurn', turn: t.id, view, legal: view.legal, deadline: t.deadline, timeLeft: t.deadline ? Math.max(0, t.deadline - now) : null, now });
  }

  _autoActIfAway(i) {
    const t = this.turn;
    if (!t || !t.human || t.seat !== i) return;
    this._clearTurnTimers();
    const id = t.id;
    this._turnTimer = this._later(() => this._autoAct(id, 'away'), TIMING.AWAY_MS * this.pace);
  }

  /** Check if free, else fold: on timeout, for a disconnected player (after the grace) and for away players. */
  _autoAct(id, why) {
    const t = this.turn;
    const s = this.session;
    if (!t || t.id !== id || !t.human || !s || this.over || s.isHandOver() || s.toAct !== t.seat) return;
    const seat = t.seat;
    const st = this.seats[seat];
    if (why === 'away' && !st.away && !st.vacate) return this._reissueTurn(seat); // came back in the meantime
    if (why === 'timeout' || why === 'disconnected') {
      st.timeouts++;
      if (st.timeouts >= 2 && !st.away) {
        // two in a row: cash -> sitting out from the next hand; Sit & Go -> away (blinded out)
        st.away = true;
        if (this.mode === 'cash') st.sittingOut = true;
        this._toast(this.mode === 'cash' ? `${st.name} is sitting out` : `${st.name} is away`, 'warn');
        this._broadcastInfo();
      } else if (why === 'timeout') this._toast(`${st.name} ran out of time`, 'warn');
    }
    const L = s.game.legalActions();
    const err = this._applyHuman(seat, L && L.toCall === 0 ? { type: 'check' } : { type: 'fold' }, true);
    if (err) {
      this.log('auto action failed', err);
      if (this._applyHuman(seat, { type: 'fold' }, true)) this._gameOver(true); // cannot happen; never stall silently
    }
  }

  /**
   * Apply a human seat's action. Returns null, or the error when the action is illegal (nothing changed then). `auto`:
   * the room plays the turn itself (clock, away, lost connection); the echo says so, so the player's page does not take
   * it for an action it sent.
   */
  _applyHuman(seat, action, auto = false) {
    const s = this.session;
    let rec;
    try {
      rec = s.actAs(seat, action);
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
    this._clearTurnTimers();
    this.turn = null;
    this.lastActivity = this.now();
    this._broadcast(() => ({ t: 'action', rec: { seat: rec.seat, street: rec.street, action: rec.action, event: rec.event }, human: true, ...(auto ? { auto: true } : {}) }));
    const { duration } = this._flush();
    this._step(duration);
    return null;
  }

  /** Send the new engine events with each recipient's state. Returns the animation time. */
  _flush() {
    const h = this.session.hand;
    const events = h.events.slice(this._eventIdx);
    this._eventIdx = h.events.length;
    const { duration } = timelineFor(events, (ms) => this._dur(ms));
    const cache = new Map();
    this._broadcast((c) => ({ t: 'update', events, state: this._stateFor(c, cache) }));
    return { duration };
  }

  _onHandOver() {
    const s = this.session;
    if (!s || !s.hand || this.over) return;
    if (this.mode === 'cash' && s.over) s.over = false; // cash ends only when the host ends it
    const gap = this._endHand();
    if (gap === null) return;
    if (s.over) return this._gameOver(false);
    if (this.paused) return;
    this._setTimer(() => this._deal(), gap);
  }

  /**
   * Tell everyone how the finished hand on the table ended, once: its record and final state, and who it knocked
   * out. Returns the pause before the next deal (ms), or null when this hand's end was already told.
   */
  _endHand() {
    const s = this.session;
    const num = s.hand.number;
    if (this._endedHand === num) return null;
    this._endedHand = num;
    this.turn = null;
    const record = s.history[s.history.length - 1];
    const cache = new Map();
    const showdown = !!(s.hand.result && s.hand.result.showdown);
    const gap = (TIMING.HAND_END_MS + (showdown ? TIMING.SHOWDOWN_EXTRA_MS : 0)) * this.pace;
    const nextIn = s.over || this.paused ? null : gap; // ms until the next deal (null: paused or over)
    const places = this._places();
    if (record && record.number === num) this._broadcast((c) => ({ t: 'handEnd', record: recordFor(record, c.seat), state: this._stateFor(c, cache), places, nextIn }));
    const out = s.places.filter((x) => x.hand === num && x.place > 1);
    for (const p of out) {
      const text = `${s.game.players[p.seat].name} finished ${p.tied ? 'tied for ' : ''}${ordinal(p.place)}`;
      this._broadcast((c) => ({ t: 'toast', kind: c.seat === p.seat ? 'bad' : 'info', text }));
    }
    // a knocked-out seat is out, not away: nothing is played for it any more. The room info everyone holds said
    // "away" until now (_standing), so it is sent again
    const wereAway = out.map((p) => this.seats[p.seat]).filter((st) => st.away);
    for (const st of wereAway) st.away = false;
    if (wereAway.length && !this.over) this._broadcastInfo();
    return gap;
  }

  /** Finishing places so far (Sit & Go eliminations; empty for cash): public. */
  _places() {
    const s = this.session;
    return s && Array.isArray(s.places) ? s.places.map((p) => ({ ...p })) : [];
  }

  _gameOver(ended) {
    if (this.over) return;
    this.over = true;
    this.ended = !!ended;
    this.paused = false;
    this.waiting = false;
    this._clearAllTimers();
    this.turn = null;
    const s = this.session;
    if (s) {
      s.over = true;
      // Ended while the last hand's end was still being shown (its timer went with the others): that hand stands, its
      // chips are awarded, so its end is told first. Without it no client has the hand's record, and each would wait
      // for the end of a hand it saw finish and never show the game as over.
      if (s.hand && s.isHandOver()) this._endHand();
    }
    this.standings = this._computeStandings();
    this._broadcast(() => ({ t: 'gameOver', standings: this.standings, ended: this.ended }));
    this._broadcastInfo(); // bot types are revealed now
    this._broadcastState();
    this._closeTimer = this._later(() => this.destroy(), TIMING.CLOSE_AFTER_OVER_MS);
  }

  _computeStandings() {
    const s = this.session;
    if (!s) return [];
    const g = s.game;
    const running = !s.isHandOver();
    const chips = (i) => g.players[i].stack + (running ? g.players[i].contributed : 0) + (this.seats[i].reserved || 0);
    if (this.mode === 'tournament') {
      const placed = new Set(s.places.map((p) => p.seat));
      const finished = s.standings().map((x) => ({ ...x, chips: chips(x.seat) }));
      if (g.players.every((p) => placed.has(p.id))) return finished;
      // ended early: the finished places stand, the others are ranked by chips
      const pay = payoutsFor(g.players.length);
      const alive = g.players.map((p) => p.id).filter((i) => !placed.has(i));
      alive.sort((a, b) => chips(b) - chips(a));
      const out = alive.map((seat, k) => ({ seat, place: k + 1, name: g.players[seat].name, chips: chips(seat), prize: pay[k] || 0 }));
      return out.concat(finished).sort((a, b) => a.place - b.place);
    }
    // cash: everyone seated, by result (chips they leave with - bought in). A short buy-in bot leaves with its chips
    // at the table and those it cashed out along the way.
    const leaves = (st, i) => chips(i) + (st.cashedOut || 0);
    return this.seats
      .map((st, i) => ({ st, i }))
      .filter(({ st }) => isPerson(st) || st.kind === 'bot')
      .map(({ st, i }) => ({ seat: i, name: st.name, chips: leaves(st, i), boughtIn: st.buyIns, net: leaves(st, i) - st.buyIns }))
      .sort((a, b) => b.net - a.net || a.seat - b.seat)
      .map((x, k) => ({ ...x, place: k + 1 }));
  }
}

export function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}
