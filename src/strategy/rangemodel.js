// Range model: a weighted distribution over the 1326 hole-card combos for every player in the hand, updated from
// PUBLIC actions only (nobody peeks at hidden cards). This is a heuristic Bayesian model (approx.), not a solver.
//
// Two views per player, updated in parallel:
//   'baseline'  assumes the player follows our near-GTO (approx.) strategy: preflop.js's preflop charts (injected
//               preflopStrategy) and the RAEH postflop policy's frequencies. Used by the Optimal bot and the
//               balanced coach.
//   'read'      shaped by the player's observed statistics (injected stats(seat) = Tracker.tendencies(seat), shrunk
//               toward population priors) and by showdown-learned bluff rates. Used by exploitative play.
// Ranges start as all ones and are multiplied by action likelihoods L(action | combo). They are stored WITHOUT
// card removal: callers remove their own hole cards and the board at query time.
//
// PREFLOP. Every action is classified into a spot by the injected spotFromHistory; its likelihood is the per-class
//   frequency of that action in the injected classStrategy(spot):
//     baseline  L = max(freq, eps), eps = 0.02 for raises (raise + all-in frequency) and 0.05 for calls/checks.
//               With a chart (core 1, mix 0.5) this gives class weights 1 / 0.5 / 0.02.
//     read      L = soft band over the spot's playability order (chart classes first, then PREFLOP_EQUITY vs 2
//               + 0.02 suited + 0.01 connected), width = chart width x (posterior stat / prior) for rfi, threeBet,
//               fourBet, vpip - pfr (flats), limp; the edge is a logistic over 2% of combos. Oversized raises
//               (>= 1.5x standard) are 20% tighter, min-raises 10% wider; passive players (pfr/vpip < 0.35) also
//               flat/limp the premiums (AA, KK, QQ, AK) at weight 0.3. The prior means of the preflop stats
//               depend on the number of players dealt in (baselines.js: heads-up the baseline opens 82% of its
//               buttons, so a heads-up RFI of 0.8 is normal, not 2.7x the 6-max 0.30).
// POSTFLOP. For actor X, from the shared street table (streettable.js): e(k) = equity vs the other live baseline
//   ranges (per-runout product over opponents), sdv = made-hand share now, d = max(0, e - sdv), np = nut potential.
//   Then a parametric polar/merged likelihood:
//     bet/raise of size s  frequency f (baseline: the policy's range bet frequency F for X's role, or 10/8/6% raise
//                          frequency facing a bet; read: posterior cbet / donk / checkRaise, else F scaled by afq),
//                          value share rho = 1/(1+beta), beta = s/(1+s) * k_street (flop 2, turn 1.5, river 1; the
//                          read view uses 1 - showdown river bluff share once >= 10 river bets were shown down).
//                          Value mass rho*f from the top of X's range by e, bluff mass (1-rho)*f by bluff score
//                          (draws first: d + 0.5 np + 0.25 (1 - sdv) - 0.5 [sdv > 0.45]; river: 1 - e).
//                          Sizes are bucketed for likelihoods only (min <= 20%, small <= 45%, medium <= 85%,
//                          large <= 140%, overbet, all-in); pot odds and MDF always use the actual amounts.
//     check                1 - L_bet, keeping a trap share tau (0.15 IP / 0.25 OOP) of the value region.
//     call                 continuing share g = max(kappa * MDF, share with e*R(e) >= pot odds) (read: 1 - posterior
//                          foldToCbet or ftb), from the top by e*R(e) + 0.04 np; the top 15% of it calls only half
//                          the time (it often raises instead).
//   Robustness: L' = (1 - eps) L + eps (eps 0.05 baseline; read 0.10 with < 30 hands, 0.25 for erratic players);
//   tempered update w <- w * L'^gamma where gamma < 1 only if the effective sample size (ESS) would fall below 20
//   combos (then the largest gamma keeping ESS >= 20, found by bisection); a collapse guard skips updates that would
//   wipe out the range. APPROXIMATION: the read view reuses the baseline equities (one set of sweeps per action) but
//   applies its own weights, frequencies and noise.
// SHOWDOWN LEARNING. observeShowdown() replays the hand's records: a bet/raise whose shown combo sits in the bottom
//   35% of the pre-action range (by e) with draw equity d < 0.15 counts as a bluff (per street and size class); a call
//   from the bottom 30% counts as a light call. The river bluff share feeds the read view's value share.
//
// Interface:
//   new RangeTracker({ preflopStrategy, spotFromHistory, stats?, showdownStore?, runouts?, prune? })
//     preflopStrategy(spot) -> { [classLabel]: { fold, call, raise, allin } }   (preflop.js's classStrategy, INJECTED;
//       preflop.js's vector form { fold, call, raise, allin: Float64Array(169) in ALL_CLASSES order } is accepted too)
//     spotFromHistory({ events, positions, players, bigBlind, ante, seat, upto }) -> Spot   (preflop.js, INJECTED)
//     stats(seat) -> Tracker.tendencies(seat)   optional; without it 'read' === 'baseline'
//     showdownStore   optional object that keeps the showdown counters across RangeTracker instances
//   update(view)                    incremental: processes view.events not seen yet; a new view.handId resets
//   range(seat, which='baseline'|'read') -> Float32Array(1326) copy (no card removal; unknown seat: all ones)
//   streetTable(board, include=[])  the street table shared by everyone in this hand (cached by handId + board;
//                                   runouts seeded from the hand number + board, so seeded sessions replay exactly)
//   observeShowdown({ handId?, holes: {seat: [c1, c2]} }) -> number of actions classified
//   showdownStats(seat), info(seat)
// Without injected preflop functions a crude percentile model is used (info(seat).model says so).

