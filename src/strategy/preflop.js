// Preflop strategy for the near-GTO (approx.) engine: spot reconstruction, per-class
// baseline strategies and the action mix for a table view.
//
//   preflopSpot(view)              the situation the player to act is in
//   spotFromHistory({...})         the same for ANY seat at ANY point of the event log
//                                  (the range model replays every preflop action with it)
//   classStrategy(spot)            {label: {fold, call, raise, allin}} for all 169 classes:
//                                  the baseline the range model uses as action likelihoods
//   preflopStrategy(spot, opts)    the same as vectors plus sizing, source, chart and notes
//   preflopMix(view, opts)         legal action mix for the hero's actual hand, with
//                                  reasons, the chart used and push/fold numbers
//   initStrategy()                 async no-op kept for API symmetry: the equity matrix is
//                                  decoded synchronously on first use (static import)
//
// SOURCES (honesty tags)
//   CHART          100bb charts in src/strategy/charts.js (transcribed solver outputs, plus
//                  the stack-depth / ante / open-size adjustments below). Approximate.
//   NASH_HU        exact heads-up jam/fold Nash (pushfold.js): HU first-in at <= 12bb and
//                  the HU big blind facing that jam.
//   JAMFOLD_APPROX multiway first-in jams, re-jams over opens, iso-jams vs limpers (CFR+ on
//                  the independent-callers model, jamfold.js) and every call-vs-all-in
//                  decision (best response vs an ESTIMATED jamming range).
//   HEURISTIC      lines the charts do not cover (limp-reraises, calling a 3-bet after
//                  flatting, multi-raise wars...): matrix EV vs an estimated range, or a
//                  percentile rule. Clearly weaker; never presented as solved.
//
// STACK DEPTH (E = effective stack in bb incl. chips in front, excl. antes)
//   PF   E <= 12bb (<= 15bb when the ante is >= 10% of the BB): jam or fold. First in:
//        HU Nash / multiway first-in model. Facing a small open or limps: re-jam (solver);
//        AA/KK flat 20% as traps. Facing a jam: best response vs the jammer's range.
//   S20  12-20bb: opens 2bb with the RFI core scaled to 85% (playability order); CO/BTN/SB
//        additionally open-jam the first-in jam hands outside that range. 3-bets are jams
//        (solver); flats only 22-66 and suited broadways in position; the BB defends ~55-65%.
//   S40  20-40bb: opens 2.1bb (2.2 with antes); 3-bets 2.5x IP / 3.5x OOP (jam at <= 25bb);
//        every 4-bet is a jam (QQ+/AK, + TT-JJ/AQs at <= 30bb, + A5s-A4s); flats lose
//        22-55, suited one-gappers and offsuit broadways below KQo.
//   S60  40-60bb: opens 2.25bb (2.5 with antes); 3-bet sizes -10%; 4-bet = jam with
//        QQ+/AK (+ JJ/AQs at 50% vs late openers) + A5s-A4s; flats -15% by playability.
//   BASE 60-150bb: the charts as published.
//   DEEP >150bb: EP opens -10% (weakest offsuit first); flats +15% with pairs and suited
//        connectors; 3-bets +0.5x; 4-bet bluffs halved; 5-bet jam only KK+ (+AKs 50%).
//   Any depth: a planned raise >= 40% of E (or leaving SPR < 1) becomes all-in; facing a
//   raise where calling commits >= 50% of the stack (or leaves SPR < 1) the decision is
//   jam-or-fold by matrix EV vs the raiser's range (the raiser is assumed to call).
//
// OTHER ADJUSTMENTS
//   Antes: RFI widens by playability, +1.5pp (EP) .. +3pp (BTN/SB) per 0.1bb of ante;
//   defence widens through the open-size formula, whose price includes the antes.
//   Open size x: defence width multiplier m = clamp(req(ref)/req(x), 0.6, 1.4) with
//   req(x) = (x - 1)/(2x + 0.5 + antes) (no 0.5 when the SB opened), applied to the continue
//   range by playability (3-bet value kept, bluffs scaled by m). Applied to every defender.
//   Multiway: squeeze sets vs open + callers and vs an iso-raise over limpers (3-bet size
//   +1x the open per cold caller, +1bb per limper); the BB continues x0.75 per other player
//   in the pot (pairs and suited kept first); over-calls drop offsuit hands except AQo/KQo.
//   Re-raise sizes: a 3-/4-bet whose increment is < 60% of the standard one (min-3-bets,
//   min-4-bets) is priced by matrix EV (HEURISTIC); bigger-than-standard 3-bets shrink the
//   opener's continue range by the same price ratio as open-size scaling. Limp-reraises go
//   to the matrix heuristic as well (the 3-bet charts do not describe a trapping range).
//   Facing an all-in: call iff equity vs the jammer's range (times the other all-in ranges)
//   beats the price, +3% per player still to act; strong hands raise to isolate when players
//   with chips could still come along (2.5x the all-in, all-in when that commits).
//   Closed raising: a short all-in that is not a full raise does not re-open the betting
//   (the engine's TDA rule, mirrored in spot.canRaise); raises then become calls.
//
// OPPONENT RANGES (needed for jams and odd lines) come from replaying that player's
// voluntary actions through this same baseline (product of per-action likelihoods).
// Size tweaks: raises >= 1.5x the standard size 20% tighter, min-raises 10% wider; an all-in
// where the baseline only raises counts as that raise (a 100bb open-jam = the seat's opening
// range). Actions the baseline cannot explain (< 7 combos) get a percentile range, and
// 3-bet+ ranges keep a 20% floor of that generic range (the charts there are narrow and
// mostly pure value). With opts.stats (read view) widths are rescaled to the Bayesian
// posterior of the matching tracker stat over the baseline's own mean for the table size
// (baselines.js: heads-up the baseline opens 82% of its buttons, 9-max 21% of first-in
// spots); opts.ranges overrides everything.
//
// CONVENTIONS: 'call' means check when there is nothing to call (BB option); 'raise' is a
// non-all-in raise of spot sizing; 'allin' is a jam. Sizes are raise-to totals in bb.
// Nothing here throws on a legal view: failures degrade to a percentile rule (HEURISTIC).

import { ALL_CLASSES } from '../core/ranges.js';
import { handClass } from '../core/cards.js';
import * as C from './charts.js';
import { equityMatrix, equitiesVsRange, solveJamGame, solveFirstIn, callVsJam, huPushFold, RUNTIME_TARGET, RUNTIME_ITERATIONS } from './jamfold.js';
import { baselineMean } from './baselines.js';

const N = 169;
const { CLASS_INDEX, CLASS_COMBOS } = C;
const MAX_DEPTH = 5; // recursion limit when replaying opponents' actions
const LATE = new Set(['CO', 'BTN', 'SB', 'HU_SB']);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const sigmoid = (x) => 1 / (1 + Math.exp(-x));
const fmt = (x) => {
  if (!Number.isFinite(x)) return '?';
  const r = Math.round(x * 100) / 100;
  return String(Math.abs(r - Math.round(r)) < 1e-9 ? Math.round(r) : r);
};
const pctStr = (x) => `${(Math.round(x * 1000) / 10).toFixed(1)}%`;

/** Async init (kept for API symmetry): decodes the equity matrix. Everything is synchronous after. */
export async function initStrategy() {
  equityMatrix();
  return true;
}

// =====================================================================================
// Spot reconstruction
// =====================================================================================

/** Spot for the player to act in a Game.viewFor(seat) view. */
export function preflopSpot(view) {
  return spotFromHistory({
    events: view.events,
    positions: view.positions,
    players: view.players,
    bigBlind: view.bigBlind,
    ante: view.ante,
    seat: view.seat,
    upto: view.events ? view.events.length : 0,
  });
}

const RAISE_NAMES = ['', 'open', '3bet', '4bet', '5bet', '6bet', '7bet'];

/**
 * Reconstruct the preflop situation of `seat` just before events[upto] (default: now).
 * @param {object} o
 * @param {Array} o.events hand events (engine format)
 * @param {object} o.positions {seat: positionName} for the players dealt in
 * @param {Array} [o.players] view.players (start stack = stack + contributed during a hand)
 * @param {number[]} [o.startStacks] start-of-hand stacks by seat (use for finished hands)
 * @param {number} o.bigBlind chips; [o.ante] chips per player; o.seat; [o.upto]
 * @returns {object} Spot (see the interface notes in the module header and SPEC)
 */
