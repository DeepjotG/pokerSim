// The coach / advisor: one entry point that turns a Game.viewFor(seat) view into advice for the player to act.
// The coach overlay calls it with detail 'full'; the near-optimal and exploitative bots call it with detail 'fast'.
//
// It wires the near-GTO (approx.) engine together and explains it:
//   preflop   preflop.js: charts (CHART), jam/fold (heads-up jam-or-fold is exact Nash: NASH_HU; multiway
//             jam/fold is an approximation: JAMFOLD_APPROX), off-chart lines by matrix EV (HEURISTIC)
//   postflop  rangemodel.js (every player's range from the public actions), streettable.js (range-vs-range
//             equities with exact card removal) and postflop.js (the heuristic range policy: HEURISTIC); heads-up
//             rivers may be solved on an abstracted tree by riversolver.js (RIVER_SOLVER)
//   exploit   exploit.js: bounded deviations from observed opponent stats (source EXPLOIT when they move the mix)
// On top it adds what the coach shows: per-action EV estimates with uncertainty bands, equity vs ranges and vs
// random hands, outs, 13x13 range grids, key numbers, 3-7 plain-language reasons computed from the numbers,
// confidence, warnings, and the grading of the user's action (gradeDecision).
//
// HONESTY. Only heads-up jam-or-fold is solved exactly. Everything else is an approximation, and EVs are one-step
// model estimates (equity x realization x pot, plus fold equity for bets), never solver values.
//
// EV MODEL. All EVs are in chips, relative to folding now (chips already in the pot
// are sunk):
//   EV(fold) = 0;  EV(check) = e R P;  EV(call) = e R (P + C) - C;
//   EV(bet/raise adding A) = f P + (1 - f)(e_called R (P + A + C_v) - A), f = fold probability (multiway: product).
//   Postflop: postflop.js computes these from the street table (equity vs the defending range, realization R(e)).
//   Preflop (detail 'full' only):
//   - Equities are matrix equities (jamfold.js) against the opponents' ranges (preflop.js seatRange).
//   - R = 0.9 in position or 0.75 out of position, times a playability factor (0.8 for 72o up to 1.1 for AA).
//     This is the same as preflop.js's off-chart heuristic.
//   - Calling with players still to act costs 3% of the final pot per player (preflop.js's rule).
//   - For a raise, every live opponent answers with its own baseline strategy in the hypothetical spot after the
//     raise (spotFromHistory + preflopStrategy, card removal by the hero's cards at class level). The hand is won
//     when all fold. Otherwise each continuer either calls (the pot is realized as above) or re-raises, and then we
//     fold unless calling the re-raise is better.
//   - Anchor: in an equilibrium no deviation profits, so raising the worst hand in the deck (32o) must not profit.
//     The charts' simplified continue sets can fold more often than the break-even point allows (the first draft's
//     original reply to a 4-bet, 'jam QQ+/AK, fold the rest', kept about 19% of a big-blind 3-bet range where 39%
//     is needed, and priced a 4-bet with any two cards at +7bb; charts.js VS_4BET is wider now). When 32o would
//     profit, the replies' folds are scaled down until it no longer does, and the best folded hands call instead.
//     parts.foldEquityCharts keeps the unanchored value.
//   - Jam/fold spots use preflop.js's solver EVs (unrounded), which are exact in NASH_HU (pushfold.js pushGain/callGain).
//     Actions outside the jam/fold game that the solution does not play (a limp, a small raise) get ev = null and
//     only a rough one-step estimate in evApprox, so that ev, bestEV and the grading stay on the solver's scale.
//   Uncertainty bands are +-1 sigma, with sigma_e = 0.03-0.07 equity (range model plus flop sampling) and sigma_f =
//   0.08 fold probability, propagated through the formulas. NASH_HU is exact. Detail 'fast' (bots) skips the
//   preflop EV model, so those actions have ev = null.
//   When the mix and the one-step EV estimate disagree beyond the estimate's own uncertainty (the EV bands of the
//   recommended and the best-EV action do not overlap: a chart fold that the estimate likes, a balancing bluff), a
//   warning says which to trust and why, and the confidence is 'low'.
//
// EXPLOIT LENS (mode 'exploit', lambda > 0, a tracker): read ranges + postflop.js tweaks + response model from
// exploit.js, then a hand-level best-response blend over the policy's own candidates (its sizes plus
// check/call/fold), so the exploit bot ('fast') and the coach ('full', which prices extra sizes) start from the same
// mix. The coach then drops bets it prices as clear losers (trimLosingAggression), and on a heads-up river it reads
// the solver's mix where the bot reads the heuristic's, so the two can differ there; the coach says when it trimmed.
//
// DETERMINISM. advise() is a pure function of (view, tracker stats, public history, options).
// - It never calls Math.random and makes no wall-clock decisions.
// - ctx.rng is accepted but never consumed: a bot's RNG stream advances only when the bot samples.
// - Internal sampling (equity vs random hands, flop runouts) uses private RNGs seeded from the hand NUMBER, board,
//   street, action count and seat - never from view.handId, which embeds a process-wide game counter - so the same
//   seeded session replays identically however many games ran before it in the process.
// - 'fast' turns the river solver off. 'full' runs it with a fixed iteration cap and no time box
//   (postflop.js ctx.solverIterations).
// - A HandContext per handId (the most recent hands only) shares the range tracking between every seat and every
//   call of a hand. A rewind or rewritten history (session undo, a retry with a reshuffled board) is detected from
//   the event signatures and rebuilt.
// - The coach ('full') has its own range tracker and private street tables, so turning the coach on never changes
//   what the bots compute. The bots' tracker uses private tables too, so other games in the same process cannot
//   evict them.
// - Showdown learning (shown river bets classified as bluff or value, for the exploit layer) is a pure function of
//   the public hand records in ctx.history. It is computed per record and cached, so an undo that removes hands
//   also removes what was learned from them.
//
// INTERFACE
//   advise(view, ctx = {}) -> Advice. It never throws. On a view where it is not view.seat's turn, the mix is empty.
//     ctx = { tracker?: Tracker (tendencies(seat)), history?: public hand records, mode: 'balanced'|'exploit',
//             lambda: exploit strength 0..1 (default 0.7), detail: 'fast'|'full' (default 'fast'),
//             icm?: { payouts }, jamFoldBB? (push/fold drill depth), rng? (ignored), timeBudgetMs?, level?, seat? }
//   Advice fields:
//     source ('NASH_HU'|'JAMFOLD_APPROX'|'CHART'|'HEURISTIC'|'RIVER_SOLVER'|'EXPLOIT'), baseSource
//     spot { street, kind, role?, line?, label, heroPos, villains [{seat, pos, name}], potType, playersInHand, ip,
//       initiative, effStackBB, potBB, toCallBB, spr, board (texture) }
//     hand { cards, handClass, made, tier, draws, outs {count, next, byRiver, cards} | null,
//       equity {vsRange, se, vsRandom}, equityVs (text), percentileInRange, blockers [text] }
//     ranges { hero {pct, combos, grid169}, villains [{seat, name, pct, combos, grid169, model, hands, summary}],
//       rangeAdvantage, nutAdvantage } ('full' only, otherwise null)
//     actions [{ type, to?, sizeLabel?, sizeFrac?, freq, ev, evBB, evLow, evHigh, evApprox?, parts? }]: the mix of
//       the requested mode (freqs sum to 1), followed by zero-frequency alternatives that carry EVs
//     recommended (highest frequency), bestEV (highest EV among the played actions: the grading yardstick), confidence ('high'|'medium'|'low')
//     exploit? { actions, baselineActions, lambda, strength, notes [{seat, stat, value (raw), posterior, ci, n,
//       baseline, effect, text}] }. Postflop in 'fast' exploit mode the baseline mix is computed only when the
//       blend needs it (weak hands), so baselineActions may be null there and source is then 'EXPLOIT' whenever
//       the read was applied; 'full' always compares both mixes.
//     keyNumbers { potOdds, requiredEquity, mdf, defenders, betFaced {by, add, potBefore}, unopened, bluffBreakEven, equilibriumBluffShare,
//       valueToBluff, spr, effStackBB, equity, realizedEquity, impliedOddsNeeded, pushFold?, icm? }: MDF and alpha
//       come from the last bet or raise faced (chips added vs the pot before it); preflop with only blinds and limps
//       in (`unopened`) there are no pot odds, required equity or MDF.
//     reasons [{kind, text}] (3-7), warnings [text], chart? (preflop: {name, range, action, heroClass, actions})
//     bigBlind, heroSeat, street, legal, mode, lambda, detail, gradeInfo
//   gradeDecision(advice, chosen {type, amount?}) -> { chosen, freqInMix, evLoss, evLossBB, grade, text, matched }
//   warmUp() decodes the equity matrix and JIT-warms the hot loops.
//   clearAdvisorCache() forgets the per-hand contexts and the showdown learning (tests).

import { RNG } from '../core/rng.js';
import { handClass, cardToString } from '../core/cards.js';
import { findOuts, hitProbability, impliedOddsNeeded } from '../core/odds.js';
import { quickEquity } from '../core/equity.js';
import { classifyHand, boardTexture } from './handinfo.js';
import { bubbleFactor } from './icm.js';
import * as C from './charts.js';
import { preflopMix, preflopStrategy, spotFromHistory, seatRange, jamRead } from './preflop.js';
import { equityMatrix, equityVsRange, equitiesVsRange } from './jamfold.js';
import { N_COMBOS, COMBO_A, COMBO_B, CLASS_OF, CLASS_COMBOS, comboIndex, grid169, deadMask, ess } from './combos.js';
import { buildStreetTable, ensureCombos, liveCombos, sweep, sweepMulti, hashString, boardKey, stableHandKey } from './streettable.js';
import { RangeTracker } from './rangemodel.js';
import { postflopMix, streetContext, postflopOrder } from './postflop.js';
import { profileSeat, postflopExploit, preflopExploit, blendRanges, bestResponseBlend, lossCutShare, credibility, EXPLOIT } from './exploit.js';
import { dealtCount } from './baselines.js';

// ------------------------------------------------------------------------------------------------ constants

/** Coach constants (exported for tests and the UI). */
export const COACH = {
  lambda: 0.7, // default exploit strength of the coach's exploit lens
  // 'full': deterministic river CFR+ cap. A solve stops below 1% pot exploitability, or early (then the heuristic
  // answers) once the 1/T projection at the cap stays above 1% (riversolver.js abortProjected).
  solverIterations: 100,
  vsRandomIters: 2000, // Monte Carlo iterations for the equity vs random hands ('full')
  handsKept: 3, // HandContexts kept (the current hand and the previous ones)
  historyWindow: 200, // public hand records used for showdown learning
  replaysPerCall: 3, // the coach ('full') replays at most this many new showdown records per call (see showdownCounters)
  replayRunouts: 24, // flop runouts of the replay trackers (only the river classification is used)
  inMix: 0.1, // grading: an action played >= 10% of the time is part of the mix
  ringPct: 0.05, // grading: one 'ring' = the next 5% of hands by playability
  mergeBelow: 0.02, // exploit mixes: entries under 2% are merged into a neighbour
  sigmaF: 0.08, // fold-probability uncertainty (EV bands)
  sigmaE: { preflop: 0.03, flop: 0.07, turn: 0.05, river: 0.03 }, // equity uncertainty: range model (+ flop sampling)
  squeezeCost: 0.03, // preflop call: share of the final pot lost per player still to act (preflop.js's rule)
  shallowBB: 25, // preflop: no EV estimate for non-all-in raises at this effective depth or less (see preflopEVs)
  trimNote: 0.01, // the clear-loser trim is mentioned when it moved at least this much frequency
};

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const fin = (x) => typeof x === 'number' && Number.isFinite(x);
const r2 = (x) => Math.round(x * 100) / 100;
const pct = (x) => `${Math.round(x * 100)}%`;
const pct1 = (x) => `${(Math.round(x * 1000) / 10).toFixed(1)}%`;
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const AGGR = new Set(['bet', 'raise', 'allin']);
const PASSIVE = new Set(['fold', 'check', 'call']);
const family = (t) => (t === 'fold' ? 'fold' : t === 'check' || t === 'call' ? 'passive' : 'aggressive');
const ORDER = { fold: 0, check: 1, call: 1, bet: 2, raise: 2, allin: 3 };
const POT_TYPE_TEXT = { limped: 'limped pot', SRP: 'single-raised pot', '3BP': '3-bet pot', '4BP': '4-bet pot', unopened: 'unopened pot' };
const ROLE_KIND = { aggressor: 'cbet', donk: 'donk', probe: 'probe', checkedTo: 'probe', facingBet: 'facingBet', facingRaise: 'facingRaise' };

/** Chips as big blinds for text ('2.5bb', '12bb'). */
function fmtBB(chips, bb) {
  const v = chips / bb;
  if (Math.abs(v - Math.round(v)) < 1e-9) return `${Math.round(v)}bb`;
  return `${v >= 10 ? v.toFixed(1) : r2(v)}bb`;
}

/** Playability-based realization factor per class (preflop.js's off-chart heuristic): 0.8 (72o) .. 1.1 (AA). */
const REALIZE = (() => {
  let lo = Infinity;
  let hi = -Infinity;
  for (const x of C.PLAYABILITY) {
    lo = Math.min(lo, x);
    hi = Math.max(hi, x);
  }
  return Float64Array.from(C.PLAYABILITY, (x) => 0.8 + (0.3 * (x - lo)) / (hi - lo));
})();

/** Position of every class in playability order (0 = most playable) and the number of combos ranked before it. */
const PLAY = (() => {
  const pos = new Int32Array(169);
  const before = new Float64Array(169);
  let acc = 0;
  C.PLAYABILITY_ORDER.forEach((c, k) => {
    pos[c] = k;
    before[c] = acc;
    acc += C.CLASS_COMBOS[c];
  });
  return { pos, before };
})();

let RANDOM_EQ = null; // class equity vs a random hand (lazy)
const randomEquities = () => (RANDOM_EQ = RANDOM_EQ || equitiesVsRange(null).equity);

// ------------------------------------------------------------------------------------------------ range trackers

/**
 * A RangeTracker whose street tables are private to the instance instead of rangemodel.js's process-wide LRU cache. The
 * tables are built exactly as getStreetTable() builds them (same live-combo rule, same seeded runouts), so the
 * numbers match. The coach therefore never adds combos to, or evicts, the tables the bots use, and the bots'
 * tables cannot be evicted by other games running in the same process.
 */