import { ALL_CLASSES, CLASS_PERCENTILE, comboCount } from '../core/ranges.js';
import { PREFLOP_EQUITY } from '../data/preflop.js';
import { RANKS } from '../core/cards.js';
import { N_COMBOS, N_CLASSES, CLASS_OF, COMBO_A, COMBO_B, sortByScore, softTopSorted, sigmoid, comboIndex } from './combos.js';
import { getStreetTable, sweepMulti, nowTable, stableHandKey } from './streettable.js';
import { boardTexture } from './handinfo.js';
import { rangeBetFrequency, realization, postflopOrder } from './postflop.js';
import { baselineMean } from './baselines.js';

// ---------------------------------------------------------------- priors and shrinkage

/**
 * Population priors {stat: [mu0, n0]}, centred on baseline play; names match Tracker.tendencies().
 * These are the 6-max means. The preflop stats have format-aware means (priorFor / baselines.js); n0 always comes
 * from here. The tracker pools first-in raises over all positions, so 'rfi' uses a pooled prior (0.30, between the
 * design's EP .18 and LP .40, which are kept as rfiEP / rfiLP for reference).
 * fourBet is 0.04, not the first draft's 0.25: that is the baseline's own measured 4-bet frequency (see baselines.js).
 */
export const PRIORS = {
  vpip: [0.24, 25],
  pfr: [0.19, 25],
  rfi: [0.3, 15],
  rfiEP: [0.18, 15],
  rfiLP: [0.4, 15],
  limp: [0.02, 15],
  threeBet: [0.08, 30],
  foldTo3Bet: [0.5, 15],
  fourBet: [0.04, 10],
  steal: [0.4, 15],
  foldToSteal: [0.6, 15],
  cbet: [0.6, 15],
  foldToCbet: [0.42, 15],
  donk: [0.05, 15],
  checkRaise: [0.1, 20],
  wtsd: [0.28, 20],
  wsd: [0.52, 20],
  afq: [0.4, 30],
  ftb: [0.45, 20],
  riverBluffShare: [0.3, 10],
};

/**
 * Beta prior [mu0, n0] of a stat at a table size (players dealt in; default 6-max). Preflop stats take the baseline's
 * own mean for that size (baselines.js), everything else the PRIORS default; unknown keys get [0.5, 10].
 */
export function priorFor(key, nPlayers = 6) {
  const p = PRIORS[key];
  if (!p) return [0.5, 10];
  const mu = baselineMean(key, nPlayers);
  return mu == null ? p : [mu, p[1]];
}

/**
 * Posterior mean of a Tracker proportion {k, n} under the Beta prior of `key` at a table size:
 * (k + mu0 n0) / (n + n0).
 */
export function shrink(stat, key, nPlayers = 6) {
  const [mu0, n0] = priorFor(key, nPlayers);
  const k = stat && Number.isFinite(stat.k) ? stat.k : 0;
  const n = stat && Number.isFinite(stat.n) ? stat.n : 0;
  return (k + mu0 * n0) / (n + n0);
}

/** Beta posterior of a stat: { mean, a, b, n } (credible intervals: betaInv(q, a, b) from core/stats.js). */
export function posterior(stat, key, nPlayers = 6) {
  const [mu0, n0] = priorFor(key, nPlayers);
  const k = stat && Number.isFinite(stat.k) ? stat.k : 0;
  const n = stat && Number.isFinite(stat.n) ? stat.n : 0;
  const a = k + mu0 * n0;
  const b = n - k + (1 - mu0) * n0;
  return { mean: a / (a + b), a, b, n };
}

// ---------------------------------------------------------------- constants

export const MODEL = {
  epsPreRaise: 0.02,
  epsPreCall: 0.05,
  epsPost: 0.05,
  epsReadThin: 0.1, // read view with < 30 hands observed
  epsErratic: 0.25,
  essFloor: 20,
  edge: 0.03, // logistic membership edge, share of range weight
  kStreet: { flop: 2.0, turn: 1.5, river: 1.0 },
  kappa: { flop: 0.9, turn: 0.85, river: 0.8 },
  raiseFreq: { flop: 0.1, turn: 0.08, river: 0.06 }, // baseline raise share of a range facing a bet
  trap: { ip: 0.15, oop: 0.25 },
  callTopShare: 0.15, // top part of the continuing range that calls only half the time
  bluffQ: 0.35,
  bluffMaxDraw: 0.15,
  lightCallQ: 0.3,
};

/** Size bucket of a bet/raise (s = chips added beyond a call / pot after calling) for likelihoods only. */
export function sizeClass(s, allIn = false) {
  if (allIn) return { name: 'allin', s: Math.min(Math.max(s, 0.15), 2.5) };
  if (s <= 0.2) return { name: 'min', s: 0.15 };
  if (s <= 0.45) return { name: 'small', s: 0.33 };
  if (s <= 0.85) return { name: 'medium', s: 0.66 };
  if (s <= 1.4) return { name: 'large', s: 1.1 };
  return { name: 'overbet', s: 1.75 };
}

/** Value share of a polar bet of size s: 1/(1+beta), beta = s/(1+s) * k_street. */
export const valueShareFor = (s, street) => 1 / (1 + (s / (1 + s)) * (MODEL.kStreet[street] || 1));