export function spotFromHistory({ events = [], positions = {}, players = null, bigBlind, ante = 0, seat, upto, startStacks = null } = {}) {
  const ev = Array.isArray(events) ? events : [];
  const end = clamp(upto ?? ev.length, 0, ev.length);
  let seats = Object.keys(positions || {})
    .map(Number)
    .filter((s) => Number.isFinite(s));
  if (!seats.length) {
    const set = new Set();
    for (const e of ev) if ((e.type === 'post' || e.type === 'action') && Number.isFinite(e.player)) set.add(e.player);
    seats = [...set];
  }
  if (Number.isFinite(seat) && !seats.includes(seat)) seats.push(seat);
  seats.sort((a, b) => a - b);
  const nDealt = Math.max(2, seats.length);

  let sbSeat = null;
  let bbSeat = null;
  let sbPost = 0;
  let bbPost = 0;
  for (const e of ev) {
    if (e.type !== 'post') continue;
    if (e.kind === 'sb') (sbSeat = e.player), (sbPost = e.amount);
    if (e.kind === 'bb') (bbSeat = e.player), (bbPost = e.amount);
  }
  const bb = bigBlind > 0 ? bigBlind : bbPost > 0 ? bbPost : 1;

  // preflop action order: by position names when they match the engine's table, else
  // clockwise starting after the big blind
  const names = C.PREFLOP_ORDER[seats.length];
  let order;
  if (names && seats.every((s) => names.includes(positions[s]))) {
    order = [...seats].sort((a, b) => names.indexOf(positions[a]) - names.indexOf(positions[b]));
  } else {
    const start = bbSeat == null ? 0 : seats.findIndex((s) => s > bbSeat);
    const k = start < 0 ? 0 : start;
    order = [...seats.slice(k), ...seats.slice(0, k)];
  }
  const orderIdx = (s) => order.indexOf(s);
  const keyOf = (s) => {
    const pos = positions[s];
    if (pos) return C.chartKeyFor(pos, nDealt);
    const i = orderIdx(s);
    if (nDealt === 2) return i === 0 ? 'HU_SB' : 'HU_BB';
    return i === nDealt - 1 ? 'BB' : C.keyForBehind(nDealt - 1 - i);
  };
  const posOf = (s) => positions[s] || C.KEY_NAMES[keyOf(s)] || `seat ${s}`;

  const startOf = (s) => {
    if (startStacks && Number.isFinite(startStacks[s])) return startStacks[s];
    const p = Array.isArray(players) ? players.find((q) => q && q.id === s) || players[s] : null;
    if (p && Number.isFinite(p.stack)) return p.stack + (Number(p.contributed) || 0);
    return 100 * bb;
  };

  const st = {};
  for (const s of seats) {
    st[s] = { seat: s, pos: posOf(s), key: keyOf(s), orderIdx: orderIdx(s), stack: startOf(s), bet: 0, folded: false, allIn: false, acts: [], checked: false, mayRaise: true };
  }
  let currentBet = 0;
  // engine re-opening rule: a player who already acted may re-raise only after a full raise
  // (or short all-ins adding up to one); lastFull = size of the last full raise
  let lastFull = bb;
  let pot = 0;
  let anteTotal = 0;
  let preflopOver = false;
  const raises = [];
  const history = [];
  for (let k = 0; k < end; k++) {
    const e = ev[k];
    if (!e) continue;
    if (e.type === 'street') {
      preflopOver = true;
      break;
    }
    if (e.type === 'post') {
      const p = st[e.player];
      const a = Number(e.amount) || 0;
      pot += a;
      if (!p) continue;
      p.stack -= a;
      if (e.kind === 'ante') anteTotal += a;
      else p.bet += a;
      if (p.stack <= 0) p.allIn = true;
      if (e.kind === 'bb') currentBet = Math.max(currentBet, bb);
      else if (e.kind === 'sb') currentBet = Math.max(currentBet, a);
      continue;
    }
    if (e.type !== 'action' || (e.street && e.street !== 'preflop')) continue;
    const p = st[e.player];
    if (!p) continue;
    const act = e.action;
    p.mayRaise = false;
    if (act === 'fold') {
      p.folded = true;
      history.push({ seat: p.seat, key: p.key, act: 'fold', idx: k });
    } else if (act === 'check') {
      p.checked = true;
      history.push({ seat: p.seat, key: p.key, act: 'check', idx: k });
    } else if (act === 'call') {
      const amt = Number.isFinite(e.amount) ? e.amount : Math.max(0, Math.min(currentBet - p.bet, p.stack));
      p.stack -= amt;
      p.bet += amt;
      pot += amt;
      if (e.allIn || p.stack <= 0) p.allIn = true;
      const kind = raises.length === 0 ? (p.key === 'SB' || p.key === 'HU_SB' ? 'complete' : 'limp') : 'call';
      const rec = { seat: p.seat, key: p.key, act: kind, type: 'call', raiseNo: raises.length, toBB: p.bet / bb, allIn: p.allIn, idx: k };
      p.acts.push(rec);
      history.push(rec);
    } else if (act === 'raise' || act === 'bet') {
      const to = Number.isFinite(e.to) ? e.to : p.bet + (Number(e.amount) || 0);
      const amt = Math.max(0, to - p.bet);
      p.stack -= amt;
      pot += amt;
      const prevBet = currentBet;
      currentBet = Math.max(currentBet, to);
      p.bet = to;
      if (e.allIn || p.stack <= 0) p.allIn = true;
      if (to - prevBet >= lastFull) {
        lastFull = to - prevBet;
        for (const q of Object.values(st)) if (q !== p && !q.folded && !q.allIn) q.mayRaise = true;
      }
      const no = raises.length + 1;
      const rec = {
        seat: p.seat,
        key: p.key,
        act: RAISE_NAMES[no] || `${no + 1}bet`,
        type: 'raise',
        raiseNo: no,
        toBB: to / bb,
        prevBB: prevBet / bb,
        allIn: p.allIn,
        idx: k,
      };
      raises.push(rec);
      p.acts.push(rec);
      history.push(rec);
    }
  }

  const hero = st[seat] || { seat, pos: posOf(seat), key: keyOf(seat), orderIdx: orderIdx(seat), stack: 100 * bb, bet: 0, folded: false, allIn: false, acts: [] };
  const live = seats.filter((s) => !st[s].folded);
  const opps = live.filter((s) => s !== seat);
  const heroTotal = hero.stack + hero.bet;
  const oppMax = opps.reduce((m, s) => Math.max(m, st[s].stack + st[s].bet), 0);
  const eff = opps.length ? Math.min(heroTotal, oppMax) : heroTotal;
  const toCall = Math.max(0, Math.min(currentBet - hero.bet, hero.stack));
  const r = raises.length;
  const last = raises[r - 1] || null;
  const opener = raises[0] || null;
  const limperSeats = [];
  for (const s of seats) if (st[s].acts.some((a) => a.type === 'call' && a.raiseNo === 0) && !st[s].folded && s !== seat) limperSeats.push(s);
  const callerSeats = opps.filter((s) => st[s].acts.some((a) => a.type === 'call' && a.raiseNo === r && r > 0));
  const coldCallers = opener ? opps.filter((s) => s !== opener.seat && st[s].acts.some((a) => a.type === 'call' && a.raiseNo === 1)) : [];
  const heroRaise = hero.acts.filter((a) => a.type === 'raise').reduce((m, a) => Math.max(m, a.raiseNo), 0);
  const heroLimped = hero.acts.some((a) => a.type === 'call' && a.raiseNo === 0);
  const heroCalled = hero.acts.some((a) => a.type === 'call' && a.raiseNo > 0);
  const heroIdx = orderIdx(seat);
  const postIdx = (s) => {
    const i = orderIdx(s);
    return nDealt === 2 ? (i + 1) % 2 : (i + 2) % nDealt;
  };
  const nonAllInOpps = opps.filter((s) => !st[s].allIn);
  const behindSeats = nonAllInOpps.filter((s) => orderIdx(s) > heroIdx);
  // players who still get to act after the hero without having acted since the last raise
  const lastIdx = last ? last.idx : -1;
  const yetToAct = nonAllInOpps.filter((s) => {
    if (orderIdx(s) <= heroIdx && r === 0) return false;
    const acted = history.some((h) => h.seat === s && h.idx > lastIdx && h.act !== 'fold');
    return !acted && s !== (last && last.seat);
  });

  // ------------------------------------------------------------- classification
  let kind;
  let line = '';
  if (preflopOver) {
    kind = 'other';
    line = 'postflop';
  } else if (r === 0) {
    if ((hero.key === 'BB' || hero.key === 'HU_BB') && toCall === 0) kind = 'bbOption';
    else if (limperSeats.length) kind = 'vsLimp';
    else kind = 'RFI';
  } else if (heroRaise === 0) {
    if (!heroLimped && !heroCalled) {
      if (r === 1) kind = coldCallers.length ? 'squeeze' : 'vsOpen';
      else (kind = 'other'), (line = r === 2 ? 'cold4bet' : r === 3 ? 'cold5bet' : 'multiRaise');
    } else if (heroLimped && !heroCalled) {
      kind = 'other';
      line = r === 1 ? 'limpRaised' : 'limpVsReraise';
    } else {
      kind = 'other';
      line = r === 2 ? 'callerVs3bet' : 'callerVsReraise';
    }
  } else if (heroRaise === 1 && r === 2) kind = 'vs3bet';
  else if (heroRaise === 2 && r === 3) kind = 'vs4bet';
  else if (heroRaise === 1 && r === 3) (kind = 'other'), (line = 'openerVs4bet');
  else if (heroRaise === r - 1 && r >= 4) (kind = 'other'), (line = 'vs5bet');
  else (kind = 'other'), (line = 'multiRaise');
  const prevKind = kind;
  const aggrAllIn = !!(last && st[last.seat] && st[last.seat].allIn);
  const heroCallAllIn = toCall > 0 && toCall >= hero.stack - 1e-9;
  if (!preflopOver && toCall > 0 && last && (heroCallAllIn || aggrAllIn)) {
    line = line || prevKind;
    kind = 'vsJam';
  }

  const B = (x) => x / bb;
  const lastRaiser = last ? st[last.seat] : null;
  const threeB = raises[1] || null;
  const fourB = raises[2] || null;
  const aggrPost = last ? postIdx(last.seat) : -1;
  const ip = last ? postIdx(seat) > aggrPost : opps.every((s) => postIdx(seat) > postIdx(s));
  const playersInfo = seats.map((s) => ({
    seat: s,
    pos: st[s].pos,
    key: st[s].key,
    orderIdx: st[s].orderIdx,
    stackBB: B(st[s].stack),
    betBB: B(st[s].bet),
    totalBB: B(st[s].stack + st[s].bet),
    folded: st[s].folded,
    allIn: st[s].allIn,
    acts: st[s].acts.map((a) => ({ type: a.type, act: a.act, raiseNo: a.raiseNo, toBB: a.toBB, allIn: a.allIn, idx: a.idx })),
  }));

  const spot = {
    street: 'preflop',
    kind,
    line,
    seat,
    position: hero.pos,
    heroKey: hero.key,
    orderIdx: heroIdx,
    nDealt,
    openerSeat: opener ? opener.seat : undefined,
    openerKey: opener ? opener.key : undefined,
    openerPos: opener ? st[opener.seat].pos : undefined,
    openSizeBB: opener ? opener.toBB : undefined,
    threeBettorSeat: threeB ? threeB.seat : undefined,
    threeBettorKey: threeB ? threeB.key : undefined,
    fourBettorSeat: fourB ? fourB.seat : undefined,
    lastAggressorSeat: last ? last.seat : undefined,
    lastAggressorKey: last ? last.key : undefined,
    aggressorAllIn: aggrAllIn,
    aggressorTotalBB: lastRaiser ? B(lastRaiser.stack + lastRaiser.bet) : undefined,
    raises: r,
    raiseSizesBB: raises.map((x) => x.toBB),
    limpers: limperSeats.length,
    limperSeats,
    callers: callerSeats.length,
    callerSeats,
    coldCallers: coldCallers.length,
    playersBehind: behindSeats.length,
    yetToAct: yetToAct.length,
    liveOpponents: opps.length,
    facingBB: B(currentBet),
    toCallBB: B(toCall),
    heroBetBB: B(hero.bet),
    heroStackBB: B(hero.stack),
    heroTotalBB: B(heroTotal),
    potBB: B(pot),
    effStackBB: B(eff),
    anteBB: B(Number(ante) || 0),
    anteTotalBB: B(anteTotal),
    sbBB: sbPost > 0 && !(sbSeat != null && st[sbSeat] && st[sbSeat].allIn) ? B(sbPost) : 0.5,
    canRaise: (hero.mayRaise !== false || toCall >= lastFull) && toCall < hero.stack && nonAllInOpps.length > 0,
    heroAllInCall: heroCallAllIn,
    ip,
    heroActs: hero.acts.map((a) => a.act),
    players: playersInfo,
    history: history.map((h) => ({ seat: h.seat, key: h.key, act: h.act, toBB: h.toBB, allIn: h.allIn })),
    upto: end,
  };
  spot.label = labelFor(spot, st);
  spot.sig = signature(spot, history, bb);
  Object.defineProperty(spot, '_ctx', { value: { events: ev, positions, players, bigBlind: bb, ante, startStacks }, enumerable: false });
  return spot;
}

function signature(spot, history, bb) {
  const h = history.map((x) => (x.act === 'fold' || x.act === 'check' ? `${x.key}${x.act[0]}` : `${x.key}${x.act}${Math.round(x.toBB * 20) / 20}${x.allIn ? '!' : ''}`)).join(',');
  const stacks = spot.players.map((p) => Math.round(p.totalBB * 2) / 2).join(',');
  return [spot.kind, spot.line, spot.heroKey, spot.nDealt, Math.round(spot.effStackBB * 2) / 2, spot.anteBB, spot.sbBB, stacks, h, spot.canRaise ? '' : 'closed'].join('|');
}

function labelFor(spot, st) {
  const P = (s) => (s == null ? '?' : st[s] ? st[s].pos : '?');
  const pos = spot.position;
  const E = `${fmt(Math.round(spot.effStackBB * 10) / 10)}bb`;
  const limps = (n, seats) => (n === 1 ? `a limp from ${P(seats[0])}` : `${n} limps`);
  switch (spot.kind) {
    case 'RFI':
      return `${pos} first in (${E} effective)`;
    case 'vsLimp':
      return `${pos} facing ${limps(spot.limpers, spot.limperSeats)} (${E})`;
    case 'bbOption':
      return `BB option after ${spot.limpers === 1 && (spot.players.find((p) => p.seat === spot.limperSeats[0]) || {}).key?.endsWith('SB') ? 'an SB complete' : limps(spot.limpers, spot.limperSeats)} (${E})`;
    case 'vsOpen':
      return `${pos} facing a ${fmt(spot.openSizeBB)}bb ${spot.openerPos} open${spot.limpers ? ` after ${limps(spot.limpers, spot.limperSeats)}` : ''} (${E})`;
    case 'squeeze':
      return `${pos} facing a ${fmt(spot.openSizeBB)}bb ${spot.openerPos} open and ${spot.coldCallers} caller${spot.coldCallers > 1 ? 's' : ''} (${E})`;
    case 'vs3bet':
      return `${pos} opened ${fmt(spot.openSizeBB)}bb, facing a ${fmt(spot.raiseSizesBB[1])}bb 3-bet from ${P(spot.threeBettorSeat)} (${E})`;
    case 'vs4bet':
      return `${pos} 3-bet to ${fmt(spot.raiseSizesBB[1])}bb, facing a ${fmt(spot.raiseSizesBB[2])}bb 4-bet from ${P(spot.fourBettorSeat)} (${E})`;
    case 'vsJam': {
      const c = spot.callers ? ` and ${spot.callers} caller${spot.callers > 1 ? 's' : ''}` : '';
      return `${pos} facing a ${fmt(spot.facingBB)}bb all-in from ${P(spot.lastAggressorSeat)}${c} (${fmt(spot.toCallBB)}bb to call)`;
    }
    default: {
      const by = P(spot.lastAggressorSeat);
      const x = fmt(spot.facingBB);
      switch (spot.line) {
        case 'cold4bet':
          return `${pos} facing a ${fmt(spot.raiseSizesBB[1])}bb 3-bet from ${by} over a ${spot.openerPos} open (${E})`;
        case 'cold5bet':
          return `${pos} facing a ${x}bb 4-bet from ${by} after an open and a 3-bet (${E})`;
        case 'limpRaised':
          return `${pos} limped, facing a raise to ${x}bb from ${by} (${E})`;
        case 'limpVsReraise':
          return `${pos} limped, facing a re-raise to ${x}bb from ${by} (${E})`;
        case 'callerVs3bet':
          return `${pos} called the open, facing a ${x}bb 3-bet from ${by} (${E})`;
        case 'openerVs4bet':
          return `${pos} opened, facing a ${x}bb 4-bet from ${by} (${E})`;
        case 'vs5bet':
          return `${pos} facing a ${x}bb re-raise from ${by} after ${spot.raises - 1} raises (${E})`;
        case 'postflop':
          return `${pos}: preflop action is complete`;
        default:
          return spot.raises ? `${pos} facing a raise to ${x}bb from ${by} (${spot.raises} raises, ${E})` : `${pos} (${E})`;
      }
    }
  }
}