class IsolatedRangeTracker extends RangeTracker {
  streetTable(board, include = []) {
    const ranges = [];
    for (const s of this.live) {
      ranges.push(this.base[s]);
      if (this.read[s] !== this.base[s]) ranges.push(this.read[s]);
    }
    if (this._tablesFor !== this.handId || !this._tables) {
      this._tables = new Map();
      this._tablesFor = this.handId;
    }
    const key = `${this.handId ?? 'nohand'}|${boardKey(board)}`;
    let table = this._tables.get(key);
    if (!table) {
      // seeded from the hand NUMBER + board (stable across runs of a seeded session), not from the handId
      const seed = hashString(`table:${this.seedKey ?? this.handId ?? 'nohand'}|${boardKey(board)}`);
      table = buildStreetTable(board, ranges, new RNG(seed), { include, runouts: this.runouts, prune: this.prune });
      this._tables.set(key, table);
      return table;
    }
    const need = liveCombos(board, ranges, { prune: this.prune, include });
    const missing = [];
    for (let k = 0; k < N_COMBOS; k++) if (need[k] && !table.live[k]) missing.push(k);
    if (missing.length) ensureCombos(table, missing);
    return table;
  }
}

const NO_TRACKER = { none: true };
const HANDS = new Map(); // handId -> { id, sigs: [event signatures], rts: Map(tracker -> {bot, coach}) }

/** Forget every per-hand context and the showdown learning (tests). */
export function clearAdvisorCache() {
  HANDS.clear();
  RECORD_COUNTERS.clear();
}

/** Compact signature of an engine event (detects rewritten histories). */
function eventSig(e) {
  if (!e) return '';
  return `${e.type}|${e.player ?? ''}|${e.action ?? e.kind ?? ''}|${e.amount ?? ''}|${e.to ?? ''}|${e.street ?? ''}|${e.board ? e.board.join('.') : ''}`;
}

/** The HandContext of view.handId, reset when the view's history no longer matches what was processed. */
function handContext(view) {
  const id = String(view.handId ?? `hand:${view.handNumber ?? 0}`);
  let hc = HANDS.get(id);
  if (hc) {
    HANDS.delete(id); // most recently used last
    HANDS.set(id, hc);
  } else {
    hc = { id, sigs: [], rts: new Map() };
    HANDS.set(id, hc);
    while (HANDS.size > COACH.handsKept) HANDS.delete(HANDS.keys().next().value);
  }
  const ev = view.events || [];
  const n = Math.min(hc.sigs.length, ev.length);
  for (let i = 0; i < n; i++) {
    if (hc.sigs[i] !== eventSig(ev[i])) {
      hc.rts.clear(); // an undo followed by a different action, or a reshuffled board: start over
      hc.sigs = [];
      break;
    }
  }
  if (ev.length < hc.sigs.length) {
    // an earlier point of the hand (an undo, a retried decision): rebuild from scratch rather than rewind, so that
    // nothing learned on the abandoned line survives (RULES-4: a rewind left 1 replay in ~60 hands diverging)
    hc.rts.clear();
    hc.sigs = [];
  }
  for (let i = hc.sigs.length; i < ev.length; i++) hc.sigs.push(eventSig(ev[i]));
  return hc;
}

function statsFn(tracker) {
  if (!tracker || typeof tracker.tendencies !== 'function') return null;
  return (seat) => {
    try {
      return tracker.tendencies(seat);
    } catch {
      return null;
    }
  };
}

/** The hand's range tracker for this stats source and role ('bot' for detail 'fast', 'coach' for 'full'). */
function rangeTrackerFor(hc, view, tracker, role) {
  const key = tracker || NO_TRACKER;
  let pair = hc.rts.get(key);
  if (!pair) {
    pair = {};
    hc.rts.set(key, pair);
  }
  if (!pair[role]) {
    pair[role] = new IsolatedRangeTracker({
      preflopStrategy: (spot) => preflopStrategy(spot), // preflop.js's vector form (no per-call allocation)
      spotFromHistory,
      stats: statsFn(tracker),
    });
  }
  pair[role].update(view);
  return pair[role];
}

// ------------------------------------------------------------------------------------------------ showdown learning

const RECORD_COUNTERS = new Map(); // record key -> { seat: counters } (bounded)
const RECORD_KEYS = new WeakMap(); // record object -> key

/** Content key of a public hand record (number, events, board and the shown cards). */
function recordKey(rec) {
  let k = RECORD_KEYS.get(rec);
  if (!k) {
    const shown = rec.holes.map((h) => (Array.isArray(h) && h.length === 2 ? h.join('.') : '')).join(',');
    k = `${rec.number}|${hashString(rec.events.map(eventSig).join(';'))}|${(rec.board || []).join('.')}|${shown}`;
    RECORD_KEYS.set(rec, k);
  }
  return k;
}

/**
 * Replay one finished public hand through a fresh range tracker and classify the shown hands' bets and calls (bluff
 * or value, light call) with rangemodel.js's observeShowdown. Returns { seat: counters } (empty when nothing was shown).
 */
function replayRecord(rec) {
  const holes = {};
  rec.holes.forEach((h, s) => {
    if (Array.isArray(h) && h.length === 2) holes[s] = h;
  });
  if (!Object.keys(holes).length || !rec.events.some((e) => e.type === 'street')) return {};
  const positions = rec.positions || {};
  const dealt = Object.keys(positions).length || (rec.startStacks || []).length || 1;
  const anteSum = rec.events.filter((e) => e.type === 'post' && e.kind === 'ante').reduce((s, e) => s + (e.amount || 0), 0);
  const players = (rec.startStacks || []).map((st, id) => ({ id, stack: st, bet: 0, contributed: 0, inHand: positions[id] != null, folded: false, allIn: false }));
  const handId = `replay:${recordKey(rec)}`;
  const view = { handId, handNumber: rec.number, events: rec.events, positions, players, bigBlind: rec.bigBlind, ante: anteSum / dealt, dealer: rec.dealer, board: rec.board || [] };
  const store = {};
  const rt = new IsolatedRangeTracker({ preflopStrategy: (spot) => preflopStrategy(spot), spotFromHistory, stats: null, showdownStore: store, runouts: COACH.replayRunouts });
  rt.update(view);
  rt.observeShowdown({ handId, holes });
  return store;
}

/**
 * Only shown river bets feed the exploit layer (exploit.js reads riverBets / riverBluffs), so only hands in which a
 * player who showed down bet or raised the river are replayed: typically one hand in ten or fewer, which keeps the
 * catch-up after a long history appears (coach switched on mid-session) to a few calls.
 */
function hasShownRiverBet(rec) {
  return rec.events.some((e) => e && e.type === 'action' && e.street === 'river' && (e.action === 'bet' || e.action === 'raise') && Array.isArray(rec.holes[e.player]) && rec.holes[e.player].length === 2);
}
/**
 * Showdown counters per seat summed over the last COACH.historyWindow public records of ctx.history. Replays are
 * cached by record content in a process-wide cache.
 * - Bots ('fast') replay every new record (no budget): their counters are then a function of the history alone, never
 *   of what the cache already holds (another table, or the coach, may have replayed a record first), so a seeded
 *   session replays identically. In play at most one record per hand is new.
 * - The coach ('full') replays at most COACH.replaysPerCall new records per call, so switching it on after a long
 *   session costs a few calls of catch-up instead of one long stall; its advice may lag for those calls.
 */
function showdownCounters(history, budget = Infinity) {
  const out = new Map();
  if (!Array.isArray(history) || !history.length) return out;
  for (let r = Math.max(0, history.length - COACH.historyWindow); r < history.length; r++) {
    const rec = history[r];
    if (!rec || !Array.isArray(rec.events) || !Array.isArray(rec.holes) || !rec.holes.some((h) => Array.isArray(h) && h.length === 2)) continue;
    if (!hasShownRiverBet(rec)) continue;
    const key = recordKey(rec);
    let counters = RECORD_COUNTERS.get(key);
    if (!counters) {
      if (budget <= 0) continue;
      budget--;
      try {
        counters = replayRecord(rec);
      } catch {
        counters = {};
      }
      RECORD_COUNTERS.set(key, counters);
      while (RECORD_COUNTERS.size > 4 * COACH.historyWindow) RECORD_COUNTERS.delete(RECORD_COUNTERS.keys().next().value);
    }
    for (const [s, c] of Object.entries(counters)) {
      const seat = Number(s);
      const t = out.get(seat) || { bets: 0, bluffs: 0, riverBets: 0, riverBluffs: 0, calls: 0, lightCalls: 0 };
      for (const k of Object.keys(t)) t[k] += c[k] || 0;
      out.set(seat, t);
    }
  }
  return out;
}

/**
 * Exploit profiles (exploit.js profileSeat) of the given seats. The preflop stats are read against the baseline of
 * the table size the view shows (players dealt in; heads-up play is much looser than 6-max).
 */
function profilesFor(o, seats, view) {
  const fn = statsFn(o.tracker);
  const sd = o.history ? showdownCounters(o.history, o.detail === 'full' ? COACH.replaysPerCall : Infinity) : new Map();
  const nPlayers = dealtCount(view) ?? 6;
  const out = new Map();
  for (const s of seats) out.set(s, profileSeat(s, fn ? fn(s) : null, sd.get(s) || null, nPlayers));
  return out;
}

// ------------------------------------------------------------------------------------------------ public API

/** Precompute caches (equity matrix decode, class equities, the street-table hot loops). Optional. */
export function warmUp() {
  try {
    equityMatrix();
    randomEquities();
    const board = [44, 21, 2]; // Kc 7d 2h
    const table = buildStreetTable(board, [new Float32Array(N_COMBOS).fill(1)], new RNG(1), { runouts: 12 });
    sweepMulti(table, [new Float32Array(N_COMBOS).fill(1)], { vol: true });
    return true;
  } catch {
    return false;
  }
}

/** Advice for the player to act in `view` (see the header). Never throws. */
export function advise(view, ctx = {}) {
  const t0 = now();
  const o = options(ctx || {});
  let advice;
  try {
    advice = adviseInner(view, o);
  } catch (err) {
    advice = fallbackAdvice(view, o, err);
  }
  Object.defineProperty(advice, 'ms', { value: now() - t0, enumerable: false }); // diagnostics only, never compared
  return advice;
}

function options(ctx) {
  return {
    mode: ctx.mode === 'exploit' ? 'exploit' : 'balanced',
    lambda: fin(ctx.lambda) ? clamp(ctx.lambda, 0, 1) : COACH.lambda,
    detail: ctx.detail === 'full' ? 'full' : 'fast',
    tracker: ctx.tracker && typeof ctx.tracker === 'object' ? ctx.tracker : null,
    history: Array.isArray(ctx.history) ? ctx.history : null,
    icm: ctx.icm && Array.isArray(ctx.icm.payouts) ? ctx.icm : null,
    // a push/fold drill: jam-or-fold is the game up to this depth (the drill's own Nash verdicts)
    jamFoldBB: fin(ctx.jamFoldBB) && ctx.jamFoldBB > 0 ? Math.min(25, ctx.jamFoldBB) : 0,
    timeBudgetMs: fin(ctx.timeBudgetMs) ? ctx.timeBudgetMs : 25,
  };
}

function adviseInner(view, o) {
  if (!view || typeof view !== 'object') return emptyAdvice(view, o, 'no view');
  const L = view.legal;
  if (!L || (L.player != null && L.player !== view.seat)) return emptyAdvice(view, o, "it is not this seat's turn");
  if (!Array.isArray(view.hole) || view.hole.length !== 2 || view.hole.some((c) => !(c >= 0 && c < 52))) return emptyAdvice(view, o, 'no hole cards');
  const S = situation(view);
  const hc = handContext(view);
  // private RNG from stable public facts (the hand NUMBER, not the process-unique handId): seeded sessions replay
  const rng = new RNG(hashString(`${stableHandKey(view)}|${(view.board || []).join('.')}|${view.street}|${(view.events || []).length}|${view.seat}`));
  const core = view.street === 'preflop' ? preflopCore(view, S, o, hc, rng) : postflopCore(view, S, o, hc, rng);
  return assemble(view, S, o, core);
}

// ------------------------------------------------------------------------------------------------ situation

/** Facts every path needs: chips, prices, effective stack, live opponents. */
function situation(view) {
  const bb = view.bigBlind > 0 ? view.bigBlind : 1;
  const L = view.legal;
  const players = Array.isArray(view.players) ? view.players : [];
  const live = players.filter((p) => p.id !== view.seat && p.inHand !== false && !p.folded);
  const heroTotal = (view.stack || 0) + (view.bet || 0);
  const oppMax = live.reduce((m, p) => Math.max(m, (p.stack || 0) + (p.bet || 0)), 0);
  const eff = live.length ? Math.min(heroTotal, oppMax) : heroTotal;
  const toCall = L.toCall || 0;
  const callAmount = L.callAmount ?? toCall;
  const pot = view.pot || 0;
  // all-in for less: the part of the bet we cannot match goes back to the bettor
  const excess = Math.max(0, toCall - callAmount);
  return {
    bb,
    pot,
    toCall,
    callAmount,
    canCheck: L.canCheck ?? !(toCall > 0),
    heroBet: view.bet || 0,
    currentBet: view.currentBet || 0,
    eff,
    effBB: eff / bb,
    live,
    nOpp: live.length,
    required: toCall > 0 ? callAmount / Math.max(1, pot - excess + callAmount) : 0,
    names: Object.fromEntries(players.map((p) => [p.id, p.name || `Seat ${p.id + 1}`])),
  };
}

// ------------------------------------------------------------------------------------------------ preflop

/** Live combos per class given the dead cards (class-level card removal). */
function liveClassCounts(dead) {
  const m = deadMask(dead);
  const out = new Float64Array(169);
  for (let c = 0; c < 169; c++) {
    let n = 0;
    for (const k of CLASS_COMBOS[c]) if (!m[COMBO_A[k]] && !m[COMBO_B[k]]) n++;
    out[c] = n;
  }
  return out;
}