// ---------------------------------------------------------------- preflop read view: playability bands

const PLAY_SCORE = ALL_CLASSES.map((l) => {
  const eq = PREFLOP_EQUITY[l] ? PREFLOP_EQUITY[l][1] : 0.3;
  const suited = l.length === 3 && l[2] === 's' ? 1 : 0;
  const gap = Math.abs(RANKS.indexOf(l[0]) - RANKS.indexOf(l[1]));
  const connected = gap === 1 || (l[0] === 'A' && l[1] === '2') ? 1 : 0;
  return eq + 0.02 * suited + 0.01 * connected;
});
const CLASS_SHARE = ALL_CLASSES.map((l) => comboCount(l) / N_COMBOS);
const PREMIUM = new Set(['AA', 'KK', 'QQ', 'AKs', 'AKo']);

/**
 * Read-view per-class likelihood (Float64Array(169)): classes ordered chart-first (by baseline frequency bucket,
 * then playability); the band [offset, offset + width] of combo share gets ~1 with a 2%-of-combos logistic edge.
 */
export function bandLikelihood(freq, width, offset = 0) {
  const bucket = (f) => (f >= 0.75 ? 3 : f >= 0.25 ? 2 : f > 0.02 ? 1 : 0);
  const idx = Array.from({ length: N_CLASSES }, (_, c) => c);
  idx.sort((a, b) => bucket(freq[b]) - bucket(freq[a]) || PLAY_SCORE[b] - PLAY_SCORE[a]);
  const out = new Float64Array(N_CLASSES);
  const lo = Math.max(0, offset);
  const hi = lo + Math.max(0, width);
  const edge = 0.02;
  let c = 0;
  for (const cl of idx) {
    const mid = c + CLASS_SHARE[cl] / 2;
    out[cl] = sigmoid((hi - mid) / edge) * (lo > 0 ? sigmoid((mid - lo) / edge) : 1);
    c += CLASS_SHARE[cl];
  }
  return out;
}

// ---------------------------------------------------------------- tempered update

/**
 * In-place tempered Bayesian update w <- w * L^gamma over the combos with mask[k] (all if mask is null).
 * gamma = 1 unless the effective sample size would fall below essFloor; then the largest gamma that keeps
 * ESS >= essFloor (bisection; gamma = 0.6 is used when that already suffices), or 0.6 when the range
 * was already thinner than the floor. Updates that would leave < 1e-6 of the mass are skipped (collapse guard).
 * Returns { gamma, ess, collapsed }.
 */
export function temperedUpdate(range, L, { mask = null, essFloor = MODEL.essFloor } = {}) {
  const stats = (g) => {
    let s = 0;
    let s2 = 0;
    for (let k = 0; k < N_COMBOS; k++) {
      if ((mask && !mask[k]) || !(range[k] > 0)) continue;
      const x = range[k] * (g === 1 ? L[k] : g === 0 ? 1 : Math.pow(L[k], g));
      s += x;
      s2 += x * x;
    }
    return { mass: s, ess: s2 > 0 ? (s * s) / s2 : 0 };
  };
  const bisect = (lo, hi, steps) => {
    for (let i = 0; i < steps; i++) {
      const mid = (lo + hi) / 2;
      if (stats(mid).ess >= essFloor) lo = mid;
      else hi = mid;
    }
    return lo;
  };
  const before = stats(0);
  let gamma = 1;
  let after = stats(1);
  if (after.ess < essFloor) {
    if (before.ess < essFloor) gamma = 0.6; // already thinner than the floor: temper but keep learning
    else gamma = stats(0.6).ess >= essFloor ? bisect(0.6, 1, 12) : bisect(0, 0.6, 16);
    after = stats(gamma);
  }
  if (!(after.mass > 1e-6 * before.mass)) return { gamma: 0, ess: before.ess, collapsed: true };
  for (let k = 0; k < N_COMBOS; k++) {
    if ((mask && !mask[k]) || !(range[k] > 0)) continue;
    range[k] *= gamma === 1 ? L[k] : Math.pow(L[k], gamma);
  }
  // underflow guard: rescale so that the largest weight is at least 1e-20 (relative weights unchanged)
  let mx = 0;
  for (let k = 0; k < N_COMBOS; k++) if (range[k] > mx) mx = range[k];
  if (mx > 0 && mx < 1e-20) for (let k = 0; k < N_COMBOS; k++) range[k] /= mx;
  return { gamma, ess: after.ess, collapsed: false };
}

// ---------------------------------------------------------------- crude fallbacks (no injected preflop.js functions)

function basicSpot({ events, positions, seat, upto }) {
  let raises = 0;
  let limpers = 0;
  let callers = 0;
  for (let i = 0; i < upto; i++) {
    const e = events[i];
    if (e.type !== 'action' || e.street !== 'preflop') continue;
    if (e.action === 'raise' || e.action === 'bet') {
      raises++;
      callers = 0;
    } else if (e.action === 'call') {
      if (raises === 0) limpers++;
      else callers++;
    }
  }
  const position = positions ? positions[seat] : '';
  let kind;
  if (raises === 0) kind = position === 'BB' ? 'bbOption' : limpers ? 'vsLimp' : 'RFI';
  else if (raises === 1) kind = callers ? 'squeeze' : 'vsOpen';
  else kind = raises === 2 ? 'vs3bet' : 'vs4bet';
  return { kind, position, raises, limpers, callers, fallback: true };
}