// =====================================================================================
// Strategy
// =====================================================================================

const cache = new Map();
const CACHE_MAX = 3000;

/**
 * Baseline per-class strategy: {label: {fold, call, raise, allin}} for all 169 classes.
 * `call` = check when nothing is owed. opts (optional): { stats: seat => tendencies,
 * ranges: {seat: weights} } switch opponent-range estimates to the read view.
 */
export function classStrategy(spot, opts = {}) {
  const s = preflopStrategy(spot, opts);
  const out = {};
  for (let i = 0; i < N; i++) out[ALL_CLASSES[i]] = { fold: s.fold[i], call: s.call[i], raise: s.raise[i], allin: s.allin[i] };
  return out;
}

/**
 * Vector form of the baseline strategy plus metadata:
 * { fold, call, raise, allin: Float64Array(169), source, sizing: {raiseToBB, multiple?},
 *   chart: {name, range}, regime, notes: {...} }.
 * Cached by spot signature (plus a fingerprint of the stat posteriors in the read view; never
 * with opts.ranges). The returned object is shared: treat it as read-only.
 */
export function preflopStrategy(spot, opts = {}, depth = 0) {
  const key = spot && spot.sig && !opts.ranges ? (opts.stats ? `${spot.sig}#${statsKey(spot, opts.stats)}` : spot.sig) : null;
  if (key) {
    const hit = cache.get(key);
    if (hit) return hit;
  }
  const hitsBefore = depthLimitHits;
  let s;
  try {
    s = compute(spot, opts, depth);
  } catch (err) {
    s = percentileFallback(spot, `fallback after error: ${err && err.message}`);
  }
  finalize(s, spot);
  // results that needed the recursion cut-off depend on the depth they were computed at
  if (key && depthLimitHits === hitsBefore) {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
    cache.set(key, s);
  }
  return s;
}
let depthLimitHits = 0;

/** Rounded stat posteriors of every player who acted (the read view depends only on these). */
function statsKey(spot, stats) {
  const parts = [];
  for (const p of spot.players) {
    if (!p.acts.length) continue;
    const t = typeof stats === 'function' ? stats(p.seat) : stats[p.seat];
    if (!t) continue;
    const P = (name) => statPrior(name, spot.nDealt);
    const r = (name, prior) => Math.round(posterior(t[name], prior) * 200) / 200;
    const pr = LATE.has(p.key) ? P('rfiLP') : P('rfiEP');
    parts.push(`${p.seat}:${r('limp', P('limp'))},${r('rfi', pr)},${r('threeBet', P('threeBet'))},${r('fourBet', P('fourBet'))},${r('vpip', P('vpip'))},${r('pfr', P('pfr'))}`);
  }
  return parts.join(';');
}

function blank(source = 'CHART') {
  return { call: C.zeros(), raise: C.zeros(), allin: C.zeros(), fold: C.zeros(), source, sizing: { raiseToBB: 0 }, chart: null, notes: {} };
}

/** Clip and complete the four vectors (fold = rest); apply the stack-off rule and closed raising. */
function finalize(s, spot) {
  if (spot && s.sizing && s.sizing.raiseToBB > 0) {
    const E = spot.effStackBB;
    const to = s.sizing.raiseToBB;
    // pot on the flop if one player calls: both raises plus the dead money already in
    const potIfCalled = 2 * to + Math.max(0, spot.potBB - spot.heroBetBB - (spot.facingBB || 0));
    const spr = (E - to) / Math.max(potIfCalled, 1e-9);
    if (to >= 0.4 * E || spr < 1) {
      for (let i = 0; i < N; i++) {
        s.allin[i] += s.raise[i];
        s.raise[i] = 0;
      }
      s.notes.stackOff = true;
    }
  }
  if (spot && spot.canRaise === false) {
    // raising is closed (a short all-in that did not re-open the betting, a call that is
    // already all-in, nobody left with chips): every raise becomes a call (check if nothing is owed)
    for (let i = 0; i < N; i++) {
      s.call[i] = (s.call[i] || 0) + (s.raise[i] || 0) + (s.allin[i] || 0);
      s.raise[i] = 0;
      s.allin[i] = 0;
    }
    s.notes.raiseClosed = true;
  }
  for (let i = 0; i < N; i++) {
    let c = clamp(s.call[i] || 0, 0, 1);
    let r = clamp(s.raise[i] || 0, 0, 1);
    let a = clamp(s.allin[i] || 0, 0, 1);
    const t = c + r + a;
    if (t > 1) {
      c /= t;
      r /= t;
      a /= t;
    }
    s.call[i] = c;
    s.raise[i] = r;
    s.allin[i] = a;
    s.fold[i] = Math.max(0, 1 - c - r - a);
  }
  if (!s.chart) s.chart = { name: spot ? spot.label : 'preflop', range: rangeObject(s) };
  return s;
}

function rangeObject(s) {
  const out = {};
  for (let i = 0; i < N; i++) {
    const v = s.call[i] + s.raise[i] + s.allin[i];
    if (v > 1e-9) out[ALL_CLASSES[i]] = Math.round(v * 1000) / 1000;
  }
  return out;
}

export function regimeOf(spot) {
  const E = spot.effStackBB;
  if (E <= pfLimit(spot)) return 'PF';
  if (E <= 20) return 'S20';
  if (E <= 40) return 'S40';
  if (E <= 60) return 'S60';
  if (E <= 150) return 'BASE';
  return 'DEEP';
}
// jam-or-fold depth: 12bb (15bb with antes); a push/fold drill (spot.jamFoldBB, see preflopMix) plays the jam-or-fold
// game up to its own deepest stack, so the coach answers in the game the drill offers (COACH-7)
const pfLimit = (spot) => Math.max(spot.anteBB >= 0.1 ? 15 : 12, spot.jamFoldBB > 0 ? spot.jamFoldBB : 0);
const REGIME_TEXT = {
  PF: 'jam-or-fold depth',
  S20: '12-20bb: 2bb opens, 3-bets are all-in',
  S40: '20-40bb: small opens, every 4-bet is all-in',
  S60: '40-60bb: 4-bets are all-in',
  BASE: '100bb charts',
  DEEP: 'deep stacks: more flats with pairs and suited connectors',
};

function compute(spot, opts, depth) {
  if (!spot || !spot.heroKey) return percentileFallback(spot, 'no spot');
  const reg = regimeOf(spot);
  let s;
  switch (spot.kind) {
    case 'RFI':
      s = rfi(spot, reg);
      break;
    case 'vsLimp':
      s = vsLimp(spot, reg, opts, depth);
      break;
    case 'bbOption':
      s = bbOption(spot, reg, opts, depth);
      break;
    case 'vsOpen':
    case 'squeeze':
      // shallow: the re-jam solver already prices fold equity; deeper, a raise that commits us
      // turns the decision into jam-or-fold vs the raiser's range
      s = !shallowRejam(spot, reg) && committed(spot) ? jamOrFold(spot, opts, depth) : vsOpen(spot, reg, opts, depth);
      break;
    case 'vs3bet':
      if (committed(spot)) s = jamOrFold(spot, opts, depth);
      else if (reraiseRatio(spot) < SMALL_RERAISE) s = matrixResponse(spot, reg, opts, depth, 'small 3-bet');
      // a limp-reraise is a trap-heavy range the 3-bet charts do not describe
      else if (spot.limperSeats.includes(spot.threeBettorSeat)) s = matrixResponse(spot, reg, opts, depth, 'limp-reraise');
      else s = vs3bet(spot, reg);
      break;
    case 'vs4bet':
      if (committed(spot) && reg !== 'DEEP' && reg !== 'BASE') s = jamOrFold(spot, opts, depth);
      else if (reraiseRatio(spot) < SMALL_RERAISE) s = matrixResponse(spot, reg, opts, depth, 'small 4-bet');
      else s = vs4bet(spot, reg);
      break;
    case 'vsJam':
      s = vsJam(spot, reg, opts, depth);
      break;
    default:
      s = other(spot, reg, opts, depth);
  }
  s.regime = reg;
  return s;
}

// ------------------------------------------------------------------ helpers

const vadd = (...vs) => {
  const out = C.zeros();
  for (const v of vs) for (let i = 0; i < N; i++) out[i] = Math.min(1, out[i] + v[i]);
  return out;
};
const vscale = (v, k) => Float64Array.from(v, (x) => clamp(x * k, 0, 1));
const mass = C.rangeMass;
const isPairL = (l) => l.length === 2;
const isSuitedL = (l) => l.length === 3 && l[2] === 's';
const R = '23456789TJQKA';
const gap = (l) => Math.abs(R.indexOf(l[0]) - R.indexOf(l[1])) - 1;

/** Ordering that removes offsuit hands first (then the weakest by playability). */
const OFFSUIT_FIRST_OUT = Float64Array.from(ALL_CLASSES, (l, i) => C.PLAYABILITY[i] + (l.length === 3 && l[2] === 'o' ? 0 : 1));
/** Ordering that keeps pairs and suited hands first. */
const PAIRS_SUITED_FIRST = OFFSUIT_FIRST_OUT;
/** Strength order (heads-up equity vs a random hand). */
const EQUITY_SCORE = (() => {
  const s = new Float64Array(N);
  C.EQUITY_ORDER.forEach((ci, rank) => (s[ci] = N - rank));
  return s;
})();
const SUITED_BROADWAYS = C.vec('AKs, AQs, AJs, ATs, KQs, KJs, KTs, QJs, QTs, JTs');
const SMALL_PAIRS = C.vec('22-66');
/** 20-40bb flats drop small pairs, (non-broadway) suited one-gappers and offsuit broadways below KQo. */
const SHALLOW_FLAT_REMOVE = C.vec('22-55, J9s, T8s, 97s, 86s, 75s, 64s, 53s, 42s, KJo, KTo, QJo, QTo, JTo');
const isPairOrSuitedConnector = (l) => isPairL(l) || (isSuitedL(l) && gap(l) <= 1);

function anteWiden(w, key, anteBB) {
  if (!(anteBB > 0)) return w;
  const k = key && key.startsWith('EP') ? 1.5 : key === 'HJ' ? 2 : key === 'CO' ? 2.5 : 3;
  const add = (anteBB / 0.1) * k * 0.01 * 1326;
  const m = mass(w);
  return m > 0 ? C.scaleRange(w, (m + add) / m, { cap: 0.95 }) : w;
}

function openSize(spot, reg) {
  const key = spot.heroKey;
  const ante = spot.anteBB > 0;
  if (key === 'HU_SB') return spot.effStackBB >= 60 ? 2.5 : spot.effStackBB >= 40 ? 2.2 : 2.0;
  if (reg === 'S20' || reg === 'PF') return 2.0;
  if (key === 'SB') return reg === 'S40' ? 2.5 : reg === 'S60' ? 2.75 : 3.0;
  if (reg === 'S40') return ante ? 2.2 : 2.1;
  if (reg === 'S60') return ante ? 2.5 : 2.25;
  return 2.5;
}

const roleOf = (key) => (key === 'BB' || key === 'HU_BB' ? 'BB' : key === 'SB' ? 'SB' : 'IP');
const isoGroup = (key) => (key && key.startsWith('EP') ? 'EP' : key === 'HU_SB' ? 'SB' : key);

/** Standard raise-to (bb) for a non-jam raise in this spot (used to judge observed sizes). */
function standardSize(spot, s) {
  if (s && s.sizing && s.sizing.raiseToBB > 0) return s.sizing.raiseToBB;
  // jam/fold depth: the baseline never min-raises, a 2bb open is the natural small size
  return spot.kind === 'RFI' ? 2 : 2.5 * Math.max(1, spot.facingBB || 1);
}

/** Defence width multiplier for an open of x bb (design: open-size scaling). */
function sizeMultiplier(spot) {
  const x = Math.max(1.01, spot.openSizeBB || 2.5);
  const sbOpen = spot.openerKey === 'SB';
  const ref = sbOpen ? 3 : 2.5;
  const dead = sbOpen || spot.openerKey === 'HU_SB' ? 0 : spot.sbBB || 0.5;
  const req = (y, a) => (y - 1) / (2 * y + dead + a);
  return clamp(req(ref, 0) / req(x, spot.anteTotalBB || 0), 0.6, 1.4);
}

/** Is calling a raise here a commitment (>= 50% of the stack, or SPR < 1 after calling)? */
function committed(spot) {
  if (!(spot.toCallBB > 0)) return false;
  const total = spot.heroTotalBB;
  const afterCall = spot.heroBetBB + spot.toCallBB;
  if (afterCall >= 0.5 * total) return true;
  const remaining = total - afterCall;
  return remaining / (spot.potBB + spot.toCallBB) < 1;
}

