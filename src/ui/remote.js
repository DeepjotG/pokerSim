// Multiplayer client: connects to a room on the server and drives the same UI as the single-player Controller.
//
// The server is authoritative and sends each client only what that seat may see (src/net/room.js). This module
//   - opens the WebSocket, says hello (with this page's seat token, seattoken.js: a lost connection keeps the seat
//     even when the browser cannot save anything, a reload keeps it wherever the browser can save it),
//     shows the "choose a name" form when the room asks for one, and resolves once the client has a place;
//   - RemoteController: the Controller's interface (events, tableState(), act(), ...) backed by server messages.
//     Messages are queued and played at the pace of the table animations (an `update` waits for its timeline),
//     so the table, the dock and the overlay see exactly the same sequence as in single-player;
//   - MirrorSession: the Session fields the UI reads, rebuilt from the messages (no hidden information: it only
//     ever holds what the server sent to this seat);
//   - the coach (host only, or guests when the host allowed it) runs here in the browser, on the player's own
//     view: nothing coach-related is ever sent to the server or to other players.

import { PROTOCOL_VERSION, CLOSE, ERRORS, normalizeRoomCode, sanitizeName, LIMITS } from '../net/protocol.js';
import { timelineFor } from '../game/tablestate.js';
import { publicRecord, payoutsFor } from '../game/session.js';
import { Tracker } from '../game/tracker.js';
import { classifyHand } from '../strategy/handinfo.js';
import { advise, gradeDecision, getBot } from './bridge.js';
import { el, clear } from './dom.js';
import * as store from './store.js';
import { seatKeeper } from './seattoken.js';
import { trimAdvice, trimCursor, ownActionNumber } from './decisionlog.js';

const GRADE_ORDER = ['best', 'in-mix', 'fine', 'inaccuracy', 'mistake', 'blunder'];
const gradeAtLeast = (g, min) => min !== 'off' && GRADE_ORDER.indexOf(g) >= GRADE_ORDER.indexOf(min);
const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const NAME_KEY = 'mpName';

/** Close codes after which the client must not reconnect by itself. */
const FINAL_CLOSES = new Set([CLOSE.ROOM_CLOSED, CLOSE.KICKED, CLOSE.REPLACED, CLOSE.VERSION, CLOSE.NO_ROOM, CLOSE.ROOM_FULL, CLOSE.POLICY]);

export const CLOSE_TEXT = {
  [CLOSE.ROOM_CLOSED]: 'The table has closed.',
  [CLOSE.KICKED]: ERRORS.kicked,
  [CLOSE.REPLACED]: 'This seat was opened in another tab or on another device.',
  [CLOSE.VERSION]: ERRORS.version,
  [CLOSE.NO_ROOM]: ERRORS.no_room,
  [CLOSE.ROOM_FULL]: 'The table is full.',
  [CLOSE.POLICY]: 'The connection was closed by the server.',
};

/** The URL of the room's WebSocket on this server. */
export function socketUrl(loc = location) {
  return `${loc.protocol === 'https:' ? 'wss:' : 'ws:'}//${loc.host}/ws`;
}

/** Tracker input from a hand record as this seat received it (hidden hole cards are empty: only actions count). */
export function trackerInput(rec) {
  const folded = (i) => rec.events.some((e) => e.type === 'action' && e.player === i && e.action === 'fold');
  return {
    hand: { number: rec.number, bigBlind: rec.bigBlind, positions: rec.positions, events: rec.events, result: rec.result },
    players: rec.startStacks.map((s, i) => ({ inHand: s > 0, folded: folded(i), hole: (rec.holes && rec.holes[i]) || [] })),
  };
}

// ------------------------------------------------------------------ mirror of the Session

export class MirrorSession {
  constructor(room) {
    this.room = room;
    this.hero = -1;
    this.mode = 'cash';
    this.over = false;
    this.handsPlayed = 0;
    this.cfg = null;
    this.hand = null;
    this.toAct = -1;
    this.bots = [];
    this.history = [];
    this.publicHistory = Object.freeze([]);
    this.places = [];
    this.levelInfo = null;
    this.seed = `mp:${room}`;
    this.initialStacks = [];
    this.drillDepth = undefined;
    this.tracker = new Tracker([], 1);
    this._final = null;
    this._pendingView = null; // own engine view while it is this seat's turn
    this._isHeroTurn = () => false;
    const self = this;
    this.game = {
      players: [],
      bigBlind: 0,
      smallBlind: 0,
      viewFor: (seat) => (seat === self.hero && self._pendingView ? self._pendingView : null),
    };
    this._trackerView = null;
  }

  get trackerView() {
    if (this._trackerView) return this._trackerView;
    const t = this.tracker;
    this._trackerView = Object.freeze({ tendencies: (i) => t.tendencies(i), winrate: (i) => t.winrate(i), series: (i) => t.series(i) });
    return this._trackerView;
  }