// [raise width, call width] as shares of combos, by spot kind
const FALLBACK_WIDTH = { RFI: [0.25, 0], vsLimp: [0.15, 0.15], vsOpen: [0.06, 0.18], squeeze: [0.04, 0.08], vs3bet: [0.03, 0.08], vs4bet: [0.02, 0.02], bbOption: [0.08, 1], other: [0.05, 0.15] };

function basicStrategy(spot) {
  const [wr, wc] = FALLBACK_WIDTH[spot && spot.kind] || FALLBACK_WIDTH.other;
  const out = {};
  for (const l of ALL_CLASSES) {
    const p = CLASS_PERCENTILE[l];
    const raise = p <= wr ? 1 : 0;
    const call = !raise && p <= wr + wc ? 1 : 0;
    out[l] = { fold: 1 - raise - call, call, raise, allin: 0 };
  }
  return out;
}

// ---------------------------------------------------------------- postflop likelihood pieces

/** Range weight of w over the live combos. */
function liveWeight(live, w) {
  let W = 0;
  for (const k of live) W += w[k];
  return W;
}

/** Value and bluff memberships of a polar bet with frequency f and value share rho, for range weights w. */
function polarMasses(feat, w, f, rho) {
  const W = liveWeight(feat.live, w);
  const mv = new Float64Array(N_COMBOS);
  softTopSorted(feat.orderE, feat.e, w, rho * f * W, MODEL.edge * W, mv);
  const pool = new Float64Array(N_COMBOS);
  for (const k of feat.live) pool[k] = w[k] * (1 - mv[k]);
  const mb = new Float64Array(N_COMBOS);
  softTopSorted(feat.orderBS, feat.bs, pool, (1 - rho) * f * W, MODEL.edge * W, mb);
  return { mv, mb };
}

/** L(bet | k) = value membership + bluff membership. */
function betLikelihood(feat, w, f, rho) {
  const { mv, mb } = polarMasses(feat, w, f, rho);
  const L = new Float64Array(N_COMBOS);
  for (const k of feat.live) L[k] = mv[k] + (1 - mv[k]) * mb[k];
  return L;
}

/** L(check | k) = 1 - L(bet | k), with a trap share tau of the value region kept. */
function checkLikelihood(feat, w, f, rho, tau) {
  const { mv, mb } = polarMasses(feat, w, f, rho);
  const L = new Float64Array(N_COMBOS);
  for (const k of feat.live) L[k] = Math.max(0, 1 - (1 - tau) * mv[k] - (1 - mv[k]) * mb[k]);
  return L;
}

/** L(call | k): the top g of the range by defence value, the strongest part calling only half the time. */
function callLikelihood(feat, w, g) {
  const W = liveWeight(feat.live, w);
  const mc = new Float64Array(N_COMBOS);
  softTopSorted(feat.orderDV, feat.dv, w, g * W, MODEL.edge * W, mc);
  const mt = new Float64Array(N_COMBOS);
  softTopSorted(feat.orderE, feat.e, w, MODEL.callTopShare * g * W, MODEL.edge * W, mt);
  const L = new Float64Array(N_COMBOS);
  for (const k of feat.live) L[k] = mc[k] * (1 - 0.5 * mt[k]);
  return L;
}

/** Weighted percentile (0 = weakest) of combo k inside range w ranked by e; ties count half. */
function percentileIn(w, e, k, mask) {
  const ek = e[k];
  const a = COMBO_A[k];
  const b = COMBO_B[k];
  let below = 0;
  let tie = 0;
  let tot = 0;
  for (let m = 0; m < N_COMBOS; m++) {
    if (!(w[m] > 0) || (mask && !mask[m])) continue;
    if (m !== k && (COMBO_A[m] === a || COMBO_A[m] === b || COMBO_B[m] === a || COMBO_B[m] === b)) continue;
    tot += w[m];
    if (e[m] < ek - 1e-9) below += w[m];
    else if (e[m] <= ek + 1e-9) tie += w[m];
  }
  return tot > 0 ? (below + 0.5 * tie) / tot : 0.5;
}

const emptyCounters = () => ({ bets: 0, bluffs: 0, riverBets: 0, riverBluffs: 0, calls: 0, lightCalls: 0, by: {} });

// ---------------------------------------------------------------- the tracker

/**
 * Frequency of `key` ('fold'|'call'|'raise'|'allin') for class index c, from either strategy shape preflop.js exports:
 * classStrategy's { [label]: { fold, call, raise, allin } } or preflopStrategy's { fold, call, raise, allin:
 * Float64Array(169) } (ALL_CLASSES order). Missing values read as 0.
 */
function classFreq(strat, c, key) {
  const vec = strat[key];
  const v = vec && typeof vec === 'object' && vec.length === N_CLASSES ? vec[c] : (strat[ALL_CLASSES[c]] || {})[key];
  return Number.isFinite(v) ? v : 0;
}

export class RangeTracker {
  constructor({ preflopStrategy = null, spotFromHistory = null, stats = null, showdownStore = null, runouts, prune } = {}) {
    this.preflopStrategy = preflopStrategy;
    this.spotFromHistory = spotFromHistory;
    this.statsFn = stats;
    this.runouts = runouts;
    this.prune = prune;
    this.sd = showdownStore || {}; // showdown counters per seat (persist across hands)
    this._resetHand(null, null);
  }

  // ---- public API