// ------------------------------------------------------------------ RFI

function rfi(spot, reg) {
  const key = spot.heroKey;
  if (!C.RFI[key]) return percentileFallback(spot, `no RFI chart for ${key}`);
  if (reg === 'PF') return firstInJam(spot);
  const chart = C.RFI[key];
  const s = blank('CHART');
  let raise;
  if (reg === 'S20') raise = anteWiden(C.scaleRange(C.vec(chart.core), 0.85), key, spot.anteBB);
  else {
    raise = anteWiden(C.chartVec(chart), key, spot.anteBB);
    if (reg === 'DEEP' && key.startsWith('EP')) raise = C.scaleRange(raise, 0.9, { score: OFFSUIT_FIRST_OUT });
  }
  s.raise = raise;
  s.sizing = { raiseToBB: openSize(spot, reg) };
  if (reg === 'S20' && LATE.has(key)) {
    const fi = firstIn(spot);
    for (let i = 0; i < N; i++) s.allin[i] = fi.jam[i] * (1 - raise[i]);
    s.notes.jam = { pct: fi.jamPct, extraPct: mass(s.allin) / 1326, ev: fi.jamEV, stackBB: spot.effStackBB, source: fi.source, firstIn: true, label: 'first-in jam' };
  }
  const pct = mass(raise) / 1326;
  s.chart = { name: `${spot.position} open · ${pctStr(pct)} · ${fmt(s.sizing.raiseToBB)}bb${reg === 'BASE' ? '' : ` (${REGIME_TEXT[reg]})`}`, range: null };
  s.notes.chart = { kind: 'rfi', pct, key, anteWidened: spot.anteBB > 0 };
  return s;
}

/**
 * First-in jam/fold solve for the hero's seat. Stacks follow the pushfold convention (before
 * posting antes and blinds), each capped at the hero's and rounded to the 0.5bb cache grid.
 */
function firstIn(spot, overrideStack = null, quick = false) {
  // overrideStack (flip-stack search): everybody gets that stack; quick: looser approximate solve
  const n = spot.nDealt;
  const p = clamp(spot.orderIdx, 0, n - 2);
  const ante = spot.anteBB || 0;
  const grid = (x) => Math.max(1, Math.round(x * 2) / 2);
  const heroS = grid(overrideStack ?? spot.heroTotalBB + ante);
  const byOrder = new Array(n).fill(heroS);
  if (overrideStack == null) {
    for (const q of spot.players) {
      if (q.orderIdx > p && q.orderIdx < n) byOrder[q.orderIdx] = Math.min(heroS, grid(q.totalBB + ante));
    }
  }
  const stacks = byOrder.every((x) => x === heroS) ? heroS : byOrder;
  const o = { nDealt: n, seatIdx: p, stacks, sb: spot.sbBB || 0.5, ante };
  return solveFirstIn(null, quick ? { ...o, target: SPOT_TARGET, iterations: SPOT_ITERATIONS, exactHU: false } : { ...o, target: RUNTIME_TARGET, iterations: RUNTIME_ITERATIONS });
}

function firstInJam(spot) {
  const fi = firstIn(spot);
  const s = blank(fi.source);
  s.allin = Float64Array.from(fi.jam);
  s.notes.jam = { pct: fi.jamPct, ev: fi.jamEV, stackBB: spot.effStackBB, solverPct: fi.jamPct, source: fi.source, firstIn: true };
  s.chart = { name: `${spot.position} jam-or-fold · ${fmt(Math.round(spot.effStackBB * 2) / 2)}bb · jam ${pctStr(fi.jamPct)}`, range: null };
  return s;
}

// ------------------------------------------------------------------ jam games from a spot

/**
 * Hero jams now; every live opponent with chips may call (independent callers, first caller
 * goes heads-up). Opponents who already acted carry their implied range as prior.
 */
function jamGame(spot, opts, depth) {
  const heroTotal = spot.heroTotalBB;
  const heroBet = spot.heroBetBB;
  const opps = spot.players.filter((p) => p.seat !== spot.seat && !p.folded && !p.allIn);
  const hi = spot.orderIdx;
  opps.sort((a, b) => ((a.orderIdx - hi + 99) % 99) - ((b.orderIdx - hi + 99) % 99)); // acting order after hero
  const callers = [];
  for (const p of opps) {
    const L = Math.min(heroTotal, p.totalBB);
    const cost = L - p.betBB;
    const risk = L - heroBet;
    if (cost <= 0 || risk <= 0) continue;
    const prior = p.acts.length ? seatRange(spot, p.seat, opts, depth).w : null;
    const last = callers[callers.length - 1];
    if (!prior && last && !last.prior && last.cost === cost && last.risk === risk) last.count++;
    else callers.push({ prior, cost, risk, count: 1 });
  }
  const jamPrior = spot.heroActs.length ? seatRange(spot, spot.seat, opts, depth).w : null;
  const jamCost = Math.max(...callers.map((c) => c.risk), 0.5);
  const key = `${spot.sig}|jam`;
  return { key, game: { jamPrior, pot: spot.potBB, jamCost, callers } };
}

// In-hand jam games (re-jams, iso-jams) change with every action sequence, so they use a looser
// stopping rule than the cached first-in tables: 1e-3bb summed best-response gain moves jam
// frequencies by ~0.1pp; the iteration cap keeps a solve deterministic and near 20-60 ms.
const SPOT_TARGET = 1e-3;
const SPOT_ITERATIONS = 200;
const jamCache = new Map();
function solveSpotJam(spot, opts, depth) {
  const { key, game } = jamGame(spot, opts, depth);
  const useCache = !opts.stats && !opts.ranges;
  if (useCache && jamCache.has(key)) return jamCache.get(key);
  const r = game.callers.length
    ? solveJamGame({ ...game, target: SPOT_TARGET, iterations: SPOT_ITERATIONS })
    : { jam: C.ones(), jamEV: Float64Array.from({ length: N }, () => game.pot), jamPct: 1, calls: [] };
  if (useCache) {
    if (jamCache.size > 500) jamCache.delete(jamCache.keys().next().value);
    jamCache.set(key, r);
  }
  return r;
}

// ------------------------------------------------------------------ vs limpers / BB option

function isoJamStrategy(spot, opts, depth, label) {
  const r = solveSpotJam(spot, opts, depth);
  const s = blank('JAMFOLD_APPROX');
  s.allin = Float64Array.from(r.jam);
  s.notes.jam = { pct: r.jamPct, ev: r.jamEV, stackBB: spot.effStackBB, solverPct: r.jamPct, source: 'JAMFOLD_APPROX', label };
  return s;
}

function vsLimp(spot, reg, opts, depth) {
  const key = spot.heroKey;
  const group = isoGroup(key);
  const L = Math.max(1, spot.limpers);
  if (reg === 'PF' || reg === 'S20') {
    const s = isoJamStrategy(spot, opts, depth, 'iso-jam');
    if (reg === 'S20') {
      const passive = key === 'SB' ? C.vec(C.SB_COMPLETE) : C.OVERLIMP[key] ? C.vec(C.OVERLIMP[key]) : C.zeros();
      s.call = C.vsub(passive, s.allin);
    }
    s.chart = { name: `${spot.position} vs ${L} limper${L > 1 ? 's' : ''} · iso-jam ${pctStr(s.notes.jam.pct)}`, range: null };
    return s;
  }
  const s = blank('CHART');
  let iso = C.vec(C.ISO[group] || C.ISO.CO);
  if (L > 1) iso = C.scaleRange(iso, Math.pow(0.85, L - 1));
  s.raise = iso;
  if (key === 'CO' || key === 'BTN') s.call = C.vsub(C.vec(C.OVERLIMP[key]), iso);
  else if (key === 'SB') s.call = C.vsub(C.vec(C.SB_COMPLETE), iso);
  let size = (key === 'SB' ? 4 : 3) + L;
  if (reg === 'S40') size -= 0.5;
  s.sizing = { raiseToBB: size };
  s.chart = { name: `${spot.position} iso-raise vs ${L} limper${L > 1 ? 's' : ''} · ${pctStr(mass(iso) / 1326)} · ${fmt(size)}bb`, range: null };
  s.notes.chart = { kind: 'iso', pct: mass(iso) / 1326, limpers: L };
  return s;
}

function bbOption(spot, reg, opts, depth) {
  const L = Math.max(1, spot.limpers);
  const hu = spot.nDealt === 2;
  const onlySB = !hu && L === 1 && spot.players.some((p) => p.seat === spot.limperSeats[0] && p.key === 'SB');
  if (reg === 'PF' || reg === 'S20') {
    const s = isoJamStrategy(spot, opts, depth, 'jam vs limp');
    for (let i = 0; i < N; i++) s.call[i] = 1 - s.allin[i]; // check the rest
    s.chart = { name: `BB vs ${hu || onlySB ? 'SB limp' : `${L} limps`} · jam ${pctStr(s.notes.jam.pct)}, else check`, range: null };
    return s;
  }
  const s = blank('CHART');
  let raise;
  let size;
  if (hu) {
    raise = vadd(C.vec(C.HU_BB_VS_LIMP.value), C.vec(C.HU_BB_VS_LIMP.bluff));
    size = 4;
  } else if (onlySB) {
    const t = C.THREE_BET.BB_vs_SB;
    raise = vadd(C.vec(t.value), C.vec(t.bluff));
    size = 4;
  } else {
    raise = vadd(C.vec(C.ISO.BB.value), C.vec(C.ISO.BB.bluff));
    size = 4 + L;
  }
  s.raise = raise;
  for (let i = 0; i < N; i++) s.call[i] = 1 - raise[i];
  s.sizing = { raiseToBB: size };
  s.chart = { name: `BB raise vs ${hu || onlySB ? 'SB limp' : `${L} limps`} · ${pctStr(mass(raise) / 1326)} · ${fmt(size)}bb, else check`, range: null };
  s.notes.chart = { kind: 'bbOption', pct: mass(raise) / 1326 };
  return s;
}

// ------------------------------------------------------------------ vs an open (+ squeeze)

/**
 * Value / bluff / flat sets facing an open. `multi` = other players are already in the pot:
 * cold callers (a squeeze) or limpers behind an iso-raise. Both use the squeeze sets (a tight
 * linear value range, suited-wheel bluffs, over-call flats) because the re-raise must get
 * through several players and the pot stays multiway when the hero calls.
 */
function responseSets(spot, role, G, multi) {
  const hero = spot.heroKey;
  if (multi) {
    const value = C.vec(G === 'EP' ? C.SQUEEZE.valueVsEP : C.SQUEEZE.value);
    const bluff = C.vec(C.SQUEEZE.bluff);
    const normal = responseSets(spot, role, G, false);
    const others = Math.max(1, (spot.coldCallers || 0) + (spot.limpers || 0));
    const what = spot.coldCallers ? 'open + callers' : `iso-raise over ${spot.limpers > 1 ? 'limps' : 'a limp'}`;
    let flat = C.zeros();
    let name;
    if (role === 'IP') {
      flat = C.vsub(vadd(C.vec(C.OVERCALL[normal.flatId] || C.OVERCALL.BTN_vs_CO), C.vsub(normal.value, value)), vadd(value, bluff));
      name = `${spot.position} vs ${what}: re-raise or over-call`;
    } else if (role === 'BB') {
      const cont = C.scaleRange(normal.cont, Math.pow(0.75, others), { score: PAIRS_SUITED_FIRST, keep: value });
      flat = C.vsub(cont, vadd(value, bluff));
      name = `BB vs ${what}`;
    } else name = `SB vs ${what}: re-raise or fold`;
    return { value, bluff, flat, cont: vadd(value, bluff, flat), name, flatId: normal.flatId };
  }
  if (role === 'IP') {
    let three;
    let id3;
    if (G === 'EP') {
      const tight = spot.openerKey === 'EP8' || spot.openerKey === 'EP7';
      three = tight ? C.THREE_BET_VS_TIGHT_EP : C.THREE_BET.IP_vs_EP;
      id3 = tight ? 'IP vs tight EP' : 'IP vs EP';
    } else if (G === 'HJ') (three = C.THREE_BET.IP_vs_HJ), (id3 = 'IP vs HJ');
    else (three = C.THREE_BET.BTN_vs_CO), (id3 = 'BTN vs CO');
    const flatId = G === 'EP' ? (hero === 'BTN' ? 'BTN_vs_EP' : 'IP_vs_EP') : G === 'HJ' ? (hero === 'BTN' ? 'BTN_vs_HJ' : 'CO_vs_HJ') : 'BTN_vs_CO';
    const value = C.chartVec({ value: three.value, valueMix: three.valueMix });
    const bluff = C.vec(three.bluff);
    const flat = C.vsub(C.vec(C.FLAT[flatId]), value);
    return { value, bluff, flat, cont: vadd(value, bluff, flat), name: `${id3}: 3-bet or flat`, flatId };
  }
  if (role === 'SB') {
    const g = ['EP', 'HJ', 'CO', 'BTN'].includes(G) ? G : 'BTN';
    const t = C.THREE_BET[`SB_vs_${g}`];
    const value = C.vec(t.value);
    const bluff = C.vec(t.bluff);
    return { value, bluff, flat: C.zeros(), cont: vadd(value, bluff), name: `SB vs ${g}: 3-bet or fold`, flatId: 'BTN_vs_CO' };
  }
  // BB
  const hu = G === 'HU_SB' || spot.nDealt === 2;
  const g = hu ? 'HU' : ['EP', 'HJ', 'CO', 'BTN', 'SB'].includes(G) ? G : 'BTN';
  const t = hu ? C.THREE_BET.HU_BB_vs_SB : C.THREE_BET[`BB_vs_${g}`];
  const value = C.vec(t.value);
  const bluff = C.vec(t.bluff);
  const cont = C.vec(C.BB_DEFEND[g]);
  return { value, bluff, flat: C.vsub(cont, vadd(value, bluff)), cont, name: `BB defend vs ${g === 'HU' ? 'SB (heads-up)' : g}`, flatId: 'BTN_vs_CO' };
}