  /** A `game` message: the table's shape and stakes. */
  reset(cfg, places = []) {
    const sameShape = this.cfg && this.cfg.size === cfg.size;
    this.cfg = cfg;
    this.mode = cfg.mode === 'tournament' ? 'tournament' : 'cash';
    this.game.bigBlind = cfg.bigBlind;
    this.game.smallBlind = cfg.smallBlind;
    this.game.players = cfg.names.map((name, i) => ({ id: i, name, stack: 0, bet: 0, contributed: 0, inHand: false, folded: true, allIn: false }));
    if (!sameShape) {
      this.tracker = new Tracker(cfg.names.map((name) => ({ name })), cfg.bigBlind);
      this._trackerView = null;
      this.history = [];
      this.publicHistory = Object.freeze([]);
    } else {
      cfg.names.forEach((name, i) => {
        if (this.tracker.players[i] && this.tracker.players[i].name !== name) this.tracker.resetSeat(i, name);
      });
    }
    if (this.mode === 'tournament') this.initialStacks = cfg.names.map(() => cfg.startingStack);
    this.places = Array.isArray(places) ? places.map((p) => ({ ...p })) : [];
  }

  /** Copy what the state shows into the Session-shaped fields. */
  applyState(state) {
    if (!state) return;
    this.toAct = state.toAct;
    this.over = !!state.over || this.over;
    if (Number.isFinite(state.handsPlayed)) this.handsPlayed = state.handsPlayed;
    this.levelInfo = state.level || null;
    if (Number.isFinite(state.bigBlind)) this.game.bigBlind = state.bigBlind;
    if (Number.isFinite(state.smallBlind)) this.game.smallBlind = state.smallBlind;
    const players = this.game.players;
    state.seats.forEach((s, i) => {
      const p = players[i] || (players[i] = { id: i });
      Object.assign(p, { id: i, name: s.name, stack: s.stack, bet: s.bet, contributed: s.contributed, inHand: !!s.inHand, folded: !!s.folded, allIn: !!s.allIn });
    });
    players.length = state.seats.length;
    const h = this.hand;
    if (h && state.handNumber === h.number) {
      h.board = state.board.slice();
      h.street = state.street;
      h.dealer = state.dealer;
      if (state.result && !h.finished) {
        h.finished = true;
        h.result = state.result;
      }
    }
  }

  startHand(number, state) {
    this.hand = {
      number,
      events: [],
      positions: positionsOf(state),
      dealer: state.dealer,
      sb: state.sbSeat ?? -1,
      bb: state.bbSeat ?? -1,
      board: state.board.slice(),
      street: state.street,
      finished: !!state.result,
      result: state.result || null,
      allIn: null,
      bigBlind: state.bigBlind,
    };
    if (this.mode === 'cash' && !this.initialStacks.length) this.initialStacks = state.seats.map((s) => s.stack + s.contributed);
    this.applyState(state);
  }

  addEvents(events) {
    const h = this.hand;
    if (!h) return;
    for (const e of events) {
      h.events.push(e);
      if (e.type === 'allin-runout') h.allIn = { street: e.street, board: (e.board || h.board).slice() };
    }
  }

  /** A finished hand: history, the HUD tracker and the places. */
  finish(record, state, places) {
    if (record) {
      this.history = [...this.history.slice(-499), record];
      this.publicHistory = Object.freeze([...this.publicHistory.slice(-499), publicRecord(record)]);
      try {
        this.tracker.record(trackerInput(record));
      } catch (err) {
        if (typeof console !== 'undefined') console.warn('[mp] tracker could not record the hand', err);
      }
      if (this.hand && this.hand.number === record.number) {
        this.hand.finished = true;
        this.hand.result = record.result;
      }
    }
    if (Array.isArray(places)) this.places = places.map((p) => ({ ...p }));
    this.applyState(state);
  }

  end(standings) {
    this.over = true;
    this._final = Array.isArray(standings) ? standings.map((x) => ({ ...x })) : null;
  }

  isHandOver() {
    return !this.hand || !!this.hand.finished;
  }

  isHumanTurn() {
    return this._isHeroTurn();
  }

  standings() {
    if (this._final) return this._final.map((x) => ({ ...x }));
    const n = this.game.players.length;
    const pay = payoutsFor(n);
    const prizeOf = (x) => {
      const k = x.tied > 1 ? x.tied : 1;
      let sum = 0;
      for (let q = 0; q < k; q++) sum += pay[x.place - 1 + q] || 0;
      return sum / k;
    };
    return [...this.places].sort((a, b) => a.place - b.place).map((x) => ({ ...x, name: (this.game.players[x.seat] || {}).name || '', prize: prizeOf(x) }));
  }

  /** Bot identities from the room info (null while types are hidden, for people and open seats). */
  setBots(info) {
    this.bots = (info && info.seats ? info.seats : []).map((s) => {
      if (s.kind !== 'bot' || !s.botId) return null;
      const base = getBot(s.botId);
      const def = base ? { ...base } : { id: s.botId, name: s.name, tier: s.tier, avatar: s.avatar, short: s.short, style: s.style };
      return { def };
    });
  }
}

function positionsOf(state) {
  const out = {};
  state.seats.forEach((s, i) => {
    if (s.position) out[i] = s.position;
  });
  return out;
}

// ------------------------------------------------------------------ the controller

