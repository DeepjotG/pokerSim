// Preflop charts for the near-GTO (approx.) engine, plus the range utilities the
// preflop module needs (class-weight vectors, playability ordering, scaling).
//
// WHAT THESE CHARTS ARE (honesty note)
//   The 100bb ranges below are a transcription of published solver outputs (no rake,
//   2.5bb opens, SB 3bb, simplified to "core" hands played 100% plus "mix" hands played
//   50%). They are NOT computed here and they are not exact equilibria; label anything
//   built from them as "near-GTO (approx.)". Every combo count / percentage quoted in the
//   comments is verified by tests/charts.test.js with parseRange + rangeComboCount.
//
// CHART KEYS
//   RFI charts are keyed by playersBehind (players still to act after the opener,
//   blinds included), not by the engine's seat name: the engine calls the first 6-max
//   seat 'UTG' but it plays like 9-max LJ (5 behind -> EP5).
//     8 behind EP8 | 7 EP7 | 6 EP6 | 5 EP5 | 4 HJ | 3 CO | 2 BTN | 1 SB | BB
//   Heads-up (2 dealt in): the button/SB is HU_SB and the other player HU_BB.
//   chartKeyFor(positionName, nDealt) performs this mapping.
//
// DATA SHAPES (all strings use src/core/ranges.js notation)
//   RFI[key]           { core, mix }                     open-raise (mix = 50%)
//   THREE_BET[id]      { value, bluff, valueMix? }       vs a single open (mix = 50%)
//   FLAT[id]           string                            cold-call vs a single open
//   BB_DEFEND[group]   string                            BB continue (= call + 3-bet)
//   VS_3BET[id]        { continue, value4, bluff4, value4Mix?, value4MixFreq? }   opener facing a 3-bet
//   VS_4BET[id]        { jam, callIP, callOOP, callOOPMix?, jamShort, bluffJam?, bluffFreq? }  3-bettor facing a 4-bet
//   COLD_4BET          { value, valueLP, bluffLP }        facing open + 3-bet
//   ISO[group]         string (BB: { value, bluff })     raise vs limper(s)
//   SQUEEZE            { valueVsEP, value, bluff }       open + cold-caller(s)
//   OVERLIMP, SB_COMPLETE, OVERCALL                      derived (see below)
// Ranges that the design left unspecified (heads-up SB vs a 3-bet, heads-up BB vs a
// limp) were derived here with the heads-up equity matrix; see HU_* below.

import { ALL_CLASSES, parseRange, comboCount } from '../core/ranges.js';
import { PREFLOP_EQUITY } from '../data/preflop.js';

export const N_CLASSES = 169;

// ------------------------------------------------------------------ chart data

/** Open-raise (raise first in) charts. Core = 100%, mix = 50%. */
export const RFI = {
  // 9-max early seats (12.4% / 13.7% / 15.5% core; 14.6 / 16.0 / 17.5% effective)
  EP8: { core: '55+, A9s+, A5s-A4s, KTs+, QTs+, JTs, T9s, AJo+, KQo', mix: '44-22, A8s, A3s, K9s, 98s, ATo, KJo' },
  EP7: { core: '44+, A8s+, A5s-A3s, KTs+, QTs+, JTs, T9s, 98s, AJo+, KQo', mix: '33-22, A7s, A2s, K9s, Q9s, J9s, 87s, ATo, KJo' },
  EP6: { core: '44+, A2s+, K9s+, Q9s+, JTs, T9s, 98s, 87s, AJo+, KQo', mix: '33-22, K8s, J9s, T8s, 76s, ATo, KJo' },
  // 6-max UTG = 9-max LJ (244 combos, 18.4%; 19.5% effective)
  EP5: { core: '33+, A2s+, K9s+, Q9s+, J9s+, T9s, 98s, 87s, 76s, ATo+, KJo+', mix: '22, K8s, T8s, 65s, QJo' },
  HJ: { core: '22+, A2s+, K7s+, Q9s+, J9s+, T8s+, 97s+, 87s, 76s, 65s, ATo+, KTo+, QJo', mix: 'K6s, Q8s, J8s, 54s, A9o, JTo' },
  CO: {
    core: '22+, A2s+, K5s+, Q8s+, J8s+, T8s+, 97s+, 86s+, 75s+, 64s+, 54s, A8o+, KTo+, QTo+, JTo',
    mix: 'K4s-K2s, Q7s-Q6s, J7s, T7s, 53s, A7o, A5o, K9o',
  },
  BTN: {
    core: '22+, A2s+, K2s+, Q4s+, J6s+, T6s+, 95s+, 85s+, 74s+, 63s+, 53s+, 43s, A2o+, K8o+, Q9o+, J9o+, T9o',
    mix: 'Q3s-Q2s, J5s-J4s, T5s, 84s, 73s, 52s, 42s, K7o-K6o, Q8o, J8o, T8o, 98o',
  },
  // SB first in vs the BB: raise to 3bb or fold (no open-limp in the baseline)
  SB: {
    core: '22+, A2s+, K2s+, Q5s+, J7s+, T7s+, 96s+, 86s+, 75s+, 65s, 54s, A2o+, K8o+, Q9o+, J9o+, T9o',
    mix: 'Q4s-Q2s, J6s-J5s, T6s, 95s, 85s, 74s, 64s, 53s, 43s, K7o-K6o, Q8o, J8o, T8o',
  },
  // heads-up button (posts the SB, acts first preflop), 2.5bb at 100bb
  HU_SB: {
    core: '22+, A2s+, K2s+, Q2s+, J2s+, T2s+, 92s+, 82s+, 72s+, 62s+, 52s+, 42s+, 32s, A2o+, K2o+, Q2o+, J4o+, T5o+, 96o+, 86o+, 75o+, 65o, 54o',
    mix: 'J3o-J2o, T4o-T3o, 95o, 85o, 74o, 64o, 53o',
  },
};