function threeBetSize(spot, role, reg) {
  const G = C.groupOf(spot.openerKey);
  let mult;
  if (role === 'IP') mult = 3;
  else if (role === 'BB' && G === 'SB') mult = 3;
  else mult = 4;
  if (reg === 'S40') mult = role === 'IP' ? 2.5 : 3.5;
  mult += spot.coldCallers || 0; // squeeze: +1x the open per cold caller
  if (reg === 'S60') mult *= 0.9;
  if (reg === 'DEEP') mult += 0.5;
  // limpers add their 1bb each: the iso-raise being re-raised already priced them in
  const open = spot.openSizeBB || 2.5;
  const to = mult * open + (spot.limpers || 0);
  return { mult: to / open, raiseToBB: to };
}

/** Facing an open at <= 25bb effective: re-jam or fold (solver), plus the regime's flats. */
const shallowRejam = (spot, reg) => reg === 'PF' || reg === 'S20' || (reg === 'S40' && spot.effStackBB <= 25);

function vsOpen(spot, reg, opts, depth) {
  const role = roleOf(spot.heroKey);
  const G = C.groupOf(spot.openerKey);
  const squeeze = spot.kind === 'squeeze';
  const base = responseSets(spot, role, G, squeeze || spot.limpers > 0);
  const m = sizeMultiplier(spot);
  const sz = threeBetSize(spot, role, reg);

  if (shallowRejam(spot, reg)) {
    const r = solveSpotJam(spot, opts, depth);
    const s = blank('JAMFOLD_APPROX');
    s.allin = Float64Array.from(r.jam);
    s.notes.jam = { pct: r.jamPct, ev: r.jamEV, stackBB: spot.effStackBB, solverPct: r.jamPct, source: 'JAMFOLD_APPROX', label: 're-jam' };
    if (reg === 'PF') {
      for (const l of ['AA', 'KK']) {
        const i = CLASS_INDEX[l];
        if (s.allin[i] > 0.5) (s.call[i] = 0.2 * s.allin[i]), (s.allin[i] *= 0.8);
      }
    } else if (role === 'IP') {
      s.call = C.vsub(C.vmin(vadd(SMALL_PAIRS, SUITED_BROADWAYS), base.cont), s.allin);
      if (reg === 'S40') s.call = C.vsub(C.vsub(C.vmax(base.flat, s.call), SHALLOW_FLAT_REMOVE), s.allin);
    } else if (role === 'BB') {
      const cont = C.scaleRange(base.cont, m, { keep: base.value, cap: 0.65 });
      s.call = C.vsub(cont, s.allin);
    }
    s.chart = {
      name: `${spot.position} vs ${spot.openerPos} ${fmt(spot.openSizeBB)}bb open · re-jam ${pctStr(r.jamPct)}${mass(s.call) > 0 ? ` · call ${pctStr(mass(s.call) / 1326)}` : ''}`,
      range: null,
    };
    s.notes.chart = { kind: 'vsOpenShallow', m };
    return s;
  }

  let value = base.value;
  let bluff = base.bluff;
  let flat = base.flat;
  if (Math.abs(m - 1) > 1e-6) {
    // value kept; bluffs scale by m (widening picks the most playable hands not yet continuing);
    // the continue range (value + bluff + flat) scales by m through the playability order
    const cont = C.scaleRange(vadd(value, bluff, flat), m, { keep: value, cap: 0.9 });
    bluff = m < 1 ? C.scaleRange(bluff, m) : C.scaleRange(bluff, m, { eligible: (l, i) => !value[i] && !(flat[i] > 0) });
    if (role !== 'SB') flat = C.vsub(C.vsub(cont, value), bluff); // the SB 3-bets or folds
  }
  if (role !== 'BB') {
    if (reg === 'S40') flat = C.vsub(flat, SHALLOW_FLAT_REMOVE);
    else if (reg === 'S60') flat = C.scaleRange(flat, 0.85);
    else if (reg === 'DEEP') flat = C.scaleRange(flat, 1.15, { eligible: isPairOrSuitedConnector });
  } else if (reg === 'DEEP') flat = C.scaleRange(flat, 1.15, { eligible: isPairOrSuitedConnector, cap: 0.85 });
  const s = blank('CHART');
  s.raise = vadd(value, bluff);
  s.call = C.vsub(flat, s.raise);
  s.sizing = { raiseToBB: sz.raiseToBB, multiple: sz.mult };
  const tPct = mass(s.raise) / 1326;
  const cPct = mass(s.call) / 1326;
  s.chart = {
    name: `${base.name} · ${squeeze ? 'squeeze' : '3-bet'} ${pctStr(tPct)}${cPct > 0 ? ` · call ${pctStr(cPct)}` : ''}`,
    range: null,
  };
  s.notes.chart = { kind: squeeze ? 'squeeze' : 'vsOpen', threeBetPct: tPct, callPct: cPct, m, valueVec: value, bluffVec: bluff };
  return s;
}

// ------------------------------------------------------------------ vs 3-bet / vs 4-bet

/** Re-raises whose increment is below 60% of the standard one are priced by matrix EV instead. */
const SMALL_RERAISE = 0.6;

/** Standard re-raise-to (bb) the last aggressor would make in this spot (sizing rules). */
function standardReraiseTo(spot) {
  const r = spot.raises;
  const prev = spot.raiseSizesBB[r - 2] ?? 1;
  if (r === 2) {
    const tk = spot.threeBettorKey;
    const opener = spot.openerKey;
    let mult = 3; // in position
    if (tk === 'HU_BB') mult = 4;
    else if (tk === 'BB' && opener === 'SB') mult = 3;
    else if (tk === 'SB' || tk === 'BB') mult = 4;
    return mult * prev;
  }
  return (spot.ip ? 2.7 : 2.2) * prev; // 4-bet: 2.2x in position, 2.7x out of position
}

/** (actual raise increment) / (standard increment) for the last re-raise. */
function reraiseRatio(spot) {
  const r = spot.raises;
  if (r < 2) return 1;
  const prev = spot.raiseSizesBB[r - 2] ?? 1;
  const std = standardReraiseTo(spot);
  return (spot.facingBB - prev) / Math.max(1e-9, std - prev);
}

function vs3betChartId(spot) {
  const G = C.groupOf(spot.heroKey);
  const tk = spot.threeBettorKey;
  const tbIP = tk && tk !== 'SB' && tk !== 'BB' && tk !== 'HU_BB';
  if (G === 'EP') return tbIP ? 'EP_vs_IP' : 'EP_vs_Blind';
  if (G === 'HJ' || G === 'CO') return tbIP ? 'MP_vs_IP' : 'MP_vs_Blind';
  if (G === 'BTN') return 'BTN_vs_Blind';
  if (G === 'SB') return 'SB_vs_BB';
  if (G === 'HU_SB') return 'HU_SB_vs_BB';
  return 'MP_vs_Blind';
}

function vs3bet(spot, reg) {
  const id = vs3betChartId(spot);
  const ch = C.VS_3BET[id];
  const G = C.groupOf(spot.heroKey);
  let v4 = C.vec(ch.value4);
  const mixOK = ch.value4Mix && (id !== 'EP_vs_IP' || spot.threeBettorKey === 'BTN');
  if (mixOK) v4 = C.vmax(v4, C.vec(ch.value4Mix, ch.value4MixFreq));
  // price scaling (like open-size scaling): req = toCall / (pot + toCall) vs the standard size
  const std = standardReraiseTo(spot);
  const open = spot.raiseSizesBB[0] || 2.5;
  const dead = spot.potBB - spot.facingBB - spot.heroBetBB;
  const req = (to) => (to - open) / (2 * to + dead);
  const m3 = clamp(req(std) / Math.max(1e-9, req(spot.facingBB)), 0.6, 1.4);
  const cont = Math.abs(m3 - 1) > 0.02 ? C.scaleRange(C.vec(ch.continue), m3, { keep: v4 }) : C.vec(ch.continue);
  let b4 = C.vec(ch.bluff4);
  const s = blank('CHART');
  const lateOpener = LATE.has(spot.heroKey);
  if (reg === 'S40' || reg === 'S60' || reg === 'S20' || reg === 'PF') {
    let jam;
    if (reg === 'S60') jam = vadd(C.vec('QQ+, AKs, AKo'), lateOpener ? C.vec('JJ, AQs', 0.5) : C.zeros(), C.vec('A5s-A4s'));
    else jam = vadd(C.vec('QQ+, AKs, AKo'), spot.effStackBB <= 30 ? C.vec('TT-JJ, AQs') : C.zeros(), C.vec('A5s-A4s'));
    s.allin = jam;
    let call = C.vsub(cont, jam);
    call = reg === 'S60' ? C.scaleRange(call, 0.85) : C.vsub(call, SHALLOW_FLAT_REMOVE);
    s.call = call;
    s.chart = { name: `${id.replace(/_/g, ' ')} 3-bet · 4-bet jam ${pctStr(mass(jam) / 1326)} · call ${pctStr(mass(call) / 1326)}`, range: null };
  } else {
    if (reg === 'DEEP') b4 = vscale(b4, 0.5);
    const raise = vadd(v4, b4);
    let call = C.vsub(cont, raise);
    if (reg === 'DEEP') call = C.scaleRange(call, 1.15, { eligible: isPairOrSuitedConnector });
    s.raise = raise;
    s.call = C.vsub(call, raise);
    const mult = spot.ip ? 2.2 : 2.7;
    s.sizing = { raiseToBB: mult * (spot.raiseSizesBB[1] || spot.facingBB), multiple: mult };
    s.chart = { name: `${id.replace(/_/g, ' ')} 3-bet · continue ${pctStr(mass(cont) / 1326)} · 4-bet ${pctStr(mass(raise) / 1326)}`, range: null };
  }
  s.notes.chart = { kind: 'vs3bet', id, m: m3, continuePct: mass(cont) / 1326, ofOpens: mass(cont) / Math.max(1, mass(C.vec((C.RFI[spot.heroKey] || C.RFI.CO).core))), G };
  return s;
}

/**
 * 3-bettor facing a (non-all-in) 4-bet: VS_4BET sets. Flats need >= 80bb effective; shallower,
 * calling would leave an SPR near 1, so the strongest flats (jamShort) jam and the rest fold.
 */
function vs4bet(spot, reg) {
  const id = C.groupOf(spot.openerKey) === 'EP' ? 'vs_EP' : 'vs_LP';
  const ch = C.VS_4BET[id];
  const deep = spot.effStackBB >= 80;
  let jam = deep ? C.vec(ch.jam) : vadd(C.vec(ch.jam), C.vec(ch.jamShort));
  if (ch.bluffJam) jam = C.vmax(jam, C.vec(ch.bluffJam, reg === 'DEEP' ? ch.bluffFreq / 2 : ch.bluffFreq));
  let call = C.zeros();
  if (deep && spot.ip) call = C.vec(ch.callIP);
  else if (deep) call = ch.callOOPMix ? C.vmax(C.vec(ch.callOOP), C.vec(ch.callOOPMix, 0.5)) : C.vec(ch.callOOP);
  if (reg === 'DEEP') {
    const deepJam = vadd(C.vec('KK+'), C.vec('AKs', 0.5));
    call = vadd(call, C.vsub(C.vec(ch.jam), deepJam));
    jam = vadd(deepJam, C.vsub(jam, C.vec(ch.jam)));
  }
  const s = blank('CHART');
  s.allin = jam;
  s.call = C.vsub(call, jam);
  s.chart = { name: `3-bettor vs 4-bet (${id === 'vs_EP' ? 'EP opener' : 'late opener'}) · jam ${pctStr(mass(jam) / 1326)}${mass(s.call) ? ` · call ${pctStr(mass(s.call) / 1326)}` : ''}`, range: null };
  s.notes.chart = { kind: 'vs4bet', id };
  return s;
}