export class RemoteController {
  /**
   * @param {object} o
   * @param {string} o.room            room code
   * @param {object} o.you             { seat, token, isHost, name, coach }
   * @param {object} o.info            last room info
   * @param {Function} o.send          (msg) => boolean
   * @param {Function} [o.isHidden]    () => boolean (tab hidden: catch up instantly)
   * @param {object} [o.settings]
   */
  constructor({ room, you, info, send, isHidden = () => false, settings = {} }) {
    this.room = room;
    this.you = { ...you };
    this.info = info || null;
    this._send = send;
    this._isHidden = isHidden;
    this.coach = !!you.coach;
    this.settings = { coachMode: 'balanced', lambda: 0.7, grading: this.coach, mistakeAlerts: this.coach ? 'mistake' : 'off', hideBotTypes: false, showBotCards: false, spectateAdvice: false, ...settings };
    if (!this.coach) Object.assign(this.settings, { grading: false, mistakeAlerts: 'off' });
    this.listeners = new Map();
    this.session = null;
    this.cfg = null;
    this.phase = 'idle';
    this.serverPaused = false;
    this.decisions = [];
    this.practice = { takebacks: 0, hints: 0 };
    this.preAction = null;
    this.lastActions = new Map();
    this.net = { status: 'connected', attempts: 0 };
    this.animScale = 1;
    this._queue = [];
    this._started = false;
    this._wait = null;
    this._state = null; // last emitted server state (this seat's perspective)
    this._pending = null; // { id, view, legal, deadline (local clock), sent }
    this._advice = null;
    this._adviceTimer = null;
    this._hintPending = false;
    this._sentDecision = null; // decision built in act(), graded on the echo
    this._endedHand = -1;
    this._resync = false;
    this._mirror = new MirrorSession(room);
    this._mirror.hero = you.seat;
    this._mirror._isHeroTurn = () => !!this._pending && !this._pending.sent && this.phase === 'hero';
    if (info) this._mirror.setBots(info);
    this.nextDealAt = null;
  }

  // ------------------------------------------------------------------ events (same contract as Controller)

  on(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
    return () => this.listeners.get(type)?.delete(fn);
  }

