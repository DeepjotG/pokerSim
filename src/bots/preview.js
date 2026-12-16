// What a parametric bot will play before the flop on the standard test table, worked out instead of played. The
// custom-bot builder shows it as the bot's estimated VPIP and PFR, at every slider move.
//
//   preflopStats(P, cal) -> { vpip, pfr }      expected VPIP / PFR (percent) of the parameter set P with the calibration
//                                              knobs cal = { v, p, t } on the STT (6-max, 100bb, the mixed field)
//   measuredStats(botId) -> { vpip, pfr, ... } what a catalogue bot measured there when it was calibrated (or null)
//
// HOW: src/data/stt-spots.js lists the spots a bot is in at its first preflop decision and how often (the field acts
// first, so the list is the same for every bot). In each spot the share of hands that enters the pot, and the share
// that raises, follow from the rules of src/bots/policy.js (rfiDecide, limpedDecide, vsOpenDecide, coldDecide),
// because a hand's percentile is uniform: a width W holds the share W of the hands. The first decision settles VPIP
// (a folded hand is gone, a big blind that checks its option has no second say) and nearly all of PFR (limp-re-raises
// and squeezes after a call are rare and left out).
// NOT modelled: special modules (set mining, moods, targets ...), the Skill and Blunders dials (the builder blends
// them in), jam-or-fold depth. tests/fix-review2-botsa.test.js holds this model against the policy itself, spot by
// spot and over played hands: a change to a preflop rule of policy.js needs the same change here.
//
// Pure ES module, no DOM.

import { posWidth } from './policy.js';
import { ALL_CLASSES, comboCount } from '../core/ranges.js';
import { PREFLOP_EQUITY } from '../data/preflop.js';
import { STT_SPOTS } from '../data/stt-spots.js';
import { CALIBRATION } from '../data/bot-calibration.js';

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

// Shares of the 1326 hands with a rule of their own in policy.js.
// `premium` hands (64.5%+ against one random hand: 77+, ATs+, AKo, AQo) trap, and always isolate limpers
const PREMIUM = ALL_CLASSES.reduce((n, l) => n + (PREFLOP_EQUITY[l] && PREFLOP_EQUITY[l][0] >= 0.645 ? comboCount(l) : 0), 0) / 1326;
const BLUFF3 = 84 / 1326; // the 21 suited blocker and connector classes that 3-bet as bluffs (BLUFF3)
/**
 * Share of all hands that are premiums inside a width that holds the share `s`: the premiums are the top of every
 * ranking except the random one, where they are spread over all of it.
 */
const premiums = (s, P) => (P.handRank === 'uniform' ? PREMIUM * s : Math.min(PREMIUM, s));
// The same tables as policy.js: the pot-odds-correct big-blind defence and the looseness of an opener, by its seat.
const BB_REF = { B8: 0.24, B7: 0.26, B6: 0.28, B5: 0.3, B4: 0.35, B3: 0.42, B2: 0.59, SB: 0.62, HU_SB: 0.7 };
const OPENER_LOOSE = { B8: 0.7, B7: 0.72, B6: 0.75, B5: 0.8, B4: 0.9, B3: 1.05, B2: 1.25, SB: 1.35, HU_SB: 1.5 };

const SPOTS = Object.entries(STT_SPOTS).map(([key, share]) => {
  const [kind, seat, a, b, c, d] = key.split('|');
  if (kind === 'limp') return { key, kind, seat, share, limpers: Number(a) };
  if (kind === 'raise') return { key, kind, seat, share, raiser: a, toBB: Number(b), callers: Number(c), ip: d === '1' };
  if (kind === 'reraise') return { key, kind, seat, share, raises: Number(a) };
  return { key, kind, seat, share };
});

const density = (x) => 0.3989422804014327 * Math.exp((-x * x) / 2);
/** Standard normal distribution function (Abramowitz & Stegun 26.2.17, error below 1e-7). */
function normalCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const tail = density(x) * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - tail : tail;
}
/** E[max(0, X)] for X normal with mean m and standard deviation s. */
const positivePart = (m, s) => m * normalCdf(m / s) + s * density(m / s);

/**
 * Share of hands inside a width W. The policy compares clamp(percentile + noise x N(0, 1), 0, 1) with W, so the
 * `noise` parameter blurs the edge: the share is E[clamp(W - z, 0, 1)], and a width of 1 holds every hand.
 */
function inside(W, noise) {
  if (W >= 1) return 1;
  if (!(noise > 0)) return clamp(W, 0, 1);
  return clamp(positivePart(W, noise) - positivePart(W - 1, noise), 0, 1);
}