/** preflop.js's raise snapping: whole chips, at least minRaiseTo, all-in at >= 85% of the maximum. */
function snapPreflopRaise(toChips, L, bb, multiple = null) {
  const max = L.maxRaiseTo;
  let to = Math.round(toChips);
  if (to < L.minRaiseTo) to = Math.ceil(L.minRaiseTo - 1e-9);
  if (to >= 0.85 * max) return { type: 'allin', to: max, sizeLabel: 'all-in' };
  const x = Math.round((to / bb) * 100) / 100;
  return { type: 'raise', to, sizeLabel: `${x}bb${multiple ? ` (${Math.round(multiple * 10) / 10}x)` : ''}` };
}

/** Legal preflop actions for one class's frequencies {fold, call, raise, allin} (the rules of preflop.js's preflopMix). */
function preflopActionsFromFreqs(f, strat, view, sizeAddBB = 0) {
  const L = view.legal;
  const bb = view.bigBlind || 1;
  const canCheck = L.canCheck ?? !(L.toCall > 0);
  const passive = canCheck ? { type: 'check' } : { type: 'call' };
  const allin = L.canRaise ? { type: 'allin', to: L.maxRaiseTo, sizeLabel: 'all-in' } : passive;
  const out = [];
  const add = (a, x) => {
    if (!(x > 1e-9)) return;
    const same = out.find((y) => y.type === a.type && y.to === a.to);
    if (same) same.freq += x;
    else out.push({ ...a, freq: x });
  };
  add(canCheck ? passive : { type: 'fold' }, f.fold); // a free fold is a check
  add(passive, f.call);
  if (f.raise > 0) {
    if (L.canRaise && strat.sizing && strat.sizing.raiseToBB > 0) add(snapPreflopRaise((strat.sizing.raiseToBB + sizeAddBB) * bb, L, bb, strat.sizing.multiple), f.raise);
    else add(allin, f.raise);
  }
  add(allin, f.allin);
  const kept = out.filter((a) => a.freq >= 0.005);
  const list = kept.length ? kept : out.length ? [out.reduce((a, b) => (b.freq > a.freq ? b : a))] : [{ ...passive, freq: 1 }];
  const tot = list.reduce((s, a) => s + a.freq, 0);
  for (const a of list) a.freq /= tot;
  return list;
}

/** Equity of class i against several opponents' class ranges (product of heads-up equities: conservative). */
function multiEquity(i, ranges) {
  let e = 1;
  for (const w of ranges) e *= equityVsRange(i, w);
  return e;
}

/**
 * Preflop EV of one aggressive action (raise or jam to `to`). Every live opponent who can still act answers with its
 * baseline strategy in the hypothetical spot after our raise; the replies are then anchored so that raising any two
 * cards cannot profit (anchorReplies). See the header.
 */
function preflopRaiseEV(view, S, spot, i, to, ropts, rangeOf, cnt) {
  const L = view.legal;
  const heroAllIn = to >= L.maxRaiseTo;
  const g = { P: view.pot, A: to - S.heroBet, to, heroBet: S.heroBet, heroTotal: (view.stack || 0) + S.heroBet, heroAllIn };
  const n = view.players.length;
  const dealer = view.dealer ?? 0;
  const hOrd = postflopOrder(view.seat, dealer, n);
  const synthetic = { type: 'action', street: 'preflop', player: view.seat, toCall: L.toCall, potBefore: g.P, action: 'raise', amount: g.A, to, allIn: heroAllIn };
  const events = (view.events || []).concat([synthetic]);
  // an all-in is answered as a real shove: the opponents credit it with the jam-or-fold equilibrium range of this
  // spot, not the whole raising range (with which a 100bb open-jam got called by 36% of hands heads-up)
  let replyOpts = ropts;
  if (heroAllIn) {
    try {
      replyOpts = { ...ropts, ranges: { ...(ropts.ranges || {}), [view.seat]: jamRead(spot, ropts) } };
    } catch {
      replyOpts = ropts;
    }
  }
  const resp = [];
  for (const p of S.live) {
    if (p.allIn || !(p.stack > 0)) continue;
    const sp = spotFromHistory({ events, positions: view.positions, players: view.players, bigBlind: view.bigBlind, ante: view.ante, seat: p.id, upto: events.length });
    const st = preflopStrategy(sp, replyOpts);
    const w = rangeOf(p.id);
    let m = 0;
    let fM = 0;
    let cM = 0;
    let rM = 0;
    const callW = new Float64Array(169);
    const raiseW = new Float64Array(169);
    const foldW = new Float64Array(169);
    for (let c = 0; c < 169; c++) {
      const x = w[c] * cnt[c];
      if (!(x > 0)) continue;
      // against an all-in, every non-fold is a call
      const rr = heroAllIn ? 0 : st.raise[c] + st.allin[c];
      const cc = heroAllIn ? st.call[c] + st.raise[c] + st.allin[c] : st.call[c];
      m += x;
      fM += x * st.fold[c];
      cM += x * cc;
      rM += x * rr;
      callW[c] = w[c] * cc;
      raiseW[c] = w[c] * rr;
      foldW[c] = w[c] * st.fold[c];
    }
    if (!(m > 0)) continue;
    const total = (p.stack || 0) + (p.bet || 0);
    const raiseTo = st.sizing && st.sizing.raiseToBB > 0 && C.rangeMass(st.raise) >= C.rangeMass(st.allin) ? Math.min(total, st.sizing.raiseToBB * view.bigBlind) : total;
    resp.push({ f: fM / m, c: cM / m, r: rM / m, callW, raiseW, foldW, mass: m, bet: p.bet || 0, total, ip: hOrd > postflopOrder(p.id, dealer, n), raiseTo });
  }
  const replies = anchorReplies(resp, g, cnt);
  const x = raiseEVOf(i, replies, g);
  const out = {
    ev: x.ev,
    foldEquity: x.F,
    equityWhenCalled: x.eCont,
    realization: heroAllIn ? 1 : (spot.ip ? 0.9 : 0.75) * REALIZE[i],
    potIfCalled: g.P + 2 * g.A,
  };
  if (replies !== resp) out.foldEquityCharts = resp.reduce((s, r) => s * r.f, 1);
  return out;
}

/**
 * EV (chips) of raising with class k against the replies `resp` (preflopRaiseEV): the pot when everyone folds;
 * otherwise each continuer either calls (equity e realized at R; all-in pots realize fully) or re-raises, and then we
 * fold unless calling the re-raise is better. Also returns the all-fold probability F and the equity against the
 * hands that continue (callers and re-raisers).
 */
function raiseEVOf(k, resp, g) {
  let F = 1;
  for (const r of resp) F *= r.f;
  const cont = resp.reduce((s, r) => s + (1 - r.f), 0);
  let ev = F * g.P;
  let eCont = 0;
  for (const r of resp) {
    if (!(cont > 0) || !(1 - r.f > 0)) continue;
    const q = ((1 - r.f) / cont) * (1 - F); // probability that this player is the one who continues
    const Cv = Math.max(0, Math.min(g.to, r.total) - r.bet);
    const callerAllIn = Math.min(g.to, r.total) >= r.total;
    const e1 = r.c > 0 ? equityVsRange(k, r.callW) : 0;
    // we are in position when the hero acts after this player postflop (r.ip = the hero's order is later)
    const Rh = (r.ip ? 0.9 : 0.75) * REALIZE[k];
    const R1 = g.heroAllIn || callerAllIn ? 1 : Rh;
    // a caller with fewer chips than our raise returns the excess: we risk only what can be called
    const risk = callerAllIn ? Math.min(g.A, r.total - g.heroBet) : g.A;
    const callEV = e1 * R1 * (g.P + risk + Cv) - risk;
    let rrEV = -g.A;
    let e2 = 0;
    if (r.r > 0) {
      const Y = Math.min(Math.max(r.raiseTo, g.to), g.heroTotal);
      e2 = equityVsRange(k, r.raiseW);
      const R2 = Y >= g.heroTotal || Y >= r.total ? 1 : Rh;
      rrEV = Math.max(-g.A, e2 * R2 * (g.P + g.A + (Y - r.bet) + (Y - g.to)) - (g.A + Y - g.to));
    }
    const norm = Math.max(1e-12, r.c + r.r);
    ev += (q * (r.c * callEV + r.r * rrEV)) / norm;
    eCont += (q * (r.c * e1 + r.r * e2)) / norm;
  }
  return { ev, F, eCont: 1 - F > 1e-12 ? eCont / (1 - F) : null };
}

/** Reply r with a share (1 - t) of its folds turned into calls: the best folded hands by equity call instead. */
function extendCalls(r, t, cnt) {
  if (t >= 1 || !(r.f > 0)) return r;
  const want = r.f * (1 - t) * r.mass;
  let need = want;
  const callW = Float64Array.from(r.callW);
  for (const c of C.EQUITY_ORDER) {
    if (!(need > 1e-12)) break;
    const avail = r.foldW[c] * cnt[c];
    if (!(avail > 0)) continue;
    const take = Math.min(avail, need);
    callW[c] += take / cnt[c];
    need -= take;
  }
  const moved = (want - Math.max(0, need)) / r.mass;
  return { ...r, f: r.f - moved, c: r.c + moved, callW };
}

/**
 * Near-equilibrium anchor for the replies to a preflop raise. The charts' simplified continue sets can fold far more
 * often than any equilibrium allows: a big-blind 3-bettor facing a button 4-bet continues with 'QQ+, AK' only, about
 * 19% of its 3-bet range, while the bluff break-even point asks for 39%. Taken at face value, a 4-bet with any two
 * cards would then show about +7bb. In an equilibrium no deviation profits, so raising the worst hand in the deck
 * (32o) must not profit. When it would, every responder's fold share is scaled down by the same factor (bisection)
 * until it no longer does; the extra defenders are the best hands of each folded part (by equity), and they call.
 * Replies that already deter any two cards, and raises that profit with any two cards even when nobody folds (a
 * tiny raise into a big pot), are left as they are.
 */
function anchorReplies(resp, g, cnt) {
  if (!resp.length) return resp;
  const worst = C.EQUITY_ORDER[C.EQUITY_ORDER.length - 1];
  const at = (t) => resp.map((r) => extendCalls(r, t, cnt));
  if (!(raiseEVOf(worst, resp, g).ev > 0)) return resp;
  if (raiseEVOf(worst, at(0), g).ev > 0) return resp;
  let lo = 0;
  let hi = 1;
  for (let k = 0; k < 24; k++) {
    const mid = (lo + hi) / 2;
    if (raiseEVOf(worst, at(mid), g).ev > 0) hi = mid;
    else lo = mid;
  }
  return at(lo);
}

/** Attach EVs (chips) to preflop candidate actions ('full'). Mutates `cands`; returns the equity facts used. */
function preflopEVs(cands, view, S, spot, i, ropts) {
  const P = view.pot;
  const cnt = liveClassCounts(view.hole);
  const cache = new Map();
  const rangeOf = (seat) => {
    if (!cache.has(seat)) cache.set(seat, seatRange(spot, seat, ropts).w);
    return cache.get(seat);
  };
  // the opponents who put chips in voluntarily: the ranges we play against if the pot goes on
  const inPot = (spot.players || []).filter((p) => p.seat !== view.seat && !p.folded && p.acts && p.acts.length).map((p) => p.seat);
  const vsSeats = inPot.length ? inPot : S.live.map((p) => p.id).slice(0, 1);
  const R = (spot.ip ? 0.9 : 0.75) * REALIZE[i];
  const e = multiEquity(i, vsSeats.map(rangeOf));
  // At 25bb or less, preflop.js answers a non-all-in raise with a re-jam solve per opponent (20-110 ms each when cold), so
  // those raises get no EV estimate (preflop.js prices the jam and the fold itself).
  const heroTotal = (view.stack || 0) + S.heroBet;
  const shallow = S.live.some((p) => !p.allIn && p.stack > 0 && Math.min(heroTotal, (p.stack || 0) + (p.bet || 0)) <= COACH.shallowBB * S.bb);
  for (const a of cands) {
    if (fin(a.ev)) continue; // preflop.js's solver EVs (jam/fold, calling a jam) are kept
    if (AGGR.has(a.type) && shallow && a.to < view.legal.maxRaiseTo) continue;
    if (a.type === 'fold') a.ev = 0;
    else if (a.type === 'check') {
      a.ev = e * R * P;
      a.parts = { equityWhenCalled: e, realization: R, potIfCalled: P };
    } else if (a.type === 'call') {
      const Cc = S.callAmount;
      const final = P + Cc;
      const allIn = Cc >= (view.stack || 0) || spot.aggressorAllIn;
      const closed = allIn && !(spot.yetToAct > 0);
      a.ev = closed ? e * final - Cc : e * R * final - Cc - COACH.squeezeCost * (spot.yetToAct || 0) * final;
      a.parts = { equityWhenCalled: e, realization: closed ? 1 : R, potIfCalled: final };
    } else if (AGGR.has(a.type) && fin(a.to)) {
      const x = preflopRaiseEV(view, S, spot, i, a.to, ropts, rangeOf, cnt);
      a.ev = x.ev;
      a.parts = { foldEquity: x.foldEquity, equityWhenCalled: x.equityWhenCalled, realization: x.realization, potIfCalled: x.potIfCalled };
      if (fin(x.foldEquityCharts)) a.parts.foldEquityCharts = x.foldEquityCharts;
    }
  }
  return { e, vs: vsSeats, inPot: inPot.length > 0 };
}

/** Ring of class i outside the range of one action family: 0 inside, 1 within the next 5% by playability, else 2. */
function ringOutside(freqVec, i) {
  if (freqVec[i] >= COACH.inMix) return 0;
  let edge = -1; // the least playable member of the range
  for (let k = C.PLAYABILITY_ORDER.length - 1; k >= 0; k--) {
    if (freqVec[C.PLAYABILITY_ORDER[k]] >= COACH.inMix) {
      edge = k;
      break;
    }
  }
  if (edge < 0) return 2;
  if (PLAY.pos[i] < edge) return 1; // inside the range's hull (a hand the chart plays another way): close
  const edgeClass = C.PLAYABILITY_ORDER[edge];
  const between = PLAY.before[i] - (PLAY.before[edgeClass] + C.CLASS_COMBOS[edgeClass]);
  return between < COACH.ringPct * 1326 ? 1 : 2;
}