// ------------------------------------------------------------------ facing an all-in

/** Pot the hero can win by calling: chips any opponent has in beyond the hero's total are returned. */
function matchablePot(spot) {
  let excess = 0;
  for (const p of spot.players) if (p.seat !== spot.seat && !p.folded) excess += Math.max(0, p.betBB - spot.heroTotalBB);
  return Math.max(0, spot.potBB - excess);
}

function vsJam(spot, reg, opts, depth) {
  const jammer = spot.lastAggressorSeat;
  const callAmt = Math.min(spot.toCallBB, spot.heroStackBB);
  // HU big blind vs an unopened SB jam at jam/fold depth: exact Nash calling range
  if (spot.nDealt === 2 && spot.raises === 1 && spot.heroKey === 'HU_BB' && spot.effStackBB <= pfLimit(spot) && !spot.heroActs.length) {
    const hu = huPushFold(spot.effStackBB + spot.anteBB, { sb: spot.sbBB || 0.5, ante: spot.anteBB || 0 });
    const s = blank('NASH_HU');
    s.call = Float64Array.from(hu.call);
    const r = callVsJam({ jamRange: hu.jam, pot: matchablePot(spot), toCall: callAmt, softness: 0 });
    const ev = hu.callEV || r.evCall; // exact callGain from pushfold.js when available
    const desc = `heads-up Nash jam range at ${fmt(hu.stack)}bb`;
    s.notes.vsJam = { required: r.required, equity: r.equity, ev, jamPct: hu.jamPct, villainDesc: desc };
    s.notes.jam = { pct: hu.jamPct, ev, stackBB: spot.effStackBB, source: 'NASH_HU', calling: true };
    s.chart = { name: `BB call vs SB jam (heads-up Nash) · call ${pctStr(hu.callPct)}`, range: null };
    return s;
  }
  const jr = seatRange(spot, jammer, opts, depth);
  const pot = matchablePot(spot);
  const others = spot.callerSeats.filter((s) => s !== jammer).map((s) => seatRange(spot, s, opts, depth).w);
  const behind = spot.yetToAct;
  const r = callVsJam({ jamRange: jr.w, pot, toCall: callAmt, others, extraReq: 0.03 * behind });
  const s = blank('JAMFOLD_APPROX');
  s.call = Float64Array.from(r.call);
  // isolate a short all-in with strong hands while players with chips can still come along:
  // raise to 2.5x the all-in (+1x per caller with chips); finalize() turns it into an all-in
  // when that commits >= 40% of the stack
  const withChips = spot.players.filter((p) => p.seat !== spot.seat && !p.folded && !p.allIn);
  if (spot.canRaise && withChips.length > 0 && spot.heroStackBB > callAmt * 1.5) {
    for (let i = 0; i < N; i++) {
      if (r.equity[i] >= Math.max(r.required + 0.15, 0.55)) {
        s.raise[i] = s.call[i];
        s.call[i] = 0;
      }
    }
    const mult = 2.5 + withChips.filter((p) => spot.callerSeats.includes(p.seat)).length;
    s.sizing = { raiseToBB: mult * spot.facingBB, multiple: mult };
  }
  s.notes.vsJam = { required: r.required, equity: r.equity, ev: r.evCall, jamPct: jr.pct, villainDesc: jr.desc, behind, multiway: others.length };
  s.notes.jam = { pct: jr.pct, ev: r.evCall, stackBB: spot.effStackBB, source: 'JAMFOLD_APPROX', calling: true };
  const iso = mass(s.raise) / 1326;
  s.chart = { name: `Call vs all-in · needs ${pctStr(r.required)} · call ${pctStr(mass(s.call) / 1326)}${iso > 0 ? ` · isolate ${pctStr(iso)}` : ''}`, range: null };
  return s;
}

// ------------------------------------------------------------------ commitment: jam or fold

function jamOrFold(spot, opts, depth) {
  const aggr = spot.lastAggressorSeat;
  const vr = seatRange(spot, aggr, opts, depth);
  const { equity } = equitiesVsRange(vr.w);
  const heroTotal = spot.heroTotalBB;
  const villainTotal = spot.aggressorTotalBB ?? heroTotal;
  const level = Math.min(heroTotal, villainTotal);
  const heroAdd = Math.max(0, level - spot.heroBetBB);
  const villainAdd = Math.max(0, level - spot.facingBB);
  const finalPot = spot.potBB + heroAdd + villainAdd;
  const s = blank('JAMFOLD_APPROX');
  const ev = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    ev[i] = equity[i] * finalPot - heroAdd;
    s.allin[i] = sigmoid(ev[i] / Math.max(0.01 * finalPot, 1e-6));
  }
  const required = heroAdd / finalPot;
  s.notes.vsJam = { required, equity, ev, jamPct: vr.pct, villainDesc: vr.desc, committed: true };
  s.notes.jam = { pct: mass(s.allin) / 1326, ev, stackBB: spot.effStackBB, source: 'JAMFOLD_APPROX', committed: true };
  s.chart = { name: `Committed: jam or fold · needs ${pctStr(required)} vs ${vr.desc}`, range: null };
  return s;
}

// ------------------------------------------------------------------ everything else

function other(spot, reg, opts, depth) {
  if (spot.line === 'postflop') return percentileFallback(spot, 'preflop is over');
  if (committed(spot)) return jamOrFold(spot, opts, depth);
  const s = blank('HEURISTIC');
  const lateOpener = LATE.has(spot.openerKey);
  const shallow = reg === 'PF' || reg === 'S20' || reg === 'S40' || reg === 'S60'; // 4-bets are jams
  const price = spot.toCallBB / Math.max(1e-9, spot.potBB + spot.toCallBB);
  // a tiny re-raise is a price question, not a chart one
  if (['cold5bet', 'openerVs4bet', 'vs5bet'].includes(spot.line) && price < 0.25) return matrixResponse(spot, reg, opts, depth, 'small re-raise');
  const reraise = (valueStr, bluffStr = '', bluffFreq = 1, mult = 2.4) => {
    const v = vadd(C.vec(valueStr), bluffStr ? C.vec(bluffStr, bluffFreq) : C.zeros());
    if (shallow) s.allin = v;
    else {
      s.raise = v;
      s.sizing = { raiseToBB: mult * spot.facingBB, multiple: mult };
    }
    return v;
  };
  switch (spot.line) {
    case 'cold4bet': {
      s.source = 'CHART';
      const blindsOrBtn = ['BTN', 'SB', 'BB'].includes(spot.heroKey);
      reraise(lateOpener ? `${C.COLD_4BET.value}, ${C.COLD_4BET.valueLP}` : C.COLD_4BET.value, blindsOrBtn && lateOpener ? C.COLD_4BET.bluffLP : '', 1, spot.ip ? 2.4 : 2.8);
      s.chart = { name: `Cold 4-bet (no cold calls) · ${pctStr((mass(s.raise) + mass(s.allin)) / 1326)}`, range: null };
      return s;
    }
    case 'cold5bet':
    case 'openerVs4bet':
      s.allin = vadd(C.vec('KK+'), C.vec('AKs', 0.5));
      s.chart = { name: 'Facing a 4-bet cold: jam KK+ (AKs half), fold the rest', range: null };
      return s;
    case 'vs5bet':
      s.allin = reg === 'DEEP' ? C.vec('KK+') : C.vec('KK+, AKs');
      s.chart = { name: 'Facing a 5-bet: jam the top only', range: null };
      return s;
    default:
      return matrixResponse(spot, reg, opts, depth);
  }
}

/**
 * Off-chart lines: EV(call) = equity x realization x (pot + call) - call vs the aggressor's
 * estimated range (realization 0.9 IP / 0.75 OOP, scaled 0.8x for the least playable class to
 * 1.1x for AA (REALIZE); +3% required equity per player still to act);
 * re-raise (all-in at <= 40bb) with equity >= 0.62 or a premium for the raise level
 * (QQ+/AK vs one raise, KK+/AKs vs two, AA/KK beyond) that still has >= 50%.
 */
function matrixResponse(spot, reg, opts, depth, why = '') {
  const s = blank('HEURISTIC');
  if (why) s.notes.why = why;
  const aggr = spot.lastAggressorSeat;
  const vr = aggr != null ? seatRange(spot, aggr, opts, depth) : { w: C.ones(), pct: 1, desc: 'unknown' };
  const { equity } = equitiesVsRange(vr.w);
  const pot = spot.potBB;
  const call = spot.toCallBB;
  const premium = C.vec(spot.raises <= 1 ? 'QQ+, AKs, AKo' : spot.raises === 2 ? 'KK+, AKs' : 'AA, KK');
  const shallow = reg === 'PF' || reg === 'S20' || reg === 'S40';
  if (!(call > 0)) {
    for (let i = 0; i < N; i++) {
      s.raise[i] = equity[i] >= 0.62 ? 1 : 0;
      s.call[i] = 1 - s.raise[i];
    }
    s.sizing = { raiseToBB: 4 + spot.limpers };
    s.chart = { name: `Free option vs ${vr.desc}: raise the top, check the rest`, range: null };
    return s;
  }
  const Rz = spot.ip ? 0.9 : 0.75;
  const extra = 0.03 * spot.yetToAct;
  const ev = new Float64Array(N);
  const final = pot + call;
  for (let i = 0; i < N; i++) {
    ev[i] = equity[i] * Rz * REALIZE[i] * final - call - extra * final;
    s.call[i] = sigmoid(ev[i] / Math.max(0.02 * final, 1e-6));
    if ((premium[i] && equity[i] >= 0.5) || equity[i] >= 0.62) {
      if (shallow) s.allin[i] = 1;
      else s.raise[i] = 1;
      s.call[i] = 0;
    }
  }
  if (!shallow) s.sizing = { raiseToBB: 2.5 * spot.facingBB, multiple: 2.5 };
  s.notes.vsJam = { required: call / final, equity, ev, jamPct: vr.pct, villainDesc: vr.desc, realization: Rz, realize: REALIZE, behind: spot.yetToAct };
  s.chart = { name: `Off-chart line: call when equity x ~${Rz} realization beats the price vs ${vr.desc}`, range: null };
  return s;
}

/**
 * Hand-dependent equity realization multiplier for the off-chart heuristic: 0.8 for the least
 * playable class (72o) up to 1.1 for AA, linear in charts.js PLAYABILITY (multiway equity plus
 * suited / connected bonuses). A rough stand-in for "trash under-realizes, big pairs over-realize".
 */
const REALIZE = (() => {
  let lo = Infinity;
  let hi = -Infinity;
  for (const x of C.PLAYABILITY) {
    lo = Math.min(lo, x);
    hi = Math.max(hi, x);
  }
  return Float64Array.from(C.PLAYABILITY, (x) => 0.8 + (0.3 * (x - lo)) / (hi - lo));
})();

/** Last resort: a percentile rule (never throws). */
function percentileFallback(spot, why) {
  const s = blank('HEURISTIC');
  const toCall = spot ? spot.toCallBB || 0 : 0;
  const r = spot ? spot.raises || 0 : 0;
  const top = (p) => topByEquity(p);
  if (!(toCall > 0)) {
    s.raise = top(r === 0 ? 0.15 : 0.08);
    for (let i = 0; i < N; i++) s.call[i] = spot && spot.kind === 'bbOption' ? 1 - s.raise[i] : 0;
    s.sizing = { raiseToBB: 2.5 };
  } else {
    const cont = top(r <= 1 ? 0.2 : r === 2 ? 0.08 : 0.04);
    const value = top(r <= 1 ? 0.04 : r === 2 ? 0.02 : 0.01);
    s.allin = value;
    s.call = C.vsub(cont, value);
  }
  s.notes.fallback = why;
  s.chart = { name: `Percentile rule (${why})`, range: null };
  return s;
}

function topByEquity(p) {
  const out = C.zeros();
  let need = clamp(p, 0, 1) * 1326;
  for (const i of C.EQUITY_ORDER) {
    if (need <= 0) break;
    const take = Math.min(CLASS_COMBOS[i], need);
    out[i] = take / CLASS_COMBOS[i];
    need -= take;
  }
  return out;
}

// =====================================================================================
// Opponent ranges implied by their actions
// =====================================================================================