/**
 * 3-bet ranges facing a single open (value and bluff are disjoint). Ids are
 * <responder>_vs_<opener group>: IP = a non-blind seat acting after the opener.
 * BTN_vs_CO is the only IP spot vs a CO open. valueMix hands 3-bet 50% (and flat 50%).
 */
export const THREE_BET = {
  IP_vs_EP: { value: 'QQ+, AKs, AKo', valueMix: 'JJ, AQs', bluff: 'A5s-A4s, K9s, 76s, 65s' },
  IP_vs_HJ: { value: 'JJ+, AQs+, AKo', bluff: 'A5s-A2s, K9s, Q9s, 76s, 65s, 54s' },
  BTN_vs_CO: { value: 'TT+, AJs+, KQs, AQo+', bluff: 'A5s-A2s, K9s-K8s, Q9s, J8s, 75s, 64s, 54s, KJo' },
  SB_vs_EP: { value: 'JJ+, AQs+, KQs, AKo', bluff: 'A5s-A4s, 65s' },
  SB_vs_HJ: { value: 'TT+, AJs+, KQs, AQo+', bluff: 'A5s-A2s, KJs, 76s, 65s' },
  SB_vs_CO: { value: '99+, ATs+, KJs+, QJs, AJo+, KQo', bluff: 'A5s-A2s, KTs-K9s, QTs, JTs, T9s, 98s, 87s, 76s' },
  SB_vs_BTN: { value: '88+, A6s+, KTs+, QJs, ATo+, KJo+', bluff: 'A5s-A2s, K9s-K8s, QTs, JTs, T9s, 98s, 87s, 76s, 65s' },
  BB_vs_EP: { value: 'JJ+, AQs+, AKo', bluff: 'A5s-A4s, K9s, 76s' },
  BB_vs_HJ: { value: 'TT+, AJs+, KQs, AKo', bluff: 'A5s-A2s, K9s-K8s, 65s' },
  BB_vs_CO: { value: 'TT+, ATs+, KJs+, AQo+', bluff: 'A5s-A2s, K9s-K7s, Q9s, J9s, T8s, 97s, 86s, 75s, 64s' },
  BB_vs_BTN: { value: '99+, ATs+, KTs+, QJs, AJo+, KQo', bluff: 'A5s-A2s, K9s-K6s, Q9s-Q8s, J8s, T8s, 97s, 86s, 75s, 64s, 53s' },
  // BB vs a 3bb SB open: the BB is in position postflop
  BB_vs_SB: {
    value: '88+, A9s+, KTs+, QTs+, JTs, ATo+, KJo+',
    bluff: 'A5s-A2s, K9s-K7s, Q9s-Q8s, J8s, T8s, 97s, 86s, 75s, 64s, 54s, A9o, KTo',
  },
  HU_BB_vs_SB: { value: '88+, A8s+, KTs+, QJs, ATo+, KJo+', bluff: 'A5s-A2s, K8s-K6s, J8s, T8s, 97s, 86s, 75s, 64s, 53s' },
};

/**
 * Vs 9-max EP8/EP7 opens (opener range <= 14%): the vs-EP sets without the 'JJ, AQs' mix
 * and with A5s as the only bluff.
 */
