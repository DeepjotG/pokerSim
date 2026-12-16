// Session controller: one table, one human (or none, to watch bots), many bots.
//
// Pure logic, no DOM — the UI drives it and animates the events it produces, and the
// tests drive it headlessly. Supports:
//   cash        fixed blinds, optional auto-rebuy
//   tournament  sit-and-go: blind levels rise every N hands, players are eliminated,
//               finishing places and payouts
//   pushfold    drill: stacks reset every hand to a chosen depth (jam-or-fold practice)
//
// Bots are created through an injected factory so this module has no dependency on
// the bot catalogue:  botFactory(seatConfig, { rng, seat, session, table }) -> bot  (session/table = publicView, never the Session)
// where bot.decide(view, ctx) -> { type, amount?, reason?, mix?, tag? }
// and optional bot.observe(handRecord, session) is called after each hand.
// A bot that exposes its RNG as `bot.rng` is rewound too when a decision is taken back.

import { Game } from './engine.js';
import { Tracker } from './tracker.js';
import { RNG, deriveSeed } from '../core/rng.js';

export const DEFAULT_SCHEDULE = [
  // sb, bb, ante (in chips) — classic turbo sit-and-go structure
  [10, 20, 0],
  [15, 30, 0],
  [20, 40, 0],
  [30, 60, 0],
  [40, 80, 10],
  [50, 100, 10],
  [75, 150, 15],
  [100, 200, 25],
  [150, 300, 40],
  [200, 400, 50],
  [300, 600, 75],
  [400, 800, 100],
  [600, 1200, 150],
  [800, 1600, 200],
  [1000, 2000, 250],
  [1500, 3000, 400],
  [2000, 4000, 500],
];

/** Default prize split by number of entrants (fractions of the prize pool). */
export function payoutsFor(n) {
  if (n <= 3) return [1];
  if (n <= 6) return [0.65, 0.35];
  return [0.5, 0.3, 0.2];
}

const deepClone = (x) => (typeof structuredClone === 'function' ? structuredClone(x) : JSON.parse(JSON.stringify(x)));