/** How deep class i sits inside a continuing range (for folds): 0 not in it, 1 within the bottom 5%, else 2. */
function ringInside(contVec, i) {
  if (contVec[i] < COACH.inMix) return 0;
  let edge = -1;
  for (let k = C.PLAYABILITY_ORDER.length - 1; k >= 0; k--) {
    if (contVec[C.PLAYABILITY_ORDER[k]] >= COACH.inMix) {
      edge = k;
      break;
    }
  }
  const edgeClass = C.PLAYABILITY_ORDER[Math.max(0, edge)];
  const between = PLAY.before[edgeClass] - PLAY.before[i] - C.CLASS_COMBOS[i];
  return PLAY.pos[i] >= edge || between < COACH.ringPct * 1326 ? 1 : 2;
}

/** Variation distance between two action lists (by type and size). */
function totalVariation(a, b) {
  const key = (x) => `${x.type === 'check' ? 'call' : x.type}:${x.to ?? ''}`;
  const m = new Map();
  for (const x of a) m.set(key(x), (m.get(key(x)) || 0) + (x.freq || 0));
  for (const x of b) m.set(key(x), (m.get(key(x)) || 0) - (x.freq || 0));
  let s = 0;
  for (const v of m.values()) s += Math.abs(v);
  return s / 2;
}

function preflopCore(view, S, o, hc, rng) {
  const full = o.detail === 'full';
  const exploitMode = o.mode === 'exploit' && o.lambda > 0 && !!o.tracker;
  // preflop.js's detail 'full' only adds pushFold.flipStackBB (a bisection of up to 6 jam/fold solves, 35-240 ms cold):
  // too slow for the coach's latency budget, so the advice never asks for it
  const pm = preflopMix(view, { detail: 'fast', jamFoldBB: o.jamFoldBB });
  const spot = pm.spot;
  const pushFoldSpot = !!pm.pushFold && (pm.source === 'NASH_HU' || pm.source === 'JAMFOLD_APPROX');
  // calling is part of the jam/fold game only against an all-in (or when the call commits the whole stack)
  const facingAllIn = !!(spot && spot.aggressorAllIn) || (S.toCall > 0 && S.callAmount >= (view.stack || 0));
  const cls = pm.cls || handClass(view.hole[0], view.hole[1]);
  const i = C.CLASS_INDEX[cls];
  const strat = spot && spot.heroKey ? preflopStrategy(spot) : null;
  const warnings = [];
  const stats = statsFn(o.tracker);
  const rt = full ? rangeTrackerFor(hc, view, o.tracker, 'coach') : null;

  // The mix plus zero-frequency alternatives, with EVs in 'full'. The EV model always uses the baseline opponent
  // model (the exploit lens reuses the baseline EVs; only new sizes are priced).
  let eqInfo = null;
  const withAlternatives = (list, sizing, known = null) => {
    const L = view.legal;
    const out = list.map((a) => ({ ...a }));
    const has = (t, to) => out.some((a) => a.type === t && (to == null || a.to === to));
    if (S.toCall > 0 && !has('fold')) out.push({ type: 'fold', freq: 0 });
    if (S.canCheck && !has('check')) out.push({ type: 'check', freq: 0 });
    if (S.toCall > 0 && !has('call')) out.push({ type: 'call', freq: 0 });
    if (L.canRaise) {
      const r = sizing && sizing.raiseToBB > 0 ? snapPreflopRaise(sizing.raiseToBB * S.bb, L, S.bb, sizing.multiple) : snapPreflopRaise(Math.max(L.minRaiseTo, 2 * S.bb), L, S.bb);
      if (!has(r.type, r.to) && !(r.type === 'allin' && has('allin'))) out.push({ ...r, freq: 0 });
      if (!has('allin')) out.push({ type: 'allin', to: L.maxRaiseTo, sizeLabel: 'all-in', freq: 0 });
    }
    // preflop.js rounds its jam/fold EVs to 0.001bb: take the solver's unrounded values (exact pushGain/callGain heads-up)
    const jn = strat && strat.notes;
    for (const a of out) {
      const jam = jn && jn.jam && jn.jam.ev && !jn.jam.calling ? jn.jam.ev[i] : null;
      const vsJam = jn && jn.vsJam && jn.vsJam.ev ? jn.vsJam.ev[i] : null;
      if (a.type === 'allin' && fin(jam)) a.ev = jam * S.bb;
      if (fin(vsJam) && (a.type === 'call' || (a.type === 'allin' && jn.vsJam.committed))) a.ev = vsJam * S.bb;
    }
    for (const a of out) {
      if (a.type === 'fold') a.ev = 0;
      const k = known && known.find((b) => b.type === a.type && b.to === a.to && fin(b.ev));
      if (k && !fin(a.ev)) {
        a.ev = k.ev;
        if (k.parts) a.parts = { ...k.parts };
      }
    }
    // In jam/fold spots preflop.js's solver prices the jam/fold game (exactly heads-up). Actions outside that game (a limp,
    // a small raise) only get the rough one-step estimate, kept apart in evApprox so that ev, bestEV and the
    // grading stay on the solver's scale.
    const inJamFold = (a) => a.type === 'fold' || a.type === 'allin' || (a.type === 'call' && facingAllIn);
    const unpriced = pushFoldSpot ? out.filter((a) => !fin(a.ev) && !inJamFold(a) && !(a.freq > 0)) : [];
    if (full && spot && spot.heroKey && out.some((a) => !fin(a.ev))) {
      try {
        const facts = preflopEVs(out, view, S, spot, i, {});
        eqInfo = eqInfo || facts;
      } catch (err) {
        warnings.push(`preflop EV model unavailable (${err && err.message ? err.message : err})`);
      }
    }
    for (const a of unpriced) {
      if (fin(a.ev)) a.evApprox = a.ev;
      a.ev = null;
      delete a.parts;
    }
    return out;
  };
  const baseList = withAlternatives(pm.actions, strat && strat.sizing);

  // ---- exploit lens
  let exploit = null;
  let final = baseList;
  let source = pm.source;
  let notes = [];
  if (strat && o.tracker && (exploitMode || full)) {
    const seats = (spot.players || []).filter((p) => p.seat !== view.seat).map((p) => p.seat);
    const profiles = profilesFor(o, seats, view);
    // the read view of preflop.js (opponent ranges shaped by their stats) for the hero's own strategy
    const stratR = exploitMode && stats ? preflopStrategy(spot, { stats }) : strat;
    const ex = preflopExploit({ strat: stratR, spot, profiles, lambda: o.lambda });
    notes = ex.notes;
    if (exploitMode) {
      const fx = { fold: ex.fold[i], call: ex.call[i], raise: ex.raise[i], allin: ex.allin[i] };
      const moved = Math.abs(fx.fold - strat.fold[i]) + Math.abs(fx.call - strat.call[i]) + Math.abs(fx.raise - strat.raise[i]) + Math.abs(fx.allin - strat.allin[i]) > 1e-6 || ex.sizeAddBB > 0;
      const exList = moved ? withAlternatives(preflopActionsFromFreqs(fx, stratR, view, ex.sizeAddBB), stratR.sizing, baseList) : baseList.map((a) => ({ ...a }));
      exploit = { actions: exList, baselineActions: baseList, lambda: o.lambda, strength: ex.strength, notes };
      final = exList;
      if (totalVariation(baseList, exList) > 0.01) source = 'EXPLOIT';
      for (const p of profiles.values()) {
        if (p.hands > 0 && p.hands < 30 && S.live.some((q) => q.id === p.seat)) warnings.push(`few hands on ${p.name} (n=${p.hands}): the read stays close to the baseline`);
      }
    } else exploit = { actions: null, baselineActions: null, lambda: o.lambda, strength: ex.strength, notes };
  }

  // ---- hand facts
  const ci = classifyHand(view.hole, []);
  const hand = { cards: view.hole.slice(), handClass: cls, made: ci.made, tier: ci.tier, draws: [], outs: null, equity: { vsRange: null, se: 0, vsRandom: null }, equityVs: '', percentileInRange: null, blockers: [] };
  const vj = strat && strat.notes && strat.notes.vsJam;
  const raiseParts = final.find((a) => AGGR.has(a.type) && a.freq > 0 && a.parts && fin(a.parts.equityWhenCalled));
  if (vj && vj.equity && fin(vj.equity[i])) {
    hand.equity.vsRange = vj.equity[i];
    hand.equityVs = `vs the ${vj.villainDesc || 'all-in range'}`;
  } else if (eqInfo && eqInfo.inPot) {
    hand.equity.vsRange = eqInfo.e;
    hand.equityVs = `vs ${eqInfo.vs.map((s) => S.names[s]).join(' + ')}'s range`;
  } else if (raiseParts) {
    hand.equity.vsRange = raiseParts.parts.equityWhenCalled;
    hand.equityVs = 'vs the hands that continue against a raise';
  }
  if (full) {
    hand.equity.vsRandom = S.nOpp <= 1 ? randomEquities()[i] : quickEquity(view.hole, [], S.nOpp, COACH.vsRandomIters, rng).equity;
    if (hand.equity.vsRange == null) {
      hand.equity.vsRange = hand.equity.vsRandom;
      hand.equityVs = 'vs random hands';
    }
  }
  hand.blockers = preflopBlockers(view.hole);

  // ---- ranges ('full')
  let ranges = null;
  if (full && rt) {
    const read = exploitMode ? readRangesFor(rt, S, profilesFor(o, S.live.map((p) => p.id), view), o.lambda) : null;
    ranges = rangesView(view, S, rt, o, null, read);
    hand.percentileInRange = classPercentile(rt.range(view.seat, 'baseline'), i);
  }

  // ---- chart, grading facts, reasons
  const isPF = pm.source === 'NASH_HU' || pm.source === 'JAMFOLD_APPROX';
  const chart = pm.chart ? { name: pm.chart.name, range: pm.chart.range, action: mixWords(final, S), heroClass: cls, actions: full ? pm.chart.actions : undefined } : null;
  let gradeInfo = { kind: 'ev' };
  if (isPF) gradeInfo = { kind: 'pushfold' };
  else if (pm.source === 'CHART' && strat) {
    const agg = Float64Array.from(strat.raise, (x, k) => x + strat.allin[k]);
    const cont = Float64Array.from(strat.call, (x, k) => x + agg[k]);
    gradeInfo = { kind: 'chart', rings: { aggressive: ringOutside(agg, i), passive: ringOutside(strat.call, i), fold: ringInside(cont, i) } };
  }
  const reasons = (pm.reasons || []).filter((r) => r && r.text).map((r) => ({ kind: r.kind || 'chart', text: r.text }));
  if (hand.equity.vsRange != null && !vj) reasons.push({ kind: 'hand', text: `${cls} has ${pct(hand.equity.vsRange)} equity ${hand.equityVs}.` });
  if (hand.blockers.length && spot && spot.raises >= 1) reasons.push({ kind: 'blockers', text: hand.blockers[0] });
  if (o.mode === 'exploit') for (const n of notes.slice(0, 2)) reasons.push({ kind: 'exploit', text: n.text });
  if (pm.source === 'HEURISTIC') warnings.push('off-chart line: heuristic estimate, not a chart or a solve');

  return {
    street: 'preflop',
    source,
    baseSource: pm.source,
    spot: preflopSpotInfo(view, S, spot),
    actions: final,
    exploit,
    hand,
    ranges,
    chart,
    pushFold: pm.pushFold || null,
    reasons,
    warnings,
    gradeInfo,
    realization: (spot && spot.ip ? 0.9 : 0.75) * REALIZE[i],
  };
}

function preflopBlockers(hole) {
  const ranks = hole.map((c) => c >> 2);
  const cnt = liveClassCounts(hole);
  const ix = (l) => C.CLASS_INDEX[l];
  const ak = cnt[ix('AKs')] + cnt[ix('AKo')];
  if (ranks.includes(12)) return [`Your ace leaves ${cnt[ix('AA')]} of 6 AA and ${ak} of 16 AK combos: opponents hold fewer premium hands.`];
  if (ranks.includes(11)) return [`Your king leaves ${cnt[ix('KK')]} of 6 KK and ${ak} of 16 AK combos.`];
  return [];
}

/** Share of our own perceived range (class level) that our class beats by equity vs a random hand. */
function classPercentile(H, i) {
  const cw = new Float64Array(169);
  for (let k = 0; k < N_COMBOS; k++) if (H[k] > 0) cw[CLASS_OF[k]] += H[k];
  const strength = randomEquities();
  let below = 0;
  let total = 0;
  for (let c = 0; c < 169; c++) {
    total += cw[c];
    if (strength[c] < strength[i]) below += cw[c];
    else if (c === i) below += 0.5 * cw[c];
  }
  return total > 0 ? below / total : null;
}

function preflopSpotInfo(view, S, spot) {
  const raises = spot ? spot.raises || 0 : 0;
  const potType = raises === 0 ? (spot && spot.limpers ? 'limped' : 'unopened') : raises === 1 ? 'SRP' : raises === 2 ? '3BP' : '4BP';
  return {
    street: 'preflop',
    kind: spot ? spot.kind : 'other',
    line: spot ? spot.line || '' : '',
    label: spot && spot.label ? spot.label : `${view.position || ''} · preflop`,
    heroPos: view.position || (spot && spot.position) || '',
    villains: S.live.map((p) => ({ seat: p.id, pos: p.position || (view.positions || {})[p.id] || '', name: S.names[p.id] })),
    potType,
    playersInHand: S.nOpp + 1,
    ip: spot ? !!spot.ip : false,
    initiative: spot ? spot.lastAggressorSeat === view.seat : false,
    effStackBB: S.effBB,
    potBB: S.pot / S.bb,
    toCallBB: S.toCall / S.bb,
    spr: null,
    board: null,
  };
}

// ------------------------------------------------------------------------------------------------ postflop

/** postflop.js result as advice actions: the mix entries, then zero-frequency alternatives from details.evs. */
function postflopActions(pm, S) {
  const out = (pm.actions || []).map((a) => ({ type: a.type, to: a.to, sizeLabel: a.sizeLabel, sizeFrac: a.sizeFrac, freq: a.freq, ev: a.ev, parts: a.parts }));
  for (const e of (pm.details && pm.details.evs) || []) {
    const same = out.find((a) => a.type === e.type && (a.to || 0) === (e.to || 0));
    if (same) {
      if (!fin(same.ev) && fin(e.ev)) same.ev = e.ev;
      continue;
    }
    // alt: an alternative the policy itself does not consider (detail 'full' prices extra sizes for the coach)
    out.push({ type: e.type, to: e.to, sizeLabel: e.sizeLabel, sizeFrac: e.sizeFrac, freq: 0, ev: e.ev, alt: !PASSIVE.has(e.type) });
  }
  if (S.toCall > 0 && !out.some((a) => a.type === 'fold')) out.push({ type: 'fold', freq: 0, ev: 0 });
  return out;
}