  /** Process every event of view.events not processed yet (a new view.handId starts a new hand). */
  update(view) {
    if (!view || !Array.isArray(view.events)) return;
    const hid = view.handId ?? `hand:${view.handNumber ?? 0}`;
    if (hid !== this.handId || view.events.length < this.next) this._resetHand(hid, view); // new hand or rewind
    const ev = view.events;
    for (let i = this.next; i < ev.length; i++) {
      try {
        this._process(ev, i, view);
      } catch (err) {
        this.errors.push(String(err && err.message ? err.message : err));
      }
    }
    this.next = ev.length;
  }

  /** Copy of a player's range (Float32Array(1326), no card removal). Unknown seats: all ones. */
  range(seat, which = 'baseline') {
    const r = (which === 'read' ? this.read : this.base)[seat];
    return r ? Float32Array.from(r) : new Float32Array(N_COMBOS).fill(1);
  }

  /** The street table shared by everyone in this hand for `board` (built from the current ranges on first use). */
  streetTable(board, include = []) {
    const ranges = [];
    for (const s of this.live) {
      ranges.push(this.base[s]);
      if (this.read[s] !== this.base[s]) ranges.push(this.read[s]);
    }
    return getStreetTable({ key: this.handId ?? 'nohand', seedKey: this.seedKey, board, ranges, include, runouts: this.runouts, prune: this.prune });
  }

  /** Diagnostics: which preflop model is used, read-view noise, hands behind the read, showdown counters. */
  info(seat) {
    const st = this._stats(seat);
    return {
      seat,
      model: this.preflopStrategy && this.spotFromHistory ? 'charts' : 'fallback-percentile',
      hands: st && Number.isFinite(st.hands) ? st.hands : 0,
      erratic: this._erratic(seat),
      readEps: this._readEps(seat),
      lastGamma: this.lastGamma[seat] ?? 1,
      showdown: this.showdownStats(seat),
      errors: this.errors.slice(-3),
    };
  }

  /**
   * Learn from hole cards revealed at showdown (call it once per hand, before the next hand's update):
   * holes = {seat: [c1, c2]} or an array indexed by seat. Returns the number of actions classified.
   */
  observeShowdown({ handId = this.handId, holes } = {}) {
    if (!holes || handId !== this.handId) return 0;
    const entries = Array.isArray(holes) ? holes.map((h, i) => [i, h]) : Object.entries(holes).map(([s, h]) => [Number(s), h]);
    let n = 0;
    for (const [seat, h] of entries) {
      if (!h || h.length !== 2) continue;
      const k = comboIndex(h[0], h[1]);
      if (k < 0) continue;
      for (const rec of this.records) {
        if (rec.seat !== seat || rec.done) continue;
        rec.done = true;
        const q = percentileIn(rec.w, rec.e, k, rec.mask);
        const c = this._counters(seat);
        if (rec.kind === 'bet' || rec.kind === 'raise') {
          const bluff = q < MODEL.bluffQ && rec.d[k] < MODEL.bluffMaxDraw;
          const key = `${rec.street}:${rec.size}`;
          c.by[key] = c.by[key] || { n: 0, bluffs: 0 };
          c.by[key].n++;
          c.bets++;
          if (rec.street === 'river') c.riverBets++;
          if (bluff) {
            c.by[key].bluffs++;
            c.bluffs++;
            if (rec.street === 'river') c.riverBluffs++;
          }
        } else if (rec.kind === 'call') {
          c.calls++;
          if (q < MODEL.lightCallQ) c.lightCalls++;
        }
        n++;
      }
    }
    return n;
  }

  /** Showdown counters of a seat: { bets, bluffs, riverBets, riverBluffs, calls, lightCalls, by: {'street:size': {n, bluffs}} }. */
  showdownStats(seat) {
    const c = this.sd[seat] || emptyCounters();
    return { ...c, by: JSON.parse(JSON.stringify(c.by)) };
  }

  // ---- internals

  _counters(seat) {
    if (!this.sd[seat]) this.sd[seat] = emptyCounters();
    return this.sd[seat];
  }

  _resetHand(hid, view) {
    this.handId = hid;
    // runout seeds come from the hand number (stable across runs of a seeded session), not from handId
    this.seedKey = view ? stableHandKey(view) : hid ?? 'nohand';
    this.next = 0;
    this.base = {};
    this.read = {};
    this.live = [];
    this.allIn = new Set();
    this.records = [];
    this.errors = [];
    this.put = {}; // chips each seat has put in so far this hand, from the events processed
    this.startStack = {}; // each seat's stack at the start of the hand
    this.lastGamma = {};
    this.statsCache = {};
    this.street = 'preflop';
    this.board = [];
    this.streetState = null;
    this.preflopAggressor = -1;
    this.dealer = view ? view.dealer ?? 0 : 0;
    this.nSeats = view && view.players ? view.players.length : 2;
    this.nDealt = 6; // players dealt in: the table size the read view's preflop priors refer to
    if (!view || !view.players) return;
    for (const p of view.players) {
      if (p.inHand === false) continue;
      this.startStack[p.id] = (Number(p.stack) || 0) + (Number(p.contributed) || 0);
      this.live.push(p.id);
      this.base[p.id] = new Float32Array(N_COMBOS).fill(1);
      this.read[p.id] = this.statsFn ? new Float32Array(N_COMBOS).fill(1) : this.base[p.id];
    }
    if (this.live.length >= 2) this.nDealt = this.live.length;
  }

