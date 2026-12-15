// Game controller: the glue between the Session (rules, bots) and the UI (table, action bar, coach overlay).
// DOM-free, so it also runs under `node --test` with an injected scheduler.
//
// Responsibilities
// - owns the Session; creates bots through the bridge; paces bot actions by the speed setting;
// - applies the hero's actions (with pre-actions such as Check/Fold), grades every hero decision against the
//   coach (advise + gradeDecision) and keeps the graded decisions for the review;
// - undo / "retry decision": restores the snapshot taken before a hero decision, even after that decision ended
//   the hand (Session.restore rolls back history, stats and bot state); the next deal clears the undo stack;
// - auto-deal, pause, fast-forward ("skip to next hand"), spectator mode (no hero seat);
// - emits events. Every state change emits 'update' with the new engine events and a timeline that tells the
//   table when to animate each of them; the controller waits for that timeline before the next step.
//
// Events (on(type, fn) returns an unsubscribe function; fn receives one `detail` object):
//   'game'      { cfg }                       new session started
//   'hand'      { number, state }             cards dealt (blinds/antes posted)
//   'update'    { events, timeline, duration, state }   after any action / street / deal / undo
//   'action'    { rec, human }                one action applied (rec = Session decision record incl. bot reason)
//   'botTurn'   { seat }                      a bot is "thinking" (UI shows a timer)
//   'heroTurn'  { view, legal }               the hero must act
//   'advice'    { advice, seat }              coach advice for the seat about to act (hero, or a bot when spectating)
//   'graded'    { decision }                  a hero decision was graded (see `decisions`)
//   'handEnd'   { record, state }             hand finished (record = Session.history entry)
//   'gameOver'  { standings, heroPlace }      tournament / session finished
//   'restore'   { state }                     undo happened: re-render from scratch, no animation
//   'toast'     { kind: 'info'|'good'|'warn'|'bad', text, retry? }   notifications (mistakes, eliminations, levels)
//   'pause'     { paused }
//   'settings'  { settings }

import { Session, payoutsFor } from '../game/session.js';
import { RNG, randomSeed } from '../core/rng.js';
import { classifyHand } from '../strategy/handinfo.js';
import { createBot, advise, gradeDecision } from './bridge.js';
import { fmtAmt } from './format.js';

/**
 * Base delay (ms) between bot actions per speed setting; street/runout animations scale with it.
 * 'realistic' = per-decision think time drawn uniformly from 0.5-2.2 s (cosmetic only: it never depends on the
 * bot's cards or decision, so timing carries no tells). 'slow' and 'turbo' are accepted aliases.
 */
export const SPEEDS = { realistic: 1100, normal: 650, fast: 180, instant: 0, slow: 1100, turbo: 60 };
export const SPEED_ORDER = ['realistic', 'normal', 'fast', 'instant'];

export const DEFAULT_CONTROLLER_SETTINGS = {
  speed: 'normal',
  autoDeal: true,
  autoDealDelay: 2200, // ms after a hand ends (0 = immediately)
  coachMode: 'balanced', // 'balanced' | 'exploit'
  lambda: 0.7, // exploit strength for the coach's exploit view
  grading: true, // compute advice at every hero decision and grade it (needed for mistake alerts + review)
  mistakeAlerts: 'mistake', // 'off' | 'inaccuracy' | 'mistake' | 'blunder': lowest grade that raises a toast
  allowUndo: true, // take-backs (the UI turns this off in Exam mode and in SNGs unless 'practice SNG')
  fastFold: false, // folding instantly finishes the hand in the background and deals the next one
  pauseOnMistake: false, // do not auto-deal after a hand with a mistake/blunder
  showBotCards: null, // reveal every hole card: true = always, false = never (showdowns only), null = when spectating
  spectateAdvice: false, // spectator mode: compute coach advice for each bot decision (overlay open)
  hideBotTypes: false, // Mystery mode: tableState carries no bot id/style/tier/state (names come from the lobby)
  retryNewRunout: true, // undo reshuffles the undealt cards (a take-back cannot be used to peek at the run-out)
  units: 'bb', // 'bb' | 'chips': how amounts in toasts are written (the app's units setting)
};