/** Read ranges (baseline blended with the tracker-shaped read view, weight lambda x credibility). */
function readRangesFor(rt, S, profiles, lambda, weights = null) {
  const out = new Map();
  for (const p of S.live) {
    const prof = profiles.get(p.id);
    const w = weights ? weights[p.id] || 0 : lambda * credibility(prof ? prof.hands : 0, EXPLOIT.handsN0);
    if (w > 0) out.set(p.id, blendRanges(rt.range(p.id, 'baseline'), rt.range(p.id, 'read'), w));
  }
  return out;
}

function postflopCore(view, S, o, hc, rng) {
  const full = o.detail === 'full';
  const exploitMode = o.mode === 'exploit' && o.lambda > 0 && !!o.tracker;
  const rt = rangeTrackerFor(hc, view, o.tracker, full ? 'coach' : 'bot');
  const sc = streetContext(view, view.seat);
  const hk = comboIndex(view.hole[0], view.hole[1]);
  const H = rt.range(view.seat, 'baseline');
  const opp = sc.opponents;
  const base = opp.map((s) => ({ seat: s, range: rt.range(s, 'baseline') }));
  const warnings = [];

  // exploit facts (the coach shows the evidence in both lenses)
  let ex = null;
  let profiles = null;
  if (o.tracker && (exploitMode || full)) {
    profiles = profilesFor(o, opp, view);
    const la = sc.lastAggressive;
    const facingKind = sc.role === 'facingRaise' ? 'raise' : la && sc.initiative >= 0 && la.player !== sc.initiative ? 'donk' : 'bet';
    ex = postflopExploit({
      street: view.street,
      facing: S.toCall > 0,
      role: sc.role,
      cbet: sc.role === 'aggressor' && view.street === 'flop',
      aggressorSeat: la ? la.player : -1,
      facingKind,
      villains: opp.map((s) => profiles.get(s)),
      lambda: o.lambda,
      required: S.required,
    });
  }

  // One street table for every evaluation of this decision (built from the baseline and read ranges of everyone).
  const table = rt.streetTable(view.board, [hk]);
  const common = { view, heroRange: H, table, detail: o.detail, timeBudgetMs: o.timeBudgetMs };
  const exploitActive = exploitMode && !!ex && ex.active;
  // The baseline (balanced) mix. An exploit bot ('fast') plays the exploit mix, which reads the baseline only
  // through the blend's bluff cap on weak hands, so there the baseline is computed on demand (it costs as much as
  // the exploit mix itself). The coach ('full') always computes it, to show both lenses.
  let pmB = null;
  let baseList = null;
  const baseline = () => {
    if (!pmB) {
      pmB = postflopMix({ ...common, villainRanges: base, mode: 'balanced', solver: full ? 'auto' : 'off', solverIterations: full ? COACH.solverIterations : 0 });
      baseList = postflopActions(pmB, S);
    }
    return baseList;
  };
  if (full || !exploitActive) baseline();
  const aggrShare = (list) => list.filter((a) => AGGR.has(a.type)).reduce((s, a) => s + a.freq, 0);
  const bandCoreOf = (pm) => ({ street: view.street, baseSource: pm.source, source: pm.source, realization: pm.details && pm.details.hand && fin(pm.details.hand.realization) ? pm.details.hand.realization : 1, solver: null });
  // The coach ('full') drops a bet that its own table prices as a clear loser, in whichever lens is on screen
  // (trimLosingAggression). The exploit blend below caps its bluffs with the balanced mix's bet share taken before
  // that trim (policyAggr), as an exploit bot ('fast', never trimmed) does; where the coach's balanced mix comes from
  // the river solver there is no trim and the cap reads the solver's mix.
  let policyAggr = null;
  let trimmed = 0;
  if (full && pmB && pmB.source === 'HEURISTIC') {
    policyAggr = aggrShare(baseList);
    trimmed = trimLosingAggression(baseList, S, bandCoreOf(pmB));
  }
  let final = baseList;
  let pmF = pmB;
  let source = pmB ? pmB.source : 'HEURISTIC';
  let exploit = null;
  let readMap = null;
  if (exploitActive) {
    readMap = readRangesFor(rt, S, profiles, o.lambda, ex.rangeWeights);
    const readRanges = base.map((v) => ({ seat: v.seat, range: readMap.get(v.seat) || v.range }));
    const pmX = postflopMix({ ...common, villainRanges: readRanges, tweaks: ex.tweaks, read: ex.read, lambda: ex.lambdaResp, mode: 'exploit', solver: 'off' });
    const xList = postflopActions(pmX, S);
    const baselineAggr = () => (policyAggr !== null ? policyAggr : aggrShare(baseline()));
    const eq = pmX.details && pmX.details.hand ? pmX.details.hand.equity : null;
    // The best response chooses among the policy's own candidates (its sizes plus check/call/fold), so the exploit
    // bot ('fast') and the coach ('full', which prices extra sizes) start from the same mix; the coach then applies
    // the same clear-loser trim as in the balanced lens, so a lens with no read to act on shows the balanced mix.
    const cands = xList.filter((a) => !a.alt);
    const blended = bestResponseBlend(cands, { pot: S.pot, w: o.lambda * ex.strength * EXPLOIT.brShare, equity: eq, required: S.required, baselineAggr, cutLosing: lossCutShare(ex.strength) });
    const alts = xList.filter((a) => a.alt);
    let exList = mergeTiny([...blended, ...alts]);
    if (full && pmX.source === 'HEURISTIC' && trimLosingAggression(blended, S, bandCoreOf(pmX)) > 0) {
      // what the trim changed in the mix on screen: mergeTiny would have folded a bet under 2% into its neighbour
      // anyway, so only the difference it makes after that counts towards the note
      const trimmedList = mergeTiny([...blended, ...alts]);
      trimmed = totalVariation(exList, trimmedList);
      exList = trimmedList;
    } else trimmed = 0;
    // baselineActions is null when a 'fast' decision never needed the baseline mix
    exploit = { actions: exList, baselineActions: baseList, lambda: o.lambda, strength: ex.strength, notes: ex.notes };
    final = exList;
    pmF = pmX;
    // Without the baseline mix ('fast'), the source says only that the mix was played against the read.
    source = !baseList || totalVariation(baseList, exList) > 0.01 ? 'EXPLOIT' : pmB.source;
    for (const s of opp) {
      const p = profiles.get(s);
      if (p && p.hands > 0 && p.hands < 30) warnings.push(`few hands on ${p.name} (n=${p.hands}): the read stays close to the baseline`);
    }
  } else if (ex) {
    exploit = exploitMode
      ? { actions: baseList.map((a) => ({ ...a })), baselineActions: baseList, lambda: o.lambda, strength: 0, notes: ex.notes }
      : { actions: null, baselineActions: null, lambda: o.lambda, strength: ex.strength, notes: ex.notes };
  }
  // said only when the mix on screen moved by a point or more
  if (trimmed >= COACH.trimNote) warnings.unshift('Part of the range bet moved to the passive play: for this hand the estimate prices that bet clearly below checking or folding');
  const det = pmF.details || {};
  for (const w of det.warnings || []) if (!warnings.includes(w)) warnings.push(w);

  // ---- hand facts
  const ci = classifyHand(view.hole, view.board);
  const hand = {
    cards: view.hole.slice(),
    handClass: handClass(view.hole[0], view.hole[1]),
    made: ci.made,
    tier: ci.tier,
    draws: Array.isArray(ci.draws) ? ci.draws.slice() : [],
    outs: null,
    equity: { vsRange: det.hand && fin(det.hand.equity) ? det.hand.equity : null, se: 0, vsRandom: null },
    equityVs: opp.length > 1 ? `vs ${opp.length} ranges (independence approximation)` : `vs ${S.names[opp[0]]}'s range`,
    percentileInRange: null,
    blockers: [],
  };
  if (view.board.length === 3 || view.board.length === 4) {
    const fo = findOuts(view.hole, view.board);
    const k = fo.outs.length;
    hand.outs = { count: k, next: hitProbability(k, fo.unseen, 1), byRiver: view.board.length === 3 ? hitProbability(k, fo.unseen, 2) : null, cards: fo.outs.map((x) => x.card) };
  }
  const Vs = base.map((v) => (readMap && readMap.get(v.seat)) || v.range);
  if (view.street === 'flop') {
    // the flop table samples runouts: standard error of the hand's equity from the per-runout spread
    const nR = Math.max(1, table.nRunouts || 60);
    const mv = full ? sweepMulti(table, Vs, { vol: true }) : null;
    hand.equity.se = mv && mv.vol ? mv.vol[hk] / Math.sqrt(nR) : 0.4 / Math.sqrt(nR);
  }
  let ranges = null;
  if (full) {
    hand.equity.vsRandom = quickEquity(view.hole, view.board, Math.max(1, S.nOpp), COACH.vsRandomIters, rng).equity;
    hand.percentileInRange = percentileIn(table, H, sweepMulti(table, Vs).eq, hk);
    hand.blockers = postflopBlockers(view, table, H, Vs, S, opp);
    ranges = rangesView(view, S, rt, o, det, readMap);
  }

  return {
    street: view.street,
    source,
    baseSource: pmB ? pmB.source : 'HEURISTIC', // a 'fast' baseline never runs the river solver
    spot: postflopSpotInfo(view, S, sc),
    actions: final,
    exploit,
    hand,
    ranges,
    chart: null,
    pushFold: null,
    reasons: postflopReasons(view, S, sc, pmF, final, hand, exploit, o),
    warnings,
    gradeInfo: { kind: 'ev' },
    realization: det.hand && fin(det.hand.realization) ? det.hand.realization : 1,
    details: det,
    solver: det.solver || null,
  };
}

/** Merge mix entries under COACH.mergeBelow into the neighbouring action (zero-frequency alternatives are kept). */
function mergeTiny(list) {
  const out = list.map((a) => ({ ...a }));
  for (;;) {
    const live = out.filter((a) => a.freq > 1e-12).sort((x, y) => ORDER[x.type] - ORDER[y.type] || (x.to || 0) - (y.to || 0));
    if (live.length <= 1) break;
    let idx = -1;
    for (let k = 0; k < live.length; k++) if (live[k].freq < COACH.mergeBelow && (idx < 0 || live[k].freq < live[idx].freq)) idx = k;
    if (idx < 0) break;
    const left = idx > 0 ? live[idx - 1] : null;
    const right = idx < live.length - 1 ? live[idx + 1] : null;
    const target = !left ? right : !right ? left : left.freq >= right.freq ? left : right;
    target.freq += live[idx].freq;
    live[idx].freq = 0;
  }
  const s = out.reduce((t, a) => t + a.freq, 0) || 1;
  for (const a of out) a.freq /= s;
  return out;
}

/** Share of our perceived range (weighted) whose equity is below our hand's: 1 = the top of the range. */
function percentileIn(table, H, eH, hk) {
  const e0 = eH[hk];
  let below = 0;
  let total = 0;
  for (const k of table.liveList) {
    const w = H[k];
    if (!(w > 0) || k === hk) continue;
    total += w;
    if (eH[k] < e0) below += w;
    else if (eH[k] === e0) below += 0.5 * w;
  }
  return total > 0 ? below / total : null;
}

/** Blocker facts: the nut-flush card, and the share of the first opponent's strongest hands our cards remove. */
function postflopBlockers(view, table, H, Vs, S, opp) {
  const out = [];
  const board = view.board;
  const hole = view.hole;
  const V = Vs[0];
  const name = S.names[opp[0]];
  const suitCount = [0, 0, 0, 0];
  for (const c of board) suitCount[c & 3]++;
  const need = board.length === 5 ? 3 : 2; // 3 suited cards make a flush possible; 2 (before the river) a draw
  for (let s = 0; s < 4; s++) {
    if (suitCount[s] < need) continue;
    let nut = -1;
    for (let r = 12; r >= 0 && nut < 0; r--) if (!board.includes(r * 4 + s)) nut = r;
    const mine = hole.find((c) => (c & 3) === s && c >> 2 === nut);
    if (mine == null || hole.every((c) => (c & 3) === s)) continue; // with two suited cards it is our own flush (draw)
    const target = suitCount[s] >= 3 ? 5 : 4; // suited cards for a flush / a flush draw
    let withCard = 0;
    let all = 0;
    for (const k of table.liveList) {
      const a = COMBO_A[k];
      const b = COMBO_B[k];
      if (((a & 3) === s ? 1 : 0) + ((b & 3) === s ? 1 : 0) + suitCount[s] < target) continue;
      all += V[k];
      if (a === mine || b === mine) withCard += V[k];
    }
    if (all > 0) out.push(`Your ${cardToString(mine)} blocks the nut flush${suitCount[s] >= 3 ? '' : ' draw'}: it removes ${pct(withCard / all)} of ${name}'s ${suitCount[s] >= 3 ? 'flush' : 'flush-draw'} combos.`);
  }
  // value blockers: opponent combos with 80%+ equity against our range that use one of our cards
  const eV = sweep(table, H);
  const hm = deadMask(hole);
  let strong = 0;
  let blocked = 0;
  for (const k of table.liveList) {
    const w = V[k];
    if (!(w > 0) || eV[k] < 0.8) continue;
    strong += w;
    if (hm[COMBO_A[k]] || hm[COMBO_B[k]]) blocked += w;
  }
  if (strong > 0 && blocked / strong >= 0.12) out.push(`Your cards remove ${pct(blocked / strong)} of ${name}'s strongest hands (80%+ equity against your range).`);
  return out;
}