/** [share that puts money in, share that raises] at the first decision in one spot. */
function spotShares(spot, P, cal) {
  const G = (W) => inside(W, P.noise);
  const base = clamp(P.vpip * cal.v, 0.003, 1); // cutoff-equivalent entry width, as in preflopDecide
  const rbase = clamp(Math.min(P.pfr, P.vpip) * cal.p, 0, 1); // ... and raise width
  const loose = clamp(P.vpip / 0.21, 0.05, 5);
  const seat = spot.seat;
  if (spot.kind === 'open') {
    // rfiDecide: raise inside the raising width, limp the rest of the playing width at the limp rate
    const raiseW = clamp(posWidth(rbase, seat, P.posAware), 0, 1);
    const playW = Math.max(raiseW, clamp(posWidth(base, seat, P.posAware) * (seat === 'SB' ? 1.15 : 1), 0, 1));
    const limpP = seat === 'SB' ? Math.max(P.limp, 0.5 * P.limp + 0.25 * (1 - P.sizeSens)) : P.limp;
    const r = G(raiseW);
    return [r + (G(playW) - r) * limpP, r - P.trap * premiums(r, P)];
  }
  if (spot.kind === 'limp') {
    // limpedDecide: isolate at the iso rate (premiums always, unless they trap), else limp behind; the big blind
    // only checks or raises
    const wseat = seat === 'BB' ? 'B3' : seat;
    const raiseW = clamp(posWidth(rbase, wseat, P.posAware) * 0.9, 0, 1);
    const playW = clamp(posWidth(base, wseat, P.posAware) * (1 + 0.15 * spot.limpers), 0, 1);
    const r = G(raiseW);
    const prem = premiums(r, P);
    const raise = (r - prem) * P.iso + prem * (1 - P.trap);
    if (seat === 'BB') return [raise, raise];
    const overP = clamp(0.45 + 0.55 * P.limp, 0, 1);
    const both = G(Math.min(raiseW, playW)); // a raising hand that did not raise limps only inside the playing width
    return [raise + (r > 0 ? ((r - raise) * both) / r : 0) + Math.max(0, G(playW) - both) * overP, raise];
  }
  if (spot.kind === 'raise') {
    // vsOpenDecide: 3-bet the value band, bluff some blockers, flat the continuing width at the flat rate, and
    // 3-bet a little of what it does not flat
    const isBB = seat === 'BB';
    const isSB = seat === 'SB';
    const price = clamp(Math.pow(2.5 / Math.max(1.5, spot.toBB), 0.9 * P.sizeSens), 0.15, 1.6);
    const oL = OPENER_LOOSE[spot.raiser] || 1;
    const T = clamp(P.threeBet * (cal.t || 1) * Math.sqrt(price) * oL * (spot.callers ? 1.1 : 1) * (spot.ip ? 1 : 0.85), 0, 0.6);
    const valueT = T * (1 - 0.5 * P.polar);
    let C;
    if (isBB) C = Math.max(P.defend * (BB_REF[spot.raiser] ?? 0.4) * Math.pow(loose, 0.75), base * 0.6) * price * Math.pow(0.8, spot.callers);
    else C = 1 - Math.pow(1 - clamp(base, 0, 0.999), 0.55 * oL * price * (spot.ip ? 1 : 0.85) * (isSB ? 0.85 : 1) * Math.pow(0.85, spot.callers));
    C = clamp(C, 0, 1);
    const flatP = isBB ? clamp(0.5 + 0.5 * P.flat, 0, 1) : isSB ? clamp(P.flat * 0.75, 0, 1) : P.flat;
    const value = G(valueT);
    const pBluff = P.polar > 0 ? clamp((T * 0.5 * P.polar) / 0.09, 0, 0.9) : 0;
    const bluff = BLUFF3 * (1 - value) * pBluff; // the bluff candidates are spread over the hands below the value band
    const noBluff = 1 - BLUFF3 * pBluff;
    const call = Math.max(0, G(C) - value) * noBluff * flatP;
    const merged = Math.max(0, G(C * 0.5) - value) * noBluff * (1 - flatP) * 0.35 * (1 - P.flat);
    return [value + bluff + call + merged, value - P.trap * premiums(value, P) + bluff + merged];
  }
  if (spot.kind === 'reraise') {
    // coldDecide: continue with a few percent, re-raise the top of them
    const keep = clamp((spot.raises <= 2 ? 0.05 : spot.raises === 3 ? 0.025 : 0.018) * Math.pow(loose, 0.6) * (1 - 0.5 * P.raiseFear), 0.008, 0.35);
    const k = G(keep);
    return [k, Math.max(G(keep * 0.4), premiums(k, P))];
  }
  return [0, 0]; // a walk
}

/**
 * Expected VPIP and PFR (percent of hands dealt, walks included) of a parameter set on the standard test table.
 * @param {object} P    full parameter set (catalog.js paramsFor)
 * @param {object} cal  calibration knobs { v, p, t } (brain.js calibrationOf / customCalibration)
 */
export function preflopStats(P, cal) {
  let vpip = 0;
  let pfr = 0;
  for (const spot of SPOTS) {
    const [enter, raise] = spotShares(spot, P, cal);
    vpip += spot.share * enter;
    pfr += spot.share * raise;
  }
  return { vpip: 100 * vpip, pfr: 100 * Math.min(pfr, vpip) };
}

/** One spot of src/data/stt-spots.js on its own, for tests: { share (of hands), enter, raise } or null. */
export function spotStats(key, P, cal) {
  const spot = SPOTS.find((s) => s.key === key);
  if (!spot) return null;
  const [enter, raise] = spotShares(spot, P, cal);
  return { share: spot.share, enter, raise };
}

/**
 * What a catalogue bot measured on the standard test table with its own knobs (scripts/calibrate-bots.js), or null
 * for bots that are not fitted. A bot that copies another bot's knobs (tilter, mirror ...) rests on the same play.
 */
export function measuredStats(botId) {
  const c = CALIBRATION && CALIBRATION[botId];
  const m = c && (c.measured || (c.copyOf && CALIBRATION[c.copyOf] && CALIBRATION[c.copyOf].measured));
  return m ? { ...m } : null;
}