export const THREE_BET_VS_TIGHT_EP = { value: 'QQ+, AKs, AKo', bluff: 'A5s' };

/** Cold-call (flat) ranges vs a single open, non-blind seats. The SB never flats at 100bb. */
export const FLAT = {
  BTN_vs_EP: 'JJ-22, AQs-ATs, KTs+, QTs+, JTs, T9s, 98s, 87s, AQo',
  IP_vs_EP: 'JJ-77, AQs-AJs, KQs, QJs, JTs, AQo', // HJ/CO (and 9-max middle seats): players behind can squeeze
  BTN_vs_HJ: 'TT-22, AJs-ATs, KTs+, QTs+, JTs, T9s, 98s, 87s, AQo, KQo',
  CO_vs_HJ: 'TT-77, AJs-ATs, KJs+, QJs, JTs, T9s, AQo',
  BTN_vs_CO: '99-22, ATs-A6s, KJs-KTs, QTs+, J9s+, T8s+, 97s+, 86s+, 76s, 65s, AJo-ATo, KQo',
};

/** Big-blind continue ranges (call + 3-bet) vs a single standard-size open. */
export const BB_DEFEND = {
  EP: '22+, A2s+, K2s+, Q6s+, J7s+, T7s+, 96s+, 85s+, 75s+, 64s+, 53s+, A9o+, KTo+, QTo+, JTo',
  HJ: '22+, A2s+, K2s+, Q5s+, J6s+, T6s+, 95s+, 85s+, 74s+, 63s+, 53s+, 43s, A8o+, K9o+, Q9o+, J9o+, T9o',
  CO: '22+, A2s+, K2s+, Q2s+, J5s+, T5s+, 95s+, 84s+, 74s+, 63s+, 52s+, 42s+, A4o+, K8o+, Q9o+, J9o+, T8o+, 98o, 87o',
  BTN: '22+, A2s+, K2s+, Q2s+, J3s+, T4s+, 94s+, 84s+, 73s+, 62s+, 52s+, 42s+, 32s, A2o+, K5o+, Q8o+, J8o+, T8o+, 97o+, 86o+, 76o, 65o',
  SB: '22+, A2s+, K2s+, Q2s+, J2s+, T3s+, 94s+, 84s+, 73s+, 62s+, 52s+, 42s+, 32s, A2o+, K4o+, Q7o+, J8o+, T8o+, 97o+, 87o',
  HU: '22+, A2s+, K2s+, Q2s+, J2s+, T2s+, 92s+, 82s+, 72s+, 62s+, 52s+, 42s+, 32s, A2o+, K2o+, Q3o+, J5o+, T6o+, 96o+, 86o+, 75o+, 65o, 54o',
};

/**
 * Opener facing a 3-bet: continue (= call + 4-bet); the 4-bet sets are subsets of
 * continue. MP = HJ or CO opener; Blind = the 3-bettor is the SB or BB.
 * value4Mix hands 4-bet value4MixFreq of the time (when the condition holds) and call otherwise.
 */
export const VS_3BET = {
  EP_vs_IP: {
    continue: '77+, ATs+, KJs+, QJs, JTs, T9s, AQo+, A5s-A4s',
    value4: 'KK+, AKs',
    bluff4: 'A5s-A4s',
    value4Mix: 'QQ, AKo',
    value4MixFreq: 0.3, // only vs BTN 3-bets
  },
  EP_vs_Blind: { continue: '88+, AJs+, KQs, QJs, JTs, T9s, AQo+, A5s-A4s', value4: 'KK+, AKs', bluff4: 'A5s-A4s' },
  MP_vs_IP: { continue: '66+, A9s+, A5s-A4s, KTs+, QTs+, JTs, T9s, 98s, AJo+, KQo', value4: 'QQ+, AKs, AKo', bluff4: 'A5s-A4s' },
  MP_vs_Blind: {
    continue: '55+, A8s+, A5s-A3s, K9s+, Q9s+, J9s+, T9s, 98s, 87s, AJo+, KQo',
    value4: 'QQ+, AKs, AKo',
    bluff4: 'A5s-A3s',
  },
  BTN_vs_Blind: {
    continue: '44+, A2s+, K8s+, Q9s+, J9s+, T8s+, 97s+, 86s+, 76s, 65s, ATo+, KJo+, QJo',
    value4: 'QQ+, AKs, AKo',
    bluff4: 'A5s-A2s',
    value4Mix: 'JJ, AQs',
    value4MixFreq: 0.5,
  },
  SB_vs_BB: {
    continue: '55+, A2s+, K9s+, Q9s+, J9s+, T9s, 98s, 87s, 76s, ATo+, KJo+, QJo',
    value4: 'QQ+, AKs, AKo',
    bluff4: 'A5s-A3s',
  },
  // Heads-up button vs a 4x BB 3-bet. Not in the design: derived with the HU equity matrix.
  // Calling 7.5bb to win 12.5bb needs 37.5% raw equity; every class below has >= 36.5% vs
  // the HU_BB_vs_SB value+bluff range (position makes up the gap). 34.8% of hands = 44.5%
  // of the HU_SB core continue (solver outputs continue roughly 45-55% of opens).
  HU_SB_vs_BB: {
    continue: '22+, A2s+, K4s+, Q6s+, J7s+, T7s+, 97s+, 87s, 76s, 65s, A2o+, K9o+, QTo+, JTo',
    value4: 'QQ+, AKs, AKo',
    bluff4: 'A5s-A3s, K5s-K4s',
    value4Mix: 'JJ, AQs',
    value4MixFreq: 0.5,
  },
};