function postflopSpotInfo(view, S, sc) {
  const potType = sc.potType || 'SRP';
  const villains = sc.opponents.map((s) => ({ seat: s, pos: (view.positions || {})[s] || '', name: S.names[s] }));
  const kind = ROLE_KIND[sc.role] || (S.toCall > 0 ? 'facingBet' : 'probe');
  const la = sc.lastAggressive;
  let what;
  if (sc.role === 'facingRaise') what = `facing a raise to ${fmtBB(S.currentBet, S.bb)}`;
  else if (S.toCall > 0) what = `facing a ${pct(la && la.potBefore > 0 ? la.amount / la.potBefore : S.toCall / Math.max(1, S.pot - S.toCall))} pot bet`;
  else if (kind === 'cbet') what = view.street === 'flop' ? 'c-bet spot' : 'barrel spot';
  else if (kind === 'donk') what = 'first to act (out of position vs the aggressor)';
  else what = sc.role === 'checkedTo' ? 'checked to you' : 'no aggressor';
  const heroPos = view.position || '';
  return {
    street: view.street,
    kind,
    role: sc.role,
    label: `${heroPos} vs ${villains.map((v) => v.pos || v.name).join(', ')} · ${POT_TYPE_TEXT[potType] || potType} · ${view.street} · ${what}`,
    heroPos,
    villains,
    potType,
    playersInHand: S.nOpp + 1,
    ip: !!sc.ip,
    initiative: sc.initiative === view.seat,
    effStackBB: S.effBB,
    potBB: S.pot / S.bb,
    toCallBB: S.toCall / S.bb,
    spr: fin(sc.spr) ? sc.spr : S.eff / Math.max(1, S.pot),
    board: boardTexture(view.board),
  };
}

// ------------------------------------------------------------------------------------------------ ranges view

/** A range normalised by its largest live weight (heat maps show relative weights 0..1), dead cards removed. */
function normalised(range, dead) {
  const m = deadMask(dead);
  let mx = 0;
  for (let k = 0; k < N_COMBOS; k++) if (range[k] > mx && !m[COMBO_A[k]] && !m[COMBO_B[k]]) mx = range[k];
  const out = new Float32Array(N_COMBOS);
  if (!(mx > 0)) return out;
  for (let k = 0; k < N_COMBOS; k++) if (range[k] > 0 && !m[COMBO_A[k]] && !m[COMBO_B[k]]) out[k] = range[k] / mx;
  return out;
}

function rangeSummary(range, dead) {
  const nr = normalised(range, dead);
  const m = deadMask(dead);
  let live = 0;
  let w = 0;
  for (let k = 0; k < N_COMBOS; k++) {
    if (m[COMBO_A[k]] || m[COMBO_B[k]]) continue;
    live++;
    w += nr[k];
  }
  return { pct: live ? w / live : 0, combos: w, grid169: grid169(nr, dead), ess: ess(range, dead) };
}

/** A player's line this hand in a few words ('raised to 2.5bb; flop: bet 33% pot'). */
function lineSummary(view, seat) {
  const bb = view.bigBlind || 1;
  const parts = [];
  let street = 'preflop';
  let cur = [];
  const flush = () => {
    if (cur.length) parts.push(street === 'preflop' ? cur.join(', ') : `${street}: ${cur.join(', ')}`);
    cur = [];
  };
  for (const e of view.events || []) {
    if (e.type === 'street') {
      flush();
      street = e.street;
      continue;
    }
    if (e.type !== 'action' || e.player !== seat) continue;
    if (e.action === 'bet' && street !== 'preflop') cur.push(e.allIn ? 'bet all-in' : `bet ${pct((e.amount || 0) / Math.max(1, e.potBefore || 1))} pot`);
    else if (e.action === 'raise' || e.action === 'bet') cur.push(e.allIn ? `all-in (${fmtBB(e.to, bb)})` : `raised to ${fmtBB(e.to, bb)}`);
    else cur.push(e.action === 'call' ? (e.allIn ? 'called all-in' : 'called') : e.action === 'check' ? 'checked' : e.action);
  }
  flush();
  return parts.length ? parts.join('; ') : 'no voluntary action yet';
}

function rangesView(view, S, rt, o, det, readMap) {
  const board = view.board || [];
  const hero = rangeSummary(rt.range(view.seat, 'baseline'), board);
  const fn = statsFn(o.tracker);
  const villains = S.live.map((p) => {
    const read = readMap && readMap.get(p.id);
    const s = rangeSummary(read || rt.range(p.id, 'baseline'), [...board, ...view.hole]);
    const t = fn ? fn(p.id) : null;
    return {
      seat: p.id,
      name: S.names[p.id],
      pct: s.pct,
      combos: s.combos,
      grid169: s.grid169,
      model: read ? 'read' : 'baseline',
      hands: t && Number.isFinite(t.hands) ? t.hands : 0,
      summary: lineSummary(view, p.id),
      ess: s.ess,
    };
  });
  const f = det && det.features ? det.features : null;
  return {
    hero: { pct: hero.pct, combos: hero.combos, grid169: hero.grid169 },
    villains,
    rangeAdvantage: f && fin(f.RA) ? f.RA : null,
    nutAdvantage: f && fin(f.NA90) ? f.NA90 : f && fin(f.NA) ? f.NA : null,
  };
}

// ------------------------------------------------------------------------------------------------ reasons

function verbOf(a, bb) {
  if (!a) return 'check';
  if (a.type === 'fold' || a.type === 'check' || a.type === 'call') return a.type;
  if (a.type === 'allin') return 'go all-in';
  if (a.type === 'bet') return `bet ${a.sizeLabel || fmtBB(a.to, bb)}`;
  return `raise to ${fmtBB(a.to, bb)}`;
}

/** 'raise to 2.5bb' or 'call 60%, fold 40%' for a mix. */
function mixWords(list, S) {
  const live = list.filter((a) => a.freq >= 0.01).sort((x, y) => y.freq - x.freq);
  if (!live.length) return 'fold';
  if (live[0].freq >= 0.99) return verbOf(live[0], S.bb);
  return live.map((a) => `${verbOf(a, S.bb)} ${pct(a.freq)}`).join(', ');
}

function postflopReasons(view, S, sc, pm, list, hand, exploit, o) {
  const det = pm.details || {};
  const f = det.features || {};
  const h = det.hand || {};
  const out = [];
  const top = list.filter((a) => a.freq > 0).sort((x, y) => y.freq - x.freq)[0];
  const doWhat = mixWords(list, S);
  const e = hand.equity.vsRange;
  const tex = view.board.length >= 3 ? boardTexture(view.board) : null;
  const R = fin(h.realization) ? h.realization : 1;
  const madeText = `${hand.made}${hand.draws.length ? ` with a ${hand.draws.join(' and ')}` : ''}`;
  if (pm.source === 'RIVER_SOLVER' && det.solver) {
    out.push({ kind: 'range', text: `River subgame solved for these ranges (CFR+, ${det.solver.iters} iterations, within ${pct1(det.solver.expl)} of the pot of equilibrium) on an abstracted tree (33% / 75% / all-in, one raise).` });
  }
  if (S.toCall > 0) {
    const realized = R !== 1 && fin(e) ? ` (x${r2(R)} realization ${sc.ip ? 'in' : 'out of'} position = ${pct1(e * R)})` : '';
    out.push({ kind: 'math', text: `Calling ${fmtBB(S.callAmount, S.bb)} to win ${fmtBB(S.pot, S.bb)} needs ${pct1(S.required)} equity; you have ${fin(e) ? pct1(e) : 'an unknown share'} against their betting range${realized}, so ${doWhat}.` });
    out.push({ kind: 'hand', text: `${madeText}: ${fin(e) ? pct(e) : '?'} equity ${hand.equityVs}.` });
    if (fin(f.mdf)) out.push({ kind: 'range', text: `Minimum defence against this bet is ${pct(f.mdf)} of your range${fin(f.defend) ? `; the policy defends ${pct(f.defend)}` : ''}${fin(f.kappa) ? ` (floor ${r2(f.kappa)} x MDF)` : ''}.` });
  } else {
    const bet = list.find((a) => AGGR.has(a.type) && a.freq > 0) || list.find((a) => AGGR.has(a.type));
    let why = 'so check';
    // the heuristic marks the hand's value / bluff membership; the river solver does not, so its bets are named by
    // the hand's equity against the opponent's range instead (>= 60% value, <= 30% bluff)
    const valueBet = fin(h.inValue) ? h.inValue >= 0.5 : fin(e) && e >= 0.6;
    const bluffBet = fin(h.inBluff) ? h.inBluff >= 0.5 : fin(e) && e <= 0.3;
    if (top && AGGR.has(top.type)) why = valueBet ? 'so bet for value' : bluffBet ? 'so bet as a bluff (little showdown value, some equity or blockers)' : 'so bet (a thin, merged bet)';
    else if (top && top.type === 'check' && h.trap >= 0.3) why = 'so check: some strong hands check to protect the checking range';
    const eD = fin(h.equityVsDefence) && bet ? ` and ${pct(h.equityVsDefence)} against the hands that call a bet` : '';
    out.push({ kind: 'hand', text: `${madeText}: ${fin(e) ? pct(e) : '?'} equity ${hand.equityVs}${eD}, ${why}.` });
    if (fin(f.RA)) {
      const na = fin(f.NA90) ? f.NA90 : 0;
      const nut = Math.abs(na) >= 0.01 ? `, and ${na > 0 ? 'you hold' : 'they hold'} more of the strongest hands (${na > 0 ? '+' : '-'}${pct(Math.abs(na))} nut advantage)` : '';
      out.push({ kind: 'range', text: `This board favours ${f.RA >= 0.5 ? 'your' : 'their'} range: ${pct(Math.max(f.RA, 1 - f.RA))} vs ${pct(Math.min(f.RA, 1 - f.RA))} equity${nut}.` });
    }
    if (tex) {
      const freq = fin(f.betFreq) ? f.betFreq : fin(f.F) ? f.F : null;
      const sizeText = bet && freq != null ? `: the range bets ${bet.sizeLabel || 'small'} about ${pct(freq)} of the time` : '';
      out.push({ kind: 'board', text: `${cap(tex.description || `${tex.label} board`)} (wetness ${r2(tex.wetness)})${sizeText}.` });
    }
    if (bet && fin(bet.sizeFrac) && bet.sizeFrac > 0) {
      const s = bet.sizeFrac;
      out.push({ kind: 'math', text: `A ${pct(s)} pot bet needs ${pct(s / (1 + s))} folds to profit as a pure bluff; a balanced river range at this size is ${pct((1 + s) / (1 + 2 * s))} value to ${pct(s / (1 + 2 * s))} bluffs.` });
    }
  }
  if (hand.blockers.length) out.push({ kind: 'blockers', text: hand.blockers[0] });
  if (hand.outs && hand.outs.count > 0 && hand.outs.count <= 20) {
    out.push({ kind: 'math', text: `${hand.outs.count} outs: ${pct(hand.outs.next)} to improve on the next card${fin(hand.outs.byRiver) ? `, ${pct(hand.outs.byRiver)} by the river` : ''}.` });
  }
  if (o.mode === 'exploit' && exploit && Array.isArray(exploit.notes)) for (const n of exploit.notes.slice(0, 2)) out.push({ kind: 'exploit', text: n.text });
  if (sc.nOpp > 1) out.push({ kind: 'range', text: `${sc.nOpp + 1}-way pot: equities multiply the heads-up shares (an approximation), and bluffs get through less often.` });
  return out;
}

// ------------------------------------------------------------------------------------------------ assembly

/** +-1 sigma EV band of an action (see the header). */
function evBand(a, core, S) {
  if (!fin(a.ev)) return null;
  if (a.type === 'fold') return [0, 0];
  const pre = core.street === 'preflop';
  if (pre && core.baseSource === 'NASH_HU' && (a.type === 'allin' || a.type === 'call')) return [a.ev - 0.0005 * S.bb, a.ev + 0.0005 * S.bb];
  const sE = COACH.sigmaE[core.street] ?? 0.04;
  const p = a.parts || {};
  const R = fin(p.realization) ? p.realization : core.realization || 1;
  const P = S.pot;
  let dE;
  let dF = 0;
  if (a.type === 'check') dE = R * P;
  else if (a.type === 'call') dE = R * (P + S.callAmount);
  else {
    const A = Math.max(0, (a.to || 0) - S.heroBet);
    const Cv = Math.max(0, (a.to || 0) - S.currentBet);
    const f = fin(p.foldEquity) ? p.foldEquity : 0.4;
    const e = fin(p.equityWhenCalled) ? p.equityWhenCalled : 0.5;
    const potCalled = fin(p.potIfCalled) ? p.potIfCalled : P + A + Cv;
    dE = (1 - f) * R * potCalled;
    dF = P - (e * R * potCalled - A);
  }
  let hw = Math.sqrt((sE * dE) ** 2 + (COACH.sigmaF * dF) ** 2);
  if (pre && core.baseSource === 'JAMFOLD_APPROX' && (a.type === 'allin' || a.type === 'call')) hw = Math.max(hw, 0.1 * S.bb);
  if (core.source === 'RIVER_SOLVER' && core.solver) hw = Math.min(hw, Math.max(0.01, core.solver.expl || 0) * P + 0.02 * dE);
  return [a.ev - hw, a.ev + hw];
}

/** Final action objects: the mix first (canonical order), then the alternatives; freqs sum exactly to 1. */
function finishActions(list, core, S) {
  const sorted = list.slice().sort((x, y) => (y.freq > 0) - (x.freq > 0) || ORDER[x.type] - ORDER[y.type] || (x.to || 0) - (y.to || 0));
  const out = sorted.map((a) => {
    const b = { type: a.type };
    if (AGGR.has(a.type) && fin(a.to)) b.to = a.to;
    if (a.sizeLabel) b.sizeLabel = a.sizeLabel;
    if (fin(a.sizeFrac)) b.sizeFrac = a.sizeFrac;
    else if (b.to != null && S.pot > 0) b.sizeFrac = (b.to - S.heroBet) / S.pot;
    b.freq = a.freq > 0 ? a.freq : 0;
    b.ev = fin(a.ev) ? a.ev : null;
    b.evBB = fin(a.ev) ? a.ev / S.bb : null;
    const band = evBand(a, core, S);
    b.evLow = band ? band[0] : null;
    b.evHigh = band ? band[1] : null;
    if (fin(a.evApprox)) b.evApprox = a.evApprox; // rough estimate of an action outside the jam/fold model
    if (a.parts) b.parts = { ...a.parts };
    return b;
  });
  const live = out.filter((a) => a.freq > 0);
  if (!live.length && out.length) out[0].freq = 1;
  else {
    const s = live.reduce((t, a) => t + a.freq, 0);
    for (const a of live) a.freq /= s;
    // put the rounding residue on the largest entry so that the sum is 1 to machine precision
    const big = live.reduce((x, y) => (y.freq > x.freq ? y : x), live[0]);
    big.freq += 1 - live.reduce((t, a) => t + a.freq, 0);
  }
  return out;
}