  emit(type, detail = {}) {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(detail);
      } catch (err) {
        if (typeof console !== 'undefined') console.error(`[mp] '${type}' listener failed:`, err);
      }
    }
  }

  // ------------------------------------------------------------------ getters the UI reads

  get heroSeat() {
    return this.you.seat;
  }

  get spectating() {
    return this.you.seat < 0;
  }

  get paused() {
    return this.serverPaused && (this.phase === 'handOver' || this.phase === 'idle');
  }

  get fastForwarding() {
    return this._queue.length > 3 || this._resync || !!this._isHidden();
  }

  get canUndo() {
    return false;
  }

  get settled() {
    const h = this.session && this.session.hand;
    return !h || !h.finished || this._endedHand === h.number;
  }

  get started() {
    return !!(this.info && this.info.started);
  }

  // ------------------------------------------------------------------ lifecycle

  /** Release the messages received so far (call once every listener is attached). */
  start() {
    this._started = true;
    this._pump();
  }

  /** A message from the server (in arrival order). */
  receive(m) {
    if (!m || typeof m !== 'object') return;
    switch (m.t) {
      case 'welcome':
        return this._onWelcome(m);
      case 'room':
        this.info = m.info;
        this._mirror.setBots(m.info);
        this.emit('room', { info: m.info });
        this._followPause();
        return;
      case 'pause':
        this.serverPaused = !!m.paused;
        if (!this.session || this.session.isHandOver()) this.emit('pause', { paused: this.paused });
        else if (m.paused && this.you.isHost) this.emit('toast', { kind: 'info', text: 'The game pauses after this hand.' });
        if (!m.paused) this.emit('pause', { paused: false });
        return;
      case 'error':
        return this._onError(m);
      case 'needName':
        this.info = m.info || this.info;
        this.emit('needName', { info: this.info });
        return;
      default:
        this._queue.push({ m, at: clock() });
        this._pump();
    }
  }

  _onWelcome(m) {
    const seatChanged = m.you.seat !== this.you.seat;
    this.you = { ...m.you };
    this.info = m.info || this.info;
    this._mirror.hero = this.you.seat;
    if (this.info) this._mirror.setBots(this.info);
    // a new welcome (reconnect, seat change): the server resends the table; play it at once
    this._queue.length = 0;
    this._clearWait();
    this._pending = null;
    this._sentDecision = null;
    this._resync = true;
    this.emit('welcome', { you: { ...this.you }, info: this.info, seatChanged });
    this.emit('room', { info: this.info });
    this._followPause();
  }

  /**
   * The room info always says whether the table is paused; a 'pause' message comes only with a change. One can be
   * missed (the connection was down when the host resumed) and none comes when the game ends: then the info counts.
   */
  _followPause() {
    const on = !!(this.info && this.info.paused);
    if (on === this.serverPaused) return;
    this.serverPaused = on;
    this.emit('pause', { paused: this.paused });
  }

  _onError(m) {
    if (m.code === 'stale_turn') {
      // the action was not played: the turn had passed (the server played it, the hand moved on). The error says which
      // turn it answers; by the time it comes the player may be on a later turn, which must stay as it is.
      const p = this._pending;
      if (p && p.sent && (!Number.isInteger(m.turn) || m.turn === p.id)) {
        this._dropSentDecision();
        this._pending = null;
        if (this.phase === 'hero') this.phase = 'bots';
        this._emitLocal();
      }
      return;
    }
    if (m.code === 'illegal_action') {
      // a fresh yourTurn follows; the decision we built for it does not count
      if (this._sentDecision) {
        this.decisions.length = this._sentDecision.index;
        this._sentDecision = null;
      }
      if (this._pending) this._pending.sent = false;
      this.emit('toast', { kind: 'bad', text: m.text || ERRORS.illegal_action });
      return;
    }
    if (m.code === 'kicked' || m.code === 'replaced') return; // the close code follows (connectRoom handles it)
    this.emit('toast', { kind: 'warn', text: m.text || ERRORS[m.code] || 'Something went wrong.' });
  }

  _clearWait() {
    if (this._wait) clearTimeout(this._wait);
    this._wait = null;
  }

  _pump() {
    while (this._started && !this._wait && this._queue.length) {
      const { m, at } = this._queue.shift();
      try {
        this._play(m, at);
      } catch (err) {
        if (typeof console !== 'undefined') console.error('[mp] could not play a server message', m && m.t, err);
      }
    }
    if (!this._queue.length && !this._wait) this._resync = false;
  }

  _waitFor(ms) {
    if (!(ms > 0)) return;
    this._wait = setTimeout(() => {
      this._wait = null;
      this._pump();
    }, ms);
  }

  /** Is a turn message stale (a later action, turn or hand is already queued)? */
  _superseded() {
    return this._queue.some((q) => q.m.t === 'action' || q.m.t === 'turn' || q.m.t === 'yourTurn' || q.m.t === 'hand' || q.m.t === 'handEnd');
  }

  _play(m, at) {
    const mir = this._mirror;
    switch (m.t) {
      case 'game': {
        this.cfg = m.cfg;
        this.animScale = Number.isFinite(m.cfg.animScale) ? m.cfg.animScale : 1;
        mir.reset(m.cfg, m.places);
        if (!this.session) this.session = mir;
        this.phase = 'idle';
        this._state = null;
        this.lastActions.clear();
        this.emit('game', { cfg: m.cfg });
        return;
      }
      case 'hand': {
        if (!this.session) return;
        this.lastActions.clear();
        if (m.resume) {
          mir.startHand(m.number, m.state);
          this._endedHand = m.state.result ? m.number : -1;
          this.phase = m.state.over ? 'gameOver' : m.state.result ? 'handOver' : 'bots';
          for (const [k, v] of Object.entries(lastActionsOf(m.state))) this.lastActions.set(Number(k), v);
          this._state = m.state;
          this.emit('game', { cfg: this.cfg });
          return;
        }
        mir.startHand(m.number, m.state);
        this._endedHand = -1;
        this.phase = 'bots';
        this.preAction = null;
        this._pending = null;
        this._sentDecision = null;
        this.nextDealAt = null;
        this._state = m.state;
        this.emit('hand', { number: m.number, state: this.tableState() });
        return;
      }
      case 'update': {
        if (!this.session) return;
        mir.addEvents(m.events);
        mir.applyState(m.state);
        for (const e of m.events) {
          if (e.type === 'action') this.lastActions.set(e.player, { action: e.action, to: e.to, amount: e.amount, allIn: !!e.allIn, street: e.street });
          if (e.type === 'street') for (const [seat, a] of this.lastActions) if (a.action !== 'fold') this.lastActions.delete(seat);
        }
        if (this.phase === 'hero' && this._pending && this._pending.sent && m.events.length) this.phase = 'bots';
        this._state = m.state;
        const ff = this.fastForwarding;
        const { timeline, duration } = timelineFor(m.events, ff ? 0 : this.animScale);
        this.emit('update', { events: m.events, timeline, duration, state: this.tableState() });
        this._waitFor(duration);
        return;
      }
      case 'action':
        return this._onActionEcho(m);
      case 'turn': {
        if (this._superseded()) return;
        const timed = Number.isFinite(m.timeLeft) && m.timeLeft > 0;
        const left = timed ? Math.max(0, m.timeLeft - (clock() - at)) : 0;
        const isBot = this.info && this.info.seats[m.seat] && this.info.seats[m.seat].kind === 'bot';
        this.emit('botTurn', { seat: m.seat, ms: isBot ? 0 : Math.round(left) });
        return;
      }
      case 'yourTurn':
        if (this._superseded()) return;
        return this._startHeroTurn(m, at);
      case 'handEnd': {
        if (!this.session) return;
        mir.finish(m.record, m.state, m.places);
        this._pending = null;
        this._endedHand = m.record ? m.record.number : this._endedHand;
        this.phase = m.state && m.state.over ? 'gameOver' : 'handOver';
        this._state = m.state;
        this.nextDealAt = Number.isFinite(m.nextIn) ? clock() + m.nextIn : null;
        this.emit('handEnd', { record: m.record, state: this.tableState(), nextIn: m.nextIn ?? null });
        if (this.serverPaused) this.emit('pause', { paused: true });
        return;
      }
      case 'toast':
        this.emit('toast', { kind: m.kind, text: m.text });
        return;
      case 'gameOver': {
        mir.end(m.standings);
        this.phase = 'gameOver';
        this._pending = null;
        // nothing more will be shown for the hand on the table: it counts as shown, whatever the room sent before
        // (else `settled` stays false for good and the dock never learns that the game is over)
        if (mir.hand && mir.hand.finished) this._endedHand = mir.hand.number;
        if (this._state) this._state = { ...this._state, over: true };
        const hp = (m.standings || []).find((x) => x.seat === this.you.seat);
        this.emit('gameOver', { standings: m.standings, heroPlace: hp ? hp.place : null, ended: !!m.ended });
        return;
      }
      default:
    }
  }

  /** The decision built for an action that was never played (the turn had passed): it is no decision of the player's. */
  _dropSentDecision() {
    const d = this._sentDecision;
    this._sentDecision = null;
    if (d && this.decisions[this.decisions.length - 1] === d) this.decisions.pop();
  }

  _onActionEcho(m) {
    const rec = m.rec;
    const own = rec.seat === this.you.seat && this.you.seat >= 0;
    // m.auto: the server played this turn itself, so an action this page sent for it was not played (its 'stale_turn'
    // error follows) and must not be graded as if it were
    if (own && !m.auto && this._sentDecision && this._pending && this._pending.sent) {
      const decision = this._sentDecision;
      this._sentDecision = null;
      decision.chosen = { ...rec.action };
      if (decision.advice) {
        try {
          decision.grade = gradeDecision(decision.advice, { type: rec.action.type, amount: rec.action.amount });
        } catch {
          decision.grade = null;
        }
      }
      this._pending = null;
      this.emit('action', { rec, human: true });
      this.emit('graded', { decision });
      const g = decision.grade;
      if (g && gradeAtLeast(g.grade, this.settings.mistakeAlerts)) this.emit('toast', { kind: g.grade === 'inaccuracy' ? 'warn' : 'bad', text: g.text, retry: true });
      return;
    }
    if (own) {
      // the server played this turn for us (the clock ran out, or we were away)
      if (this._pending && this._pending.sent) this._dropSentDecision();
      this._pending = null;
      if (this.phase === 'hero') this.phase = 'bots';
    }
    this.emit('action', { rec, human: own });
  }

  _startHeroTurn(m, at) {
    const view = m.view;
    const timed = Number.isFinite(m.timeLeft) && m.timeLeft > 0;
    this._pending = { id: m.turn, view, legal: m.legal, deadline: timed ? at + m.timeLeft : null, sent: false };
    this._mirror._pendingView = view;
    if (this._mirror.hand && Array.isArray(view.events) && view.events.length > this._mirror.hand.events.length) {
      // after a resume the mirror starts without the earlier events: take them from the view
      this._mirror.hand.events = view.events.slice();
    }
    this.phase = 'hero';
    this._advice = null;
    const L = m.legal;
    const pre = this.preAction;
    this.preAction = null;
    if (pre === 'checkFold') return void this.act(L.canCheck ? { type: 'check' } : { type: 'fold' }, { pre: true });
    if (pre === 'check' && L.canCheck) return void this.act({ type: 'check' }, { pre: true });
    if (pre === 'callAny') return void this.act(L.toCall > 0 ? { type: 'call' } : { type: 'check' }, { pre: true });
    this.emit('botTurn', { seat: this.you.seat, ms: timed ? Math.round(Math.max(0, m.timeLeft - (clock() - at))) : 0 });
    this.emit('heroTurn', { view, legal: L, deadline: this._pending.deadline });
    this._emitLocal();
    if (this.coach && (this.settings.grading || this.listeners.get('advice')?.size)) this._emitAdviceSoon();
  }

  /** An update without events: the dock and the table repaint from tableState(). */
  _emitLocal() {
    if (!this._state) return;
    this.emit('update', { events: [], timeline: [], duration: 0, state: this.tableState() });
  }

  // ------------------------------------------------------------------ the player's own actions

  act(action, { pre = false } = {}) {
    const p = this._pending;
    if (!p || p.sent || this.phase !== 'hero') return null;
    const view = p.view;
    const amount = Number.isFinite(action.amount) ? Math.round(action.amount) : undefined;
    const msg = { t: 'act', turn: p.id, action: amount === undefined ? { type: action.type } : { type: action.type, amount } };
    if (!this._send(msg)) {
      this.emit('toast', { kind: 'bad', text: 'Not connected: your action was not sent.' });
      return null;
    }
    p.sent = true;
    let decision = true;
    if (this.coach) {
      const advice = this.settings.grading ? this._adviceFor(view) : this._cachedAdvice(view);
      decision = {
        index: this.decisions.length,
        hint: this._hintPending,
        handNumber: view.handNumber,
        // which of this seat's own actions in the hand, counted in the server's full event list for this turn: the
        // server plays some turns itself (clock, away), and after a reload the mirror's own list starts empty
        heroAct: ownActionNumber(view.events, view.seat),
        handId: view.handId,
        street: view.street,
        position: view.position,
        hole: view.hole.slice(),
        board: view.board.slice(),
        pot: view.pot,
        toCall: view.legal.toCall,
        bigBlind: view.bigBlind,
        chosen: { type: action.type, ...(amount === undefined ? {} : { amount }) },
        pre,
        advice,
        grade: null,
      };
      this.decisions.push(decision);
      this._sentDecision = decision;
      this._trimAdvice();
    }
    this._hintPending = false;
    this._advice = null;
    this.phase = 'bots';
    this._emitLocal();
    return decision;
  }

  setPreAction(kind) {
    this.preAction = kind || null;
    this._emitLocal();
  }

  markHint() {
    if (!this.coach || !this._pending || this._pending.sent) return;
    if (!this._hintPending) this.practice.hints++;
    this._hintPending = true;
  }

  // the single-player-only flows: never available at a shared table
  canRetry() {
    return false;
  }
  retryFrom() {
    return false;
  }
  undo() {
    return false;
  }
  deal() {
    return false;
  }
  newGame() {}
  continueWithoutHero() {
    return false;
  }
  fastForward() {}

  /** Only the host's explicit Pause reaches the server; every other caller is ignored. */
  setPaused(on, { explicit = false } = {}) {
    if (!explicit || !this.you.isHost) return;
    this._send({ t: 'pause', on: !!on });
  }

  // room commands
  setMusic(track, action) {
    return this._send({ t: 'music', track, action });
  }
  sendStart() {
    return this._send({ t: 'start' });
  }
  /** Sit out / come back. Like act(): when the connection is down nothing is sent, and the player is told. */
  sitOut(on) {
    if (this._send({ t: 'sitOut', on: !!on })) return true;
    this.emit('toast', { kind: 'warn', text: 'Not connected: try again in a moment.' });
    return false;
  }
  leave() {
    return this._send({ t: 'leave' });
  }
  kick(seat) {
    return this._send({ t: 'kick', seat });
  }
  end() {
    return this._send({ t: 'end' });
  }
  join(name) {
    return this._send({ t: 'join', name: sanitizeName(name, 'Player') || 'Player' });
  }

  updateSettings(patch) {
    const p = { ...patch };
    // what a shared table never allows, whatever the stored settings say
    p.showBotCards = false;
    p.spectateAdvice = false;
    if (!this.coach) Object.assign(p, { grading: false, mistakeAlerts: 'off' });
    const lensChanged = ['coachMode', 'lambda'].some((k) => k in p && p[k] !== this.settings[k]);
    Object.assign(this.settings, p);
    this.emit('settings', { settings: { ...this.settings } });
    if (lensChanged) this.invalidateAdvice();
  }

  // ------------------------------------------------------------------ coach (this seat only)

  _ctx() {
    const s = this._mirror;
    return {
      tracker: s.trackerView,
      history: s.publicHistory,
      level: s.levelInfo,
      mode: this.settings.coachMode,
      lambda: this.settings.lambda,
      detail: 'full',
      icm: s.mode === 'tournament' ? { payouts: payoutsFor(s.game.players.length) } : undefined,
      seat: this.you.seat,
    };
  }

  _key(view) {
    return `${view.handId}|${view.seat}|${view.events.length}`;
  }

  _cachedAdvice(view) {
    return this._advice && this._advice.key === this._key(view) ? this._advice.advice : null;
  }

  _adviceFor(view) {
    if (!this.coach || !view) return null;
    const hit = this._cachedAdvice(view);
    if (hit) return hit;
    let a = null;
    try {
      a = advise(view, this._ctx());
    } catch (err) {
      if (typeof console !== 'undefined') console.error('[mp] advise failed:', err);
    }
    this._advice = { key: this._key(view), advice: a };
    return a;
  }

  /** Advice for this seat's pending decision (null at any other moment, and always for guests without the coach). */
  currentAdvice() {
    const p = this._pending;
    if (!this.coach || !p || p.sent || this.phase !== 'hero') return null;
    return this._adviceFor(p.view);
  }

  invalidateAdvice() {
    this._advice = null;
    if (this.coach && this._pending && !this._pending.sent && this.phase === 'hero') this._emitAdviceSoon();
  }

  _emitAdviceSoon() {
    if (this._adviceTimer) clearTimeout(this._adviceTimer);
    this._adviceTimer = setTimeout(() => {
      this._adviceTimer = null;
      const p = this._pending;
      if (!p || p.sent || this.phase !== 'hero') return;
      const advice = this._adviceFor(p.view);
      if (advice) this.emit('advice', { advice, seat: this.you.seat });
    }, 30);
  }

  /** Keep the full coach advice only while it can still be shown (decisionlog.js). */
  _trimAdvice() {
    const ds = this.decisions;
    if (!ds.length) return;
    const h = this._mirror ? this._mirror.history : null;
    trimAdvice(ds, (this._trim = this._trim || trimCursor()), ds[ds.length - 1].handNumber, h && h.length ? h[0].number : null);
  }

  // ------------------------------------------------------------------ render state

  /** The last state the server sent, with the local fields the client owns. */
  tableState() {
    const s = this._state;
    if (!s) return null;
    const p = this._pending;
    const hero = this.phase === 'hero' && p && !p.sent;
    const h = this._mirror.hand;
    let heroHand = null;
    if (this.coach && s.heroInHand && s.heroSeat >= 0) {
      const cards = s.seats[s.heroSeat] && s.seats[s.heroSeat].cards;
      if (Array.isArray(cards) && cards.length === 2 && cards[0] >= 0) {
        try {
          heroHand = classifyHand(cards, s.board);
        } catch {
          heroHand = null;
        }
      }
    }
    const settled = this.settled;
    // who sits out or is away changes between two table states (room info): the newest word counts
    const now = this.info && Array.isArray(this.info.seats) && this.info.started ? this.info.seats : null;
    const presence = (i) => (now && now[i] ? { sittingOut: !!now[i].sittingOut, away: !!now[i].away, waitingForBB: !!now[i].waitingForBB } : null);
    return {
      ...s,
      seats: s.seats.map((x, i) => ({ ...x, ...presence(i) })),
      board: s.board.slice(),
      phase: this.phase,
      paused: this.paused,
      legal: hero ? p.legal : null,
      preAction: this.preAction,
      canUndo: false,
      heroHand,
      settled,
      shownBoard: h && h.allIn && s.result && settled ? h.allIn.board.slice() : (s.shownBoard || s.board).slice(),
      mp: true,
      deadline: hero ? p.deadline : null,
    };
  }

  destroy() {
    this._clearWait();
    if (this._adviceTimer) clearTimeout(this._adviceTimer);
    this._adviceTimer = null;
    this._queue.length = 0;
    this.listeners.clear();
  }
}