  _stats(seat) {
    if (!this.statsFn) return null;
    if (!(seat in this.statsCache)) {
      let st = null;
      try {
        st = this.statsFn(seat) || null;
      } catch {
        st = null;
      }
      this.statsCache[seat] = st;
    }
    return this.statsCache[seat];
  }

  /**
   * Erratic = very loose or hyper-aggressive over >= 20 hands (Random / Maniac style): noisier read view.
   * The thresholds sit as far above the table size's baseline as the 6-max 0.60 VPIP / 0.40 PFR do
   * (+0.36 / +0.21, capped at 0.92 / 0.85), so a normal heads-up player (VPIP 0.72) is not erratic.
   */
  _erratic(seat) {
    const st = this._stats(seat);
    if (!st || !(st.hands >= 20)) return false;
    const n = this.nDealt;
    const vpip = shrink(st.vpip, 'vpip', n);
    const pfr = shrink(st.pfr, 'pfr', n);
    const vT = Math.min(0.92, priorFor('vpip', n)[0] + 0.36);
    const pT = Math.min(0.85, priorFor('pfr', n)[0] + 0.21);
    return vpip >= vT || (pfr >= pT && st.af >= 4);
  }

  _readEps(seat) {
    if (this._erratic(seat)) return MODEL.epsErratic;
    const st = this._stats(seat);
    return st && st.hands >= 30 ? MODEL.epsPost : MODEL.epsReadThin;
  }

  _process(ev, i, view) {
    const e = ev[i];
    if (e.type === 'street') {
      this._newStreet(e);
      return;
    }
    if (e.type === 'post' || e.type === 'action') this.put[e.player] = (this.put[e.player] || 0) + (Number(e.amount) || 0);
    else if (e.type === 'refund') this.put[e.player] = (this.put[e.player] || 0) - (Number(e.amount) || 0);
    if (e.type !== 'action' || !this.base[e.player]) return;
    const p = e.player;
    if (e.action === 'fold') {
      this.live = this.live.filter((s) => s !== p);
      if (this.streetState) this.streetState.acted.add(p);
      return;
    }
    if (e.allIn) this.allIn.add(p);
    if (e.street === 'preflop') {
      this._preflopAction(ev, i, view, e);
      if (e.action === 'raise' || e.action === 'bet') this.preflopAggressor = p;
      return;
    }
    this._postflopAction(view, e);
  }

  _newStreet(e) {
    let initiative = this.street === 'preflop' ? this.preflopAggressor : this.streetState ? this.streetState.lastAggressor : -1;
    if (initiative >= 0 && !this.live.includes(initiative)) initiative = -1;
    this.street = e.street;
    if (e.board) this.board = [...e.board];
    this.streetState = { initiative, acted: new Set(), checked: new Set(), lastAggressor: -1, lastAggressive: null, betCount: 0 };
  }

  // ---- preflop

  _preflopAction(ev, i, view, e) {
    let spot = null;
    let strat = null;
    try {
      const useS1 = this.spotFromHistory && this.preflopStrategy;
      const args = { events: ev, positions: view.positions, players: view.players, bigBlind: view.bigBlind, ante: view.ante, seat: e.player, upto: i };
      spot = useS1 ? this.spotFromHistory(args) : basicSpot(args);
      strat = spot ? (useS1 ? this.preflopStrategy(spot) : basicStrategy(spot)) : null;
    } catch (err) {
      this.errors.push(`preflop model: ${err && err.message ? err.message : err}`);
    }
    if (!strat) return;
    const aggressive = e.action === 'raise' || e.action === 'bet';
    // per-class frequency of the observed action under the baseline strategy
    const freq = new Float64Array(N_CLASSES);
    for (let c = 0; c < N_CLASSES; c++) {
      const g = (key) => classFreq(strat, c, key);
      let f = 0;
      if (aggressive) f = g('raise') + g('allin'); // an all-in reads as a strong range, never as "any two"
      else if (e.action === 'call') f = g('call');
      else if (e.action === 'check') f = 1 - g('raise') - g('allin');
      freq[c] = Math.max(0, Math.min(1, f));
    }
    const p = e.player;
    const eps = aggressive ? MODEL.epsPreRaise : MODEL.epsPreCall;
    const Lb = new Float64Array(N_COMBOS);
    for (let k = 0; k < N_COMBOS; k++) Lb[k] = Math.max(freq[CLASS_OF[k]], eps);
    const shared = this.read[p] === this.base[p];
    this.lastGamma[p] = temperedUpdate(this.base[p], Lb).gamma;
    if (shared) return;
    const Lc = this._preflopRead(p, spot, e, freq, aggressive);
    const epsR = this._erratic(p) ? MODEL.epsErratic : this._readEps(p) > MODEL.epsPost ? 2 * eps : eps;
    const Lr = new Float64Array(N_COMBOS);
    for (let k = 0; k < N_COMBOS; k++) Lr[k] = (1 - epsR) * Lc[CLASS_OF[k]] + epsR;
    temperedUpdate(this.read[p], Lr);
  }