const pickRecommended = (actions) => actions.reduce((b, a) => (a.freq > b.freq ? a : b), actions[0]);

/**
 * Highest EV among the actions the strategy plays (freq > 0): the yardstick of the grading and of the EV-lost totals.
 * Zero-frequency alternatives (other sizes, an all-in the strategy never makes) only get simplified one-step prices,
 * so they are shown for comparison but never become the bar a decision is measured against. When a played action
 * has no EV estimate (detail 'fast' preflop): the recommended action.
 */
function pickBestEV(actions) {
  if (actions.some((a) => a.freq > 0 && !fin(a.ev))) return pickRecommended(actions);
  const played = actions.filter((a) => a.freq > 0 && fin(a.ev));
  const withEv = played.length ? played : actions.filter((a) => fin(a.ev));
  if (!withEv.length) return pickRecommended(actions);
  return withEv.reduce((b, a) => (a.ev > b.ev + 1e-9 || (Math.abs(a.ev - b.ev) <= 1e-9 && a.freq > b.freq) ? a : b), withEv[0]);
}

/**
 * Confidence of a chart answer (COACH-9): the one-step preflop EV estimate is not what the chart is built from (it
 * disagrees with the opening charts both ways), so a pure chart play (>= 90% one kind of action) is 'high' and a
 * mixed one 'medium', whatever the estimate says.
 */
function chartConfidence(actions) {
  const by = new Map();
  for (const a of actions) if (a.freq > 0) by.set(family(a.type), (by.get(family(a.type)) || 0) + a.freq);
  return Math.max(0, ...by.values()) >= 0.9 ? 'high' : 'medium';
}

/** 'high' if the best EV beats the best other kind of action by > 3% pot and > 2 SE; 'low' within 1% or thin data. */
function confidenceOf(actions, S, thin) {
  if (thin) return 'low';
  const withEv = actions.filter((a) => fin(a.ev));
  if (withEv.length < 2) return 'medium';
  const best = withEv.reduce((b, a) => (a.ev > b.ev ? a : b), withEv[0]);
  const others = withEv.filter((a) => family(a.type) !== family(best.type));
  if (!others.length) return 'medium';
  const next = others.reduce((b, a) => (a.ev > b.ev ? a : b), others[0]);
  const gap = best.ev - next.ev;
  const se = (a) => (fin(a.evHigh) && fin(a.evLow) ? (a.evHigh - a.evLow) / 2 : 0);
  const sd = Math.sqrt(se(best) ** 2 + se(next) ** 2);
  const pot = Math.max(S.pot, S.bb);
  if (gap > 0.03 * pot && gap > 2 * sd) return 'high';
  if (gap < 0.01 * pot) return 'low';
  return 'medium';
}

/**
 * The bet the hero faces this street (COACH-5): the last bet or raise, as the chips its maker added (`add`) on top of
 * the pot before it, so alpha = add / (potBefore + add) is how often that bet must win at once to break even as a
 * bluff, and the players still answering it share the defence: each defends 1 - alpha^(1/n) (the postflop model's
 * rule). Null when nothing was bet voluntarily: preflop with only blinds and limps in there is a price to limp but
 * no bet to defend against.
 */
function betFaced(view, S) {
  if (!(S.toCall > 0)) return null;
  let sc;
  try {
    sc = streetContext(view, view.seat);
  } catch {
    return null;
  }
  const e = sc.lastAggressive;
  if (!e || e.player === view.seat || !(e.amount > 0) || !fin(e.potBefore) || e.potBefore <= 0) return null;
  const alpha = e.amount / (e.potBefore + e.amount);
  const defenders = Math.max(1, (sc.active || []).filter((s) => s !== e.player).length);
  return { by: e.player, add: e.amount, potBefore: e.potBefore, s: e.amount / e.potBefore, alpha, defenders, mdf: defenders > 1 ? 1 - Math.pow(alpha, 1 / defenders) : 1 - alpha };
}

function keyNumbersOf(view, S, core, actions) {
  const e = core.hand.equity.vsRange;
  const faced = betFaced(view, S);
  // unopened preflop (blinds and limps only): the decision is open or fold, so there are no pot odds or MDF to show
  const unopened = S.toCall > 0 && !faced && core.street === 'preflop';
  const priced = S.toCall > 0 && !unopened;
  const kn = {
    potOdds: priced ? `${(S.pot / Math.max(1e-9, S.callAmount)).toFixed(1)} : 1` : null,
    requiredEquity: priced ? S.required : null,
    mdf: faced ? faced.mdf : null,
    defenders: faced ? faced.defenders : null,
    betFaced: faced ? { by: faced.by, add: faced.add, potBefore: faced.potBefore } : null,
    unopened,
    bluffBreakEven: null,
    equilibriumBluffShare: null,
    valueToBluff: null,
    spr: core.street === 'preflop' ? null : core.spot.spr,
    effStackBB: S.effBB,
    equity: fin(e) ? e : null,
    realizedEquity: fin(e) ? e * (core.realization || 1) : null,
    impliedOddsNeeded: priced && fin(e) ? impliedOddsNeeded(S.pot, S.callAmount, e) : null,
  };
  // the bet behind the bluff/value ratios: the bet we face, else our most frequent bet (s = chips added / pot before)
  let s = null;
  if (faced) s = faced.s;
  else if (!priced) {
    const bets = actions.filter((a) => AGGR.has(a.type) && fin(a.sizeFrac)).sort((x, y) => y.freq - x.freq);
    if (bets.length) s = bets[0].sizeFrac;
  }
  if (fin(s) && s > 0) {
    kn.bluffBreakEven = s / (1 + s);
    // the bluff share that leaves the caller indifferent is the equity the call needs (our blind money in the pot
    // makes the call cheaper than s alone says)
    const b = faced ? S.required : s / (1 + 2 * s);
    kn.equilibriumBluffShare = b;
    kn.valueToBluff = b > 0 ? `${((1 - b) / b).toFixed(1)} : 1` : null;
  }
  if (core.pushFold) {
    const pf = core.pushFold;
    kn.pushFold = { stackBB: pf.stackBB, jamPct: pf.jamPct, handMarginBB: pf.handMarginBB, flipStackBB: pf.flipStackBB, source: pf.source, kind: pf.kind };
  }
  return kn;
}

/**
 * ICM facts with ctx.icm: the bubble factor against the biggest live opponent and, facing a bet, the required
 * equity BF c / (P + BF c) (chips lost count BF times as much as chips won).
 */
function icmNumbers(view, S, o) {
  if (!o.icm || !S.live.length) return null;
  try {
    const stacks = view.players.map((p) => (p.stack || 0) + (p.contributed || 0));
    const vill = S.live.reduce((b, p) => ((p.stack || 0) + (p.bet || 0) > (b.stack || 0) + (b.bet || 0) ? p : b), S.live[0]);
    const bf = bubbleFactor(stacks, o.icm.payouts, view.seat, vill.id);
    if (!fin(bf)) return null;
    const out = { bubbleFactor: bf, vs: vill.id };
    if (S.toCall > 0) out.requiredEquity = (bf * S.callAmount) / (S.pot + bf * S.callAmount);
    return out;
  } catch {
    return null;
  }
}

/**
 * The clear-loser trim. The postflop heuristic picks one bet or raise size for its whole betting range and hands it
 * to bluffs and medium hands too, so a single hand can get a bet that the coach's own one-step estimate prices far
 * below checking, calling or folding (an 86% jam with five-high). A bet or raise that loses more than
 * max(10% of the pot, 2x its EV band) against the best passive play gives up part of its frequency to that play (all
 * of it once the loss is a further 20% of the pot beyond that margin), so the mix keeps the near-break-even bluffs a
 * balanced range needs and drops the clear losers. What is left of a trimmed action below the merge threshold goes
 * too. It runs on the heuristic's mix in the lens on screen, detail 'full' only: charts, push/fold solutions, the
 * river solver and the bots (detail 'fast') are left alone. Every size is priced by one rule (postflop.js
 * pricingDefence), so a size next to a trimmed one is priced, and graded, about the same.
 * Mutates `actions`; returns the frequency it moved (0 when none). Exported for the tests.
 */
export function trimLosingAggression(actions, S, bandCore) {
  const pot = Math.max(S.pot, S.bb);
  const passives = actions.filter((a) => !AGGR.has(a.type) && fin(a.ev));
  if (!passives.length) return 0;
  const best = passives.reduce((b, a) => (a.ev > b.ev ? a : b));
  let moved = 0;
  for (const a of actions) {
    if (!AGGR.has(a.type) || !(a.freq > 0) || !fin(a.ev)) continue;
    const b = evBand(a, bandCore, S);
    const band = b ? (b[1] - b[0]) / 2 : 0;
    const margin = Math.max(0.1, (2 * band) / pot);
    const loss = (best.ev - a.ev) / pot;
    if (!(loss > margin)) continue;
    let k = clamp((loss - margin) / 0.2, 0, 1);
    if (a.freq * (1 - k) < COACH.mergeBelow) k = 1;
    best.freq += k * a.freq;
    moved += k * a.freq;
    a.freq *= 1 - k;
  }
  return moved;
}

function assemble(view, S, o, core) {
  const actions = finishActions(core.actions, core, S);
  const warnings = core.warnings.slice();
  if (core.baseSource !== 'NASH_HU') warnings.push('EVs are model estimates, not solver values');
  if (o.icm) warnings.push('Chip-EV advice: ICM pressure near the money is not modelled');
  if (S.nOpp > 1 && core.street !== 'preflop' && !warnings.some((w) => /multiway/.test(w))) warnings.push('multiway: equities use an independence approximation');
  // reasons: 3-7, deduplicated, most decisive first
  const reasons = [];
  const seen = new Set();
  for (const r of core.reasons) {
    if (!r || !r.text || seen.has(r.text)) continue;
    seen.add(r.text);
    reasons.push({ kind: r.kind || 'math', text: r.text });
  }
  const spr = core.street !== 'preflop' && fin(core.spot.spr) ? ` (SPR ${r2(core.spot.spr)})` : '';
  const fillers = [
    { kind: 'math', text: `Pot ${fmtBB(S.pot, S.bb)}, effective stack ${r2(S.effBB)}bb${spr}.` },
    { kind: 'range', text: `${core.spot.ip ? 'In position' : 'Out of position'} against ${S.nOpp} opponent${S.nOpp === 1 ? '' : 's'}${POT_TYPE_TEXT[core.spot.potType] ? ` in a ${POT_TYPE_TEXT[core.spot.potType]}` : ''}.` },
    { kind: 'hand', text: `${core.hand.handClass}: ${core.hand.made}.` },
  ];
  for (const f of fillers) if (reasons.length < 3 && !seen.has(f.text)) reasons.push(f);
  const kn = keyNumbersOf(view, S, core, actions);
  const icm = icmNumbers(view, S, o);
  if (icm) kn.icm = icm;
  let exploit;
  if (core.exploit) {
    exploit = {
      actions: o.mode === 'exploit' ? actions : null, // the exploit lens shows exactly advice.actions
      baselineActions: core.exploit.baselineActions ? finishActions(core.exploit.baselineActions, { ...core, source: core.baseSource }, S) : null,
      lambda: core.exploit.lambda,
      strength: core.exploit.strength,
      notes: core.exploit.notes || [],
    };
  }
  const thin = core.ranges ? core.ranges.villains.some((v) => fin(v.ess) && v.ess < 20) : false;
  const recommended = pickRecommended(actions);
  const bestEV = pickBestEV(actions);
  // The mix and the one-step EV estimate can disagree (a chart fold the estimate likes, a balancing bluff): say why.
  // Only a gap beyond the estimate's own uncertainty counts, i.e. the EV bands do not overlap (the grading's rule).
  let conflict = false;
  if (recommended && bestEV && fin(recommended.ev) && fin(bestEV.ev) && family(recommended.type) !== family(bestEV.type)) {
    const gap = bestEV.ev - recommended.ev;
    const beyondBands = !(fin(bestEV.evLow) && fin(recommended.evHigh)) || bestEV.evLow > recommended.evHigh;
    if (beyondBands && gap > Math.max(0.01 * S.pot, 0.02 * S.bb)) {
      conflict = true;
      const why = core.baseSource === 'CHART'
        ? 'the chart comes from solver outputs, while the estimate ignores later streets and simplifies the replies, so the chart is the better guide'
        : core.street === 'preflop'
          ? 'the strategy plays a range, and the estimate prices this hand alone with simplified replies'
          : 'the range strategy mixes some hands into each action to stay balanced (bluffs, traps), while the estimate prices this hand alone';
      warnings.push(`The one-step EV estimate prefers ${verbOf(bestEV, S.bb)} by ${r2(gap / S.bb)}bb, but the strategy plays ${verbOf(recommended, S.bb)}: ${why}.`);
    }
  }
  const advice = {
    source: core.source,
    baseSource: core.baseSource,
    spot: core.spot,
    hand: core.hand,
    ranges: core.ranges,
    actions,
    recommended,
    bestEV,
    confidence: core.source === 'CHART' ? chartConfidence(actions) : conflict ? 'low' : confidenceOf(actions, S, thin),
    keyNumbers: kn,
    reasons: reasons.slice(0, 7),
    warnings,
    bigBlind: S.bb,
    heroSeat: view.seat,
    street: view.street,
    legal: { ...view.legal },
    mode: o.mode,
    lambda: o.lambda,
    detail: o.detail,
    gradeInfo: { ...core.gradeInfo, potChips: S.pot, equity: core.hand.equity.vsRange, canCheck: S.canCheck, source: core.baseSource, heroBet: S.heroBet, currentBet: S.currentBet, toCall: S.toCall },
  };
  if (exploit) advice.exploit = exploit;
  if (core.chart) advice.chart = core.chart;
  return advice;
}