function lastActionsOf(state) {
  const out = {};
  state.seats.forEach((s, i) => {
    if (s.lastAction) out[i] = s.lastAction;
  });
  return out;
}

// ------------------------------------------------------------------ connection + join form

/**
 * Connect to room `code`. Resolves with { controller, room, conn, seat, you, info } once this client has a seat or
 * watches (`seat`: the page's seat token keeper, seattoken.js).
 * Renders the "choose a name" form and any fatal error into `root` (the lobby screen, visible at load).
 * Never resolves when the room cannot be joined (the error stays on screen with a link back to the lobby).
 * `token`: a seat token handed to this page when nothing could be saved (seattoken.js takeHandover: the host arriving
 * from the lobby, or the page reloading itself for a new role).
 */
export function connectRoom(rawCode, { root, isHidden = () => false, WebSocketImpl = globalThis.WebSocket, url = null, onClose = null, token = null } = {}) {
  const room = normalizeRoomCode(rawCode);
  return new Promise((resolve) => {
    if (!room) {
      showFatal(root, 'That is not a table code.', 'Table codes have 6 letters and digits, like ABC234.');
      return;
    }
    const conn = new Connection({ room, WebSocketImpl, url: url || socketUrl() });
    // The page's own token, in memory first: every hello (the first one, and each reconnect) uses it, so a storage
    // that cannot be written costs nobody their seat.
    const seat = seatKeeper(room);
    // A token handed to this page counts only for a browser that kept none for this table, and only until the server
    // has answered: accepted, it comes back in `welcome` and is kept like any other; refused, it is forgotten.
    let handed = token;
    let controller = null;
    let resolved = false;
    const finish = (you, info) => {
      if (resolved) return;
      resolved = true;
      controller = new RemoteController({ room, you, info, send: (msg) => conn.send(msg), isHidden });
      conn.controller = controller;
      for (const m of conn.backlog.splice(0)) controller.receive(m);
      resolve({ controller, room, conn, seat, get you() {
        return controller.you;
      }, get info() {
        return controller.info;
      } });
    };
    conn.onMessage = (m) => {
      if (m && (m.t === 'welcome' || m.t === 'needName')) handed = null;
      if (m && m.t === 'welcome' && m.you && resolved) {
        // a seat taken while watching, or given up (left a cash table): the token follows
        if (m.you.token) seat.set(m.you.token);
        else seat.clear();
      }
      if (controller) return controller.receive(m);
      if (m.t === 'welcome') {
        if (m.you && m.you.token) seat.set(m.you.token);
        clearForm(root);
        finish(m.you, m.info);
        return;
      }
      if (m.t === 'needName') {
        showJoinForm(root, room, m.info, {
          onJoin: (name) => {
            store.save(NAME_KEY, name);
            conn.send({ t: 'join', name });
          },
          onWatch: () => {
            clearForm(root);
            finish({ seat: -1, token: null, isHost: false, name: '', coach: false }, m.info);
          },
        });
        return;
      }
      if (m.t === 'error' && !controller) {
        if (m.code === 'room_full' || m.code === 'no_room' || m.code === 'version' || m.code === 'kicked') return; // the close follows
        showFormError(root, m.text || ERRORS[m.code] || 'Something went wrong.');
        return;
      }
      conn.backlog.push(m);
    };
    conn.onFinalClose = (code, reason) => {
      if (code === CLOSE.KICKED || code === CLOSE.ROOM_CLOSED || code === CLOSE.NO_ROOM) seat.clear();
      const text = CLOSE_TEXT[code] || reason || 'The connection was closed.';
      if (!resolved) showFatal(root, text, code === CLOSE.VERSION ? 'Reload the page to get the current version.' : '');
      if (controller) {
        controller.net = { status: 'closed', code, text };
        controller.emit('net', { status: 'closed', code, text });
      }
      if (onClose) onClose(code, text);
    };
    conn.onStatus = (status, attempts) => {
      if (controller) {
        controller.net = { status, attempts };
        controller.emit('net', { status, attempts });
      } else if (status === 'reconnecting' && attempts >= 3 && !resolved) {
        showFatal(root, 'Cannot reach the table server.', 'Check that the host’s computer is on and that you are on the same network, then reload.');
      }
    };
    conn.helloToken = () => seat.get() || handed;
    conn.open();
  });
}