const GRADE_ORDER = ['best', 'in-mix', 'fine', 'inaccuracy', 'mistake', 'blunder'];
const gradeAtLeast = (g, min) => min !== 'off' && GRADE_ORDER.indexOf(g) >= GRADE_ORDER.indexOf(min);
const clock = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export class Controller {
  /**
   * @param {object} [opts]
   * @param {object} [opts.settings]   overrides of DEFAULT_CONTROLLER_SETTINGS
   * @param {{schedule:Function, cancel:Function}} [opts.scheduler]  defaults to setTimeout/clearTimeout
   * @param {object} [opts.api]        { createBot, advise, gradeDecision } overrides (tests)
   */
  constructor({ settings = {}, scheduler = null, api = null } = {}) {
    this.settings = { ...DEFAULT_CONTROLLER_SETTINGS, ...settings };
    this._schedule = scheduler ? scheduler.schedule : (fn, ms) => setTimeout(fn, ms);
    this._cancel = scheduler ? scheduler.cancel : (t) => clearTimeout(t);
    this.api = { createBot, advise, gradeDecision, ...(api || {}) };
    this.listeners = new Map();
    this.session = null;
    this.cfg = null;
    this.phase = 'idle'; // 'idle' | 'bots' | 'hero' | 'handOver' | 'gameOver'
    this.paused = false;
    this.decisions = []; // graded hero decisions, whole session (newest last)
    this.undoStack = []; // [{ snap, decisionIndex }] for the current hand
    this.preAction = null; // 'checkFold' | 'check' | 'callAny' | null
    this.lastActions = new Map(); // seat -> { action, to, amount, allIn, street }
    this._timer = null;
    this._adviceTimer = null;
    this._advice = null; // { key, advice }
    this._eventIdx = 0; // engine events already emitted for the current hand
    this._ff = false; // fast-forward to the end of the hand
    this._endedHand = -1; // hand number whose end was already processed
    this.practice = { takebacks: 0, hints: 0 }; // counted for the Session tab (take-backs excluded from accuracy)
    this._hintPending = false;
  }

  // ------------------------------------------------------------------ events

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
        // a broken listener must never stall the game loop
        if (typeof console !== 'undefined') console.error(`[controller] '${type}' listener failed:`, err);
      }
    }
  }

  updateSettings(patch) {
    const lensChanged = ['coachMode', 'lambda'].some((k) => k in patch && patch[k] !== this.settings[k]);
    Object.assign(this.settings, patch);
    this.emit('settings', { settings: { ...this.settings } });
    if (lensChanged) this.invalidateAdvice();
  }

  /**
   * Drop the cached advice (e.g. after the coach lens changed) and, if a decision is pending
   * that the coach is following, recompute it and emit a fresh 'advice' event.
   */
  invalidateAdvice() {
    this._advice = null;
    const s = this.session;
    if (!s || s.isHandOver()) return;
    const seat = s.toAct;
    if (seat < 0) return;
    if (seat === s.hero || (this.spectating && this.settings.spectateAdvice)) this._emitAdviceSoon(seat);
  }

  // ------------------------------------------------------------------ session lifecycle

  /** Start a new session. cfg = Session cfg ({mode, seats:[{name, human?, botId?, bot?}], blinds, stacks, seed...}). */
  newGame(cfg) {
    this._clearTimers();
    this.cfg = cfg;
    this.session = new Session(cfg, { botFactory: (seatCfg, opts) => this.api.createBot(seatCfg, opts) });
    this.decisions = [];
    this.undoStack = [];
    this.paused = false;
    this._endedHand = -1;
    this.practice = { takebacks: 0, hints: 0 };
    this._hintPending = false;
    this.emit('game', { cfg });
    this.deal();
  }

  get heroSeat() {
    return this.session ? this.session.hero : -1;
  }

  get spectating() {
    return !!this.session && this.session.hero < 0;
  }

  /** True while the current hand is being finished without delays (Skip / fastForward). */
  get fastForwarding() {
    return this._ff;
  }

  /**
   * The hero busted but the game can go on (Sit & Go 'Watch to the end'): resume without the hero and deal.
   * Returns true if a hand was dealt.
   */
  continueWithoutHero() {
    const s = this.session;
    if (!s || !s.continueWithoutHero()) return false;
    this.phase = 'handOver';
    return this.deal();
  }

  /** Deal the next hand (no-op while a hand is running or when the session is over). */
  deal() {
    const s = this.session;
    if (!s || s.over) return false;
    if (s.hand && !s.isHandOver()) return false;
    this._clearTimers();
    this.undoStack = [];
    this._advice = null;
    this.preAction = null;
    this.lastActions.clear();
    this._ff = false;
    const levelBefore = s.levelInfo ? s.levelInfo.level : null;
    try {
      s.startHand();
    } catch (err) {
      // e.g. 'Not enough players with chips': end the session cleanly instead of throwing into the UI
      if (typeof console !== 'undefined') console.warn('[controller] could not deal:', err.message);
      s.over = true;
      this.phase = 'gameOver';
      const standings = s.standings();
      const hp = standings.find((x) => x.seat === s.hero);
      this.emit('gameOver', { standings, heroPlace: hp ? hp.place : null });
      return false;
    }
    this.phase = 'bots';
    this._eventIdx = 0;
    if (s.levelInfo && levelBefore !== null && s.levelInfo.level !== levelBefore) {
      const L = s.levelInfo;
      this.emit('toast', { kind: 'info', text: `Blinds up: level ${L.level} — ${L.sb}/${L.bb}${L.ante ? ` ante ${L.ante}` : ''}` });
    }
    this.emit('hand', { number: s.hand.number, state: this.tableState() });
    const rebuys = s.hand.events.filter((e) => e.type === 'rebuy');
    for (const e of rebuys) {
      const who = e.player === s.hero ? 'You rebuy' : `${s.game.players[e.player].name} rebuys`;
      this.emit('toast', { kind: 'info', text: `${who} for ${fmtAmt(e.amount, { bb: s.game.bigBlind, units: this.settings.units })}` });
    }
    this._flush();
    this._step(Math.max(this._dur(500), this._animMs || 0));
    return true;
  }

  setPaused(on) {
    this.paused = !!on;
    if (this.paused) this._clearTimers();
    this.emit('pause', { paused: this.paused });
    if (!this.paused) this._resume();
    else this.emit('update', { events: [], timeline: [], duration: 0, state: this.tableState() });
  }

  /** Finish the current hand without delays (hero folded / spectating), then deal the next one. */
  fastForward() {
    const s = this.session;
    if (!s) return;
    if (!s.isHandOver() && s.isHumanTurn()) return; // the hero must act first
    this._ff = true;
    if (s.isHandOver()) {
      this.deal();
      return;
    }
    this._clearTimers();
    this._step(0);
  }

  _resume() {
    const s = this.session;
    if (!s) return;
    if (s.isHandOver()) {
      // paused while the table was still showing the end of the hand: finish it once that animation is done
      if (!this.settled) return this._step(Math.max(0, Math.round((this._animEnd || 0) - clock())));
      if (s.over) return;
      if (this.settings.autoDeal) this._timer = this._schedule(() => this.deal(), this._dealDelay());
      return;
    }
    this._step(0);
  }

  // ------------------------------------------------------------------ the loop

  _step(delay = 0) {
    this._clearTimer();
    const s = this.session;
    if (!s || this.paused) return;
    if (s.isHandOver()) {
      // let the table finish animating, then process the end of the hand
      this._timer = this._schedule(() => this._onHandOver(), delay);
      return;
    }
    if (s.isHumanTurn()) {
      this._timer = this._schedule(() => this._heroTurn(), delay);
      return;
    }
    const seat = s.toAct;
    this.phase = 'bots';
    this._timer = this._schedule(() => {
      this.emit('botTurn', { seat });
      if (this.spectating && this.settings.spectateAdvice) this._emitAdviceSoon(seat);
      this._timer = this._schedule(() => this._botStep(), this._ff ? 0 : this._botDelay());
    }, delay);
  }

  _botDelay() {
    const h = this.session && this.session.hand;
    // degenerate raise wars (e.g. two min-raising bots) are compressed so they do not take a minute to watch
    const war = h && h.raisesThisStreet >= 6 ? Math.min(1, 6 / h.raisesThisStreet) * 0.25 : 1;
    if (this.settings.speed === 'realistic') return Math.round((500 + Math.random() * 1700) * war); // cosmetic only
    return Math.round((SPEEDS[this.settings.speed] ?? SPEEDS.normal) * war);
  }

  /** Scale an animation duration (ms at 'normal' speed) to the current speed. */
  _dur(ms) {
    if (this._ff) return 0;
    const base = SPEEDS[this.settings.speed] ?? SPEEDS.normal;
    return Math.round((ms * base) / SPEEDS.normal);
  }

  _dealDelay() {
    if (this._ff) return 0;
    if (this.settings.speed === 'instant') return 0;
    return this.settings.autoDealDelay;
  }

  _botStep() {
    const s = this.session;
    if (!s || this.paused || s.isHandOver() || s.isHumanTurn()) return this._step(0);
    const rec = s.botAct();
    this._advice = null;
    // Live events never carry the bot's reasoning or mix (they would leak its hand); the full records are in
    // session.history after the hand (Review).
    this.emit('action', { rec: { seat: rec.seat, street: rec.street, action: rec.action, event: rec.event }, human: false });
    const { duration } = this._flush();
    this._step(duration);
  }

  _heroTurn() {
    const s = this.session;
    if (!s || this.paused || !s.isHumanTurn()) return this._step(0);
    this.phase = 'hero';
    const view = s.game.viewFor(s.hero);
    const L = view.legal;
    // pre-actions chosen while waiting
    const pre = this.preAction;
    this.preAction = null;
    if (pre === 'checkFold') return this.act(L.canCheck ? { type: 'check' } : { type: 'fold' }, { pre: true });
    if (pre === 'check' && L.canCheck) return this.act({ type: 'check' }, { pre: true });
    if (pre === 'callAny') return this.act(L.toCall > 0 ? { type: 'call' } : { type: 'check' }, { pre: true });
    this.emit('heroTurn', { view, legal: L });
    this.emit('update', { events: [], timeline: [], duration: 0, state: this.tableState() });
    if (this.settings.grading || this.listeners.get('advice')?.size) this._emitAdviceSoon(s.hero);
  }

  _onHandOver() {
    const s = this.session;
    if (!s || !s.hand) return;
    const num = s.hand.number;
    if (this._endedHand === num) return;
    this._endedHand = num;
    this.phase = s.over ? 'gameOver' : 'handOver';
    const record = s.history[s.history.length - 1];
    this.emit('handEnd', { record, state: this.tableState() });
    // eliminations (tournament)
    for (const p of s.places.filter((x) => x.hand === num && x.place > 1)) {
      const name = s.game.players[p.seat].name;
      this.emit('toast', { kind: p.seat === s.hero ? 'bad' : 'info', text: `${name} finished ${p.tied > 1 ? 'tied for ' : ''}${ordinal(p.place)}` });
    }
    if (s.over) {
      const standings = s.standings();
      const hp = standings.find((x) => x.seat === s.hero);
      this.emit('gameOver', { standings, heroPlace: hp ? hp.place : null });
      return;
    }
    const mistake = this.decisions.some((d) => d.handNumber === num && d.grade && ['mistake', 'blunder'].includes(d.grade.grade));
    if (this.settings.autoDeal && !(this.settings.pauseOnMistake && mistake)) {
      this._timer = this._schedule(() => this.deal(), this._dealDelay());
    }
  }

  // ------------------------------------------------------------------ hero actions

  /**
   * Apply a hero action. action = { type: 'fold'|'check'|'call'|'bet'|'raise'|'allin', amount? (raise-to total) }.
   * Returns the graded decision, or null if the action was not possible now.
   */
  act(action, { pre = false } = {}) {
    const s = this.session;
    if (!s || !s.isHumanTurn()) return null;
    this._clearTimers();
    const view = s.game.viewFor(s.hero);
    const snap = s.snapshot();
    const advice = this.settings.grading ? this._adviceFor(view, s.hero) : this._cachedAdvice(view);
    let rec;
    try {
      rec = s.humanAct(action);
    } catch (err) {
      this.emit('toast', { kind: 'bad', text: `Illegal action: ${err.message}` });
      this._step(0);
      return null;
    }
    let grade = null;
    if (advice) {
      try {
        grade = this.api.gradeDecision(advice, { type: rec.action.type, amount: rec.action.amount });
      } catch (err) {
        grade = null;
      }
    }
    const decision = {
      index: this.decisions.length,
      hint: this._hintPending, // the hero asked for a hint before acting
      handNumber: view.handNumber,
      handId: view.handId,
      street: view.street,
      position: view.position,
      hole: view.hole.slice(),
      board: view.board.slice(),
      pot: view.pot,
      toCall: view.legal.toCall,
      bigBlind: view.bigBlind,
      chosen: { ...rec.action },
      pre,
      advice,
      grade,
    };
    this._hintPending = false;
    this.undoStack.push({ snap, decisionIndex: this.decisions.length });
    this.decisions.push(decision);
    this._trimAdvice();
    this._advice = null;
    this.phase = 'bots';
    this.emit('action', { rec, human: true });
    this.emit('graded', { decision });
    if (grade && gradeAtLeast(grade.grade, this.settings.mistakeAlerts)) {
      this.emit('toast', { kind: grade.grade === 'inaccuracy' ? 'warn' : 'bad', text: grade.text, retry: true });
    }
    const { duration } = this._flush();
    if (this.settings.fastFold && rec.action.type === 'fold' && !s.isHandOver()) {
      this.fastForward();
      return decision;
    }
    this._step(duration);
    return decision;
  }

  /** The hero looked at the coach's recommendation for the current decision (counted, flagged on the decision). */
  markHint() {
    if (!this.session || !this.session.isHumanTurn()) return;
    if (!this._hintPending) this.practice.hints++;
    this._hintPending = true;
  }

  /** Pre-action while waiting: 'checkFold' | 'check' | 'callAny' | null. */
  setPreAction(kind) {
    this.preAction = kind || null;
    this.emit('update', { events: [], timeline: [], duration: 0, state: this.tableState() });
  }

  get canUndo() {
    return this.settings.allowUndo !== false && this.undoStack.length > 0;
  }

  /** Can the hero go back to decision #index (controller.decisions[index])? Only within the current/last hand. */
  canRetry(index) {
    return this.settings.allowUndo !== false && this.undoStack.some((u) => u.decisionIndex === index);
  }

  /** Go back to decision #index of the current (or just finished) hand and play it again. */
  retryFrom(index) {
    if (!this.canRetry(index)) return false;
    while (this.undoStack.length && this.undoStack[this.undoStack.length - 1].decisionIndex > index) this.undoStack.pop();
    return this.undo();
  }

  /** Take back the hero's last decision (this hand, or the decision that ended it). */
  undo() {
    const s = this.session;
    if (!s || !this.canUndo) return false;
    const u = this.undoStack.pop();
    this.practice.takebacks++;
    this._clearTimers();
    s.restore(u.snap);
    if (this.settings.retryNewRunout !== false) s.game.reshuffleUndealt(new RNG(randomSeed()));
    this.decisions.length = u.decisionIndex;
    this._advice = null;
    this.preAction = null;
    this._ff = false;
    this._endedHand = -1;
    this._eventIdx = s.hand.events.length;
    this._rebuildLastActions();
    this.phase = 'bots';
    this.emit('restore', { state: this.tableState() });
    this._step(0);
    return true;
  }

  // ------------------------------------------------------------------ advice

  _ctxFor(seat) {
    const s = this.session;
    return {
      tracker: s.trackerView, // read-only, like the bots'
      history: s.publicHistory, // the coach plays fair too: no hidden cards from past hands
      level: s.levelInfo,
      mode: this.settings.coachMode,
      lambda: this.settings.lambda,
      detail: 'full',
      icm: s.mode === 'tournament' ? { payouts: payoutsFor(s.game.players.length) } : undefined,
      seat,
    };
  }

  _key(view) {
    return `${view.handId}|${view.seat}|${view.events.length}`;
  }

  _cachedAdvice(view) {
    return this._advice && this._advice.key === this._key(view) ? this._advice.advice : null;
  }

  _adviceFor(view, seat) {
    const hit = this._cachedAdvice(view);
    if (hit) return hit;
    let advice = null;
    try {
      advice = this.api.advise(view, this._ctxFor(seat));
    } catch (err) {
      if (typeof console !== 'undefined') console.error('[controller] advise failed:', err);
      advice = null;
    }
    this._advice = { key: this._key(view), advice };
    return advice;
  }

  /** Coach advice for the seat about to act right now (hero or, when spectating, a bot). Cached per decision. */
  currentAdvice() {
    const s = this.session;
    if (!s || s.isHandOver()) return null;
    const seat = s.toAct;
    return this._adviceFor(s.game.viewFor(seat), seat);
  }

  _emitAdviceSoon(seat) {
    if (this._adviceTimer) this._cancel(this._adviceTimer);
    // computed after a short delay so the table can paint first
    this._adviceTimer = this._schedule(() => {
      this._adviceTimer = null;
      const s = this.session;
      if (!s || s.isHandOver() || s.toAct !== seat) return;
      const advice = this._adviceFor(s.game.viewFor(seat), seat);
      if (advice) this.emit('advice', { advice, seat });
    }, 30);
  }

  /** Keep full advice objects only for the most recent hands (range grids are large). */
  _trimAdvice() {
    const keepFrom = this.decisions.length ? this.decisions[this.decisions.length - 1].handNumber - 30 : 0;
    for (const d of this.decisions) {
      if (d.handNumber >= keepFrom) break;
      if (d.advice && d.advice.ranges) {
        const a = d.advice;
        d.advice = { ...a, ranges: undefined, trimmed: true };
      }
    }
  }

  // ------------------------------------------------------------------ events -> timeline

  /** Emit engine events not yet sent, with an animation timeline. Returns { duration }. */
  _flush() {
    const s = this.session;
    const h = s.hand;
    const events = h.events.slice(this._eventIdx);
    this._eventIdx = h.events.length;
    for (const e of events) {
      if (e.type === 'action') this.lastActions.set(e.player, { action: e.action, to: e.to, amount: e.amount, allIn: !!e.allIn, street: e.street });
      if (e.type === 'street') {
        // new street: clear bet bubbles but keep folds visible
        for (const [seat, a] of this.lastActions) if (a.action !== 'fold') this.lastActions.delete(seat);
      }
    }
    const { timeline, duration } = this._timeline(events);
    this._animMs = duration;
    this._animEnd = clock() + duration;
    this.emit('update', { events, timeline, duration, state: this.tableState() });
    return { duration };
  }

  _timeline(events) {
    const out = [];
    let t = 0;
    let runout = false;
    for (const e of events) {
      if (e.type === 'allin-runout') {
        runout = true;
        out.push({ event: e, at: t });
        t += this._dur(700);
      } else if (e.type === 'street') {
        t += this._dur(runout ? 900 : 350);
        out.push({ event: e, at: t });
        t += this._dur(250);
      } else if (e.type === 'end') {
        t += this._dur(e.showdown ? 500 : 200);
        out.push({ event: e, at: t });
        t += this._dur(e.showdown ? 1200 : 600);
      } else {
        out.push({ event: e, at: t });
      }
    }
    return { timeline: out, duration: t };
  }

  _rebuildLastActions() {
    this.lastActions.clear();
    const h = this.session.hand;
    for (const e of h.events) {
      if (e.type === 'action') this.lastActions.set(e.player, { action: e.action, to: e.to, amount: e.amount, allIn: !!e.allIn, street: e.street });
      if (e.type === 'street') for (const [seat, a] of this.lastActions) if (a.action !== 'fold') this.lastActions.delete(seat);
    }
  }

  // ------------------------------------------------------------------ render state

  /**
   * False while the table is still animating the end of a finished hand (run-out, showdown, award) and 'handEnd'
   * has not been emitted yet. The engine result exists already, but nothing outside the felt may show it, nor the
   * run-out cards (see shown.js shownState).
   */
  get settled() {
    const h = this.session && this.session.hand;
    return !h || !h.finished || this._endedHand === h.number;
  }

  /** Everything the table needs to draw the current moment (plain data, safe to keep). */
  tableState() {
    const s = this.session;
    if (!s) return null;
    const g = s.game;
    const h = g.hand;
    const finished = !h || h.finished;
    const result = h && h.finished ? h.result : null;
    const spectating = s.hero < 0;
    const revealAll = this.settings.showBotCards === true || (spectating && this.settings.showBotCards == null);
    const tabled = !!h && ((result && result.showdown) || !!h.allIn);
    const live = h ? g.players.filter((p) => p.inHand && !p.folded).length : 0;
    const heroP = s.hero >= 0 ? g.players[s.hero] : null;
    const heroInHand = !!(h && heroP && heroP.inHand && !heroP.folded);
    const L = h && !h.finished && s.isHumanTurn() ? g.legalActions() : null;
    const mystery = !!this.settings.hideBotTypes && !(s.over && this.settled); // revealed once the table has shown the end
    const seats = g.players.map((p) => {
      const bot = s.bots[p.id];
      const def = bot && bot.def;
      const isHero = p.id === s.hero;
      const visible = isHero || revealAll || (tabled && p.inHand && !p.folded && live > 1);
      const hide = mystery && !isHero;
      return {
        seat: p.id,
        name: p.name,
        isHero,
        botId: def && !hide ? def.id : null,
        avatar: def && !hide ? def.avatar : isHero ? '🙂' : '❔',
        short: def && !hide ? def.short : isHero ? 'You' : '',
        style: def && !hide ? def.style : '',
        tier: def && !hide ? def.tier : null,
        stack: p.stack,
        bet: p.bet,
        contributed: p.contributed,
        dead: p.dead || 0, // part of `contributed` that is dead money (a big-blind ante: main pot, sets no side-pot level)
        inHand: !!(h && p.inHand),
        folded: !!(h && p.folded),
        allIn: !!(h && p.allIn),
        busted: s.mode === 'tournament' ? p.stack <= 0 && (!h || !p.inHand || finished) : false,
        position: h && h.positions ? h.positions[p.id] || '' : '',
        isDealer: !!h && h.dealer === p.id,
        isSB: !!h && h.sb === p.id,
        isBB: !!h && h.bb === p.id,
        toAct: !!h && !h.finished && h.toAct === p.id,
        cards: h && p.inHand ? (visible ? p.hole.slice() : [-1, -1]) : null,
        won: result ? result.won[p.id] : 0,
        net: result ? result.net[p.id] : 0,
        winner: !!result && result.won[p.id] > 0,
        lastAction: this.lastActions.get(p.id) || null,
        botState: bot && bot.state && !hide ? bot.state : null,
      };
    });
    return {
      mode: s.mode,
      phase: this.phase,
      paused: this.paused,
      spectating,
      handNumber: h ? h.number : 0,
      street: h ? h.street : null,
      board: h ? h.board.slice() : [],
      pot: g.pot,
      potBeforeStreet: h ? g.potBeforeStreet : 0,
      pots: result ? result.pots.map((p) => ({ ...p })) : h ? g.computePots() : [],
      dealer: h ? h.dealer : -1,
      sbSeat: h ? h.sb : -1,
      bbSeat: h ? h.bb : -1,
      toAct: h && !h.finished ? h.toAct : -1,
      heroSeat: s.hero,
      heroInHand,
      heroHand: heroInHand ? safeClassify(heroP.hole, h.board) : null,
      smallBlind: g.smallBlind,
      bigBlind: g.bigBlind,
      ante: g.ante || 0,
      level: s.levelInfo,
      legal: L,
      preAction: this.preAction,
      canUndo: this.canUndo,
      result,
      over: s.over,
      handsPlayed: s.handsPlayed,
      settled: this.settled,
      shownBoard: h ? (h.finished && h.allIn ? h.allIn.board : h.board).slice() : [],
      seats,
    };
  }

  // ------------------------------------------------------------------ teardown

  _clearTimer() {
    if (this._timer) this._cancel(this._timer);
    this._timer = null;
  }

  _clearTimers() {
    this._clearTimer();
    if (this._adviceTimer) this._cancel(this._adviceTimer);
    this._adviceTimer = null;
  }

  destroy() {
    this._clearTimers();
    this.listeners.clear();
    this.session = null;
  }
}

function safeClassify(hole, board) {
  try {
    return classifyHand(hole, board);
  } catch {
    return null;
  }
}

export function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}