// Beta prior strengths n0 of the read-view stats (gto-design.md); the means come from baselines.js for the table
// size, so a stat is compared with what the baseline itself does at this many players (the 6-max means are the
// design's rfiEP .18, rfiLP .40, limp .02, threeBet .08, vpip .24, pfr .19; fourBet is the measured .04, not .25).
const STAT_N0 = { rfiEP: 15, rfiLP: 15, limp: 15, threeBet: 30, fourBet: 10, vpip: 25, pfr: 25 };
const statPrior = (name, nDealt) => [baselineMean(name, nDealt ?? 6), STAT_N0[name]];
const posterior = (stat, [mu, n0]) => (stat && Number.isFinite(stat.k) && Number.isFinite(stat.n) ? (stat.k + mu * n0) / (stat.n + n0) : mu);

/** Default limping range when the baseline never limps: top ~40% by playability, premiums at 0.3. */
const DEFAULT_LIMP = (() => {
  const w = C.scaleRange(C.vec('22+, A2s+, K9s+, QTs+, JTs, ATo+, KJo+'), 1, {});
  const wide = C.scaleRange(w, 0.4 * 1326 / mass(w));
  const prem = C.vec('QQ+, AKs, AKo');
  for (let i = 0; i < N; i++) if (prem[i]) wide[i] = 0.3;
  return wide;
})();

const FALLBACK_RAISE = [0.15, 0.15, 0.07, 0.035, 0.025];
const FALLBACK_JAM = [0.12, 0.12, 0.06, 0.03, 0.025];
const RANGE_FLOOR = 0.2;

/**
 * Range implied by `seat`'s voluntary preflop actions before spot.upto: the product of the
 * baseline likelihood of each action (each replayed through this module), with the size,
 * fallback and read-view adjustments described in the header.
 * @returns {{ w: Float64Array, pct: number, desc: string }}
 */
export function seatRange(spot, seat, opts = {}, depth = 0) {
  if (opts.ranges && opts.ranges[seat] != null) {
    const w = toClassWeights(opts.ranges[seat]);
    return { w, pct: mass(w) / 1326, desc: `tracked range (~${pctStr(mass(w) / 1326)})` };
  }
  const p = spot.players.find((q) => q.seat === seat);
  if (!p || !p.acts.length) return { w: C.ones(), pct: 1, desc: 'any two cards' };
  const ctx = spot._ctx;
  const stats = typeof opts.stats === 'function' ? opts.stats(seat) : opts.stats && opts.stats[seat];
  let w = C.ones();
  let desc = '';
  for (const a of p.acts) {
    let lik;
    if (!ctx || depth >= MAX_DEPTH) {
      if (ctx) depthLimitHits++;
      lik = fallbackLikelihood(a, p.key);
    } else {
      const sp = spotFromHistory({ ...ctx, seat, upto: a.idx });
      const st = preflopStrategy(sp, opts.stats ? { stats: opts.stats } : {}, depth + 1);
      lik = actionLikelihood(a, sp, st);
      if (mass(lik) < 7) lik = fallbackLikelihood(a, p.key, st);
      if (stats) lik = statScale(lik, a, p.key, stats, spot.nDealt);
    }
    w = C.vmin(w, C.ones()).map((x, i) => x * lik[i]);
    desc = describeAct(a, p);
  }
  const lastAct = p.acts[p.acts.length - 1];
  if (mass(w) < 3) w = fallbackLikelihood(lastAct, p.key);
  else if (lastAct.type === 'raise' && lastAct.raiseNo >= 2) {
    // model uncertainty: 3-bet+ charts are narrow, mostly pure value; keep RANGE_FLOOR of the
    // generic range for that raise level (e.g. QQ-TT behind a KK+/AKs 5-bet chart) so a
    // slightly wider real range does not turn KK into a fold
    const fb = fallbackLikelihood(lastAct, p.key);
    for (let i = 0; i < N; i++) w[i] = Math.max(w[i], RANGE_FLOOR * fb[i]);
  }
  const pct = mass(w) / 1326;
  return { w, pct, desc: `${desc} range (~${pctStr(pct)})` };
}

function describeAct(a, p) {
  if (a.type === 'call') return a.raiseNo === 0 ? `${p.pos} limping` : `${p.pos} calling`;
  if (a.allIn) return `${p.pos} all-in`;
  return `${p.pos} ${a.raiseNo === 1 ? 'raising' : `${a.raiseNo + 1}-bet`}`;
}

// An all-in is read as the strategy's jam set when jams make up at least JAM_SHARE of its raising mass. Below that
// the model rarely (or never) jams here, so the read fades in, continuously as the share drops, the range of a
// player who does jam: first in at <= JAM_READ_FIRST_IN_BB that is the jam/fold solution for the seat and depth
// (the PF regime's strategy, so the read is continuous across the 12bb boundary too), otherwise the raising range.
// (A hard switch at the threshold made the read jump from 14% to 46% between a 14bb and a 15bb SB jam.)
const JAM_SHARE = 0.25;
const JAM_READ_FIRST_IN_BB = 25;

function actionLikelihood(a, sp, st) {
  if (a.type === 'call') return Float64Array.from(st.call);
  const raiseM = mass(st.raise);
  const allM = mass(st.allin);
  let lik;
  if (a.allIn) {
    const share = raiseM + allM > 0 ? allM / (raiseM + allM) : 0;
    if (allM > 0 && share >= JAM_SHARE) lik = Float64Array.from(st.allin);
    else {
      const t = clamp(1 - share / JAM_SHARE, 0, 1);
      const firstInJam = sp.kind === 'RFI' && sp.effStackBB <= JAM_READ_FIRST_IN_BB;
      const alt = firstInJam ? firstIn(sp).jam : null;
      // lik = P(jam set) + t * P(not in it) * P(a jammer jams this class); with alt = raise: allin + t * raise
      lik = Float64Array.from(st.allin, (x, i) => clamp(x + t * (alt ? (1 - x) * alt[i] : st.raise[i]), 0, 1));
    }
  } else lik = raiseM >= 0.25 * (raiseM + allM) && raiseM > 0 ? Float64Array.from(st.raise) : vadd(st.raise, st.allin);
  if (!a.allIn && mass(lik) > 0) {
    const ratio = a.toBB / standardSize(sp, st);
    if (ratio >= 1.5) lik = C.scaleRange(lik, 0.8, { score: EQUITY_SCORE });
    else if (ratio <= 0.85) lik = C.scaleRange(lik, 1.1);
  }
  return lik;
}

/**
 * The range an equilibrium opponent credits an all-in from the actor of `spot` with (class weights, 169): the
 * strategy's own jam set where jams are a real part of its raising (>= JAM_SHARE), otherwise faded towards the jam
 * set of the spot's jam-or-fold equilibrium at any depth (first in: the jam/fold solution for the seat and stacks;
 * facing raises: the spot's jam game), times the actor's range from its earlier actions. The coach prices an
 * all-in the strategy never makes against replies to this read. The bots keep their own read (actionLikelihood),
 * which beyond JAM_READ_FIRST_IN_BB takes a deep jam as the raising range, so that wide jammers stay readable.
 * Heads-up at 100bb this is 10% of hands where the opening range is 82% (and the opener's jam was priced at +21bb
 * with kings, the big blind calling 36%).
 */
export function jamRead(spot, opts = {}) {
  const st = preflopStrategy(spot, opts);
  const raiseM = mass(st.raise);
  const allM = mass(st.allin);
  const share = raiseM + allM > 0 ? allM / (raiseM + allM) : 0;
  let lik;
  if (allM > 0 && share >= JAM_SHARE) lik = Float64Array.from(st.allin);
  else {
    const t = clamp(1 - share / JAM_SHARE, 0, 1);
    const alt = spot.kind === 'RFI' ? firstIn(spot).jam : solveSpotJam(spot, opts, 0).jam;
    lik = Float64Array.from(st.allin, (x, i) => clamp(x + t * (1 - x) * alt[i], 0, 1));
  }
  if (spot.heroActs && spot.heroActs.length) {
    const prior = seatRange(spot, spot.seat, opts).w;
    for (let i = 0; i < N; i++) lik[i] *= prior[i];
  }
  return lik;
}

function fallbackLikelihood(a, key, st) {
  if (a.type === 'call') {
    if (a.raiseNo === 0) return Float64Array.from(DEFAULT_LIMP);
    // a call of a raise: a flat range, roughly the top 25% minus the top 3% (raised instead)
    return C.vsub(topByEquity(a.raiseNo === 1 ? 0.25 : 0.1), topByEquity(0.03));
  }
  const k = Math.min(a.raiseNo, 4);
  const p = a.allIn ? FALLBACK_JAM[k] : FALLBACK_RAISE[k];
  return topByEquity(p);
}

function statScale(lik, a, key, stats, nDealt = 6) {
  const P = (name) => statPrior(name, nDealt);
  let factor = 1;
  if (a.type === 'call') {
    if (a.raiseNo === 0 && stats.limp) {
      const target = clamp(posterior(stats.limp, P('limp')), 0.02, 0.9) * 1326;
      factor = target / Math.max(mass(lik), 1);
    } else if (stats.vpip && stats.pfr) {
      // flats: the player's VPIP - PFR gap over the baseline's gap at this table size (6-max 0.05, heads-up 0.25)
      const gap = Math.max(0.01, posterior(stats.vpip, P('vpip')) - posterior(stats.pfr, P('pfr')));
      factor = gap / Math.max(0.02, P('vpip')[0] - P('pfr')[0]);
    }
  } else if (a.raiseNo === 1 && stats.rfi) {
    const prior = LATE.has(key) ? P('rfiLP') : P('rfiEP');
    factor = posterior(stats.rfi, prior) / prior[0];
  } else if (a.raiseNo === 2 && stats.threeBet) factor = posterior(stats.threeBet, P('threeBet')) / P('threeBet')[0];
  else if (a.raiseNo >= 3 && stats.fourBet) factor = posterior(stats.fourBet, P('fourBet')) / P('fourBet')[0];
  factor = clamp(factor, 0.3, 4);
  if (Math.abs(factor - 1) < 0.02 || mass(lik) <= 0) return lik;
  return C.scaleRange(lik, factor, { cap: 1 });
}

// combo index (a < b) -> class index, for 1326-combo ranges from the range model
const COMBO_CLASS = (() => {
  const out = new Int16Array(1326);
  let k = 0;
  for (let a = 0; a < 52; a++) for (let b = a + 1; b < 52; b++) out[k++] = CLASS_INDEX[handClass(a, b)];
  return out;
})();

/** 1326-combo weights (range model), 169 weights or {label: w} -> class weights (0..1). */
export function toClassWeights(r) {
  if (!r) return C.ones();
  if (r.length === 1326) {
    const sum = new Float64Array(N);
    for (let k = 0; k < 1326; k++) sum[COMBO_CLASS[k]] += Math.max(0, Number(r[k]) || 0);
    let mx = 0;
    for (let i = 0; i < N; i++) mx = Math.max(mx, sum[i] / CLASS_COMBOS[i]);
    return Float64Array.from(sum, (v, i) => (mx > 0 ? v / CLASS_COMBOS[i] / mx : 0));
  }
  return C.fromObject(r);
}

// =====================================================================================
// The mix for a view
// =====================================================================================

/**
 * Preflop action mix for the player to act.
 * @param {object} view Game.viewFor(seat)
 * @param {object} [opts] { stats?: seat => tracker.tendencies(seat), ranges?: {seat: weights},
 *   detail?: 'fast'|'full' ('full' also computes pushFold.flipStackBB, may cost up to ~150 ms
 *   the first time per depth) }
 * @returns {{ actions, spot, source, chart, reasons, pushFold?, cls, freqs }}
 */
export function preflopMix(view, opts = {}) {
  let spot = null;
  try {
    spot = preflopSpot(view);
    // opts.jamFoldBB: a push/fold drill, where jam-or-fold is the game up to that depth (its own cache entries)
    if (spot && opts.jamFoldBB > 0) {
      spot.jamFoldBB = opts.jamFoldBB;
      if (spot.sig) spot.sig += `|jf${opts.jamFoldBB}`;
    }
    const strat = preflopStrategy(spot, opts);
    const cls = handClass(view.hole[0], view.hole[1]);
    const i = CLASS_INDEX[cls];
    const freqs = { fold: strat.fold[i], call: strat.call[i], raise: strat.raise[i], allin: strat.allin[i] };
    const actions = buildActions(freqs, strat, view, spot);
    const chart = { name: strat.chart.name, range: strat.chart.range || rangeObject(strat), actions: actionGrid(strat) };
    const out = { actions, spot, source: strat.source, chart, reasons: explain(strat, spot, i, cls, freqs), cls, freqs, regime: strat.regime };
    const pf = pushFoldInfo(strat, spot, i, opts);
    if (pf) out.pushFold = pf;
    attachEV(out.actions, strat, i, view);
    return out;
  } catch (err) {
    return fallbackMix(view, spot, err);
  }
}