function deepFreeze(x) {
  if (x && typeof x === 'object' && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
}

/**
 * A hand record with hidden hole cards removed (only showdown hands are public). A deep, frozen copy: bots and the
 * coach receive it, and nothing they do to it can reach the private history (Review) or the engine's objects.
 */
export function publicRecord(record) {
  const r = record.result;
  const shown = new Set(r && r.showdown ? Object.keys(r.scores).map(Number) : []);
  const pub = { ...record, holes: record.holes.map((h, i) => (shown.has(i) ? [...h] : [])), decisions: record.decisions.map((d) => ({ seat: d.seat, street: d.street, action: d.action, event: d.event, human: d.human })) };
  return deepFreeze(deepClone(pub));
}

/** Make any bot decision legal for the current spot (bots must never crash the game). */
export function legalize(d, legal) {
  const t = d && d.type;
  if (t === 'raise' || t === 'bet' || t === 'allin') {
    if (!legal.canRaise) return legal.toCall > 0 ? { type: 'call' } : { type: 'check' };
    let to = t === 'allin' ? legal.maxRaiseTo : Math.round(Number(d.amount));
    if (!Number.isFinite(to)) to = legal.minRaiseTo;
    to = Math.max(legal.minRaiseTo, Math.min(legal.maxRaiseTo, to));
    return { type: 'raise', amount: to };
  }
  if (t === 'call') return legal.toCall > 0 ? { type: 'call' } : { type: 'check' };
  if (t === 'fold') {
    if (legal.toCall === 0 && !d.allowFreeFold) return { type: 'check' };
    return { type: 'fold' };
  }
  // 'check' or anything unknown
  return legal.toCall === 0 ? { type: 'check' } : { type: 'fold' };
}

export class Session {
  /**
   * @param {object} cfg
   * @param {'cash'|'tournament'|'pushfold'} [cfg.mode]
   * @param {Array<{name:string, human?:boolean, botId?:string, bot?:object}>} cfg.seats
   * @param {number} [cfg.smallBlind] [cfg.bigBlind] [cfg.ante] [cfg.startingStack] in chips
   * @param {boolean} [cfg.autoRebuy]   cash games: refill busted stacks
   * @param {Array<[number,number,number]>} [cfg.schedule]  tournament blind levels
   * @param {number} [cfg.handsPerLevel]  tournament: hands per blind level
   * @param {number[]} [cfg.drillStacks]  pushfold: stack depths in bb to sample from
   * @param {'sb'|'bb'|'both'} [cfg.drillSeat]  pushfold heads-up: which blind the hero always posts (default 'both' = rotate)
   * @param {'classic'|'bb'} [cfg.anteType]  classic antes (everyone) or a big-blind ante (the BB pays `ante`)
   * @param {boolean} [cfg.resetStacks]  cash: every hand starts from the initial stacks (constant-depth practice)
   * @param {number} [cfg.seats[].stack]  optional per-seat starting stack (chips)
   * @param {number} [cfg.seed]
   * @param {Function} [opts.botFactory]
   */
  constructor(cfg, { botFactory = null } = {}) {
    this.cfg = { ...cfg };
    this.mode = cfg.mode || 'cash';
    this.rng = new RNG(cfg.seed);
    this.seed = this.rng.seed;
    this.botRng = new RNG((this.seed * 2654435761) >>> 0);
    const t = this.mode === 'tournament';
    const schedule = cfg.schedule || DEFAULT_SCHEDULE;
    const [sb0, bb0, ante0] = t ? schedule[0] : [cfg.smallBlind ?? 1, cfg.bigBlind ?? 2, cfg.ante ?? 0];
    this.anteType = cfg.anteType === 'bb' ? 'bb' : 'classic';
    this.schedule = schedule;
    this.handsPerLevel = cfg.handsPerLevel || 10;
    this.level = 0;
    this.game = new Game({
      seats: cfg.seats.map((s) => ({ name: s.name, isHuman: !!s.human, profile: s.botId || null })),
      smallBlind: sb0,
      bigBlind: bb0,
      ante: ante0,
      anteType: this.anteType,
      startingStack: cfg.startingStack ?? (t ? 1500 : 200),
      seed: this.seed,
      autoRebuy: this.mode === 'tournament' ? false : cfg.autoRebuy !== false,
    });
    // optional per-seat starting stacks (cfg.seats[i].stack, chips); in cash games the seat also rebuys for that amount
    cfg.seats.forEach((st, i) => {
      if (Number.isFinite(st.stack) && st.stack > 0) {
        const p = this.game.players[i];
        p.stack = Math.round(st.stack);
        p.buyIn = p.stack;
        // a short buy-in seat may cap its depth: above maxStack it cashes out and sits back down short (auto-rebuy)
        if (Number.isFinite(st.maxStack) && st.maxStack > p.buyIn) p.maxStack = Math.round(st.maxStack);
      }
    });
    this.initialStacks = this.game.players.map((p) => p.stack);
    this.tracker = new Tracker(this.game.players, bb0);
    this.hero = cfg.seats.findIndex((s) => s.human);
    this.bots = cfg.seats.map((s, seat) => {
      if (s.human) return null;
      if (!botFactory) throw new Error('A botFactory is required for bot seats');
      // Bots get a read-only PUBLIC view of the session (no Session handle: raw hand records contain every hole
      // card). `table` and its alias `session` are the same facade. A bot's RNG is seeded one-way from the session
      // seed: the session seed replays the deck, so nothing a bot holds may give it back.
      return botFactory(s, { rng: new RNG(deriveSeed(this.seed, `bot:${seat}`)), seat, session: this.publicView, table: this.publicView });
    });
    this.history = []; // finished hand records (newest last) — contains ALL hole cards: never hand it to bots/coach
    // The same records with hidden hole cards and bot reasoning removed: a frozen array of frozen records, replaced
    // (never mutated) when a hand ends or is taken back, so it can be handed to bots and the coach as it is.
    this.publicHistory = Object.freeze([]);
    this.decisions = []; // per-action records for the current hand
    this.places = []; // tournament: [{seat, place, hand}] in order of elimination
    this.over = false;
    this.handsPlayed = 0;
    // Multiplayer: every human seat, and an optional explicit hero seat (cfg.hero, the host; default the first human).
    // Bots read the hero lazily (publicView.hero / ctx.hero), so setting it here is in time for them.
    this.humans = cfg.seats.map((st, i) => (st.human ? i : -1)).filter((i) => i >= 0);
    if (Number.isInteger(cfg.hero) && cfg.seats[cfg.hero] && cfg.seats[cfg.hero].human) this.hero = cfg.hero;
  }

  /**
   * Read-only facade with PUBLIC information only, handed to bots (createBot, observe) instead of the Session.
   * Built lazily once; every getter reads live state.
   */
  get publicView() {
    if (this._publicView) return this._publicView;
    const s = this;
    this._publicView = Object.freeze({
      get mode() {
        return s.mode;
      },
      get tracker() {
        return s.trackerView;
      },
      get hero() {
        return s.hero;
      },
      get levelInfo() {
        return s.levelInfo;
      },
      get handsPlayed() {
        return s.handsPlayed;
      },
      get bigBlind() {
        return s.game.bigBlind;
      },
      get players() {
        return s.game.players.length;
      },
      get history() {
        return s.publicHistory;
      },
      get places() {
        return s.places.map((p) => ({ ...p }));
      },
      get over() {
        return s.over;
      },
      payouts: () => payoutsFor(s.game.players.length),
      stacks: () => s.game.players.map((p) => p.stack),
      names: () => s.game.players.map((p) => p.name),
    });
    return this._publicView;
  }

  /**
   * Read-only facade over the HUD tracker for bots and the coach: its methods return fresh objects, and nothing
   * reachable from it can change the stats the player studies. One object per session (the advisor keys its
   * per-hand range trackers by the tracker it is given).
   */
  get trackerView() {
    if (this._trackerView) return this._trackerView;
    const t = this.tracker;
    this._trackerView = Object.freeze({
      tendencies: (i) => t.tendencies(i),
      winrate: (i) => t.winrate(i),
      series: (i) => t.series(i),
    });
    return this._trackerView;
  }

  get hand() {
    return this.game.hand;
  }

  get bigBlind() {
    return this.game.bigBlind;
  }

  get levelInfo() {
    if (this.mode !== 'tournament') return null;
    const [sb, bb, ante] = this.schedule[Math.min(this.level, this.schedule.length - 1)];
    const next = this.schedule[Math.min(this.level + 1, this.schedule.length - 1)];
    const handsLeft = this.handsPerLevel - (this.handsPlayed % this.handsPerLevel);
    return { level: this.level + 1, sb, bb, ante, next: { sb: next[0], bb: next[1], ante: next[2] }, handsLeft };
  }

  /** Start the next hand. Returns the hand object (with its first events). */
  startHand() {
    if (this.over) throw new Error('The session is over');
    if (this.mode === 'tournament') {
      const lvl = Math.min(Math.floor(this.handsPlayed / this.handsPerLevel), this.schedule.length - 1);
      this.level = lvl;
      const [sb, bb, ante] = this.schedule[lvl];
      this.game.setStakes({ smallBlind: sb, bigBlind: bb, ante, anteType: this.anteType });
    }
    if (this.mode === 'pushfold') {
      this._resetDrillStacks();
      this._placeDrillButton();
    }
    // cash practice at constant depth: every hand starts from the initial stacks (no rebuys needed)
    else if (this.mode === 'cash' && this.cfg.resetStacks) this.game.players.forEach((p, i) => (p.stack = this.initialStacks[i]));
    this.decisions = [];
    const started = this.game.startHand();
    // Posting alone can end a hand (everyone left all-in from the blinds/antes, run out to showdown):
    // close it here, or its eliminations would never be recorded.
    if (this.game.hand && this.game.hand.finished) this._finishHand();
    return started;
  }

  /**
   * The hero busted (Sit & Go, or cash without rebuys) but at least two players still have chips:
   * keep the game running without the hero ('Watch to the end'). Returns true if play can go on.
   */
  continueWithoutHero() {
    if (this.hero < 0 || this.game.players[this.hero].stack > 0) return false;
    const alive = this.game.players.filter((p) => p.stack > 0).length;
    if (alive < 2) return false;
    this.cfg = { ...this.cfg, stopWhenHeroBusts: false }; // copy: never mutate the caller's config
    this.over = false;
    return true;
  }

  _resetDrillStacks() {
    const opts = this.cfg.drillStacks || [3, 5, 7, 8, 10, 12, 15];
    const depth = opts[this.rng.int(opts.length)];
    for (const p of this.game.players) p.stack = Math.round(depth * this.game.bigBlind);
    this.drillDepth = depth;
  }

  /**
   * Drill seat choice (cfg.drillSeat): 'sb' = the hero always posts the small blind (jam-or-fold),
   * 'bb' = the hero always posts the big blind (call-or-fold), 'both' (default) = the button rotates.
   * Heads-up only: there the button is the small blind.
   */
  _placeDrillButton() {
    const want = this.cfg.drillSeat;
    if (this.hero < 0 || (want !== 'sb' && want !== 'bb')) return;
    const seated = this.game.players.filter((p) => p.stack > 0).map((p) => p.id);
    if (seated.length !== 2 || !seated.includes(this.hero)) return;
    const target = want === 'sb' ? this.hero : seated.find((id) => id !== this.hero);
    this.game.placeButton(target);
  }

  /** Seat that must act now, or -1. */
  get toAct() {
    const h = this.game.hand;
    return h && !h.finished ? h.toAct : -1;
  }

  isHumanTurn() {
    return this.hero >= 0 && this.toAct === this.hero;
  }

  /** Is `seat` played by a person (multiplayer: the host or a guest; single-player: the hero)? */
  isHumanSeat(seat) {
    if (!Number.isInteger(seat) || seat < 0 || seat >= this.game.players.length) return false;
    return Array.isArray(this.humans) ? this.humans.includes(seat) : seat === this.hero;
  }

  /**
   * Apply an action for any human seat (multiplayer); humanAct(a) is the same for the hero. Validated by the engine:
   * throws on an illegal action and leaves the hand untouched. 'bet' is an alias of 'raise' (amount = raise-to
   * total); 'allin' raises to the maximum, or calls / checks when a raise is impossible.
   */
  actAs(seat, action, extra = {}) {
    if (!this.isHumanSeat(seat) || this.toAct !== seat) throw new Error('It is not your turn');
    if (!action || typeof action.type !== 'string') throw new Error('Unknown action');
    const view = this.game.viewFor(seat);
    const L = view.legal;
    let a = action;
    if (action.type === 'bet') a = { ...action, type: 'raise' };
    else if (action.type === 'allin') a = L.canRaise ? { type: 'raise', amount: L.maxRaiseTo } : { type: L.toCall > 0 ? 'call' : 'check' };
    if (a.type === 'raise' && !Number.isFinite(Number(a.amount))) throw new Error('A raise needs an amount');
    if (a.type !== 'raise') a = { type: a.type };
    else a = { type: 'raise', amount: Math.round(Number(a.amount)) };
    const event = this.game.act(a);
    const rec = { seat, street: view.street, action: a, event, human: true, ...extra };
    this.decisions.push(rec);
    if (this.game.hand.finished) this._finishHand();
    return rec;
  }

  isHandOver() {
    return !this.game.hand || this.game.hand.finished;
  }

  /** Context handed to bots besides the table view (read-only: the tracker facade and the frozen public history). */
  botContext(seat) {
    return {
      tracker: this.trackerView,
      hero: this.hero,
      seat,
      mode: this.mode,
      level: this.levelInfo,
      handsPlayed: this.handsPlayed,
      players: this.game.players.length,
      history: this.publicHistory,
    };
  }

  /**
   * The decision of the bot whose turn it is, made once per spot and played by the next botAct(). A table can ask for
   * it before the bot acts (botThinkMs) without changing what the bot plays or any random stream. It belongs to this
   * exact spot: the same hand object (a take-back or a new hand replaces it), the same number of actions, the same seat.
   */
  _botDecision() {
    const seat = this.toAct;
    if (seat < 0) throw new Error('Nobody to act');
    const bot = this.bots[seat];
    if (!bot) throw new Error('It is the human player to act');
    const p = this._planned;
    if (p && p.hand === this.game.hand && p.n === this.decisions.length && p.seat === seat) return p;
    const view = this.game.viewFor(seat);
    let d;
    try {
      d = bot.decide(view, this.botContext(seat)) || { type: 'check' };
    } catch (err) {
      d = { type: 'check', reason: `bot error: ${err.message}` };
    }
    this._planned = { hand: this.game.hand, n: this.decisions.length, seat, view, d };
    return this._planned;
  }

  /**
   * Timing tells: the think time (ms) the decision of the bot to act suggests (the Timing tells slider, policy.js), or
   * null for a bot without one. The bot decides now; botAct() then plays that same decision.
   */
  botThinkMs() {
    const t = this._botDecision().d.thinkMs;
    return Number.isFinite(t) && t > 0 ? t : null;
  }

  /** Let the bot whose turn it is act. Returns { seat, action, event, decision }. */
  botAct() {
    const { seat, view, d } = this._botDecision();
    this._planned = null;
    const action = legalize(d, view.legal);
    const event = this.game.act(action);
    const rec = { seat, street: view.street, action, event, reason: d.reason || '', tag: d.tag || null, mix: d.mix || null };
    this.decisions.push(rec);
    if (this.game.hand.finished) this._finishHand();
    return rec;
  }

  /** Apply the human player's action (validated by the engine). */
  humanAct(action, extra = {}) {
    if (!this.isHumanTurn()) throw new Error('It is not your turn');
    const view = this.game.viewFor(this.hero);
    // 'bet' is an alias of 'raise' (engine semantics: amount = raise-to total); 'allin' = raise to the max, or a
    // call when a raise is impossible (e.g. calling all-in for less).
    const L = view.legal;
    let a = action;
    if (action.type === 'bet') a = { ...action, type: 'raise' };
    else if (action.type === 'allin') a = L.canRaise ? { type: 'raise', amount: L.maxRaiseTo } : { type: L.toCall > 0 ? 'call' : 'check' };
    const event = this.game.act(a);
    const rec = { seat: this.hero, street: view.street, action: a, event, human: true, ...extra };
    this.decisions.push(rec);
    if (this.game.hand.finished) this._finishHand();
    return rec;
  }

  /** Run bots until the human must act or the hand ends. Returns the bot records. */
  runBots(limit = 1000) {
    const out = [];
    while (!this.isHandOver() && !this.isHumanTurn() && limit-- > 0) out.push(this.botAct());
    return out;
  }

  _finishHand() {
    const g = this.game;
    const h = g.hand;
    this.tracker.record(g);
    this.handsPlayed++;
    const record = {
      number: h.number,
      dealer: h.dealer,
      sb: h.sb,
      bb: h.bb,
      smallBlind: h.smallBlind,
      bigBlind: h.bigBlind,
      ante: h.ante,
      anteType: h.anteType || 'classic', // 'bb': the big blind posted `ante` for the whole table
      positions: { ...h.positions },
      startStacks: [...h.startStacks],
      holes: g.players.map((p) => (p.inHand ? [...p.hole] : [])),
      names: g.players.map((p) => p.name),
      board: [...h.board],
      events: h.events.map((e) => ({ ...e })),
      result: h.result,
      decisions: this.decisions,
      level: this.levelInfo,
      drillDepth: this.mode === 'pushfold' ? this.drillDepth : undefined,
    };
    this.history.push(record);
    if (this.history.length > 500) this.history.shift();
    // Bots learn only what a real player could see: hole cards are revealed only for
    // players who reached showdown.
    const pub = publicRecord(record);
    this.publicHistory = Object.freeze([...this.publicHistory.slice(-499), pub]);
    for (const b of this.bots) {
      if (!b || !b.observe) continue;
      try {
        b.observe(pub, this.publicView);
      } catch {
        // a bot's bookkeeping (e.g. a write to the frozen record) must not stop the hand from closing
      }
    }

    if (this.mode !== 'tournament' && !g.autoRebuy) {
      // cash game without rebuys: over when one player has all the chips or the hero is broke
      const alive = g.players.filter((p) => p.stack > 0).length;
      if (alive <= 1 || (this.hero >= 0 && g.players[this.hero].stack <= 0 && this.cfg.stopWhenHeroBusts !== false)) this.over = true;
    }
    // Multiplayer cash (cfg.externalRebuys): the room manages rebuys, open seats and sitting out between hands, so the
    // session is never over just because fewer than two players have chips right now.
    if (this.mode === 'cash' && this.cfg.externalRebuys) this.over = false;
    if (this.mode === 'tournament') {
      const busted = g.players.filter((p) => p.stack <= 0 && !this.places.some((x) => x.seat === p.id));
      // Players busting on the same hand: the one who started it with more chips places higher. Equal starting
      // stacks tie: each takes the best place of the tied group (`tied` = group size) and they share the prizes of
      // the places the group covers (standings()).
      busted.sort((a, b) => h.startStacks[a.id] - h.startStacks[b.id] || a.id - b.id);
      const alive = g.players.filter((p) => p.stack > 0).length;
      let worst = alive + busted.length; // the worst place still open
      for (let i = 0; i < busted.length; ) {
        let j = i + 1;
        while (j < busted.length && h.startStacks[busted[j].id] === h.startStacks[busted[i].id]) j++;
        const place = worst - (j - i) + 1;
        for (let k = i; k < j; k++) this.places.push(j - i > 1 ? { seat: busted[k].id, place, hand: h.number, tied: j - i } : { seat: busted[k].id, place, hand: h.number });
        worst -= j - i;
        i = j;
      }
      if (alive <= 1) {
        const winner = g.players.find((p) => p.stack > 0);
        if (winner) this.places.push({ seat: winner.id, place: 1, hand: h.number });
        this.over = true;
      } else if (this.hero >= 0 && g.players[this.hero].stack <= 0 && this.cfg.stopWhenHeroBusts !== false) {
        this.over = true;
      }
    }
    return record;
  }

  /**
   * Snapshot of the hand in progress (only valid before the hand finishes): lets the UI
   * "take back" the human's last decision and try another one with the same cards.
   */
  snapshot() {
    if (this.isHandOver()) return null;
    return {
      game: this.game.snapshot(),
      decisions: this.decisions.map((d) => ({ ...d })),
      bots: this.bots.map((b) => (b && b.rng && b.rng.getState ? b.rng.getState() : null)),
      // Stateful bots (tilt, reads, moods) may expose saveState()/loadState() so that a take-back also undoes
      // what they learned from the rest of the hand.
      botStates: this.bots.map((b) => (b && typeof b.saveState === 'function' ? b.saveState() : null)),
      handsPlayed: this.handsPlayed,
      handNumber: this.game.hand.number,
      tracker: this.tracker.saveState(),
      places: this.places.map((p) => ({ ...p })),
      over: this.over,
      level: this.level,
      drillDepth: this.drillDepth,
    };
  }

  /**
   * Rewind to a snapshot. Works mid-hand and also after that hand has finished (history, tracker stats,
   * tournament places and bot states are rolled back too), so a hand-ending decision can be retried.
   */
  restore(s) {
    this.game.restore(s.game);
    this.decisions = s.decisions.map((d) => ({ ...d }));
    s.bots.forEach((st, i) => st && this.bots[i] && this.bots[i].rng && this.bots[i].rng.setState(st));
    (s.botStates || []).forEach((st, i) => {
      const b = this.bots[i];
      if (st != null && b && typeof b.loadState === 'function') b.loadState(st);
    });
    // per-hand caches built on the abandoned line must not survive a take-back: the retried decision has to be the one
    // a fresh table would see (RULES-4; the advisor's hand contexts rebuild themselves when the history goes back)
    for (const b of this.bots) if (b && typeof b.clearCache === 'function') b.clearCache();
    this.handsPlayed = s.handsPlayed;
    if (s.tracker) this.tracker.loadState(s.tracker);
    if (s.handNumber != null) {
      while (this.history.length && this.history[this.history.length - 1].number >= s.handNumber) this.history.pop();
      const keep = this.publicHistory.filter((r) => r.number < s.handNumber);
      if (keep.length !== this.publicHistory.length) this.publicHistory = Object.freeze(keep);
    }
    if (s.places) this.places = s.places.map((p) => ({ ...p }));
    if (s.over != null) this.over = s.over;
    if (s.level != null) this.level = s.level;
    this.drillDepth = s.drillDepth;
  }

  /**
   * Tournament standings: places with payouts (fractions of the prize pool). Players tied for a place (`tied` > 1)
   * each get the average of the payouts of the places their group covers.
   */
  standings() {
    const n = this.game.players.length;
    const pay = payoutsFor(n);
    const prizeOf = (x) => {
      const k = x.tied > 1 ? x.tied : 1;
      let sum = 0;
      for (let q = 0; q < k; q++) sum += pay[x.place - 1 + q] || 0;
      return sum / k;
    };
    return [...this.places]
      .sort((a, b) => a.place - b.place)
      .map((x) => ({ ...x, name: this.game.players[x.seat].name, prize: prizeOf(x) }));
  }
}