  /** Read-view per-class likelihood of a preflop action (Float64Array(169)). */
  _preflopRead(p, spot, e, freq, aggressive) {
    const st = this._stats(p);
    if (!st || e.action === 'check') return freq;
    const kind = (spot && spot.kind) || 'other';
    let chartW = 0;
    for (let c = 0; c < N_CLASSES; c++) chartW += freq[c] * CLASS_SHARE[c];
    // stats against the baseline of this table size (heads-up opens and flats are much wider than 6-max)
    const nP = this.nDealt;
    const mu = (key) => priorFor(key, nP)[0];
    const vpip = shrink(st.vpip, 'vpip', nP);
    const pfr = shrink(st.pfr, 'pfr', nP);
    const ratio = (key) => Math.max(0.25, Math.min(4, shrink(st[key], key, nP) / mu(key)));
    if (aggressive) {
      let r;
      if (kind === 'RFI') r = ratio('rfi');
      else if (kind === 'vsOpen' || kind === 'squeeze') r = ratio('threeBet');
      else if (kind === 'vs3bet' || kind === 'vs4bet' || kind === 'vsJam') r = ratio('fourBet');
      else r = Math.max(0.25, Math.min(4, pfr / mu('pfr')));
      // raise size vs the standard size for the spot
      let sizeAdj = 1;
      if (!e.allIn) {
        const faced = e.to - e.amount + (e.toCall || 0); // the bet faced before this raise
        const mult = faced > 0 ? e.to / faced : 2.5;
        const std = kind === 'RFI' || kind === 'vsLimp' || kind === 'bbOption' ? 2.5 : kind === 'vs3bet' || kind === 'vs4bet' ? 2.4 : 3.5;
        if (mult >= 1.5 * std) sizeAdj = 0.8;
        else if (mult <= 2.05) sizeAdj = 1.1;
      }
      return chartW > 0.002 ? bandLikelihood(freq, chartW * r * sizeAdj) : bandLikelihood(freq, Math.min(1, pfr * sizeAdj));
    }
    // calls: limps sit below the player's raising band; flats scale with vpip - pfr
    let L;
    if (kind === 'RFI') L = bandLikelihood(freq, 1.2 * shrink(st.limp, 'limp', nP), 0.6 * shrink(st.rfi, 'rfi', nP));
    else {
      const callRatio = Math.max(0.25, Math.min(8, Math.max(0.005, vpip - pfr) / Math.max(0.02, mu('vpip') - mu('pfr'))));
      L = chartW > 0.002 ? bandLikelihood(freq, chartW * callRatio) : bandLikelihood(freq, Math.min(1, 1.2 * (vpip - pfr)), 0.5 * pfr);
    }
    if (pfr / Math.max(1e-6, vpip) < 0.35) for (let c = 0; c < N_CLASSES; c++) if (PREMIUM.has(ALL_CLASSES[c])) L[c] = Math.max(L[c], 0.3);
    return L;
  }

  // ---- postflop

  /** Strength features of X's combos vs the other live baseline ranges on the current street. */
  _features(table, others, street) {
    const Ro = others.map((s) => this.base[s]);
    const isRiver = street === 'river';
    const mw = sweepMulti(table, Ro, { np: !isRiver });
    const e = mw.eq;
    const np = mw.np || new Float64Array(N_COMBOS);
    const sdv = isRiver ? e : sweepMulti(nowTable(table), Ro).eq;
    const live = table.liveList;
    const d = new Float64Array(N_COMBOS);
    const bs = new Float64Array(N_COMBOS);
    for (const k of live) {
      d[k] = Math.max(0, e[k] - sdv[k]);
      bs[k] = isRiver ? 1 - e[k] : d[k] + 0.5 * np[k] + 0.25 * (1 - sdv[k]) - 0.5 * (sdv[k] > 0.45 ? 1 : 0);
    }
    const all = table.live; // weight > 0 exactly for the table's combos
    return { live, e, np, sdv, d, bs, orderE: sortByScore(live, e, all), orderBS: sortByScore(live, bs, all) };
  }