/**
 * 3-bettor facing a 4-bet: jam = 5-bet all-in; callIP / callOOP flat with >= 80bb effective
 * (callOOPMix at 50%); below 80bb the jamShort hands jam instead of calling.
 *
 * Integration change against gto-design.md (which flats only in position and folds the rest):
 * with the design's sets the blinds folded 73-84% of their 3-bet ranges to a 4-bet, while a
 * 4-bet to ~22bb over a 10bb 3-bet only needs ~60% folds to show a profit with any two cards
 * (+7bb for 32o against the chart replies). The flats below are the hands whose one-step call
 * EV vs the modelled 4-bet range is clearly positive (equity x 0.75 realization out of position
 * beats the price); they lift the continue share to ~40-55% of the 3-bet range (fold 45-60%).
 */
export const VS_4BET = {
  vs_EP: { jam: 'KK+, AKs', callIP: 'QQ-JJ, AQs, AKo', callOOP: 'QQ-JJ, AQs, AKo', jamShort: 'QQ, AKo' },
  vs_LP: {
    jam: 'QQ+, AKs, AKo',
    callIP: 'JJ-88, AQs-ATs, KQs, AQo, AJo',
    callOOP: 'JJ-88, AQs-ATs, AQo',
    callOOPMix: 'AJo',
    jamShort: 'JJ-TT, AQs',
    bluffJam: 'A5s',
    bluffFreq: 0.25,
  },
};

/** Cold 4-bet facing an open and a 3-bet (no cold calls). */
export const COLD_4BET = { value: 'KK+, AKs', valueLP: 'QQ', bluffLP: 'A5s' };

/** Squeeze facing an open plus at least one cold-caller. */
export const SQUEEZE = { valueVsEP: 'QQ+, AKs, AKo', value: 'JJ+, AQs+, AKo', bluff: 'A5s-A4s' };

/** Iso-raise vs one limper (each extra limper removes the weakest 15% by playability). */
export const ISO = {
  EP: '66+, A9s+, A5s-A4s, KTs+, QTs+, JTs, AJo+, KQo',
  HJ: '55+, A7s+, A5s-A2s, K9s+, Q9s+, J9s+, T9s, ATo+, KJo+',
  CO: '44+, A2s+, K8s+, Q9s+, J9s+, T9s, 98s, A9o+, KTo+, QJo',
  BTN: '22+, A2s+, K6s+, Q8s+, J8s+, T8s+, 97s+, 87s, 76s, A7o+, KTo+, QTo+, JTo',
  SB: '66+, A8s+, A5s-A2s, KTs+, QTs+, JTs, ATo+, KJo+',
  BB: { value: '99+, ATs+, KJs+, AJo+, KQo', bluff: 'A5s-A4s' },
};

/**
 * Heads-up BB facing an SB limp (complete). Not in the design: derived with the HU equity
 * matrix vs a limping range of (HU_SB open minus TT+/AQs+/AKo). Value 16.3% (every class has
 * >= 55.8% equity vs that range) + playable/blocker bluffs 5.1% = 21.4%; the rest checks.
 */
export const HU_BB_VS_LIMP = {
  value: '55+, A8s+, KTs+, QTs+, JTs, A9o+, KTo+, QJo',
  bluff: 'A7s-A2s, K9s-K6s, Q9s, J9s, T9s, 98s, 87s, 76s, 65s',
};