function actionGrid(s) {
  const out = {};
  for (let i = 0; i < N; i++) out[ALL_CLASSES[i]] = { fold: s.fold[i], call: s.call[i], raise: s.raise[i], allin: s.allin[i] };
  return out;
}

const MIN_FREQ = 0.005;

/** Snap a raise-to amount: whole chips, within [minRaiseTo, maxRaiseTo], all-in at >= 85% of max. */
function snapRaise(toChips, L, bb) {
  const max = L.maxRaiseTo;
  let to = Math.round(toChips);
  if (to < L.minRaiseTo) to = Math.ceil(L.minRaiseTo - 1e-9); // fractional chips (odd antes) round up
  if (to >= 0.85 * max || to >= max) return { type: 'allin', to: max, sizeLabel: 'all-in' };
  return { type: 'raise', to, sizeLabel: `${fmt(Math.round((to / bb) * 100) / 100)}bb` };
}

function buildActions(freqs, strat, view, spot) {
  const L = view.legal || { toCall: 0, canCheck: true, canRaise: false };
  const bb = view.bigBlind || 1;
  const canCheck = L.canCheck ?? !(L.toCall > 0);
  const passive = canCheck ? { type: 'check' } : { type: 'call', amount: L.callAmount ?? L.toCall };
  const out = [];
  const add = (a, f) => {
    if (!(f > 1e-9)) return;
    const same = out.find((x) => x.type === a.type && x.to === a.to);
    if (same) same.freq += f;
    else out.push({ ...a, freq: f });
  };
  add(canCheck ? { type: 'check' } : { type: 'fold' }, freqs.fold);
  add(passive, freqs.call);
  if (freqs.raise > 0) {
    if (!L.canRaise) add(passive, freqs.raise);
    else {
      const r = snapRaise(strat.sizing.raiseToBB * bb, L, bb);
      if (r.type === 'raise' && strat.sizing.multiple) r.sizeLabel += ` (${fmt(Math.round(strat.sizing.multiple * 10) / 10)}x)`;
      add(r, freqs.raise);
    }
  }
  if (freqs.allin > 0) {
    if (!L.canRaise) add(passive, freqs.allin);
    else add({ type: 'allin', to: L.maxRaiseTo, sizeLabel: 'all-in' }, freqs.allin);
  }
  // drop sub-0.5% noise (logistic edges) unless that leaves nothing
  const kept = out.filter((a) => a.freq >= MIN_FREQ);
  const list = kept.length ? kept : out.length ? [out.reduce((a, b) => (b.freq > a.freq ? b : a))] : [{ ...(canCheck ? { type: 'check' } : { type: 'fold' }), freq: 1 }];
  const tot = list.reduce((a, x) => a + x.freq, 0);
  for (const a of list) a.freq /= tot;
  return list;
}

/** Attach evBB to actions where an exact or model EV is cheap (jam/fold and all-in calls). */
function attachEV(actions, strat, i, view) {
  const j = strat.notes.jam;
  const vj = strat.notes.vsJam;
  for (const a of actions) {
    if (a.type === 'fold') a.evBB = 0;
    if (j && j.ev && !j.calling && a.type === 'allin') a.evBB = round3(j.ev[i]);
    if (vj && vj.ev && (a.type === 'call' || (a.type === 'allin' && vj.committed))) a.evBB = round3(vj.ev[i]);
    if (Number.isFinite(a.evBB)) a.ev = round3(a.evBB * (view.bigBlind || 1));
  }
}
const round3 = (x) => Math.round(x * 1000) / 1000;

/**
 * Jam/fold numbers for the coach: { stackBB, jamPct, handMarginBB, flipStackBB, source, kind }.
 * kind 'jam': jamPct = the hero's jam range share, handMarginBB = EV(jam) - EV(fold);
 * kind 'call': jamPct = the jammer's estimated range share, handMarginBB = EV(call) - EV(fold);
 * kind 'commit': jam-or-fold after a big raise, margin = EV(jam) - EV(fold) if called.
 * flipStackBB (first-in spots, opts.detail === 'full' only): largest stack at which the hand
 * still jams (see flipStack).
 */
function pushFoldInfo(strat, spot, i, opts) {
  const j = strat.notes.jam;
  if (!j) return null;
  const margin = j.ev && Number.isFinite(j.ev[i]) ? round3(j.ev[i]) : null;
  const kind = j.calling ? 'call' : j.committed ? 'commit' : 'jam';
  const out = { stackBB: round3(spot.effStackBB), jamPct: round3(j.pct), handMarginBB: margin, flipStackBB: null, source: j.source, kind };
  if (opts.detail === 'full' && j.firstIn && margin != null) out.flipStackBB = flipStack(spot, i, margin > 0);
  return out;
}

/**
 * Largest stack (bb, 0.5bb grid, 1-25bb) at which class i still jams first in from this seat:
 * the "decision flips above X bb" number of the coach. Deterministic bisection with at most
 * FLIP_SOLVES quick first-in solves (1e-3 stopping rule, ~10-25 ms each, cached per 0.5bb),
 * assuming the decision is monotone in the stack (Nash 'gap' hands such as 63s are not, and
 * near-indifferent hands may land 0.5-1bb off).
 * Returns null when the hand jams at every depth up to 25bb or folds even at 1bb.
 */
const FLIP_SOLVES = 6;
function flipStack(spot, i, jamsNow) {
  const E = Math.max(1, Math.round((spot.heroTotalBB + spot.anteBB) * 2) / 2);
  const decide = (S) => firstIn(spot, S, true).jamEV[i] > 0;
  let lo = jamsNow ? E : 1; // decide(lo) = jam
  let hi = jamsNow ? 25 : E; // decide(hi) = fold
  if (lo >= hi) return null;
  if (jamsNow && decide(hi)) return null;
  if (!jamsNow && !decide(lo)) return null;
  for (let k = 1; k < FLIP_SOLVES && hi - lo > 0.5; k++) {
    const mid = Math.round(((lo + hi) / 2) * 2) / 2;
    if (mid <= lo || mid >= hi) break;
    if (decide(mid)) lo = mid;
    else hi = mid;
  }
  return Math.max(1, lo - spot.anteBB);
}

function fallbackMix(view, spot, err) {
  const L = (view && view.legal) || {};
  const canCheck = L.canCheck ?? !(L.toCall > 0);
  return {
    actions: [{ type: canCheck ? 'check' : 'fold', freq: 1 }],
    spot: spot || { kind: 'other', label: 'preflop', street: 'preflop' },
    source: 'HEURISTIC',
    chart: null,
    reasons: [{ kind: 'math', text: `Preflop advice unavailable (${err && err.message}); defaulting to ${canCheck ? 'check' : 'fold'}.` }],
  };
}

// ------------------------------------------------------------------ reasons

function explain(strat, spot, i, cls, freqs) {
  const reasons = [];
  const n = strat.notes;
  const E = fmt(Math.round(spot.effStackBB * 10) / 10);
  const verbs = { fold: 'fold', call: spot.toCallBB > 0 ? 'call' : 'check', raise: 'raise', allin: 'go all-in' };
  const doWhat = mixText(freqs, verbs);
  const size = strat.sizing && strat.sizing.raiseToBB > 0 ? `${fmt(Math.round(strat.sizing.raiseToBB * 100) / 100)}bb` : '';
  const kind = n.chart && n.chart.kind;
  if (kind === 'rfi') {
    let where;
    if (freqs.raise >= 0.99) where = `${cls} is in the opening range: raise to ${size}`;
    else if (freqs.raise > 0.01) where = `${cls} is a mixed hand: raise ${pctStr(freqs.raise)} of the time`;
    else if (freqs.allin > 0.01) where = `${cls} is outside the ${size} opening range but inside the first-in jam range: jam`;
    else where = `${cls} is outside the range: fold`;
    reasons.push({ kind: 'chart', text: `${spot.position} opens ${pctStr(n.chart.pct)} at ${E}bb effective; ${where}.` });
    if (n.chart.anteWidened) reasons.push({ kind: 'math', text: `Antes put ${fmt(Math.round(spot.anteTotalBB * 100) / 100)}bb of dead money in the pot, so the range is wider than the no-ante chart.` });
  } else if (kind === 'vsOpen' || kind === 'squeeze') {
    const what = kind === 'squeeze' ? 'squeeze' : '3-bet';
    let where;
    if (freqs.raise > 0.01) where = `${cls} is a ${n.chart.valueVec[i] ? 'value' : 'bluff'} ${what}${freqs.raise < 0.99 ? ` (${pctStr(freqs.raise)} of the time; otherwise ${freqs.call > 0.01 ? 'call' : 'fold'})` : ` to ${size}`}`;
    else if (freqs.call > 0.01) where = `${cls} is in the calling range${freqs.call < 0.99 ? ` (${pctStr(freqs.call)})` : ''}`;
    else if (freqs.allin > 0.01) where = `${cls}: go all-in`;
    else where = `${cls} is outside the defending range: fold`;
    reasons.push({ kind: 'chart', text: `${strat.chart.name}. ${where}.` });
    if (Math.abs(n.chart.m - 1) > 0.02) reasons.push({ kind: 'math', text: `The ${fmt(spot.openSizeBB)}bb open changes the price, so the continuing range is x${fmt(Math.round(n.chart.m * 100) / 100)} of the ${spot.openerKey === 'SB' ? 3 : 2.5}bb chart.` });
  } else if (strat.source === 'CHART') {
    reasons.push({ kind: 'chart', text: `${strat.chart.name}. ${cls}: ${doWhat}.` });
  }
  const j = n.jam;
  if (j && !j.calling && !j.committed && j.ev && (!j.extraPct || freqs.allin > 0.01)) {
    const ev = j.ev[i];
    const src = j.source === 'NASH_HU' ? 'heads-up Nash' : 'jam/fold model';
    const verdict = ev > 0 ? `jamming gains ${fmt(Math.round(ev * 100) / 100)}bb over folding` : `jamming loses ${fmt(Math.round(-ev * 100) / 100)}bb compared with folding`;
    reasons.push({ kind: 'chart', text: `At ${E}bb the ${spot.position} ${j.label || 'jam'} range is ${pctStr(j.pct)} (${src}); with ${cls} ${verdict}.` });
  }
  if (n.vsJam) {
    const v = n.vsJam;
    const eq = v.equity[i];
    const R = v.realization ? Math.round(v.realization * (v.realize ? v.realize[i] : 1) * 100) / 100 : 0;
    reasons.push({
      kind: 'math',
      text: `${v.committed ? 'Going all-in' : 'Calling'} needs ${pctStr(v.required)} equity; ${cls} has ${pctStr(eq)}${R ? ` (x${R} for position and playability = ${pctStr(eq * R)})` : ''} vs the ${v.villainDesc}: ${doWhat}.`,
    });
    if (v.behind) reasons.push({ kind: 'range', text: `${v.behind} player${v.behind > 1 ? 's' : ''} still to act behind: +${3 * v.behind}% required equity.` });
    if (v.multiway) reasons.push({ kind: 'range', text: 'Several players are all-in: equity approximated by multiplying the heads-up equities (conservative).' });
  } else if (spot.raises > 0 && spot.toCallBB > 0) {
    const price = spot.toCallBB / (spot.potBB + spot.toCallBB);
    reasons.push({ kind: 'math', text: `Calling ${fmt(Math.round(spot.toCallBB * 100) / 100)}bb into ${fmt(Math.round(spot.potBB * 100) / 100)}bb needs ${pctStr(price)} equity before position and realization.` });
  }
  if (strat.regime && strat.regime !== 'BASE') reasons.push({ kind: 'range', text: `${E}bb effective: ${REGIME_TEXT[strat.regime]}.` });
  if (n.stackOff) reasons.push({ kind: 'math', text: 'A normal raise would commit 40% or more of the stack, so the raise becomes an all-in.' });
  if (strat.source === 'HEURISTIC') reasons.push({ kind: 'range', text: `Off-chart line (${spot.line || spot.kind}): heuristic estimate, lower confidence.` });
  if (n.fallback) reasons.push({ kind: 'range', text: `Fallback: ${n.fallback}.` });
  if (!reasons.length) reasons.push({ kind: 'chart', text: `${spot.label}: ${doWhat}.` });
  return reasons.slice(0, 6);
}

/** 'raise' or 'raise 70%, call 30%' (actions of at least 1%, most frequent first). */
function mixText(f, verbs) {
  const parts = Object.keys(verbs)
    .filter((k) => f[k] >= 0.01)
    .sort((a, b) => f[b] - f[a]);
  if (!parts.length) return verbs.fold;
  if (f[parts[0]] >= 0.99) return verbs[parts[0]];
  return parts.map((k) => `${verbs[k]} ${pctStr(f[k])}`).join(', ');
}