/** The WebSocket with hello, reconnection (with the page's seat token) and a send queue-free send(). */
class Connection {
  constructor({ room, WebSocketImpl, url }) {
    this.room = room;
    this.WS = WebSocketImpl;
    this.url = url;
    this.ws = null;
    this.backlog = [];
    this.attempts = 0;
    this.closedForGood = false;
    this.controller = null;
    this.onMessage = () => {};
    this.onFinalClose = () => {};
    this.onStatus = () => {};
    this.helloToken = () => null;
    this._retry = null;
  }

  open() {
    if (this.closedForGood) return;
    let ws;
    try {
      ws = new this.WS(this.url);
    } catch {
      this._scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.addEventListener('open', () => {
      const token = this.helloToken();
      ws.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, room: this.room, ...(token ? { token } : {}) }));
    });
    ws.addEventListener('message', (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      if (m && m.t === 'welcome') {
        if (this.attempts > 0) this.onStatus('connected', 0);
        this.attempts = 0;
      }
      this.onMessage(m);
    });
    ws.addEventListener('close', (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.closedForGood) return;
      if (FINAL_CLOSES.has(e.code)) {
        this.closedForGood = true;
        this.onFinalClose(e.code, e.reason);
        return;
      }
      this._scheduleRetry();
    });
    ws.addEventListener('error', () => {});
  }

  _scheduleRetry() {
    if (this.closedForGood || this._retry) return;
    this.attempts++;
    this.onStatus('reconnecting', this.attempts);
    const delay = Math.min(10_000, 500 * 2 ** Math.min(this.attempts - 1, 5));
    this._retry = setTimeout(() => {
      this._retry = null;
      this.open();
    }, delay);
  }

  send(msg) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  close() {
    this.closedForGood = true;
    if (this._retry) clearTimeout(this._retry);
    try {
      if (this.ws) this.ws.close(1000, 'Bye');
    } catch {
      /* already closed */
    }
  }
}