function emptyAdvice(view, o, why) {
  const v = view && typeof view === 'object' ? view : {};
  const bb = v.bigBlind > 0 ? v.bigBlind : 1;
  return {
    source: 'HEURISTIC',
    baseSource: 'HEURISTIC',
    spot: { street: v.street || '', kind: 'other', label: `No decision: ${why}`, heroPos: v.position || '', villains: [], potType: '', playersInHand: 0, ip: false, initiative: false, effStackBB: null, potBB: (v.pot || 0) / bb, toCallBB: 0, spr: null, board: null },
    hand: { cards: Array.isArray(v.hole) ? v.hole.slice() : [], handClass: '', made: '', tier: '', draws: [], outs: null, equity: { vsRange: null, se: 0, vsRandom: null }, equityVs: '', percentileInRange: null, blockers: [] },
    ranges: null,
    actions: [],
    recommended: null,
    bestEV: null,
    confidence: 'low',
    keyNumbers: {},
    reasons: [{ kind: 'math', text: `No advice: ${why}.` }],
    warnings: [why],
    bigBlind: bb,
    heroSeat: v.seat ?? -1,
    street: v.street || '',
    legal: v.legal ? { ...v.legal } : null,
    mode: o.mode,
    lambda: o.lambda,
    detail: o.detail,
    gradeInfo: { kind: 'none' },
  };
}

/** Last-resort advice after an internal error: check when free, otherwise fold. */
function fallbackAdvice(view, o, err) {
  const msg = err && err.message ? err.message : String(err);
  try {
    const L = view.legal;
    const adv = emptyAdvice(view, o, `internal error (${msg})`);
    if (!L) return adv;
    const bb = view.bigBlind > 0 ? view.bigBlind : 1;
    const type = (L.canCheck ?? !(L.toCall > 0)) ? 'check' : 'fold';
    const a = { type, freq: 1, ev: 0, evBB: 0, evLow: null, evHigh: null };
    adv.actions = [a];
    adv.recommended = a;
    adv.bestEV = a;
    adv.reasons = [
      { kind: 'math', text: `The coach failed on this spot (${msg}); it defaults to ${type}.` },
      { kind: 'math', text: `Pot ${fmtBB(view.pot || 0, bb)}, ${L.toCall > 0 ? `${fmtBB(L.toCall, bb)} to call` : 'nothing to call'}.` },
      { kind: 'range', text: 'No range information is available for this decision.' },
    ];
    adv.spot.label = `${view.position || ''} · ${view.street} · fallback`;
    return adv;
  } catch {
    return emptyAdvice(view, o, 'internal error');
  }
}

// ------------------------------------------------------------------------------------------------ grading

const GRADES = ['best', 'in-mix', 'fine', 'inaccuracy', 'mistake', 'blunder'];

function normaliseChosen(chosen, legal) {
  const t = chosen && chosen.type;
  if (t === 'fold') return { kind: 'fold' };
  if (t === 'check' || t === 'call') return { kind: legal.toCall > 0 ? 'call' : 'check' };
  if (t === 'bet' || t === 'raise' || t === 'allin') {
    if (legal.canRaise === false) return { kind: legal.toCall > 0 ? 'call' : 'check' };
    const to = fin(chosen.amount) && t !== 'allin' ? chosen.amount : legal.maxRaiseTo;
    return { kind: 'aggressive', to: fin(legal.maxRaiseTo) ? Math.min(to, legal.maxRaiseTo) : to };
  }
  return { kind: 'fold' };
}

function chosenWords(c, legal, bb) {
  if (c.kind !== 'aggressive') return c.kind;
  if (fin(legal.maxRaiseTo) && c.to >= legal.maxRaiseTo) return 'all-in';
  return `${legal.isBet ? 'bet' : 'raise to'} ${fmtBB(c.to, bb)}`;
}

/** EV of a raise-to amount from the aggressive candidates (linear between neighbouring sizes). */
function interpolateEV(cands, to, field = 'ev') {
  const pts = cands.filter((a) => fin(a[field]) && fin(a.to)).sort((x, y) => x.to - y.to);
  if (!pts.length) return null;
  if (to <= pts[0].to) return pts[0][field];
  for (let k = 1; k < pts.length; k++) {
    if (to <= pts[k].to) {
      const a = pts[k - 1];
      const b = pts[k];
      return a[field] + ((to - a.to) / Math.max(1e-9, b.to - a.to)) * (b[field] - a[field]);
    }
  }
  return pts[pts.length - 1][field];
}

/**
 * Grade the action the user took (as applied by the engine) against the advice:
 *   - folding when checking was free: 'blunder'
 *   - in the mix (>= 10%): 'best' (the most frequent or the highest-EV action) or 'in-mix'
 *   - push/fold spots: EV loss in bb: < 0.05 fine, < 0.25 inaccuracy, < 1 mistake, else blunder (preflop.js's solver EVs;
 *     exact in heads-up)
 *   - preflop chart spots, a hand outside the chart for that action: 'rings' by playability (the next 5% of hands:
 *     inaccuracy; farther: mistake; folding 85%+ equity or losing 2bb+ in the EV model: blunder)
 *   - everything else: EV loss as a share of the pot: < 3% fine, < 10% inaccuracy, < 30% mistake, else blunder;
 *     folding 85%+ equity: blunder
 *   Uncertainty: when the chosen action's evHigh reaches the best action's evLow, an EV-based grade is at worst
 *   'fine' (an amount between two listed sizes takes the band between theirs).
 *   Sizes: a bet or raise within 25% (of the chips it adds over a call) of a size the strategy plays is graded as
 *   that size; any other amount is graded as the nearest listed size, or by the EV between its two neighbours.
 */
export function gradeDecision(advice, chosen) {
  try {
    return gradeInner(advice, chosen);
  } catch (err) {
    return { chosen: chosen ? { ...chosen } : null, freqInMix: 0, evLoss: 0, evLossBB: 0, grade: 'fine', text: `Could not grade this decision (${err && err.message ? err.message : err}).`, matched: null };
  }
}

function gradeInner(advice, chosen) {
  const legal = (advice && advice.legal) || {};
  const bb = advice && advice.bigBlind > 0 ? advice.bigBlind : 1;
  const acts = advice && Array.isArray(advice.actions) ? advice.actions.filter((a) => a && typeof a === 'object') : [];
  const info = (advice && advice.gradeInfo) || { kind: 'ev' };
  const result = (grade, text, freqInMix, evLoss, matched) => ({
    chosen: chosen ? { ...chosen } : null,
    freqInMix,
    evLoss,
    evLossBB: evLoss / bb,
    grade,
    text,
    matched: matched ? { type: matched.type, to: matched.to, sizeLabel: matched.sizeLabel } : null,
  });
  if (!acts.length) return result('fine', 'No advice for this spot.', 0, 0, null);
  const c = normaliseChosen(chosen, legal);
  const words = chosenWords(c, legal, bb);
  const pot = fin(info.potChips) ? info.potChips : advice.spot && fin(advice.spot.potBB) ? advice.spot.potBB * bb : bb;

  // ---- match the chosen action to an advice action
  let match = null;
  let sameSize = true;
  const allIn = c.kind === 'aggressive' && fin(legal.maxRaiseTo) && c.to >= legal.maxRaiseTo;
  if (c.kind === 'aggressive') {
    const cands = acts.filter((a) => AGGR.has(a.type));
    if (allIn) match = cands.find((a) => a.type === 'allin') || cands.find((a) => a.to === c.to) || null;
    if (!match && cands.length) {
      // the same size: within 25% of the chips the advised raise adds over a call (at least one chip)
      const callTo = fin(info.currentBet) ? info.currentBet : (info.heroBet || 0) + (legal.toCall || 0);
      const near = (a) => Math.abs((a.to || 0) - c.to) <= Math.max(1, 0.25 * Math.max(1, (a.to || 0) - callTo));
      const closer = (b, a) => (Math.abs((a.to || 0) - c.to) < Math.abs((b.to || 0) - c.to) ? a : b);
      // A size the strategy plays wins over a nearer alternative that is only listed for comparison: a bet a few
      // chips off the coach's own size is that bet, whatever other sizes the EV table happens to show next to it.
      const played = allIn ? [] : cands.filter((a) => a.type !== 'allin' && (a.freq || 0) >= COACH.inMix && near(a));
      match = played.length ? played.reduce(closer) : cands.reduce(closer, cands[0]);
      sameSize = near(match);
      if (allIn && match.type !== 'allin' && match.to !== c.to) sameSize = false;
    }
    if (!match) sameSize = false;
  } else match = acts.find((a) => a.type === c.kind) || null;
  // preflop chart spots ignore the raise size, except that an all-in is not an open (and vice versa)
  const chartFamily = info.kind === 'chart' && c.kind === 'aggressive' && !allIn;
  let freqInMix;
  if (chartFamily) freqInMix = acts.filter((a) => AGGR.has(a.type) && a.type !== 'allin').reduce((s, a) => s + (a.freq || 0), 0);
  else if (c.kind === 'aggressive') freqInMix = match && sameSize ? match.freq || 0 : 0;
  else freqInMix = match ? match.freq || 0 : 0;

  // ---- EVs
  const best = advice.bestEV && fin(advice.bestEV.ev) ? advice.bestEV : pickBestEV(acts);
  let chosenEV = null;
  let chosenHigh = null; // the top of the chosen amount's EV band, when it lies between two listed sizes
  let approx = false;
  if (c.kind === 'fold') chosenEV = 0;
  else if (match && sameSize && fin(match.ev)) chosenEV = match.ev;
  else if (c.kind === 'aggressive') {
    // an amount between two listed sizes: its EV and its band lie between theirs, so one chip either side of a size's
    // 25% window does not change how its uncertainty is weighed
    const aggr = acts.filter((a) => AGGR.has(a.type));
    chosenEV = interpolateEV(aggr, c.to);
    chosenHigh = interpolateEV(aggr, c.to, 'evHigh');
  }
  if (!fin(chosenEV) && match && fin(match.evApprox)) {
    // an action outside the jam/fold model: graded with its rough estimate, and said so
    chosenEV = match.evApprox;
    approx = true;
  }
  const evLoss = fin(chosenEV) && best && fin(best.ev) ? Math.max(0, best.ev - chosenEV) : 0;
  const share = pot > 0 ? evLoss / pot : 0;
  const rec = advice.recommended || pickRecommended(acts);
  const vsBest = best ? verbOf(best, bb) : 'the best play';
  const lossText = evLoss > 0 ? ` and loses about ${r2(evLoss / bb)}bb (${pct(share)} of the pot) against ${vsBest}` : '';
  const chosenAct = c.kind === 'fold' ? acts.find((a) => a.type === 'fold') : sameSize ? match : null;
  const high = chosenAct && fin(chosenAct.evHigh) ? chosenAct.evHigh : !approx ? chosenHigh : null;
  const overlaps = !!(best && fin(high) && fin(best.evLow) && high >= best.evLow);

  // ---- grade
  if (c.kind === 'fold' && (info.canCheck || legal.canCheck)) {
    return result('blunder', 'Blunder: you folded when checking was free, giving up your share of the pot for nothing.', 0, Math.max(0, best && fin(best.ev) ? best.ev : 0), match);
  }
  if (freqInMix >= COACH.inMix) {
    const same = (a, b) => !!(a && b && a.type === b.type && (a.to ?? null) === (b.to ?? null));
    const isBest = chartFamily ? AGGR.has(rec.type) && rec.type !== 'allin' : same(match, rec) || same(match, best);
    const sizeNote = c.kind === 'aggressive' && match && match.to !== c.to && !allIn ? ` (the usual size is ${match.sizeLabel || fmtBB(match.to, bb)})` : '';
    const text = isBest
      ? `Best: ${words} is the recommended play (${pct(freqInMix)} of the time)${sizeNote}.`
      : `Good: ${words} is part of the mix (${pct(freqInMix)}); the most frequent play is ${verbOf(rec, bb)} (${pct(rec.freq)})${sizeNote}.`;
    return result(isBest ? 'best' : 'in-mix', text, freqInMix, evLoss, match);
  }
  const equity = fin(info.equity) ? info.equity : null;
  const ring = info.kind === 'chart' && info.rings ? (c.kind === 'fold' ? info.rings.fold : c.kind === 'aggressive' ? info.rings.aggressive : info.rings.passive) : 0;
  let grade;
  let why = '';
  let within = false; // a larger estimated loss, graded 'fine' only because the EV bands overlap
  if (info.kind === 'pushfold') {
    const lb = evLoss / bb;
    grade = lb < 0.05 ? 'fine' : lb < 0.25 ? 'inaccuracy' : lb < 1 ? 'mistake' : 'blunder';
    why = ` ${info.source === 'NASH_HU' ? 'Heads-up jam/fold Nash (exact).' : 'Jam/fold model (approximation).'}`;
    if (approx) {
      // outside the jam/fold model the loss is only a rough estimate: never worse than an inaccuracy
      why += ` ${cap(words)} is outside the jam/fold model, so its EV is only a rough estimate.`;
      if (grade === 'mistake' || grade === 'blunder') grade = 'inaccuracy';
    }
    if (grade !== 'fine' && overlaps) {
      grade = 'fine';
      within = true;
    }
  } else if (info.kind === 'chart' && ring > 0) {
    const hc = (advice.hand && advice.hand.handClass) || 'This hand';
    grade = ring <= 1 ? 'inaccuracy' : 'mistake';
    if (c.kind === 'fold') why = ring <= 1 ? ` ${hc} is near the bottom of the range that continues here.` : ` ${hc} is well inside the range that continues here.`;
    else why = ring <= 1 ? ` ${hc} is just outside the chart for this action (within the next 5% of hands).` : ` ${hc} is well outside the chart for this action.`;
    if ((c.kind === 'fold' && equity != null && equity >= 0.85) || evLoss >= 2 * bb) grade = 'blunder';
  } else {
    grade = share < 0.03 ? 'fine' : share < 0.1 ? 'inaccuracy' : share < 0.3 ? 'mistake' : 'blunder';
    if (c.kind === 'fold' && equity != null && equity >= 0.85) grade = 'blunder';
    else if (grade !== 'fine' && overlaps) {
      grade = 'fine';
      within = true;
    }
  }
  if (GRADES.indexOf(grade) < GRADES.indexOf('fine')) grade = 'fine';
  const text = within
    ? `Fine: ${words} is not in the mix (${pct(freqInMix)}). The estimate puts it about ${r2(evLoss / bb)}bb (${pct(share)} of the pot) behind ${vsBest}, which is within its uncertainty.${why}`
    : grade === 'fine'
      ? `Fine: ${words} is not in the mix (${pct(freqInMix)}) but the difference is small${lossText}.${why}`
      : `${cap(grade)}: ${words} is not part of the recommended mix${lossText}.${why}`;
  return result(grade, text, freqInMix, evLoss, match);
}