/** SB "complete" base range vs limper(s); SB_COMPLETE = this minus the SB iso range. */
export const SB_COMPLETE_BASE = '22+, A2s+, K2s+, Q2s+, J2s+, T2s+, 92s+, 82s+, 72s+, 62s+, 52s+, 42s+, 32s, A2o+, KTo+, QTo+, JTo';

/** Extra multiway hands added to an over-call (cold-call behind a caller). */
export const OVERCALL_EXTRA = '22-66, 54s, 65s, 76s';

// ------------------------------------------------------------------ class vectors

/** label -> index in ALL_CLASSES (13x13 grid order). */
export const CLASS_INDEX = (() => {
  const m = {};
  ALL_CLASSES.forEach((l, i) => (m[l] = i));
  return m;
})();

/** Combos per class (6 / 4 / 12) in ALL_CLASSES order. */
export const CLASS_COMBOS = Float64Array.from(ALL_CLASSES, (l) => comboCount(l));

const RANKS = '23456789TJQKA';
const isPair = (l) => l.length === 2;
const isSuited = (l) => l.length === 3 && l[2] === 's';
const gapOf = (l) => Math.abs(RANKS.indexOf(l[0]) - RANKS.indexOf(l[1])) - 1; // 0 = connector

/**
 * Playability score (range-model "shape"): equity vs two random hands + 0.02 if suited
 * + 0.01 if connected. Used to widen or narrow ranges in a sensible order.
 */
export const PLAYABILITY = Float64Array.from(ALL_CLASSES, (l) => {
  const eq2 = PREFLOP_EQUITY[l] ? PREFLOP_EQUITY[l][1] : 0.3;
  return eq2 + (isSuited(l) ? 0.02 : 0) + (!isPair(l) && gapOf(l) === 0 ? 0.01 : 0);
});

/** Class indices sorted best-first by playability. */
export const PLAYABILITY_ORDER = Array.from({ length: N_CLASSES }, (_, i) => i).sort((a, b) => PLAYABILITY[b] - PLAYABILITY[a]);

/** Class indices sorted best-first by heads-up equity vs a random hand (CLASS_PERCENTILE order). */
export const EQUITY_ORDER = Array.from({ length: N_CLASSES }, (_, i) => i).sort(
  (a, b) => (PREFLOP_EQUITY[ALL_CLASSES[b]]?.[0] ?? 0) - (PREFLOP_EQUITY[ALL_CLASSES[a]]?.[0] ?? 0),
);

const setCache = new Map();
/** Parsed range string -> Set of labels (cached; '' -> empty set). */
export function classSet(str) {
  const key = str || '';
  let s = setCache.get(key);
  if (!s) {
    s = key.trim() ? parseRange(key) : new Set();
    setCache.set(key, s);
  }
  return s;
}

/** Range string -> Float64Array(169) of weights (default weight 1). */
export function vec(str, weight = 1) {
  const out = new Float64Array(N_CLASSES);
  for (const l of classSet(str)) out[CLASS_INDEX[l]] = weight;
  return out;
}

/** {core, mix} chart -> weights (core 1, mix mixFreq). */
export function chartVec(chart, mixFreq = 0.5) {
  const out = vec(chart.core || chart.value || '');
  const mixStr = chart.mix ?? chart.valueMix;
  if (mixStr) for (const l of classSet(mixStr)) if (!out[CLASS_INDEX[l]]) out[CLASS_INDEX[l]] = mixFreq;
  return out;
}

export const zeros = () => new Float64Array(N_CLASSES);
export const ones = () => new Float64Array(N_CLASSES).fill(1);

/** Combos covered by a weight vector (sum of combos x weight). */
export function rangeMass(w) {
  let m = 0;
  for (let i = 0; i < N_CLASSES; i++) m += CLASS_COMBOS[i] * w[i];
  return m;
}

/** Share of all 1326 combos covered by a weight vector. */
export const rangePct = (w) => rangeMass(w) / 1326;

/** Element-wise max (union of weighted ranges). */
export function vmax(...vs) {
  const out = zeros();
  for (const v of vs) for (let i = 0; i < N_CLASSES; i++) if (v[i] > out[i]) out[i] = v[i];
  return out;
}

/** a minus b (weights clipped at 0): the part of a not covered by b. */
export function vsub(a, b) {
  const out = zeros();
  for (let i = 0; i < N_CLASSES; i++) out[i] = Math.max(0, a[i] - b[i]);
  return out;
}

/** Element-wise min (intersection). */
export function vmin(a, b) {
  const out = zeros();
  for (let i = 0; i < N_CLASSES; i++) out[i] = Math.min(a[i], b[i]);
  return out;
}

