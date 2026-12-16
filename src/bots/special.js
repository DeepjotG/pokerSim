// Special bot modules: everything that is not "the parametric policy with different numbers".
//
// A module is a plain object of optional hooks; src/bots/brain.js calls them in this order for every decision:
//   init(bot)                          -> plain JSON memory, stored at bot.mem.sp[name] (saved by saveState)
//   decide(view, bot, ctx, env)        -> decision | null   full override (gimmicks, jam-or-fold, desperate shoves)
//   advisorOpts(view, bot, ctx)        -> extra advise() options (advisor-engine bots: exploit mode, focus seat)
//   filter(advice, view, bot, ctx)     -> advice            post-filter on the near-optimal mix (leak trainers,
//                                                           the Learner's counter-strategies, push/fold at <= 15bb)
//   params(P, view, bot, ctx)          -> P'                parametric-policy parameters for this decision (tilt,
//                                                           moods, grudges, targets, personas, ICM ...)
//   observe(record, bot, table)        -> void              learn from a finished hand's PUBLIC record
//   state(bot)                         -> plain data        what the UI may show (mood, tilt level, reads ...)
//
// All memory lives in bot.mem (plain JSON), so saveState/loadState restore it exactly; randomness only comes from
// bot.rng; nothing reads the wall clock. Bots learn opponents' hole cards only from showdowns in public records.
//
// HONESTY: the optimal-family modules (nash, shark, leaks, adaptive) wrap src/strategy/advisor.js, a near-optimal
// approximation; exact Nash exists only for heads-up jam-or-fold. Everything else here is a deliberately simple,
// human-like rule set, not a solver.

import { handClass } from '../core/cards.js';
import { evaluate } from '../core/evaluator.js';
import { classifyHand, tierRank } from '../strategy/handinfo.js';
import { solveFirstIn, equityMatrix } from '../strategy/jamfold.js';
import { bubbleFactor } from '../strategy/icm.js';
import { ALL_CLASSES, comboCount } from '../core/ranges.js';
import { preflopSpot, preflopStrategy } from '../strategy/preflop.js';
import { getBot, DEFAULTS } from './catalog.js';
import { preflopInfo, effectiveStack, RANKINGS } from './policy.js';

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const pct = (x) => `${Math.round(x * 100)}%`;
const CLASS_IX = new Map(ALL_CLASSES.map((l, i) => [l, i]));
const EQ_PCT = RANKINGS.equity; // percentile of each class by equity vs a random hand (0 = best)