// ------------------------------------------------------------------ join form (rendered into the lobby screen)

function panel(root) {
  if (!root) return null;
  let p = root.querySelector('.mp-join');
  if (!p) {
    clear(root);
    p = el('section.mp-join', { role: 'dialog', 'aria-labelledby': 'mp-join-title' });
    root.append(p);
  }
  return p;
}

function clearForm(root) {
  if (!root) return;
  const p = root.querySelector('.mp-join');
  if (p) p.remove();
}

function stakesText(info) {
  if (!info) return '';
  const s = info.stakes || {};
  const mode = info.mode === 'tournament' ? 'Sit & Go' : 'Cash game';
  const blinds = `${s.smallBlind}/${s.bigBlind}${s.ante ? ` ante ${s.ante}` : ''}`;
  return `${mode} · blinds ${blinds} · ${s.startingStack} chips`;
}

function seatList(info) {
  if (!info || !Array.isArray(info.seats)) return null;
  return el(
    'ul.mp-seat-list',
    {},
    ...info.seats.map((s) =>
      el(
        `li.mp-seat.kind-${s.kind}`,
        {},
        el('span.mp-seat-name', { text: s.kind === 'open' ? 'Open seat' : s.name }),
        el('span.mp-seat-kind', { text: s.kind === 'host' ? 'Host' : s.kind === 'human' ? 'Player' : s.kind === 'bot' ? 'Bot' : 'Free' }),
      ),
    ),
  );
}