/** Keep only the classes for which pred(label, index) is true. */
export function vfilter(w, pred) {
  const out = zeros();
  for (let i = 0; i < N_CLASSES; i++) if (w[i] > 0 && pred(ALL_CLASSES[i], i)) out[i] = w[i];
  return out;
}

/** Weight vector -> {label: weight} (only nonzero entries unless all = true). */
export function toObject(w, all = false) {
  const out = {};
  for (let i = 0; i < N_CLASSES; i++) if (all || w[i] > 0) out[ALL_CLASSES[i]] = w[i];
  return out;
}

/** {label: weight} or a weight vector -> Float64Array(169). */
export function fromObject(o) {
  if (!o) return zeros();
  if (o.length === N_CLASSES && typeof o !== 'string') return Float64Array.from(o);
  const out = zeros();
  for (const [l, v] of Object.entries(o)) if (l in CLASS_INDEX) out[CLASS_INDEX[l]] = Math.max(0, Math.min(1, Number(v) || 0));
  return out;
}

/**
 * Widen or narrow a weighted range to `factor` x its combo mass, following a score order
 * (default playability). Narrowing removes weight from the lowest-scored classes first;
 * widening first completes partially-played classes (chart classes first), then adds new
 * classes best-first. Options:
 *   score     Float64Array(169) ordering score (higher = kept / added first)
 *   eligible  (label, i) => bool: classes that may be ADDED when widening
 *   keep      Float64Array(169) of weights that must never be removed (e.g. 3-bet value)
 *   cap       maximum share of all combos (0..1) when widening
 */
export function scaleRange(w, factor, { score = PLAYABILITY, eligible = null, keep = null, cap = 1 } = {}) {
  const out = Float64Array.from(w);
  if (!(factor > 0)) return zeros();
  if (Math.abs(factor - 1) < 1e-9) return out;
  const total = rangeMass(out);
  let target = Math.min(total * factor, cap * 1326);
  const order = Array.from({ length: N_CLASSES }, (_, i) => i).sort((a, b) => score[b] - score[a]);
  if (factor < 1) {
    let excess = total - target;
    for (let k = order.length - 1; k >= 0 && excess > 1e-9; k--) {
      const i = order[k];
      const floor = keep ? Math.min(out[i], keep[i]) : 0;
      const removable = (out[i] - floor) * CLASS_COMBOS[i];
      if (removable <= 0) continue;
      const take = Math.min(removable, excess);
      out[i] -= take / CLASS_COMBOS[i];
      excess -= take;
    }
    return out;
  }
  let need = target - total;
  // pass 1: complete classes already in the range (partial weights), best first
  for (const i of order) {
    if (need <= 1e-9) break;
    if (out[i] > 0 && out[i] < 1) {
      const add = Math.min((1 - out[i]) * CLASS_COMBOS[i], need);
      out[i] += add / CLASS_COMBOS[i];
      need -= add;
    }
  }
  // pass 2: add new classes, best first
  for (const i of order) {
    if (need <= 1e-9) break;
    if (out[i] > 0) continue;
    if (eligible && !eligible(ALL_CLASSES[i], i)) continue;
    const add = Math.min(CLASS_COMBOS[i], need);
    out[i] = add / CLASS_COMBOS[i];
    need -= add;
  }
  return out;
}

/** Compact a set of labels (or weight vector with weight > 0) back into range notation. */
export function compactRange(input) {
  const set = input instanceof Set ? input : new Set(ALL_CLASSES.filter((l, i) => input[i] > 0));
  const out = [];
  const runs = [];
  for (let r = 12; r >= 0; r--) {
    const l = RANKS[r] + RANKS[r];
    if (!set.has(l)) continue;
    if (runs.length && runs[runs.length - 1][1] === r + 1) runs[runs.length - 1][1] = r;
    else runs.push([r, r]);
  }
  for (const [hi, lo] of runs) {
    if (hi === 12 && lo !== hi) out.push(`${RANKS[lo]}${RANKS[lo]}+`);
    else if (hi === lo) out.push(`${RANKS[hi]}${RANKS[hi]}`);
    else out.push(`${RANKS[hi]}${RANKS[hi]}-${RANKS[lo]}${RANKS[lo]}`);
  }
  for (const suf of ['s', 'o']) {
    for (let h = 12; h >= 1; h--) {
      const rr = [];
      for (let l = h - 1; l >= 0; l--) {
        if (!set.has(RANKS[h] + RANKS[l] + suf)) continue;
        if (rr.length && rr[rr.length - 1][1] === l + 1) rr[rr.length - 1][1] = l;
        else rr.push([l, l]);
      }
      for (const [a, b] of rr) {
        const H = RANKS[h];
        if (a === b) out.push(`${H}${RANKS[a]}${suf}`);
        else if (a === h - 1) out.push(`${H}${RANKS[b]}${suf}+`);
        else out.push(`${H}${RANKS[a]}${suf}-${H}${RANKS[b]}${suf}`);
      }
    }
  }
  return out.join(', ');
}