const ORDER = {
  2: ['SB', 'BB'],
  3: ['BTN', 'SB', 'BB'],
  4: ['CO', 'BTN', 'SB', 'BB'],
  5: ['HJ', 'CO', 'BTN', 'SB', 'BB'],
  6: ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
  7: ['UTG', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
  8: ['UTG', 'UTG+1', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
  9: ['UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
};

// =====================================================================================================
// Shared helpers
// =====================================================================================================

/**
 * A uniformly random legal action (used by the random bot and by `blunder`). Never folds when checking is free,
 * never raises after the 4th raise of a street (no endless raise wars); raise sizes are log-uniform.
 */
export function randomAction(view, rng, { maxRaises = 4 } = {}) {
  const L = view.legal;
  const opts = L.toCall > 0 ? ['fold', 'call'] : ['check'];
  if (L.canRaise && (view.raisesThisStreet || 0) < maxRaises) opts.push('raise');
  const t = rng.pick(opts);
  if (t !== 'raise') return { type: t };
  const lo = Math.max(1, L.minRaiseTo);
  const hi = Math.max(lo, L.maxRaiseTo);
  const to = clamp(Math.round(lo * Math.pow(hi / lo, rng.next())), lo, hi);
  return { type: to >= hi ? 'allin' : 'raise', amount: to };
}

/** Pick one action of an advice mix with the bot's RNG and turn it into an engine decision. */
export function sampleAdvice(advice, view, rng) {
  const acts = (advice && advice.actions) || [];
  if (!acts.length) return null;
  let total = 0;
  for (const a of acts) total += Math.max(0, a.freq || 0);
  if (!(total > 0)) return null;
  let r = rng.next() * total;
  let pick = acts[acts.length - 1];
  for (const a of acts) {
    r -= Math.max(0, a.freq || 0);
    if (r < 0) {
      pick = a;
      break;
    }
  }
  const mix = acts.map((a) => ({ type: a.type, to: a.to, freq: Math.round(((a.freq || 0) / total) * 1000) / 1000 }));
  const t = pick.type;
  const L = view.legal;
  const reason = reasonFor(advice, t, mix, L);
  let d;
  if (t === 'bet' || t === 'raise') d = { type: 'raise', amount: pick.to };
  else if (t === 'allin') d = L.canRaise ? { type: 'allin', amount: L.maxRaiseTo } : { type: L.toCall > 0 ? 'call' : 'check' };
  else d = { type: t };
  return { ...d, reason, tag: `mix:${t}`, mix };
}

const family = (t) => (t === 'bet' || t === 'raise' || t === 'allin' ? 'agg' : t);

/**
 * The reason a bot shows for the action it sampled, never one that names another action: a module's reason
 * (kind 'bot') when it covers that action (`types`); the advisor's explanation when the action is the main line
 * of the mix (the exploit note when the exploit changed the main line); otherwise the share of the mix it is.
 */
function reasonFor(advice, t, mix, L) {
  const rs = (advice && advice.reasons) || [];
  for (const r of rs) if (r && r.kind === 'bot' && r.text && (!r.types || r.types.includes(t))) return r.text;
  const words = { fold: 'Folds', check: 'Checks', call: 'Calls', agg: L && L.toCall > 0 ? 'Raises' : 'Bets' };
  const topOf = (list) => (list || []).reduce((b, a) => (!b || (a.freq || 0) > (b.freq || 0) ? a : b), null);
  const top = topOf(mix);
  const own = rs.filter((r) => r && r.kind !== 'bot' && r.text);
  if (top && family(top.type) === family(t)) {
    const base = topOf(advice.exploit && advice.exploit.baselineActions);
    const changed = base && family(base.type) !== family(top.type);
    const note = changed && own.find((r) => r.kind === 'exploit');
    if (note) return note.text;
    if (!changed && own.length) return own[0].text;
    return `${words[family(t)] || 'Plays'}: the main line of its mix here`;
  }
  const share = mix.filter((a) => family(a.type) === family(t)).reduce((x, a) => x + (a.freq || 0), 0);
  return `${words[family(t)] || 'Plays'} as the ${pct(share)} part of its mix here (mostly ${(words[family(top && top.type)] || 'plays').toLowerCase()})`;
}

/** Move a share `x` (0..1) of every continuing action to folding (adds a fold when the mix had none). */
function foldMore(advice, x, why) {
  if (!(x > 1e-9)) return advice;
  const acts = (advice.actions || []).map((a) => ({ ...a }));
  let f = acts.find((a) => a.type === 'fold');
  if (!f) {
    f = { type: 'fold', freq: 0 };
    acts.push(f);
  }
  let moved = 0;
  for (const a of acts) {
    if (a === f) continue;
    const m = (a.freq || 0) * Math.min(1, x);
    a.freq -= m;
    moved += m;
  }
  if (moved <= 1e-9) return advice;
  f.freq += moved;
  return withReason({ ...advice, actions: acts }, why, ['fold']);
}

const OVERFOLD = new Map(); // spot signature + factor -> extra fold share per class
/**
 * Preflop over-folding, weakest hands first: the spot's near-optimal strategy over all 169 classes (combo-weighted)
 * folds a share F; the weakest continuing classes (by equity vs a random hand) fold too until the share reaches
 * min(cap, factor x F). Returns the extra fold share (0..1 of its continuing frequency) of each class.
 */
function overfoldShares(spot, factor, cap) {
  const key = spot && spot.sig ? `${spot.sig}|${factor}|${cap}` : null;
  if (key && OVERFOLD.has(key)) return OVERFOLD.get(key);
  const st = preflopStrategy(spot);
  const n = ALL_CLASSES.length;
  let tot = 0;
  let F = 0;
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    w[i] = comboCount(ALL_CLASSES[i]);
    tot += w[i];
    F += w[i] * st.fold[i];
  }
  F /= tot;
  let need = (Math.min(cap, factor * F) - F) * tot;
  const out = new Float64Array(n);
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => EQ_PCT[b] - EQ_PCT[a]); // weakest first
  for (const i of order) {
    if (need <= 1e-9) break;
    const cont = w[i] * (1 - st.fold[i]);
    if (cont <= 1e-9) continue;
    const take = Math.min(1, need / cont);
    out[i] = take;
    need -= take * cont;
  }
  if (key) {
    if (OVERFOLD.size > 500) OVERFOLD.delete(OVERFOLD.keys().next().value);
    OVERFOLD.set(key, out);
  }
  return out;
}

/** Scale the fold frequency of an advice mix by `factor` (other actions shrink proportionally). */
function scaleFold(advice, factor, why) {
  const acts = advice.actions || [];
  const f = acts.find((a) => a.type === 'fold');
  if (!f || !(f.freq > 0) || f.freq >= 1) return advice;
  const nf = Math.min(1, f.freq * factor);
  const k = (1 - nf) / (1 - f.freq);
  return withReason({ ...advice, actions: acts.map((a) => (a === f ? { ...a, freq: nf } : { ...a, freq: a.freq * k })) }, why, ['fold']);
}

/**
 * Move a share of the frequency of actions matching `from` to the first action matching `to`. The reason explains
 * the action the frequency moved to (or `types`).
 */
function moveFreq(advice, from, to, share, why, types = null) {
  const acts = (advice.actions || []).map((a) => ({ ...a }));
  const target = acts.find(to);
  if (!target) return advice;
  let moved = 0;
  for (const a of acts) {
    if (a === target || !from(a)) continue;
    const m = (a.freq || 0) * share;
    a.freq -= m;
    moved += m;
  }
  if (moved <= 1e-9) return advice;
  target.freq += moved;
  return withReason({ ...advice, actions: acts }, why, types || (family(target.type) === 'agg' ? ['bet', 'raise', 'allin'] : [target.type]));
}

/** Prepend a bot reason; `types` limits it to the actions it explains (e.g. a leak's folds). */
function withReason(advice, text, types = null) {
  const r = types ? { kind: 'bot', text, types } : { kind: 'bot', text };
  return { ...advice, reasons: [r, ...((advice && advice.reasons) || [])] };
}

const isAggressive = (a) => a.type === 'bet' || a.type === 'raise' || a.type === 'allin';
/** Predicate matching action `b` in a copied action list (moveFreq copies the actions, so never compare objects). */
const sameAs = (b) => (a) => a.type === b.type && a.to === b.to;
const smallestBet = (advice) => {
  let best = null;
  for (const a of advice.actions || []) if ((a.type === 'bet' || a.type === 'raise') && (!best || a.to < best.to)) best = a;
  return best;
};

/** The small blind in big blinds (from the 'post' events; 0.5 when it cannot be read). */
function smallBlindBB(view) {
  for (const e of view.events || []) if (e.type === 'post' && e.kind === 'sb' && e.amount > 0) return Math.min(1, e.amount / view.bigBlind);
  return 0.5;
}

/** Seat's chips at the start of the hand (stack + everything it has put in so far). */
const startChips = (p) => p.stack + (p.contributed || 0);

/** Players still in the hand (not folded), excluding `seat`. */
const liveOpponents = (view) => view.players.filter((p) => p.inHand && !p.folded && p.id !== view.seat);

/** Net result of `seat` in a public record (chips). */
const netOf = (rec, seat) => (rec.result && rec.result.net ? rec.result.net[seat] || 0 : 0);

/** Did `seat` bet or raise on the river in this record? */
function riverAggressor(rec, seat) {
  return (rec.events || []).some((e) => e.type === 'action' && e.street === 'river' && e.player === seat && (e.action === 'bet' || e.action === 'raise'));
}

/** Showdown hand classification of `seat`, or null when its cards were not shown. */
function shownHand(rec, seat) {
  const h = rec.holes && rec.holes[seat];
  if (!h || h.length !== 2 || !rec.board || rec.board.length < 3) return null;
  return classifyHand(h, rec.board);
}

/** Did `seat` voluntarily put money in preflop? */
function vpipIn(rec, seat) {
  return (rec.events || []).some((e) => e.type === 'action' && e.street === 'preflop' && e.player === seat && (e.action === 'call' || e.action === 'raise' || e.action === 'bet'));
}

/** Beta-posterior helpers with exponential forgetting (the Learner's and the Shark's memory). */
const beta = () => ({ k: 0, n: 0 });
function betaAdd(b, hit, decay) {
  b.k = b.k * decay + (hit ? 1 : 0);
  b.n = b.n * decay + 1;
}
/** Posterior mean and 90% credible half-width with a prior of strength n0 at `norm`. */
function betaRead(b, norm, n0 = 10) {
  const a = b.k + norm * n0;
  const c = b.n - b.k + (1 - norm) * n0;
  const m = a / (a + c);
  const sd = Math.sqrt((m * (1 - m)) / (a + c + 1));
  return { mean: m, lo: m - 1.645 * sd, hi: m + 1.645 * sd, n: b.n };
}

/** Is the hero's river hand the absolute nuts (no possible opponent holding beats it)? */
export function isNuts(hole, board) {
  if (board.length < 5) return false;
  const me = evaluate([...hole, ...board]);
  const used = new Uint8Array(52);
  for (const c of hole) used[c] = 1;
  for (const c of board) used[c] = 1;
  const h = [0, 0, ...board];
  for (let a = 0; a < 52; a++) {
    if (used[a]) continue;
    h[0] = a;
    for (let b = a + 1; b < 52; b++) {
      if (used[b]) continue;
      h[1] = b;
      if (evaluate(h) > me) return false;
    }
  }
  return true;
}

// =====================================================================================================
// Gimmicks
// =====================================================================================================

const random = {
  decide(view, bot) {
    return { ...randomAction(view, bot.rng), reason: 'Clueless: picks a random legal action', tag: 'random' };
  },
};

const callbot = {
  decide(view) {
    return view.legal.toCall > 0 ? { type: 'call', reason: 'Always calls', tag: 'call' } : { type: 'check', reason: 'Always checks when it can', tag: 'check' };
  },
};

const raisebot = {
  decide(view) {
    const L = view.legal;
    if (L.canRaise && (view.raisesThisStreet || 0) < 4) {
      return { type: L.minRaiseTo >= L.maxRaiseTo ? 'allin' : 'raise', amount: L.minRaiseTo, reason: L.isBet ? 'Always bets (the minimum)' : 'Always raises (the minimum)', tag: 'raise' };
    }
    if (L.toCall > 0) return { type: 'call', reason: L.canRaise ? 'Four raises already this street: just calls' : 'Cannot raise: calls', tag: 'call' };
    return { type: 'check', reason: 'Cannot bet: checks', tag: 'check' };
  },
};

const jambot = {
  decide(view) {
    const L = view.legal;
    if (L.canRaise) return { type: 'allin', amount: L.maxRaiseTo, reason: 'Always all-in', tag: 'jam' };
    return L.toCall > 0 ? { type: 'call', reason: 'Always all-in: calls (a raise is impossible)', tag: 'call' } : { type: 'check', reason: 'Nothing to shove into: checks', tag: 'check' };
  },
};

const checkfold = {
  decide(view) {
    return view.legal.toCall > 0 ? { type: 'fold', reason: 'Never puts in a chip: folds', tag: 'fold' } : { type: 'check', reason: 'Checks (it never bets)', tag: 'check' };
  },
};

// =====================================================================================================
// Optimal family (advisor engine)
// =====================================================================================================

/** Preflop seat order of the hand (index 0 = first to act preflop) and start-of-hand stacks in bb. */
function tableOrder(view) {
  const pos = view.positions || {};
  const dealt = Object.keys(pos).length;
  const order = ORDER[dealt] || ORDER[9];
  const seats = new Array(order.length).fill(-1);
  for (const p of view.players) {
    const i = order.indexOf(pos[p.id]);
    if (i >= 0) seats[i] = p.id;
  }
  return { dealt, order, seats };
}

/**
 * Nash Shover: at 15bb or less it only jams or folds before the flop. First in it plays the jam/fold equilibrium of
 * src/strategy/jamfold.js (exact Nash heads-up, an independent-callers approximation multiway); everywhere else it
 * follows the near-optimal advice with every non-all-in raise or flat turned into a jam.
 */
const nash = {
  decide(view, bot) {
    if (view.street !== 'preflop') return null;
    const L = view.legal;
    const bb = view.bigBlind;
    const eff = effectiveStack(view) / bb;
    if (eff > 15 + 1e-9 || !L.canRaise) return null;
    const st = preflopInfo(view);
    if (st.raises > 0 || st.limpers.length || st.key === 'BB' || st.key === 'HU_BB') return null;
    const { dealt, seats } = tableOrder(view);
    const seatIdx = seats.indexOf(view.seat);
    if (seatIdx < 0) return null;
    const stacks = seats.map((s) => (s >= 0 ? startChips(view.players[s]) / bb : eff));
    const ante = (view.anteTotal || 0) / bb / Math.max(1, dealt);
    const sol = solveFirstIn(equityMatrix(), { nDealt: dealt, seatIdx, stacks, sb: smallBlindBB(view), bb: 1, ante });
    const cls = handClass(view.hole[0], view.hole[1]);
    const p = sol.jam[CLASS_IX.get(cls)] || 0;
    const jam = bot.rng.chance(p);
    const src = sol.source === 'NASH_HU' ? 'heads-up Nash' : 'jam/fold approximation';
    const mix = [
      { type: 'allin', freq: Math.round(p * 1000) / 1000 },
      { type: 'fold', freq: Math.round((1 - p) * 1000) / 1000 },
    ];
    if (jam) return { type: 'allin', amount: L.maxRaiseTo, reason: `Jams ${cls} at ${eff.toFixed(1)}bb (${src}: jams ${p >= 0.995 ? 'always' : pct(p)}; range ${(sol.jamPct * 100).toFixed(1)}%)`, tag: 'jam', mix };
    return { type: L.toCall > 0 ? 'fold' : 'check', reason: `Folds ${cls} at ${eff.toFixed(1)}bb (${src}: outside the ${(sol.jamPct * 100).toFixed(1)}% jam range)`, tag: 'fold', mix };
  },
  filter(advice, view) {
    if (view.street !== 'preflop') return advice;
    const L = view.legal;
    if (effectiveStack(view) / view.bigBlind > 15 + 1e-9 || !L.canRaise) return advice;
    // only jam or fold: raises become all-in; flats of a (non-all-in) raise become all-in too
    const facingRaise = L.toCall > 0 && view.currentBet > view.bigBlind;
    const acts = advice.actions || [];
    let jam = 0;
    const out = [];
    for (const a of acts) {
      if (a.type === 'raise' || a.type === 'bet' || a.type === 'allin' || (a.type === 'call' && facingRaise)) jam += a.freq || 0;
      else out.push(a);
    }
    if (jam <= 0) return advice;
    out.push({ type: 'allin', to: L.maxRaiseTo, freq: jam });
    return withReason({ ...advice, actions: out }, 'Push/fold depth: it only jams or folds');
  },
};

/** Shark: the near-optimal baseline bent toward every leak it can measure (advisor exploit mode, full strength). */
const shark = {
  advisorOpts() {
    return { mode: 'exploit', lambda: 1 };
  },
};

/**
 * Leak trainers: the near-optimal mix with exactly one labelled distortion (def.leak).
 *   turnOverfold   facing a turn bet, continuing hands fold more the weaker they are (about x1.7 folds)
 *   no3betBluff    facing a single raise, re-raises only with value hands (the rest of the raise frequency folds)
 *   bbOverfold     big blind vs a steal (CO/BTN/SB open, no callers), the weakest defenders fold: folds x1.6
 *   riverPassive   never bets or raises the river without the absolute nuts (checks / calls instead)
 *   calls3betsOOP  facing a 3-bet out of position after opening, 60% of the folds become calls
 */
const TURN_SPAN = 0.45; // turnOverfold: equity above the price at which it stops folding (tuned to about x2 folds)
const VALUE_3BET = { B8: 0.035, B7: 0.04, B6: 0.045, B5: 0.05, B4: 0.055, B3: 0.065, B2: 0.085, SB: 0.09, HU_SB: 0.12 };
const leak = {
  filter(advice, view, bot) {
    const L = view.legal;
    switch (bot.def.leak) {
      case 'turnOverfold': {
        if (view.street !== 'turn' || L.toCall <= 0) return advice;
        // weakest first: a continuing hand folds with a share that falls from 1 at the price to 0 at TURN_SPAN
        // above it (equity vs the bettor's range), so only strong hands keep calling or raising
        const e = advice.hand && advice.hand.equity ? advice.hand.equity.vsRange : null;
        const kn = advice.keyNumbers || {};
        const req = Number.isFinite(kn.requiredEquity) ? kn.requiredEquity : L.toCall / (view.pot + L.toCall);
        const why = 'Leak: folds to turn bets far too often; it continues only with strong hands';
        if (!Number.isFinite(e)) return scaleFold(advice, 2, why);
        return foldMore(advice, clamp((req + TURN_SPAN - e) / TURN_SPAN, 0, 1), why);
      }
      case 'bbOverfold': {
        if (view.street !== 'preflop' || L.toCall <= 0) return advice;
        const st = preflopInfo(view);
        const steal = st.kind === 'vsOpen' && !st.callers.length && (st.key === 'BB' || st.key === 'HU_BB') && ['B3', 'B2', 'SB', 'HU_SB'].includes(st.openerKey);
        if (!steal) return advice;
        // weakest first: the weakest defending classes fold until the big blind folds 1.6x as often as it should
        const spot = preflopSpot(view);
        const x = overfoldShares(spot, 1.6, 0.9)[CLASS_IX.get(handClass(view.hole[0], view.hole[1]))];
        return foldMore(advice, x, 'Leak: over-folds its big blind to steals (it defends only its stronger hands)');
      }
      case 'no3betBluff': {
        if (view.street !== 'preflop') return advice;
        const st = preflopInfo(view);
        if (st.raises !== 1 || st.kind === 'limpVsRaise') return advice;
        const cls = handClass(view.hole[0], view.hole[1]);
        const value = EQ_PCT[CLASS_IX.get(cls)] <= (VALUE_3BET[st.openerKey] ?? 0.06);
        if (value) return advice;
        return moveFreq(advice, isAggressive, (a) => a.type === 'fold', 1, 'Leak: it never 3-bets as a bluff');
      }
      case 'riverPassive': {
        if (view.street !== 'river' || isNuts(view.hole, view.board)) return advice;
        const passive = (a) => a.type === (L.toCall > 0 ? 'call' : 'check');
        if (!(advice.actions || []).some(isAggressive)) return advice;
        if (!(advice.actions || []).some(passive)) {
          const acts = (advice.actions || []).filter((a) => !isAggressive(a));
          const agg = (advice.actions || []).filter(isAggressive).reduce((s, a) => s + (a.freq || 0), 0);
          acts.push({ type: L.toCall > 0 ? 'call' : 'check', freq: agg });
          return withReason({ ...advice, actions: acts }, 'Leak: never bets or raises the river without the nuts');
        }
        return moveFreq(advice, isAggressive, passive, 1, 'Leak: never bets or raises the river without the nuts');
      }
      case 'calls3betsOOP': {
        if (view.street !== 'preflop' || L.toCall <= 0) return advice;
        const st = preflopInfo(view);
        if (st.kind !== 'vs3bet' || st.ip) return advice;
        return moveFreq(advice, (a) => a.type === 'fold', (a) => a.type === 'call', 0.6, 'Leak: flat-calls 3-bets out of position far too wide');
      }
      default:
        return advice;
    }
  },
};

/**
 * The Learner: near-optimal baseline, plus a model of the HERO (Beta posteriors with a ~150-hand half-life) and a
 * table of counter-strategies that switch on only when the 90% credible interval leaves the population norm.
 */
const LEARN_DECAY = Math.pow(0.5, 1 / 150);
const NORMS = { foldCbet: 0.45, foldTurn: 0.45, riverCall: 0.4, fold3b: 0.6, rfi: 0.24, limp: 0.06 };
const LEARN_TEXT = {
  foldCbet: ['folds too much to c-bets', 'never folds to c-bets'],
  foldTurn: ['folds too much to turn barrels', 'calls turn barrels too much'],
  riverCall: ['calls river bets too much', 'folds too much on the river'],
  fold3b: ['folds too much to 3-bets', 'rarely folds to 3-bets'],
  rfi: ['opens too wide', 'opens too tight'],
  limp: ['limps too much', 'never limps'],
};
// the same reads in the second person, for the "Read: you ..." reasons
const LEARN_YOU = {
  foldCbet: ['fold too much to c-bets', 'never fold to c-bets'],
  foldTurn: ['fold too much to turn barrels', 'call turn barrels too much'],
  riverCall: ['call river bets too much', 'fold too much on the river'],
  fold3b: ['fold too much to 3-bets', 'rarely fold to 3-bets'],
  rfi: ['open too wide', 'open too tight'],
  limp: ['limp too much', 'never limp'],
};
const COUNTER_TEXT = {
  foldCbet: ['c-bets every flop against you', 'stops c-bet bluffing against you'],
  foldTurn: ['barrels the turn against you', 'gives up turn bluffs against you'],
  riverCall: ['value-bets thinner and never bluffs the river against you', 'bluffs the river more against you'],
  fold3b: ['3-bets your opens light', 'stops 3-bet bluffing you'],
  rfi: ['defends and 3-bets wider against your opens', 'folds more against your opens'],
  limp: ['raises your limps', ''],
};

function heroSeatOf(bot, ctx) {
  const h = ctx && Number.isInteger(ctx.hero) ? ctx.hero : bot.table ? bot.table.hero : -1;
  return Number.isInteger(h) && h >= 0 && h !== bot.seat ? h : -1;
}

/** Reads of the hero that pass the credibility test: { key: +1 (above the norm) | -1 (below) }. */
function learnerReads(model) {
  const out = {};
  for (const k of Object.keys(NORMS)) {
    const r = betaRead(model[k], NORMS[k]);
    if (r.n < 8) continue;
    if (r.lo > NORMS[k] + 0.04) out[k] = 1;
    else if (r.hi < NORMS[k] - 0.04) out[k] = -1;
  }
  return out;
}

/** Update the hero model from one public record. */
function learnFromRecord(model, rec, hero) {
  const ev = (rec.events || []).filter((e) => e.type === 'action');
  const pos = rec.positions || {};
  const d = LEARN_DECAY;
  // preflop: RFI / limp opportunities, fold to 3-bet
  let raises = 0;
  let entered = 0;
  let opener = -1;
  let heroOpp = false;
  let lastPre = -1;
  const pre = ev.filter((e) => e.street === 'preflop');
  for (let i = 0; i < pre.length; i++) {
    const e = pre[i];
    if (e.player === hero && raises === 0 && entered === 0 && pos[hero] !== 'BB' && !heroOpp) {
      heroOpp = true;
      betaAdd(model.rfi, e.action === 'raise', d);
      betaAdd(model.limp, e.action === 'call', d);
    }
    if (raises === 2 && e.player === hero && opener === hero) betaAdd(model.fold3b, e.action === 'fold', d);
    if (e.action === 'call' || e.action === 'raise') entered++;
    if (e.action === 'raise') {
      raises++;
      if (raises === 1) opener = e.player;
      lastPre = e.player;
    }
  }
  // postflop: hero's response to the first bet of a street by another player
  const respond = (street, cond, key, hitOn) => {
    const st = ev.filter((e) => e.street === street);
    const firstBet = st.findIndex((e) => e.action === 'bet');
    if (firstBet < 0) return;
    const b = st[firstBet];
    if (b.player === hero || !cond(b)) return;
    const r = st.slice(firstBet + 1).find((e) => e.player === hero);
    if (!r) return;
    betaAdd(model[key], hitOn(r.action), d);
  };
  const flopBettor = (ev.find((e) => e.street === 'flop' && e.action === 'bet') || {}).player;
  respond('flop', (b) => b.player === lastPre, 'foldCbet', (a) => a === 'fold');
  respond('turn', (b) => b.player === flopBettor, 'foldTurn', (a) => a === 'fold');
  respond('river', () => true, 'riverCall', (a) => a === 'call' || a === 'raise');
}

const adaptive = {
  init() {
    const model = {};
    for (const k of Object.keys(NORMS)) model[k] = beta();
    return { model, hero: -1 };
  },
  advisorOpts(view, bot, ctx) {
    const hero = heroSeatOf(bot, ctx);
    const inHand = hero >= 0 && view.players[hero] && view.players[hero].inHand && !view.players[hero].folded;
    return inHand ? { mode: 'exploit', lambda: clamp(bot.P.adapt ?? 0.8, 0, 1), focus: hero } : { mode: 'balanced' }; // Adaptation 0% is 0
  },
  filter(advice, view, bot, ctx) {
    const hero = heroSeatOf(bot, ctx);
    if (hero < 0) return advice;
    const hp = view.players[hero];
    if (!hp || !hp.inHand || hp.folded) return advice;
    const reads = learnerReads(bot.mem.sp.adaptive.model);
    if (!Object.keys(reads).length) return advice;
    const k = clamp(bot.P.adapt ?? 0.8, 0, 1);
    const L = view.legal;
    const opp = liveOpponents(view);
    const headsUp = opp.length === 1;
    const hi = view.board.length >= 3 ? classifyHand(view.hole, view.board) : null;
    const weak = hi && tierRank(hi.tier) <= tierRank('weak') && !hi.flushDraw && !hi.straightDraw;
    const valueish = hi && tierRank(hi.tier) >= tierRank('medium');
    const bet = smallestBet(advice);
    if (view.street === 'preflop') {
      const st = preflopInfo(view);
      const cls = handClass(view.hole[0], view.hole[1]);
      const p = EQ_PCT[CLASS_IX.get(cls)];
      if (st.kind === 'vsOpen' && st.lastRaiser === hero && L.toCall > 0) {
        if (reads.fold3b === 1 && p <= 0.45) return moveFreq(advice, (a) => a.type === 'fold' || a.type === 'call', isAggressive, 0.6 * k, `Read: you ${LEARN_YOU.fold3b[0]}, so it ${COUNTER_TEXT.fold3b[0]}`);
        if (reads.rfi === 1 && p <= 0.4) return moveFreq(advice, (a) => a.type === 'fold', (a) => a.type === 'call' || isAggressive(a), 0.5 * k, `Read: you ${LEARN_YOU.rfi[0]}, so it ${COUNTER_TEXT.rfi[0]}`);
        if (reads.fold3b === -1) return moveFreq(advice, (a) => isAggressive(a) && p > 0.06, (a) => a.type === 'fold', 0.7 * k, `Read: you ${LEARN_YOU.fold3b[1]}, so it ${COUNTER_TEXT.fold3b[1]}`);
      }
      if (st.kind === 'limped' && st.limpers.includes(hero) && reads.limp === 1 && p <= 0.35) {
        return moveFreq(advice, (a) => a.type === 'check' || a.type === 'call', isAggressive, 0.7 * k, `Read: you ${LEARN_YOU.limp[0]}, so it ${COUNTER_TEXT.limp[0]}`);
      }
      return advice;
    }
    if (!headsUp || !bet) return advice;
    const unopened = L.toCall === 0;
    const agg = (view.events || []).filter((e) => e.type === 'action' && (e.action === 'raise' || e.action === 'bet'));
    const pfa = (() => {
      let s = -1;
      for (const e of agg) if (e.street === 'preflop') s = e.player;
      return s;
    })();
    const flopAgg = (agg.find((e) => e.street === 'flop') || {}).player;
    if (view.street === 'flop' && unopened && pfa === view.seat) {
      if (reads.foldCbet === 1) return moveFreq(advice, (a) => a.type === 'check', sameAs(bet), k, `Read: you ${LEARN_YOU.foldCbet[0]}, so it ${COUNTER_TEXT.foldCbet[0]}`);
      if (reads.foldCbet === -1 && weak) return moveFreq(advice, isAggressive, (a) => a.type === 'check', k, `Read: you ${LEARN_YOU.foldCbet[1]}, so it ${COUNTER_TEXT.foldCbet[1]}`);
    }
    if (view.street === 'turn' && unopened && flopAgg === view.seat) {
      if (reads.foldTurn === 1) return moveFreq(advice, (a) => a.type === 'check', sameAs(bet), 0.8 * k, `Read: you ${LEARN_YOU.foldTurn[0]}, so it ${COUNTER_TEXT.foldTurn[0]}`);
      if (reads.foldTurn === -1 && weak) return moveFreq(advice, isAggressive, (a) => a.type === 'check', k, `Read: you ${LEARN_YOU.foldTurn[1]}, so it ${COUNTER_TEXT.foldTurn[1]}`);
    }
    if (view.street === 'river' && unopened) {
      if (reads.riverCall === 1 && weak) return moveFreq(advice, isAggressive, (a) => a.type === 'check', 1, `Read: you ${LEARN_YOU.riverCall[0]}, so it ${COUNTER_TEXT.riverCall[0]}`);
      if (reads.riverCall === 1 && valueish) return moveFreq(advice, (a) => a.type === 'check', sameAs(bet), 0.7 * k, `Read: you ${LEARN_YOU.riverCall[0]}, so it ${COUNTER_TEXT.riverCall[0]}`);
      if (reads.riverCall === -1 && weak) return moveFreq(advice, (a) => a.type === 'check', sameAs(bet), 0.6 * k, `Read: you ${LEARN_YOU.riverCall[1]}, so it ${COUNTER_TEXT.riverCall[1]}`);
    }
    return advice;
  },
  observe(rec, bot, table) {
    const m = bot.mem.sp.adaptive;
    const hero = table && Number.isInteger(table.hero) && table.hero >= 0 && table.hero !== bot.seat ? table.hero : -1;
    if (hero < 0) return;
    m.hero = hero;
    learnFromRecord(m.model, rec, hero);
  },
  state(bot) {
    const m = bot.mem.sp.adaptive;
    const reads = learnerReads(m.model);
    const list = Object.entries(reads).map(([k, dir]) => {
      const r = betaRead(m.model[k], NORMS[k]);
      return { stat: k, read: LEARN_TEXT[k][dir > 0 ? 0 : 1], value: Math.round(r.mean * 100) / 100, n: Math.round(r.n), counter: COUNTER_TEXT[k][dir > 0 ? 0 : 1] };
    });
    return { reads: list.length, studied: Math.round(m.model.rfi.n), focus: m.hero >= 0 ? 'you' : 'nobody', learned: list };
  },
};

// =====================================================================================================
// Parametric specials (modify the policy parameters)
// =====================================================================================================

/** Tilt: any bot with tilt > 0. Calm -> steaming -> full tilt, cooling as the level halves every tiltDecay hands. */
const tilt = {
  init() {
    return { level: 0, recent: [], last: '' };
  },
  params(P, view, bot) {
    const m = bot.mem.sp.tilt;
    const t = clamp(m.level * (P.tilt || 0), 0, 1.2);
    if (t < 0.02) return P;
    return {
      ...P,
      vpip: Math.min(0.9, P.vpip * (1 + 1.6 * t)),
      pfr: Math.min(0.8, P.pfr * (1 + 1.3 * t)),
      threeBet: Math.min(0.25, P.threeBet * (1 + 1.5 * t)),
      jam: clamp(P.jam + 0.15 * t, 0, 1),
      bluff: Math.min(0.9, P.bluff * (1 + 2 * t) + 0.05 * t),
      semiBluff: Math.min(1, P.semiBluff + 0.3 * t),
      barrel: Math.min(1, P.barrel + 0.35 * t),
      cbet: Math.min(1, P.cbet + 0.2 * t),
      aggr: Math.min(1, P.aggr + 0.15 * t),
      callMargin: P.callMargin - 0.15 * t,
      raiseFear: P.raiseFear * (1 - 0.8 * Math.min(1, t)),
      sticky: Math.min(1, P.sticky + 0.35 * t),
      heroCall: Math.min(1, P.heroCall + 0.25 * t),
      foldTo3Bet: Math.max(0.2, P.foldTo3Bet * (1 - 0.45 * Math.min(1, t))),
      betSize: Math.min(2, P.betSize * (1 + 0.35 * t)),
      posAware: P.posAware * (1 - 0.5 * Math.min(1, t)),
      noise: Math.min(0.15, P.noise + 0.04 * t),
    };
  },
  observe(rec, bot) {
    const m = bot.mem.sp.tilt;
    const seat = bot.seat;
    const bb = rec.bigBlind || 1;
    const decayHands = Math.max(1, bot.P.tiltDecay || 20);
    m.level *= Math.pow(0.5, 1 / decayHands);
    const net = netOf(rec, seat) / bb;
    let add = 0;
    const why = [];
    // the two triggers: a bad beat - lost a pot in which it had >= 70% all-in equity, losing at
    // least 20bb - or losing 50bb or more over the last 5 hands
    for (const pot of (rec.result && rec.result.pots) || []) {
      if (!pot.allInEquity || !pot.eligible) continue;
      const k = pot.eligible.indexOf(seat);
      if (k < 0 || (pot.winners || []).includes(seat)) continue;
      if (pot.allInEquity[k] >= 0.7 && net <= -20) {
        add += 0.7;
        why.push(`bad beat (${Math.round(pot.allInEquity[k] * 100)}% all-in, lost ${Math.round(-net)}bb)`);
        break;
      }
    }
    m.recent.push(Math.round(net * 100) / 100);
    if (m.recent.length > 5) m.recent.shift();
    const last5 = m.recent.reduce((a, b) => a + b, 0);
    if (last5 <= -50) {
      add += 0.5;
      why.push(`down ${Math.round(-last5)}bb in ${m.recent.length} hands`);
      m.recent = [];
    }
    if (add > 0) {
      m.level = Math.min(2, m.level + add);
      m.last = why.join(', ');
    }
  },
  state(bot) {
    const m = bot.mem.sp.tilt;
    const lv = m.level * (bot.P.tilt || 0);
    const mood = lv >= 0.9 ? 'full tilt' : lv >= 0.4 ? 'steaming' : lv >= 0.12 ? 'cooling' : 'calm';
    return { mood, tilt: Math.round(lv * 100) / 100, trigger: m.last || 'none' };
  },
};

/**
 * Moody: its session result sets its mood. Up 50bb+: protects the profit (tighter, fewer bluffs, more fear).
 * Stuck 50bb+: chases (looser, calls more, bluffs more). 15 straight folds: frustrated for 10 hands (vpip x2).
 * Heater (won 40bb+ over the last 6 hands): loosens and attacks for 15 hands.
 */
const moody = {
  init() {
    return { net: 0, foldStreak: 0, frustrated: 0, heater: 0, recent: [] };
  },
  mood(bot) {
    const m = bot.mem.sp.moody;
    const bbNet = m.net;
    if (m.frustrated > 0) return 'frustrated';
    if (m.heater > 0) return 'heater';
    if (bbNet <= -50) return 'stuck';
    if (bbNet >= 50) return 'protecting';
    return 'neutral';
  },
  params(P, view, bot) {
    switch (moody.mood(bot)) {
      case 'frustrated':
        return { ...P, vpip: Math.min(0.9, P.vpip * 2), pfr: Math.min(0.8, P.pfr * 1.6), callMargin: P.callMargin - 0.05, bluff: P.bluff * 1.5 };
      case 'heater':
        return { ...P, vpip: Math.min(0.9, P.vpip * 1.35), pfr: Math.min(0.8, P.pfr * 1.4), threeBet: Math.min(0.25, P.threeBet * 1.6), bluff: P.bluff * 1.6, cbet: Math.min(1, P.cbet + 0.15), raiseFear: P.raiseFear * 0.6 };
      case 'stuck':
        return { ...P, vpip: Math.min(0.9, P.vpip * 1.6), pfr: Math.min(0.8, P.pfr * 1.25), callMargin: P.callMargin - 0.08, bluff: P.bluff * 1.5, sticky: Math.min(1, P.sticky + 0.2), raiseFear: P.raiseFear * 0.7 };
      case 'protecting':
        return { ...P, vpip: P.vpip * 0.65, pfr: P.pfr * 0.7, raiseFear: Math.min(1, P.raiseFear + 0.3), bluff: P.bluff * 0.5, callMargin: P.callMargin + 0.04 };
      default:
        return P;
    }
  },
  observe(rec, bot) {
    const m = bot.mem.sp.moody;
    const bb = rec.bigBlind || 1;
    const net = netOf(rec, bot.seat) / bb;
    m.net = Math.round((m.net + net) * 100) / 100;
    if (m.frustrated > 0) m.frustrated--;
    if (m.heater > 0) m.heater--;
    m.foldStreak = vpipIn(rec, bot.seat) ? 0 : m.foldStreak + 1;
    if (m.foldStreak >= 15) {
      m.frustrated = 10;
      m.foldStreak = 0;
    }
    m.recent.push(Math.round(net * 100) / 100);
    if (m.recent.length > 6) m.recent.shift();
    if (m.heater === 0 && m.recent.reduce((a, b) => a + b, 0) >= 40) {
      m.heater = 15;
      m.recent = [];
    }
  },
  state(bot) {
    const m = bot.mem.sp.moody;
    return { mood: moody.mood(bot), sessionBB: Math.round(m.net), foldStreak: m.foldStreak };
  },
};

/**
 * Grudge: per-opponent resentment. +pot/50bb when it loses 25bb+ to a player, +1 when a player shows down a river
 * bluff against it, decaying 4% per hand. Against its target (resentment >= 0.5 and in the hand) it 3-bets, flats
 * and calls lighter and bluffs more.
 */
const grudge = {
  init() {
    return { g: {} };
  },
  target(bot, view) {
    const g = bot.mem.sp.grudge.g;
    let best = -1;
    let lv = 0.5;
    for (const [s, v] of Object.entries(g)) {
      const seat = Number(s);
      if (v < lv) continue;
      if (view && !(view.players[seat] && view.players[seat].inHand && !view.players[seat].folded)) continue;
      best = seat;
      lv = v;
    }
    return { seat: best, level: best >= 0 ? lv : 0 };
  },
  params(P, view, bot) {
    const { seat, level } = grudge.target(bot, view);
    if (seat < 0) return P;
    const k = Math.min(1, level);
    return {
      ...P,
      vpip: Math.min(0.9, P.vpip * (1 + 0.8 * k)),
      flat: Math.min(1, P.flat + 0.2 * k),
      callMargin: P.callMargin - 0.12 * k,
      heroCall: Math.max(P.heroCall, 0.6 * k),
      sticky: Math.min(1, P.sticky + 0.2 * k),
      _attack: { seats: [seat], boost: { threeBet: 1 + 2 * k, iso: 1 + k, steal: 1 + 0.5 * k, bluff: 1 + k, cbet: 1 + 0.3 * k, call: 0.05 * k } },
    };
  },
  observe(rec, bot) {
    const g = bot.mem.sp.grudge.g;
    for (const s of Object.keys(g)) {
      g[s] = Math.round(g[s] * 0.96 * 1000) / 1000;
      if (g[s] < 0.05) delete g[s];
    }
    const me = bot.seat;
    const bb = rec.bigBlind || 1;
    const net = netOf(rec, me) / bb;
    const pots = (rec.result && rec.result.pots) || [];
    if (net <= -25) {
      // whoever took the biggest pot it was in
      let winner = -1;
      let amt = 0;
      for (const p of pots) {
        if (!p.eligible || !p.eligible.includes(me) || p.amount <= amt) continue;
        const w = (p.winners || []).find((x) => x !== me);
        if (w !== undefined) {
          winner = w;
          amt = p.amount;
        }
      }
      if (winner < 0 && rec.result && rec.result.won) {
        rec.result.won.forEach((x, i) => {
          if (i !== me && x > amt) {
            amt = x;
            winner = i;
          }
        });
      }
      if (winner >= 0) g[winner] = Math.round(((g[winner] || 0) + amt / bb / 50) * 1000) / 1000;
    }
    // shown a bluff: an opponent bet/raised the river and showed down a weak hand against it
    if (rec.result && rec.result.showdown && rec.holes[me] && rec.holes[me].length === 2) {
      for (let s = 0; s < rec.holes.length; s++) {
        if (s === me || !riverAggressor(rec, s)) continue;
        const h = shownHand(rec, s);
        if (h && tierRank(h.tier) <= tierRank('weak')) g[s] = Math.round(((g[s] || 0) + 1) * 1000) / 1000;
      }
    }
  },
  state(bot) {
    const { seat, level } = grudge.target(bot, null);
    const names = bot.table && typeof bot.table.names === 'function' ? bot.table.names() : null;
    return { grudge: seat >= 0 ? (names ? names[seat] : `seat ${seat}`) : 'none', anger: Math.round(level * 100) / 100 };
  },
};

/** Map a tracked proportion to its posterior mean with a prior of strength n0 at `norm`. */
function post(stat, norm, n0 = 20) {
  if (!stat || !Number.isFinite(stat.n)) return norm;
  return (stat.k + norm * n0) / (stat.n + n0);
}

/**
 * Mirror: every 25 hands (from hand 50) it maps the hero's tracked stats into its own parameters
 * (blend 0.8 hero + 0.2 ABC). Before that it plays ABC.
 */
const mirror = {
  init() {
    return { params: null, copied: null, at: 0 };
  },
  params(P, view, bot) {
    const m = bot.mem.sp.mirror;
    if (!m.params) return P;
    return { ...P, ...m.params, _calGeneric: true };
  },
  observe(rec, bot, table) {
    const m = bot.mem.sp.mirror;
    const hands = bot.mem.hands;
    if (hands < 50 || (hands - 50) % 25 !== 0) return;
    const hero = table && Number.isInteger(table.hero) && table.hero >= 0 && table.hero !== bot.seat ? table.hero : -1;
    const tr = table && table.tracker;
    if (hero < 0 || !tr) return;
    const t = tr.tendencies(hero);
    const blend = (x, abc) => 0.8 * x + 0.2 * abc;
    const vpip = post(t.vpip, 0.21);
    const pfr = Math.min(vpip, post(t.pfr, 0.15));
    // AF is bets and raises per call: Infinity means it bets and raises but never calls (as aggressive as it gets, so
    // the cap), NaN that it has no postflop action yet (the population's 2)
    const af = t.af === Infinity ? 8 : Number.isFinite(t.af) ? Math.min(8, t.af) : 2;
    const ftb = post(t.ftb, 0.45);
    const wtsd = post(t.wtsd, 0.28);
    const P = {
      vpip: blend(vpip, DEFAULTS.vpip),
      pfr: blend(pfr, DEFAULTS.pfr),
      threeBet: clamp(blend(post(t.threeBet, 0.05), DEFAULTS.threeBet), 0, 0.25),
      limp: clamp(blend(post(t.limp, 0.05) * 3, DEFAULTS.limp), 0, 1),
      aggr: clamp(blend(0.3 + 0.17 * af, DEFAULTS.aggr), 0.1, 1),
      // bluffs, barrels and semi-bluffs carry most of a high aggression factor: they grow faster than linearly
      bluff: clamp(blend(0.02 * af * af, DEFAULTS.bluff), 0, 0.6),
      barrel: clamp(blend(0.08 + 0.11 * af, DEFAULTS.barrel), 0, 0.9),
      semiBluff: clamp(blend(0.15 + 0.12 * af, DEFAULTS.semiBluff), 0, 1),
      cbet: clamp(blend(post(t.cbet, 0.55), DEFAULTS.cbet), 0, 1),
      callMargin: clamp(blend((ftb - 0.45) * 0.5, DEFAULTS.callMargin), -0.3, 0.2),
      sticky: clamp(blend((wtsd - 0.26) * 2.5, DEFAULTS.sticky), 0, 1),
      foldTo3Bet: clamp(blend(post(t.foldTo3Bet, 0.6), DEFAULTS.foldTo3Bet), 0.2, 0.95),
    };
    for (const k of Object.keys(P)) P[k] = Math.round(P[k] * 1000) / 1000;
    m.params = P;
    m.copied = { vpip: Math.round(vpip * 100), pfr: Math.round(pfr * 100), af: Math.round(af * 10) / 10, wtsd: Math.round(wtsd * 100), ftb: Math.round(ftb * 100), hands: t.hands };
    m.at = hands;
  },
  state(bot) {
    const m = bot.mem.sp.mirror;
    if (!m.copied) return { copying: bot.mem.hands < 50 ? 'warming up' : 'no hero' };
    return { copying: 'your style', vpip: m.copied.vpip, pfr: m.copied.pfr, af: m.copied.af, copied: m.copied };
  },
};

/** FNV-1a hash of a string to an unsigned int (persona schedule; no RNG state is consumed). */
function hashInt(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}

/**
 * Shapeshifter: silent persona changes (tag, lag, nit, station, maniac, trapper) every 40-120 hands from a schedule
 * seeded by its RNG seed; it switches early when its image is "caught" (the fold rate it gets against its bets moves
 * by more than 15 points between the start of a segment and its last 20 bets).
 */
const PERSONAS = ['tag', 'lag', 'nit', 'station', 'maniac', 'trapper'];
function personaFor(seed, seg, prev) {
  let i = hashInt(`${seed}|persona|${seg}`) % PERSONAS.length;
  if (PERSONAS[i] === prev) i = (i + 1 + (hashInt(`${seed}|skip|${seg}`) % (PERSONAS.length - 1))) % PERSONAS.length;
  return PERSONAS[i];
}
const segmentLength = (seed, seg) => 40 + (hashInt(`${seed}|len|${seg}`) % 81);

const shapeshifter = {
  init(bot) {
    const seed = bot.rng && Number.isFinite(bot.rng.seed) ? bot.rng.seed : 1;
    const persona = personaFor(seed, 0, '');
    return { seed, seg: 0, persona, start: 0, end: segmentLength(seed, 0), first: [], recent: [], switches: [] };
  },
  params(P, view, bot) {
    const m = bot.mem.sp.shapeshifter;
    const def = getBot(m.persona);
    return def ? { ...DEFAULTS, ...def.params, skill: P.skill, blunder: P.blunder, sims: P.sims, _calId: m.persona } : P;
  },
  observe(rec, bot) {
    const m = bot.mem.sp.shapeshifter;
    const me = bot.seat;
    // fold rate it gets against its postflop bets: for each bet/raise, did everyone else fold before acting again?
    const ev = (rec.events || []).filter((e) => e.type === 'action' && e.street !== 'preflop');
    for (let i = 0; i < ev.length; i++) {
      const e = ev[i];
      if (e.player !== me || (e.action !== 'bet' && e.action !== 'raise')) continue;
      let folded = false;
      let answered = false;
      for (let j = i + 1; j < ev.length; j++) {
        if (ev[j].street !== e.street) break;
        if (ev[j].player === me) break;
        answered = true;
        if (ev[j].action === 'fold') folded = true;
        else {
          folded = false;
          break;
        }
      }
      if (!answered) continue;
      const bucket = m.first.length < 20 ? m.first : m.recent;
      bucket.push(folded ? 1 : 0);
      if (m.recent.length > 20) m.recent.shift();
    }
    const hands = bot.mem.hands;
    let reason = '';
    if (hands >= m.end) reason = 'schedule';
    else if (m.first.length >= 20 && m.recent.length >= 20) {
      const a = m.first.reduce((x, y) => x + y, 0) / m.first.length;
      const b = m.recent.reduce((x, y) => x + y, 0) / m.recent.length;
      if (Math.abs(a - b) > 0.15) reason = 'image caught';
    }
    if (!reason) return;
    m.seg++;
    m.persona = personaFor(m.seed, m.seg, m.persona);
    m.start = hands;
    m.end = hands + segmentLength(m.seed, m.seg);
    m.first = [];
    m.recent = [];
    m.switches.push({ hand: hands, persona: m.persona, reason });
    if (m.switches.length > 20) m.switches.shift();
  },
  state(bot) {
    const m = bot.mem.sp.shapeshifter;
    // the persona is a secret: the UI shows `reveal` only when the player turns on "reveal styles"
    return { gear: m.seg + 1, inGear: bot.mem.hands - m.start, reveal: { persona: m.persona, switches: m.switches.slice(-5) } };
  },
};

/** LAG gear changes: tighter for ~20 hands after showing down a bluff, looser for ~15 after showing the nuts. */
const gears = {
  init() {
    return { caughtUntil: -1, heaterUntil: -1 };
  },
  params(P, view, bot) {
    const m = bot.mem.sp.gears;
    const h = bot.mem.hands;
    if (h < m.caughtUntil) return { ...P, vpip: P.vpip * 0.8, pfr: P.pfr * 0.8, bluff: P.bluff * 0.5, threeBet: P.threeBet * 0.7, barrel: P.barrel * 0.7 };
    if (h < m.heaterUntil) return { ...P, bluff: Math.min(0.9, P.bluff * 1.3), barrel: Math.min(1, P.barrel + 0.1) };
    return P;
  },
  observe(rec, bot) {
    const m = bot.mem.sp.gears;
    if (!(rec.result && rec.result.showdown)) return;
    const h = shownHand(rec, bot.seat);
    if (!h) return;
    if (riverAggressor(rec, bot.seat) && tierRank(h.tier) <= tierRank('weak')) m.caughtUntil = bot.mem.hands + 20;
    else if (h.tier === 'monster') m.heaterUntil = bot.mem.hands + 15;
  },
  state(bot) {
    const m = bot.mem.sp.gears;
    const h = bot.mem.hands;
    return { gear: h < m.caughtUntil ? 'tightened (caught bluffing)' : h < m.heaterUntil ? 'pushing (showed the nuts)' : 'normal' };
  },
};

/** Short-stack specialist: sticky only at low SPR (it commits with top pair+ or strong draws there). */
const shortstack = {
  params(P) {
    return { ...P, _stickyLowSpr: 0.7 };
  },
};

/** Autopilot: c-bets the flop at a fixed rate whatever the board or the number of opponents. */
const autopilot = {
  params(P) {
    return { ...P, _cbetFixed: true };
  },
};

/**
 * Fit-or-fold: continues after the flop only with a pair+ that uses a hole card, or 8+ outs. With a fit it bets
 * (c-bet rate raised to 85%); without one it checks and folds, so its measured c-bet is about its fit rate.
 */
const fitorfold = {
  params(P) {
    return { ...P, _fitOrFold: true, cbet: Math.max(P.cbet, 0.85), callMargin: Math.min(P.callMargin, 0) };
  },
};

/** Set miner: calls raises with pairs on implied odds; "no set, no bet" after the flop. */
const setminer = {
  params(P) {
    return { ...P, _setMine: true };
  },
};

/** Chip gambler: ignores ICM and calls all-ins about 8% lighter than the price says. */
const gambler = {
  params(P) {
    return { ...P, _allInCall: 0.08 };
  },
};

function tournamentStacks(bot) {
  const t = bot.table;
  if (!t || t.mode !== 'tournament' || typeof t.stacks !== 'function') return null;
  return { stacks: t.stacks(), payouts: t.payouts() };
}

/**
 * ICM pro: in tournaments its all-in calls need the ICM-adjusted price (bubble factor vs the raiser, from
 * src/strategy/icm.js) and it opens and shoves a little tighter when the bubble factor is high; ABC-like in cash.
 */
const icm = {
  params(P, view, bot, ctx) {
    const mode = (ctx && ctx.mode) || (bot.table && bot.table.mode);
    if (mode !== 'tournament') return P;
    const ts = tournamentStacks(bot);
    if (!ts) return P;
    const me = view.seat;
    // live chips at the start of the hand (the ICM state the all-in is about)
    const stacks = ts.stacks.map((s, i) => (view.players[i] && view.players[i].inHand ? startChips(view.players[i]) : s));
    let villain = -1;
    for (const e of view.events || []) if (e.type === 'action' && (e.action === 'raise' || e.action === 'bet') && e.player !== me) villain = e.player;
    if (villain < 0) {
      let big = 0;
      for (const p of liveOpponents(view)) if (startChips(p) > big) (big = startChips(p)), (villain = p.id);
    }
    if (villain < 0) return P;
    let bf = 1;
    try {
      bf = bubbleFactor(stacks, ts.payouts, me, villain);
    } catch {
      bf = 1;
    }
    if (!Number.isFinite(bf) || bf <= 1.02) return P;
    return { ...P, _icm: Math.min(bf, 4), _tight: clamp(1 / Math.pow(bf, 0.35), 0.5, 1) };
  },
  state(bot) {
    return { icm: bot.table && bot.table.mode === 'tournament' ? 'on' : 'cash (off)' };
  },
};

/** Bubble bully: with the chip lead near the money it attacks every smaller stack (steals, 3-bets, jams). */
const bubbleBully = {
  params(P, view, bot) {
    const ts = tournamentStacks(bot);
    if (!ts) return P;
    const alive = ts.stacks.filter((s) => s > 0).length;
    const paid = ts.payouts.length;
    const mine = ts.stacks[view.seat];
    const leader = ts.stacks.every((s, i) => i === view.seat || s <= mine);
    if (!leader || alive > paid + 2) return P;
    const targets = liveOpponents(view).filter((p) => ts.stacks[p.id] < mine * 0.75).map((p) => p.id);
    if (!targets.length) return P;
    return { ...P, jam: Math.max(P.jam, 0.3), pushFoldBB: Math.max(P.pushFoldBB, 15), _attack: { seats: targets, boost: { steal: 1.8, threeBet: 2.2, iso: 2, bluff: 1.6, cbet: 1.3 } } };
  },
  state(bot) {
    const ts = tournamentStacks(bot);
    if (!ts) return { bullying: false };
    const mine = ts.stacks[bot.seat];
    const leader = ts.stacks.every((s, i) => i === bot.seat || s <= mine);
    return { bullying: leader && ts.stacks.filter((s) => s > 0).length <= ts.payouts.length + 2 };
  },
};

/** Desperado: below M = 3 (stack / chips posted per orbit) it jams any two cards; tight otherwise. */
const desperado = {
  decide(view, bot) {
    if (view.street !== 'preflop') return null;
    const L = view.legal;
    const orbit = (view.players[view.sbSeat] ? view.bigBlind / 2 : 0) + view.bigBlind + (view.anteTotal || 0);
    const M = (view.stack + view.bet) / Math.max(1, orbit);
    if (M >= 3) return null;
    if (L.canRaise) return { type: 'allin', amount: L.maxRaiseTo, reason: `M is ${M.toFixed(1)}: desperate, jams any two cards`, tag: 'jam' };
    return L.toCall > 0 ? { type: 'call', reason: `M is ${M.toFixed(1)}: calls with any two cards`, tag: 'call' } : { type: 'check', reason: 'Checks', tag: 'check' };
  },
  state(bot) {
    return { style: 'tight until M < 3' };
  },
};

/**
 * Limp-shover: open-limps its playable hands and shoves over raises (limp-jam) when it is 30bb or shorter, with the
 * top of its limping range when deeper. At 15bb or less it sometimes just calls the raise and then jams any flop
 * (stop-and-go).
 */
const limpShover = {
  decide(view, bot) {
    const L = view.legal;
    const bb = view.bigBlind;
    const effBB = effectiveStack(view) / bb;
    const rng = bot.rng;
    if (view.street === 'flop') {
      // stop-and-go: called a raise preflop at <= 15bb, now first to act on the flop -> jam
      const pre = (view.events || []).filter((e) => e.type === 'action' && e.street === 'preflop');
      const calledRaise = pre.some((e) => e.player === view.seat && e.action === 'call' && pre.some((x) => x.action === 'raise' && x.player !== view.seat));
      const flopActs = (view.events || []).filter((e) => e.type === 'action' && e.street === 'flop');
      if (calledRaise && effBB <= 15 && !flopActs.some((e) => e.action === 'bet') && L.canRaise) return { type: 'allin', amount: L.maxRaiseTo, reason: 'Stop-and-go: called before the flop, now jams the flop', tag: 'stop-and-go' };
      return null;
    }
    if (view.street !== 'preflop') return null;
    const st = preflopInfo(view);
    const cls = handClass(view.hole[0], view.hole[1]);
    const p = EQ_PCT[CLASS_IX.get(cls)];
    const W = clamp(bot.P.vpip * (bot.cal ? bot.cal.v : 1), 0.05, 0.95);
    if (st.kind === 'unopened' && st.key !== 'BB' && st.key !== 'HU_BB') {
      if (p <= W) return { type: 'call', reason: `Limps ${cls} (it open-limps its ${pct(W)} range)`, tag: 'limp' };
      return { type: L.toCall > 0 ? 'fold' : 'check', reason: `Folds ${cls}`, tag: 'fold' };
    }
    const limped = st.heroActs[0] === 'call' && st.raises >= 1 && st.raisers[0] !== view.seat;
    if (limped && L.toCall > 0) {
      const shoveW = effBB <= 30 ? W : 0.03; // at 30bb or less every limp shoves over a raise
      if (effBB <= 15 && p <= W * 0.35 && p > 0.05 && rng.chance(0.4)) return { type: 'call', reason: `Calls with ${cls}, planning a stop-and-go`, tag: 'call' };
      if (p <= shoveW && L.canRaise) return { type: 'allin', amount: L.maxRaiseTo, reason: `Limp-shoves ${cls} over the raise`, tag: 'limp-jam' };
      if (L.toCall <= 0.2 * view.stack && p <= W * 0.6) return { type: 'call', reason: `Limp-calls with ${cls}`, tag: 'call' };
      return { type: 'fold', reason: `Limp-folds ${cls}`, tag: 'fold' };
    }
    return null;
  },
};

/** Hero bully: steals from, 3-bets and isolates the human player specifically; ABC against everyone else. */
const heroBully = {
  params(P, view, bot, ctx) {
    const hero = heroSeatOf(bot, ctx);
    if (hero < 0) return P;
    const hp = view.players[hero];
    if (!hp || !hp.inHand || hp.folded) return P;
    return { ...P, _attack: { seats: [hero], boost: { steal: 2, threeBet: 3.5, iso: 3, bluff: 1.7, cbet: 1.5 } } };
  },
  state(bot) {
    const hero = heroSeatOf(bot, null);
    return { target: hero >= 0 ? 'you' : 'nobody' };
  },
};

/**
 * Table captain: attacks the shortest stack in the hand (if clearly short) and the weakest player by the HUD
 * (the loosest-passive VPIP - PFR gap, from 30+ tracked hands).
 */
const captain = {
  targets(view, bot, ctx) {
    const opp = liveOpponents(view);
    if (!opp.length) return [];
    const out = new Set();
    const avg = view.players.reduce((s, p) => s + startChips(p), 0) / view.players.length;
    let shortest = null;
    for (const p of opp) if (!shortest || startChips(p) < startChips(shortest)) shortest = p;
    if (shortest && startChips(shortest) < 0.6 * avg) out.add(shortest.id);
    const tr = (ctx && ctx.tracker) || (bot.table && bot.table.tracker);
    if (tr && typeof tr.tendencies === 'function') {
      let worst = -1;
      let gap = 0.18;
      for (const p of opp) {
        const t = tr.tendencies(p.id);
        if (!t || t.hands < 30) continue;
        const g = post(t.vpip, 0.25) - post(t.pfr, 0.17);
        if (g > gap) {
          gap = g;
          worst = p.id;
        }
      }
      if (worst >= 0) out.add(worst);
    }
    return [...out];
  },
  params(P, view, bot, ctx) {
    const seats = captain.targets(view, bot, ctx);
    if (!seats.length) return P;
    return { ...P, _attack: { seats, boost: { steal: 1.6, threeBet: 2.5, iso: 2.5, bluff: 1.6, cbet: 1.4 } } };
  },
};

/**
 * Generic adaptation (any parametric bot with adapt > 0): against the main opponent of the hand it leans on
 * confident reads from the HUD (posteriors whose 90% interval leaves the norm): c-bet more vs c-bet folders, bluff
 * less and value-bet thinner vs stations, call down lighter vs maniacs.
 */
const adapt = {
  params(P, view, bot, ctx) {
    const k = clamp(P.adapt || 0, 0, 1);
    const tr = ctx && ctx.tracker;
    if (!k || !tr || typeof tr.tendencies !== 'function') return P;
    const opp = liveOpponents(view);
    if (opp.length !== 1) return P;
    const t = tr.tendencies(opp[0].id);
    if (!t || t.hands < 40) return P;
    const conf = (stat, norm) => {
      if (!stat || stat.n < 12) return 0;
      const r = betaRead({ k: stat.k, n: stat.n }, norm);
      return r.lo > norm + 0.05 ? 1 : r.hi < norm - 0.05 ? -1 : 0;
    };
    const Q = { ...P };
    const fcb = conf(t.foldToCbet, 0.45);
    if (fcb === 1) Q.cbet = Math.min(1, P.cbet + 0.35 * k);
    if (fcb === -1) Q.cbet = P.cbet * (1 - 0.4 * k);
    const sd = conf(t.wtsd, 0.28);
    if (sd === 1) {
      Q.bluff = P.bluff * (1 - 0.7 * k);
      Q.valueThresh = Math.max(0.45, P.valueThresh - 0.05 * k);
    }
    const ftb = conf(t.ftb, 0.45);
    if (ftb === 1) Q.bluff = Math.min(0.9, Q.bluff * (1 + k));
    if (Number.isFinite(t.af) && t.af > 4 && t.hands >= 60) Q.callMargin = P.callMargin - 0.06 * k;
    return Q;
  },
};

// =====================================================================================================
// Registry
// =====================================================================================================

/** Special modules by name (catalogue `special` field). */
export const SPECIALS = {
  random,
  callbot,
  raisebot,
  jambot,
  checkfold,
  nash,
  shark,
  leak,
  adaptive,
  tilt,
  moody,
  grudge,
  mirror,
  shapeshifter,
  gears,
  shortstack,
  autopilot,
  fitorfold,
  setminer,
  gambler,
  icm,
  bubbleBully,
  desperado,
  limpShover,
  heroBully,
  captain,
};

/** Trait modules switched on by parameters (any bot): tilt > 0 -> tilt, adapt > 0 (parametric engine) -> adapt. */
export const TRAITS = { tilt, adapt };

/** Modules that keep memory between hands (their bots implement saveState/loadState with real content). */
export const STATEFUL = new Set(['adaptive', 'tilt', 'moody', 'grudge', 'mirror', 'shapeshifter', 'gears']);
