// Render state of a table, built for one recipient: everything the table UI needs to draw the current moment.
//
// A generalised copy of Controller.tableState() / Controller._timeline() (src/ui/controller.js): the single-player
// controller builds the state for its hero, the multiplayer room (src/net/room.js) builds one per recipient seat
// (or -1 for spectators). For a single-player perspective the result is the same object as Controller.tableState()
// (tests/tablestate.test.js checks this over many random hands).
//
// Card visibility for the perspective seat r: r's own cards always; another seat's cards only when `revealAll`, or
// when they are tabled (showdown, or an all-in run-out) and that player is still live with two or more live players.
// Hidden cards are [-1, -1]; `cards` is null for seats not dealt in.

import { classifyHand } from '../strategy/handinfo.js';

/**
 * Seat -> last action of the current hand ({ action, to, amount, allIn, street }), computed from the hand's events
 * exactly as the controller tracks it: a new street clears the bet bubbles but keeps folds.
 */
export function lastActionsFrom(events = []) {
  const out = new Map();
  for (const e of events) {
    if (e.type === 'action') out.set(e.player, { action: e.action, to: e.to, amount: e.amount, allIn: !!e.allIn, street: e.street });
    if (e.type === 'street') for (const [seat, a] of out) if (a.action !== 'fold') out.delete(seat);
  }
  return out;
}

/**
 * @param {import('./session.js').Session} session
 * @param {object} [opts]
 * @param {number}  [opts.perspective]   seat the state is for (default: session.hero; -1 = spectator)
 * @param {string}  [opts.phase]         'idle' | 'bots' | 'hero' | 'handOver' | 'gameOver' (default 'idle')
 * @param {boolean} [opts.paused]
 * @param {Map<number,object>|object} [opts.lastActions]  seat -> last action; default: from the hand's events
 * @param {string|null} [opts.preAction] pending pre-action of the perspective seat (single-player)
 * @param {boolean} [opts.canUndo]
 * @param {boolean} [opts.revealAll]     every hole card face up (single-player "show bot cards" / watching bots)
 * @param {boolean} [opts.hideBotTypes]  Mystery: bot seats carry no id/avatar/style/tier/state until the session is over
 *                                       and the table has shown its end (`settled`)
 * @param {boolean} [opts.settled]       the table has finished animating the current events (default true); while
 *                                       false, result-dependent UI keeps showing the previous moment
 * @param {boolean} [opts.classify]      include heroHand, the perspective's hand label (default true). Multiplayer
 *                                       passes false: the label is a coach feature, computed in the browser.
 * @param {boolean} [opts.botStates]     include the bots' UI state (moods, reads, ...: Coach & Stats material; default
 *                                       true). Multiplayer sends it only to recipients who have the coach.
 * @param {Array<object>} [opts.seatMeta] multiplayer per-seat extras { human, connected, sittingOut, away, open,
 *                                       reserved } (reserved chips of a sitting-out seat are shown in its stack)
 */
export function buildTableState(session, opts = {}) {
  const s = session;
  if (!s) return null;
  const g = s.game;
  const h = g.hand;
  const me = Number.isInteger(opts.perspective) ? opts.perspective : s.hero;
  const finished = !h || h.finished;
  const result = h && h.finished ? h.result : null;
  const spectating = me < 0;
  const revealAll = !!opts.revealAll;
  const tabled = !!h && ((result && result.showdown) || !!h.allIn);
  const live = h ? g.players.filter((p) => p.inHand && !p.folded).length : 0;
  const heroP = me >= 0 ? g.players[me] || null : null;
  const heroInHand = !!(h && heroP && heroP.inHand && !heroP.folded);
  const L = h && !h.finished && me >= 0 && h.toAct === me ? g.legalActions() : null;
  const settled = opts.settled !== false;
  const mystery = !!opts.hideBotTypes && !(s.over && settled); // revealed once the table has shown the end
  const lastActions = toMap(opts.lastActions !== undefined && opts.lastActions !== null ? opts.lastActions : lastActionsFrom(h ? h.events : []));
  const meta = Array.isArray(opts.seatMeta) ? opts.seatMeta : null;
  const seats = g.players.map((p) => {
    const bot = s.bots[p.id];
    const def = bot && bot.def;
    const isHero = p.id === me;
    const visible = isHero || revealAll || (tabled && p.inHand && !p.folded && live > 1);
    const hide = mystery && !isHero;
    const seat = {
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
      lastAction: lastActions.get(p.id) || null,
      botState: bot && bot.state && !hide && opts.botStates !== false ? bot.state : null,
    };
    const m = meta && meta[p.id];
    if (m) {
      seat.human = !!m.human;
      seat.connected = !!m.connected;
      seat.sittingOut = !!m.sittingOut;
      seat.away = !!m.away;
      seat.open = !!m.open;
      seat.waitingForBB = !!m.waitingForBB;
      seat.leaving = !!m.leaving;
      if (m.reserved > 0) seat.stack += m.reserved;
    }
    return seat;
  });
  return {
    mode: s.mode,
    phase: opts.phase || 'idle',
    paused: !!opts.paused,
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
    heroSeat: me,
    heroInHand,
    heroHand: heroInHand && opts.classify !== false ? safeClassify(heroP.hole, h.board) : null,
    smallBlind: g.smallBlind,
    bigBlind: g.bigBlind,
    ante: g.ante || 0,
    level: s.levelInfo,
    legal: L,
    preAction: opts.preAction === undefined ? null : opts.preAction,
    canUndo: !!opts.canUndo,
    result,
    over: s.over,
    handsPlayed: s.handsPlayed,
    settled,
    shownBoard: h ? (h.finished && h.allIn ? h.allIn.board : h.board).slice() : [],
    seats,
  };
}

/**
 * Animation timeline of engine events, as Controller._timeline: { timeline: [{event, at}], duration } in ms.
 * `scaleMs` scales the 'normal'-speed durations: a function ms -> ms (the controller's _dur) or a factor.
 */
export function timelineFor(events, scaleMs = 1) {
  const dur = typeof scaleMs === 'function' ? scaleMs : (ms) => Math.round(ms * scaleMs);
  const out = [];
  let t = 0;
  let runout = false;
  for (const e of events || []) {
    if (e.type === 'allin-runout') {
      runout = true;
      out.push({ event: e, at: t });
      t += dur(700);
    } else if (e.type === 'street') {
      t += dur(runout ? 900 : 350);
      out.push({ event: e, at: t });
      t += dur(250);
    } else if (e.type === 'end') {
      t += dur(e.showdown ? 500 : 200);
      out.push({ event: e, at: t });
      t += dur(e.showdown ? 1200 : 600);
    } else {
      out.push({ event: e, at: t });
    }
  }
  return { timeline: out, duration: t };
}

function toMap(x) {
  if (x instanceof Map) return x;
  const m = new Map();
  if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) m.set(Number(k), v);
  return m;
}

function safeClassify(hole, board) {
  try {
    return classifyHand(hole, board);
  } catch {
    return null;
  }
}