// ------------------------------------------------------------------ derived ranges

/** Over-limp (CO/BTN only): RFI core minus the iso range, restricted to pairs and suited hands. */
export const OVERLIMP = (() => {
  const out = {};
  for (const k of ['CO', 'BTN']) {
    const core = classSet(RFI[k].core);
    const iso = classSet(ISO[k]);
    out[k] = compactRange(new Set([...core].filter((l) => !iso.has(l) && (isPair(l) || isSuited(l)))));
  }
  return out;
})();

/** SB completes vs limper(s) with SB_COMPLETE_BASE minus the SB iso range (31.4%). */
export const SB_COMPLETE = (() => {
  const iso = classSet(ISO.SB);
  return compactRange(new Set([...classSet(SB_COMPLETE_BASE)].filter((l) => !iso.has(l))));
})();

/** Over-call ranges: the matching flat minus offsuit hands other than AQo/KQo, plus OVERCALL_EXTRA. */
export const OVERCALL = (() => {
  const out = {};
  for (const [k, s] of Object.entries(FLAT)) {
    const keep = [...classSet(s)].filter((l) => !(l.length === 3 && l[2] === 'o') || l === 'AQo' || l === 'KQo');
    out[k] = compactRange(new Set([...keep, ...classSet(OVERCALL_EXTRA)]));
  }
  return out;
})();

// ------------------------------------------------------------------ positions