  _postflopAction(view, e) {
    if (!this.streetState) this._newStreet({ street: e.street, board: view.board });
    const ss = this.streetState;
    const X = e.player;
    const street = e.street;
    const others = this.live.filter((s) => s !== X);
    const aggressive = e.action === 'bet' || e.action === 'raise';
    const facing = (e.toCall || 0) > 0;
    const nb = street === 'flop' ? 3 : street === 'turn' ? 4 : 5;
    const board = this.board.length === nb ? this.board : (view.board || []).slice(0, nb);
    const bookkeeping = () => {
      if (aggressive) {
        ss.lastAggressor = X;
        ss.lastAggressive = e;
        ss.betCount++;
      }
      if (e.action === 'check') ss.checked.add(X);
      ss.acted.add(X);
    };
    if (!others.length || board.length !== nb) {
      bookkeeping();
      return;
    }
    const table = this.streetTable(board);
    const feat = this._features(table, others, street);
    const live = feat.live;
    const rX = this.base[X];
    const W = liveWeight(live, rX);
    let RA = 0;
    for (const k of live) RA += rX[k] * feat.e[k];
    RA = W > 0 ? RA / W : 0.5;
    const ord = (s) => postflopOrder(s, this.dealer, this.nSeats);
    const ip = !this.live.some((s) => s !== X && !this.allIn.has(s) && ord(s) > ord(X));
    const tex = boardTexture(board);
    const wet = tex && Number.isFinite(tex.wetness) ? tex.wetness : 0;
    const nOpp = others.length;
    const st = this._stats(X);
    const hasRead = this.read[X] !== this.base[X];
    const rR = this.read[X];
    const role = ss.initiative === X ? 'aggressor' : ss.initiative >= 0 && !ss.acted.has(ss.initiative) ? 'donk' : 'probe';
    const isCbet = street === 'flop' && role === 'aggressor' && this.preflopAggressor === X;
    const afqRatio = st ? shrink(st.afq, 'afq') / PRIORS.afq[0] : 1;
    const clampF = (f) => Math.max(0.01, Math.min(0.98, f));

    let Lb = null;
    let Lr = null;
    let kind = null;
    let sz = null;
    if (aggressive) {
      kind = facing ? 'raise' : 'bet';
      // size = chips added beyond a call, relative to the pot after calling
      const s = Math.max(0.01, ((e.amount || 0) - (e.toCall || 0)) / Math.max(1, (e.potBefore || 0) + (e.toCall || 0)));
      sz = sizeClass(s, !!e.allIn);
      const rho = valueShareFor(sz.s, street);
      const fB = facing ? MODEL.raiseFreq[street] : rangeBetFrequency({ RA, NA: 0, W: wet, role, ip, street, nOpp });
      Lb = betLikelihood(feat, rX, fB, rho);
      if (hasRead) {
        let fR;
        if (facing) fR = ss.checked.has(X) ? shrink(st.checkRaise, 'checkRaise') : fB * afqRatio;
        else if (isCbet) fR = shrink(st.cbet, 'cbet');
        else if (street === 'flop' && role === 'donk') fR = shrink(st.donk, 'donk');
        else fR = fB * afqRatio;
        let rhoR = rho;
        const c = this.sd[X];
        if (street === 'river' && c && c.riverBets >= 10) rhoR = Math.max(0.2, 1 - shrink({ k: c.riverBluffs, n: c.riverBets }, 'riverBluffShare'));
        Lr = betLikelihood(feat, rR, clampF(fR), rhoR);
      }
    } else if (e.action === 'check') {
      kind = 'check';
      const rho = valueShareFor(0.5, street);
      const tau = ip ? MODEL.trap.ip : MODEL.trap.oop;
      const fB = rangeBetFrequency({ RA, NA: 0, W: wet, role, ip, street, nOpp });
      Lb = checkLikelihood(feat, rX, fB, rho, tau);
      if (hasRead) {
        let fR = fB * afqRatio;
        if (isCbet) fR = shrink(st.cbet, 'cbet');
        else if (street === 'flop' && role === 'donk') fR = shrink(st.donk, 'donk');
        Lr = checkLikelihood(feat, rR, clampF(fR), rho, tau);
      }
    } else if (e.action === 'call') {
      kind = 'call';
      const last = ss.lastAggressive;
      // break-even fold rate of the bet faced (chips risked vs the pot before it), shared by the defenders
      const risk = last ? Math.max(1, last.amount) : Math.max(1, e.toCall);
      const potB = last ? Math.max(1, last.potBefore) : Math.max(1, e.potBefore - e.toCall);
      const alpha = risk / (potB + risk);
      const MDF = 1 - Math.pow(alpha, 1 / Math.max(1, nOpp));
      const req = e.toCall / Math.max(1, e.potBefore + e.toCall);
      // The caller's stack-to-pot ratio right after this call, from the events: `view` can be from later in the hand
      // (the caller may have bet or shoved since), and a range must not depend on when the tracker was asked.
      const start = this.startStack[X];
      const spr = Number.isFinite(start) ? Math.max(0, start - (this.put[X] || 0)) / Math.max(1, e.potBefore + e.amount) : 5;
      const dv = new Float64Array(N_COMBOS);
      let fEV = 0;
      for (const k of live) {
        const R = realization(feat.e[k], { ip, nOpp, street, spr });
        dv[k] = feat.e[k] * R + 0.04 * feat.np[k];
        if (feat.e[k] * R >= req) fEV += rX[k];
      }
      fEV = W > 0 ? fEV / W : 0;
      feat.dv = dv;
      feat.orderDV = sortByScore(live, dv, table.live);
      Lb = callLikelihood(feat, rX, Math.min(1, Math.max(MODEL.kappa[street] * MDF, fEV)));
      if (hasRead) {
        const facedCbet = street === 'flop' && last && last.player === this.preflopAggressor && ss.betCount === 1;
        const fold = facedCbet ? shrink(st.foldToCbet, 'foldToCbet') : shrink(st.ftb, 'ftb');
        Lr = callLikelihood(feat, rR, Math.max(0.05, Math.min(1, 1 - fold)));
      }
    }
    bookkeeping();
    if (!Lb) return;

    // keep what showdown learning needs (pre-action baseline range and strengths)
    if (kind !== 'check') {
      this.records.push({ seat: X, street, kind, size: sz ? sz.name : null, w: Float32Array.from(rX), e: Float32Array.from(feat.e), d: Float32Array.from(feat.d), mask: Uint8Array.from(table.live), done: false });
    }
    // noise-mix and apply over the combos not blocked by the board (pruned combos get the noise floor)
    const bm = new Uint8Array(52);
    for (const c of board) bm[c] = 1;
    const mask = new Uint8Array(N_COMBOS);
    for (let k = 0; k < N_COMBOS; k++) mask[k] = bm[COMBO_A[k]] || bm[COMBO_B[k]] ? 0 : 1;
    const apply = (range, L, eps) => {
      const Lm = new Float64Array(N_COMBOS);
      for (let k = 0; k < N_COMBOS; k++) if (mask[k]) Lm[k] = table.live[k] ? (1 - eps) * L[k] + eps : eps;
      return temperedUpdate(range, Lm, { mask });
    };
    this.lastGamma[X] = apply(rX, Lb, MODEL.epsPost).gamma;
    if (hasRead) apply(rR, Lr || Lb, this._readEps(X));
  }
}