export function showJoinForm(root, room, info, { onJoin, onWatch }) {
  const p = panel(root);
  if (!p) return;
  clear(p);
  const input = el('input#mp-name.mp-name', { type: 'text', maxlength: String(LIMITS.nameMax), autocomplete: 'nickname', placeholder: 'Your name', 'aria-label': 'Your name' });
  input.value = store.load(NAME_KEY, '') || '';
  const err = el('p.mp-join-error', { role: 'alert' });
  const submit = el('button.btn.primary#mp-take-seat', { type: 'submit', text: 'Take a seat' });
  const watch = el('button.btn.ghost#mp-watch', { type: 'button', text: 'Just watch' });
  const form = el('form.mp-join-form', {}, el('label', { for: 'mp-name', text: 'Your name' }), input, err, el('div.mp-join-actions', {}, submit, watch));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = sanitizeName(input.value, '');
    if (!name) {
      err.textContent = 'Type a name first (up to 20 characters).';
      input.focus();
      return;
    }
    err.textContent = '';
    submit.disabled = true;
    submit.textContent = 'Joining…';
    onJoin(name);
  });
  watch.addEventListener('click', () => onWatch());
  p.append(
    el('h1#mp-join-title', { text: `Join table ${room}` }),
    el('p.mp-join-sub', { text: info && info.hostName ? `Hosted by ${info.hostName}` : '' }),
    el('p.mp-join-stakes', { text: stakesText(info) }),
    seatList(info) || el('span'),
    form,
    el('p.mp-join-note', { text: 'Your name is shown to everyone at the table. Nothing else about you is shared.' }),
  );
  setTimeout(() => input.focus(), 0);
}

function showFormError(root, text) {
  const p = root && root.querySelector('.mp-join');
  const err = p && p.querySelector('.mp-join-error');
  if (err) err.textContent = text;
  const b = p && p.querySelector('#mp-take-seat');
  if (b) {
    b.disabled = false;
    b.textContent = 'Take a seat';
  }
}

export function showFatal(root, title, detail = '') {
  const p = panel(root);
  if (!p) return;
  clear(p);
  p.classList.add('mp-fatal');
  p.append(el('h1', { text: title }), detail ? el('p', { text: detail }) : el('span'), el('p', {}, el('a.btn.primary', { href: '/', text: 'Back to the lobby' })));
}