/** Preflop action order by number of players dealt in (mirrors src/game/engine.js POSITION_NAMES). */
export const PREFLOP_ORDER = {
  2: ['SB', 'BB'],
  3: ['BTN', 'SB', 'BB'],
  4: ['CO', 'BTN', 'SB', 'BB'],
  5: ['HJ', 'CO', 'BTN', 'SB', 'BB'],
  6: ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
  7: ['UTG', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
  8: ['UTG', 'UTG+1', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
  9: ['UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
};

const BEHIND_KEYS = [null, 'SB', 'BTN', 'CO', 'HJ', 'EP5', 'EP6', 'EP7', 'EP8'];

/** RFI chart key for a seat with `behind` players still to act after it (blinds included). */
export function keyForBehind(behind) {
  if (behind <= 0) return 'BB';
  return BEHIND_KEYS[Math.min(8, behind)];
}

// Name-based fallback for position names that are not in PREFLOP_ORDER[nDealt].
const NAME_FALLBACK = { UTG: 'EP5', 'UTG+1': 'EP7', 'UTG+2': 'EP6', MP: 'EP6', LJ: 'EP5', HJ: 'HJ', CO: 'CO', BTN: 'BTN', SB: 'SB', BB: 'BB' };

/**
 * Chart key for an engine position name with nDealt players dealt in:
 * 'EP8'|'EP7'|'EP6'|'EP5'|'HJ'|'CO'|'BTN'|'SB'|'BB'|'HU_SB'|'HU_BB'.
 */
export function chartKeyFor(positionName, nDealt) {
  if (nDealt === 2) return positionName === 'BB' ? 'HU_BB' : 'HU_SB';
  if (positionName === 'BB') return 'BB';
  if (positionName === 'SB') return 'SB';
  const names = PREFLOP_ORDER[nDealt];
  const idx = names ? names.indexOf(positionName) : -1;
  if (idx < 0) return NAME_FALLBACK[positionName] || 'EP5';
  return keyForBehind(nDealt - 1 - idx);
}

/** Opener group used by the response charts: 'EP'|'HJ'|'CO'|'BTN'|'SB'|'HU_SB'|'BB'. */
export function groupOf(key) {
  if (key && key.startsWith('EP')) return 'EP';
  if (key === 'HU_BB') return 'BB';
  return key || 'EP';
}

/** Short human name of a chart key, e.g. 'EP5' -> 'UTG (6-max) / LJ'. */
export const KEY_NAMES = {
  EP8: 'UTG (9-max)',
  EP7: 'UTG+1',
  EP6: 'UTG+2 / MP',
  EP5: 'LJ / 6-max UTG',
  HJ: 'HJ',
  CO: 'CO',
  BTN: 'BTN',
  SB: 'SB',
  BB: 'BB',
  HU_SB: 'SB (heads-up button)',
  HU_BB: 'BB (heads-up)',
};

// ------------------------------------------------------------------ chart catalogue (UI)

/**
 * Flat list of the baseline (100bb) charts for the UI: [{ id, group, name, actions }]
 * where actions maps an action name ('raise', 'call', '3-bet', '4-bet', 'jam', ...) to
 * { label: freq }. Built lazily.
 */
export function chartCatalogue() {
  const out = [];
  const obj = (w) => toObject(w);
  for (const [k, c] of Object.entries(RFI)) {
    out.push({ id: `RFI_${k}`, group: 'Open (RFI)', name: `${KEY_NAMES[k]} open`, actions: { raise: obj(chartVec(c)) } });
  }
  for (const [k, c] of Object.entries(THREE_BET)) {
    const value = chartVec({ value: c.value, valueMix: c.valueMix });
    out.push({ id: `3BET_${k}`, group: '3-bet', name: `3-bet ${k.replace(/_/g, ' ')}`, actions: { '3-bet value': obj(value), '3-bet bluff': obj(vec(c.bluff)) } });
  }
  for (const [k, s] of Object.entries(FLAT)) out.push({ id: `FLAT_${k}`, group: 'Flat', name: `Flat ${k.replace(/_/g, ' ')}`, actions: { call: obj(vec(s)) } });
  for (const [k, s] of Object.entries(BB_DEFEND)) out.push({ id: `BBD_${k}`, group: 'BB defend', name: `BB defend vs ${k}`, actions: { continue: obj(vec(s)) } });
  for (const [k, c] of Object.entries(VS_3BET)) {
    out.push({
      id: `VS3_${k}`,
      group: 'Vs 3-bet',
      name: `Opener ${k.replace(/_/g, ' ')} 3-bet`,
      actions: { continue: obj(vec(c.continue)), '4-bet value': obj(vec(c.value4)), '4-bet bluff': obj(vec(c.bluff4)) },
    });
  }
  for (const [k, c] of Object.entries(VS_4BET)) {
    const callOOP = c.callOOPMix ? vmax(vec(c.callOOP), vec(c.callOOPMix, 0.5)) : vec(c.callOOP);
    out.push({ id: `VS4_${k}`, group: 'Vs 4-bet', name: `3-bettor ${k.replace(/_/g, ' ')}`, actions: { jam: obj(vec(c.jam)), 'call (IP)': obj(vec(c.callIP)), 'call (OOP)': obj(callOOP) } });
  }
  for (const [k, s] of Object.entries(ISO)) {
    const actions = typeof s === 'string' ? { iso: obj(vec(s)) } : { 'iso value': obj(vec(s.value)), 'iso bluff': obj(vec(s.bluff)) };
    out.push({ id: `ISO_${k}`, group: 'Vs limp', name: `Iso-raise ${k}`, actions });
  }
  for (const [k, s] of Object.entries(OVERLIMP)) out.push({ id: `OVERLIMP_${k}`, group: 'Vs limp', name: `Over-limp ${k}`, actions: { limp: obj(vec(s)) } });
  out.push({ id: 'SB_COMPLETE', group: 'Vs limp', name: 'SB complete vs limps', actions: { complete: obj(vec(SB_COMPLETE)) } });
  out.push({
    id: 'HU_BB_VS_LIMP',
    group: 'Vs limp',
    name: 'Heads-up BB vs SB limp (derived)',
    actions: { 'raise value': obj(vec(HU_BB_VS_LIMP.value)), 'raise bluff': obj(vec(HU_BB_VS_LIMP.bluff)) },
  });
  out.push({
    id: 'SQUEEZE',
    group: '3-bet',
    name: 'Squeeze vs open + callers',
    actions: { 'value vs EP': obj(vec(SQUEEZE.valueVsEP)), value: obj(vec(SQUEEZE.value)), bluff: obj(vec(SQUEEZE.bluff)) },
  });
  out.push({
    id: 'COLD_4BET',
    group: 'Vs 3-bet',
    name: 'Cold 4-bet (facing open + 3-bet)',
    actions: { value: obj(vec(COLD_4BET.value)), 'value vs late opener': obj(vec(COLD_4BET.valueLP)), 'bluff vs late opener': obj(vec(COLD_4BET.bluffLP)) },
  });
  return out;
}
