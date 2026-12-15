// Format-aware baseline frequencies of the preflop tendencies: the mu0 the range model's read view and the exploit
// layer measure an opponent's deviations from.
//
// WHY. gto-design.md (BAYESIAN SHRINKAGE) centres every read-view prior "on the baseline frequency (mu0 measured from
// Optimal self-play)". Its default numbers (rangemodel.js PRIORS) are 6-max values, but pooled preflop frequencies
// depend strongly on the table size. Heads-up, the baseline opens 82% of its buttons and plays 72% of its hands. With
// the 6-max means every heads-up opponent read as a maniac: an RFI of 0.82 against 0.30 widened the read opening range
// 2.7x, VPIP - PFR of 0.25 against 0.05 widened the read flatting range 4.9x, and VPIP >= 0.6 flagged the player as
// erratic. The exploitative bot then lost to the baseline bot heads-up (-42 +- 41 bb/100 paired over 6000 hands; with
// the read ranges switched off, +12 +- 35).
//
// WHAT. PREFLOP_BASELINE holds the baseline policy's own frequencies, measured from gto self-play with the Tracker's
// definitions (1200-3000 hands per size, 100bb cash). rfiEP / rfiLP are first-in raise rates outside / inside
// CO, BTN, SB (preflop.js LATE). With 4 or fewer players there are no early seats, so rfiEP repeats the pooled rate.
// Table sizes 7 and 8 interpolate linearly between the 6 and 9 rows.
// The 6-max row keeps the design defaults, which match self-play within 0.01-0.05 (measured: vpip .237, pfr .182,
// rfi .285, rfiEP .204, rfiLP .400, steal .400, foldToSteal .653, threeBet .083, foldTo3Bet .557). The exception is
// fourBet: the design's 0.25 is six times the baseline's 0.033-0.041 (the Tracker's 4-bet opportunities include every
// player facing a 3-bet, cold 4-bets too), which read every 4-bettor as four times tighter than the charts.
//
// NOT HERE. Postflop stats keep the PRIORS defaults at every table size. They barely move with the table size
// (self-play c-bet .49-.57, fold to c-bet .24-.32, fold to bet .39-.43, WTSD .35-.43, AFq .49-.51 from 2 to 9
// players), but they do differ from the design's population defaults (fold to c-bet .42, WTSD .28, AFq .40). The
// exploit rules for sticky players and stations are tuned against those defaults, so they are left as they are.
//
// This module is pure data plus one lookup and imports nothing, so preflop.js, rangemodel.js and exploit.js can all
// use it without import cycles.

/** Keys covered by the table; every other stat keeps its PRIORS default. */
export const PREFLOP_KEYS = Object.freeze(['vpip', 'pfr', 'rfi', 'rfiEP', 'rfiLP', 'limp', 'steal', 'foldToSteal', 'threeBet', 'foldTo3Bet', 'fourBet']);

/**
 * Baseline means by number of players dealt in. limp keeps the design's 0.02 floor everywhere (the baseline never
 * limps first in; the floor keeps a limper's read range from collapsing).
 */
export const PREFLOP_BASELINE = Object.freeze({
  2: { vpip: 0.72, pfr: 0.47, rfi: 0.82, rfiEP: 0.82, rfiLP: 0.82, limp: 0.02, steal: 0.82, foldToSteal: 0.25, threeBet: 0.15, foldTo3Bet: 0.62, fourBet: 0.025 },
  3: { vpip: 0.4, pfr: 0.3, rfi: 0.46, rfiEP: 0.46, rfiLP: 0.46, limp: 0.02, steal: 0.46, foldToSteal: 0.58, threeBet: 0.16, foldTo3Bet: 0.55, fourBet: 0.08 },
  4: { vpip: 0.34, pfr: 0.26, rfi: 0.4, rfiEP: 0.4, rfiLP: 0.4, limp: 0.02, steal: 0.4, foldToSteal: 0.64, threeBet: 0.13, foldTo3Bet: 0.54, fourBet: 0.08 },
  5: { vpip: 0.28, pfr: 0.21, rfi: 0.33, rfiEP: 0.24, rfiLP: 0.39, limp: 0.02, steal: 0.39, foldToSteal: 0.64, threeBet: 0.1, foldTo3Bet: 0.54, fourBet: 0.06 },
  6: { vpip: 0.24, pfr: 0.19, rfi: 0.3, rfiEP: 0.18, rfiLP: 0.4, limp: 0.02, steal: 0.4, foldToSteal: 0.6, threeBet: 0.08, foldTo3Bet: 0.5, fourBet: 0.04 },
  9: { vpip: 0.17, pfr: 0.13, rfi: 0.21, rfiEP: 0.17, rfiLP: 0.39, limp: 0.02, steal: 0.39, foldToSteal: 0.64, threeBet: 0.05, foldTo3Bet: 0.53, fourBet: 0.04 },
});

const SIZES = Object.keys(PREFLOP_BASELINE).map(Number).sort((a, b) => a - b);
const KEYS = new Set(PREFLOP_KEYS);

/** Number of players dealt into the hand a view shows (players with inHand !== false), or null. */
export function dealtCount(view) {
  const ps = view && Array.isArray(view.players) ? view.players : null;
  if (!ps || !ps.length) return null;
  const n = ps.filter((p) => p && p.inHand !== false).length;
  return n >= 2 ? n : null;
}

/**
 * Baseline mean of a preflop stat at a table size (2..9 players; outside that range the nearest size), or null for
 * a stat this table does not cover (the caller then uses its PRIORS default). nPlayers null/undefined means 6-max.
 */
export function baselineMean(key, nPlayers = 6) {
  if (!KEYS.has(key)) return null;
  let n = Number.isFinite(nPlayers) ? Math.round(nPlayers) : 6;
  n = Math.max(SIZES[0], Math.min(SIZES[SIZES.length - 1], n));
  let lo = SIZES[0];
  let hi = SIZES[SIZES.length - 1];
  for (const s of SIZES) {
    if (s <= n) lo = s;
    if (s >= n) {
      hi = s;
      break;
    }
  }
  const a = PREFLOP_BASELINE[lo][key];
  if (hi === lo) return a;
  return a + ((n - lo) / (hi - lo)) * (PREFLOP_BASELINE[hi][key] - a);
}
