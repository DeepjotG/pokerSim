// Postflop policy "RAEH": a range-aware, equilibrium-inspired HEURISTIC (near-GTO, approx.).
//
// It is NOT a solver. Every decision is computed for the actor's whole perceived range (so the
// strategy is balanced by construction: value and bluffs are chosen together, defence is anchored to
// MDF) and then read off for the actual hole cards. Inputs are range-vs-range equities from a street
// table (streettable.js, exact card removal) plus a few calibrated formulas:
//   * range bet frequency  F = clamp(base + 2.6(RA - 0.5) + 0.5 NA90 - 0.35 W, 0.10, 0.88)  (turn -0.05, river -0.10,
//     multiway x0.6^(n-1)); RA = range equity, NA90 = nut advantage (share with e >= 0.90, ours minus theirs),
//     W = board wetness, base 0.59 IP aggressor / 0.39 OOP aggressor / 0.14 donk / 0.45 probe or checked-to.
//     The design's coefficients (0.65 + 3.0 RA + 1.0 NA80 - 0.45 W) were refitted on the ranges measured here to
//     published BTN-vs-BB single-raised-pot solver c-bet frequencies: max error 0.07, RMSE 0.04 on 8 flops (the
//     original form missed T44r by 0.14 and saturated with NA80). Turn/river/OOP bases are less validated.
//   * sizes by texture / SPR / nut advantage (33% dry flops, 66-75% wet, overbets with a nut advantage,
//     geometric sizing at low SPR, all-in at SPR <= 1.3 on the river)
//   * value = combos with equity >= theta_v vs the opponent's DEFENDING range (fixed point with the
//     opponent defending max(0.95 MDF, pot-odds share)); bluffs = best bluff scores up to the
//     indifference ratio (river: exactly s/(1+2s) of the bets); on the flop/turn the remainder of F is
//     filled with the strongest medium hands (merged small bets, as solvers do on dry boards)
//   * facing a bet: defend max(kappa * MDF, pot-odds share) of the range ranked by e*R(e) (+blockers/draws),
//     value-raise hands that are ahead of the bettor's range that CONTINUES vs the raise (the first draft's thresholds
//     0.62/0.66/0.70 vs the whole betting range raised top pair far too often: 25% raise vs a 33% c-bet), bluff-raise
//     the best bluff scores, never fold e >= 0.85, never call e < 0.4 req
//   * all-in commitment rules
//   * off-range hands (range weight < POLICY.offRange x the top weight) are outside the balance above: they keep a
//     bet / raise only when its EV estimate beats the best passive action (offRangeGuard)
// Multiway pots use an independence approximation (equities = product of per-opponent win shares;
// MDF split per defender). Heads-up rivers can use the CFR+ river solver (riversolver.js) when the
// time budget allows; it replaces the heuristic only when it converges (< 1% pot exploitability).
// EVs are one-step model estimates (equity x realization), not solver values. Every bet size, the strategy's own
// and the alternatives shown for comparison, is priced by one rule (pricingDefence): the defender faces the hero's
// actual betting range and calls with every hand that has the pot odds against it (at least 95% of MDF), so an
// over-bluffed range is punished; at the other sizes it over-calls MDF by the same factor at most. The price does not
// depend on `detail`, so a bot ('fast') and the coach ('full') see the same EV for the same bet.
//
// ------------------------------------------------------------------------------------------------
// postflopMix(ctx) -> { actions, source, details }          (never throws; degrades to a simple rule)
//
// ctx = {
//   view           REQUIRED. Game.viewFor(seat) on the flop, turn or river with view.legal set (the seat must be
//                  the one to act). Fields used: seat, hole, board, street, pot, stack, bet, currentBet, bigBlind,
//                  legal {toCall, canCheck, callAmount, canRaise, minRaiseTo, maxRaiseTo}, dealer, players[],
//                  events[], handId (cache key; optional).
//   heroRange      Float32Array(1326): the actor's range as the OPPONENTS perceive it (RangeTracker.range(seat,
//                  'baseline')). Without card removal. Optional (default: all combos). The actual hole cards are
//                  added with a tiny weight if missing, so off-range holdings still get a consistent action.
//   villainRanges  [{ seat, range }] for the live opponents (RangeTracker 'baseline' for balanced play, 'read'
//                  for exploitative play). Missing live opponents get a uniform range; extra seats are ignored.
//                  The aggressor's range must already include its latest bet (RangeTracker.update(view) first).
//   table          optional street table for view.board (streettable.getStreetTable / RangeTracker.streetTable);
//                  default: a cached table keyed by view.handId + board.
//   timeBudgetMs   default 25. The river solver is tried only on heads-up rivers with >= 8 ms left after the
//                  table. Its combo cap grows with the budget: 700 combos at 25 ms (bots: mostly the heuristic);
//                  realistic river ranges keep ~1000 combos and need ~150 ms (coach: solved in ~3/4 of HU rivers).
//                  A solve that misses 1% pot exploitability in time falls back to the heuristic (cost: the budget).
//   solver         'auto' (default) | 'off' | 'force' (always try, ignore the budget floor; still time-boxed).
//   solverIterations  optional (added for the coach): a fixed CFR+ iteration cap for the heads-up river solver
//                  with NO wall-clock time box and no combo cap, so the result is deterministic (same view -> same
//                  advice). The solve still stops early below 1% pot exploitability, or once its 1/T projection
//                  at the cap misses 1% (then the heuristic answers). Ignored when solver is 'off'.
//   detail         'fast' (default: EVs for the actions in the mix + check/call/fold) | 'full' (also EVs of the
//                  alternative sizes and all-in, and range-level summaries for the coach).
//   mode, lambda   passed through to details (exploitation itself is the caller's job: pass read ranges, tweaks).
//   read           optional { [seat]: { foldToBet: 0..1 } }: observed fold rates; with lambda > 0 the EV of bets
//                  uses f = (1-lambda) f_model + lambda f_obs (s/0.5)^0.35 (exploit response model).
//   tweaks         optional parameter shifts (exploit layer / bot styles), all default neutral:
//                  { betFreqMult (F x), bluffMult (bluff budget x), valueThetaDelta (theta_v +), trapMult (traps x),
//                    kappa (defence floor override), kappaMult, reqDelta (+ required equity when facing bets),
//                    raiseThetaDelta, raiseBluffMult, sizeMult (bet sizes x) }
//   runouts        flop runouts if the table must be built (default 60).
//   rng            not consumed: the policy is deterministic. Use sampleAction(actions, rng) to pick an action.
// }
//
// Result:
//   actions: [{ type: 'check'|'bet'|'fold'|'call'|'raise'|'allin', to? (raise-to TOTAL chips, legal), sizeLabel?
//              ('33% pot' | '3.0x' | 'all-in'), sizeFrac? (chips added / pot before the action), freq (sum 1,
//              entries < 2% merged into a neighbour), ev (chips, model estimate), evBB }]
//   source:  'HEURISTIC' | 'RIVER_SOLVER'
//   details: { street, role ('aggressor'|'donk'|'probe'|'checkedTo'|'facingBet'|'facingRaise'), ip, nOpp, potType,
//              pot, toCall, spr, effStackBB, texture {label, wetness}, features {RA, NA, F, size, thetaV, req, mdf,
//              kappa, fEV, defend, ...}, hand {combo, equity, sdv, draw, np, realization, inValue, inBluff},
//              rangeFreqs {action: share of the whole range}, evs [{type, to, sizeFrac, ev, evBB, freq}] (every
//              candidate incl. freq 0 - use for grading), solver? {iters, expl, ms, converged}, timings, warnings }
// ------------------------------------------------------------------------------------------------

import { comboIndex, N_COMBOS, COMBO_A, COMBO_B, above, sortByScore, softTopSorted, comboText } from './combos.js';
import {
  getStreetTable,
  ensureCombos,
  sweep,
  sweepMulti,
  nowTable,
  rangeAverage,
  shareAbove,
  liveMass,
  cardMasses,
  massDisjoint,
  boardKey,
  stableHandKey,
} from './streettable.js';
import { boardTexture, classifyHand } from './handinfo.js';
import { solveRiverSpot } from './riversolver.js';

// ---------------------------------------------------------------- constants

/** Policy constants. Exported for tests and the coach. */
export const POLICY = {
  edgeEq: 0.025, // logistic edge for equity thresholds
  edgeBudget: 0.02, // logistic edge for budgets, share of range weight
  thetaV: { flop: 0.56, turn: 0.54, river: 0.5 }, // value threshold vs the defending range
  thetaVOop: 0.03,
  kStreet: { flop: 2.0, turn: 1.5, river: 1.0 }, // bluff budget multiplier
  trap: { flop: [0.1, 0.25], turn: [0.15, 0.25], river: [0.1, 0.2] }, // [IP, OOP] share of value that checks
  kappa: { flop: 0.9, turn: 0.85, river: 0.8 }, // defence floor x MDF
  thetaR: { flop: 0.6, turn: 0.62, river: 0.64 }, // value-raise threshold: equity vs the bettor's range that continues vs the raise
  raiseCap: { flop: 0.12, turn: 0.1, river: 0.08 }, // value raises: at most this share of the defend set (design 25/20/15%)
  kRaise: { flop: 1.5, turn: 1.0, river: 0.7 }, // bluff-raise budget multiplier
  raiseMult: { flop: 3.0, turn: 2.7, river: 2.5 }, // raise to N x the bet
  allInShare: 0.85, // amounts >= 85% of the max become all-in
  mergeBelow: 0.02, // action frequencies under 2% are merged into a neighbour
  offRange: 1e-3, // a combo below this share of the range's top weight is 'off-range' (see offRangeGuard)
};

const STREETS_LEFT = { flop: 3, turn: 2, river: 1 };
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

// ---------------------------------------------------------------- textbook math (exported, tested)

/** Minimum defence frequency vs a bet of s x pot: 1/(1+s). */
export const mdf = (s) => 1 / (1 + s);
/** Equilibrium bluff share of a polar bet = the caller's required equity: s/(1+2s). */
export const bluffShare = (s) => s / (1 + 2 * s);
/** Fold rate a pure bluff needs to break even: s/(1+s). */
export const breakEvenFold = (s) => s / (1 + s);
/** Required equity to call `call` into a pot of `pot` (pot already includes the bet). */
export const requiredEquity = (pot, call) => (call > 0 ? call / (pot + call) : 0);
/** Geometric bet (fraction of pot) that gets `stack` in over `n` streets starting from `pot`. */
export const geometricSize = (pot, stack, n) => (Math.pow(1 + (2 * stack) / pot, 1 / n) - 1) / 2;

/**
 * Equity realization factor R(e): base (1.0 IP / 0.9 OOP, -0.05 per extra opponent) x (0.85 + 0.4(e-0.5)),
 * clipped to [0.6, 1.1]; 1 on the river; pulled toward 1 when SPR < 2.
 */
export function realization(e, { ip = true, nOpp = 1, street = 'flop', spr = 10 } = {}) {
  if (street === 'river') return 1;
  const base = (ip ? 1.0 : 0.9) - 0.05 * (nOpp - 1);
  let R = clamp(base * (0.85 + 0.4 * (e - 0.5)), 0.6, 1.1);
  if (spr < 2) R += (1 - R) * (1 - Math.max(0, spr) / 2);
  return R;
}

/**
 * Range bet frequency when checked to / first to act (see the header for the fit).
 * role: 'aggressor' (had the initiative), 'donk' (leading into the aggressor), 'probe' (no initiative / the
 * aggressor checked). NA here is the strict nut advantage (equity >= 0.90 shares).
 */
export function rangeBetFrequency({ RA, NA = 0, W = 0, role = 'aggressor', ip = true, street = 'flop', nOpp = 1, mult = 1 }) {
  let base = role === 'aggressor' ? (ip ? 0.59 : 0.39) : role === 'donk' ? 0.14 : 0.45;
  if (street === 'turn') base -= 0.05;
  if (street === 'river') base -= 0.1;
  const lo = role === 'donk' ? 0.05 : 0.1;
  let F = clamp(base + 2.6 * (RA - 0.5) + 0.5 * NA - 0.35 * W, lo, 0.88);
  if (nOpp > 1) F *= Math.pow(0.6, nOpp - 1);
  return clamp(F * mult, 0, 0.95);
}

// ---------------------------------------------------------------- reading the hand history

const AGGRO = new Set(['bet', 'raise']);

/** Postflop acting order index (0 = first to act; the dealer acts last). */
export const postflopOrder = (seat, dealer, nSeats) => (seat - dealer - 1 + 2 * nSeats) % nSeats;

/**
 * Situation of `seat` on the current street, from the view's public history.
 * Returns { street, seat, live [seats], opponents [seats], active (can still act), nOpp, ip, preflopAggressor,
 *   preflopRaises, potType, initiative (seat with the initiative entering this street or -1), streetActions,
 *   lastAggressive (event), heroAggressed, role, aggressorActed, pot, toCall, effStack, spr, sprStreet }
 */
export function streetContext(view, seat = view.seat) {
  const street = view.street;
  const players = view.players || [];
  const n = players.length || 2;
  const dealer = view.dealer ?? 0;
  const live = players.filter((p) => p.inHand && !p.folded).map((p) => p.id);
  const opponents = live.filter((s) => s !== seat);
  const canAct = players.filter((p) => p.inHand && !p.folded && !p.allIn).map((p) => p.id);
  const ord = (s) => postflopOrder(s, dealer, n);
  const actors = canAct.length ? canAct : live;
  const lastToAct = actors.reduce((best, s) => (ord(s) > ord(best) ? s : best), actors[0] ?? seat);
  const ip = lastToAct === seat || !actors.some((s) => s !== seat && ord(s) > ord(seat));

  const events = view.events || [];
  const byStreet = { preflop: [], flop: [], turn: [], river: [] };
  for (const e of events) if (e.type === 'action' && byStreet[e.street]) byStreet[e.street].push(e);
  const pre = byStreet.preflop;
  let preflopRaises = 0;
  let preflopAggressor = -1;
  for (const e of pre) {
    if (AGGRO.has(e.action)) {
      preflopRaises++;
      preflopAggressor = e.player;
    }
  }
  const potType = preflopRaises === 0 ? 'limped' : preflopRaises === 1 ? 'SRP' : preflopRaises === 2 ? '3BP' : '4BP';
  const order = ['preflop', 'flop', 'turn', 'river'];
  const si = Math.max(1, order.indexOf(street));
  let initiative = -1;
  for (const e of byStreet[order[si - 1]] || []) if (AGGRO.has(e.action)) initiative = e.player;
  if (initiative >= 0 && !live.includes(initiative)) initiative = -1;

  const streetActions = byStreet[street] || [];
  let lastAggressive = null;
  let heroAggressed = false;
  let aggressorActed = false;
  for (const e of streetActions) {
    if (AGGRO.has(e.action)) {
      lastAggressive = e;
      if (e.player === seat) heroAggressed = true;
    }
    if (e.player === initiative) aggressorActed = true;
  }
  const toCall = view.legal ? view.legal.toCall : Math.max(0, (view.currentBet || 0) - (view.bet || 0));
  let role;
  if (toCall > 0) role = heroAggressed ? 'facingRaise' : 'facingBet';
  else if (initiative === seat) role = 'aggressor';
  else if (initiative >= 0 && !aggressorActed) role = 'donk';
  else role = initiative >= 0 ? 'checkedTo' : 'probe';

  const me = players.find((p) => p.id === seat) || { stack: view.stack, bet: view.bet };
  const oppMax = Math.max(0, ...players.filter((p) => opponents.includes(p.id)).map((p) => p.stack + p.bet));
  const effStack = Math.min(me.stack + me.bet, oppMax); // chips each side can still put in this street
  const pot = view.pot;
  const startPot = view.potBeforeStreet ?? pot;
  const effBehind = Math.max(0, Math.min(me.stack, Math.max(0, ...players.filter((p) => opponents.includes(p.id)).map((p) => p.stack))));
  return {
    street,
    seat,
    live,
    opponents,
    active: canAct,
    nOpp: opponents.length,
    ip,
    preflopAggressor,
    preflopRaises,
    potType,
    initiative,
    streetActions,
    lastAggressive,
    heroAggressed,
    aggressorActed,
    role,
    pot,
    toCall,
    effStack,
    spr: pot > 0 ? effBehind / pot : 99,
    sprStreet: startPot > 0 ? effStack / startPot : 99,
  };
}

// ---------------------------------------------------------------- amounts

/** Snap a raise-to amount to a legal one: round, clamp, all-in when >= 85% of the max. */
export function snapAmount(to, legal) {
  let x = Math.round(to);
  if (x >= POLICY.allInShare * legal.maxRaiseTo) x = legal.maxRaiseTo;
  return clamp(x, legal.minRaiseTo, legal.maxRaiseTo);
}

function betAction(view, to, kind) {
  const legal = view.legal;
  const pot = view.pot;
  const added = to - (view.bet || 0);
  const isAllIn = to >= legal.maxRaiseTo;
  const type = isAllIn ? 'allin' : kind;
  let sizeLabel;
  if (isAllIn) sizeLabel = 'all-in';
  else if (kind === 'bet') sizeLabel = `${Math.round((100 * added) / Math.max(1, pot))}% pot`;
  else sizeLabel = `${(to / Math.max(1, view.currentBet)).toFixed(1)}x`;
  const potBefore = pot;
  return { type, to, sizeLabel, sizeFrac: added / Math.max(1, potBefore) };
}

// ---------------------------------------------------------------- range helpers

function weightedMembership(table, pool, score, budget, edge) {
  const out = new Float64Array(N_COMBOS);
  const order = sortByScore(table.liveList, score, pool);
  softTopSorted(order, score, pool, budget, edge, out);
  return out;
}

function sumWeighted(table, w, m) {
  let s = 0;
  const live = table.liveList;
  for (let i = 0; i < live.length; i++) {
    const k = live[i];
    if (w[k] > 0) s += w[k] * (m ? m[k] : 1);
  }
  return s;
}

/** Card-removal share of `R` blocked by combo k: (mass of R sharing a card with k) / total. */
function blockedShare(cm, R, k) {
  if (cm.total <= 0) return 0;
  const vk = R[k] > 0 ? R[k] : 0;
  return (cm.card[COMBO_A[k]] + cm.card[COMBO_B[k]] - vk) / cm.total;
}

// ---------------------------------------------------------------- the plan

/**
 * Compute the range-level strategy of the actor (hero) for the current decision.
 * Returns a plan with per-combo action probabilities for the WHOLE hero range plus the features used.
 * Exported for the coach (range splits) and the tests.
 */
export function rangeStrategy(input) {
  const { view, table, H, Vs, sc, hk, tweaks = {} } = input;
  const street = view.street;
  const legal = view.legal;
  const nOpp = Vs.length;
  const WH = liveMass(table, H);
  const edgeB = POLICY.edgeBudget * WH;
  const edgeE = POLICY.edgeEq;
  const isRiver = street === 'river';

  // ---- equities and features
  const mw = sweepMulti(table, Vs, { np: !isRiver });
  const eH = mw.eq;
  const npH = mw.np || new Float64Array(N_COMBOS);
  const sdvH = isRiver ? eH : sweepMulti(nowTable(table), Vs).eq;
  const dH = new Float64Array(N_COMBOS);
  for (const k of table.liveList) dH[k] = Math.max(0, eH[k] - sdvH[k]);
  const eV = sweep(table, H); // every live combo's equity vs the hero range (the same function for each villain)
  const eVs = Vs.map(() => eV);
  const RA = rangeAverage(table, H, eH);
  // nut advantage: share of our range with e >= thr minus the best opponent's share vs our range
  let naV = 0;
  let naV90 = 0;
  let topV = 0;
  Vs.forEach((V, j) => {
    naV = Math.max(naV, shareAbove(table, V, eVs[j], 0.8));
    naV90 = Math.max(naV90, shareAbove(table, V, eVs[j], 0.9));
    topV = Math.max(topV, shareAbove(table, V, eVs[j], 0.85));
  });
  const naH = shareAbove(table, H, eH, 0.8);
  const NA = naH - naV; // sizing (turn/river overbets)
  const NA90 = shareAbove(table, H, eH, 0.9) - naV90; // bet frequency
  const tex = boardTexture(view.board);
  const W = tex ? tex.wetness : 0;
  const R = new Float64Array(N_COMBOS);
  for (const k of table.liveList) R[k] = realization(eH[k], { ip: sc.ip, nOpp, street, spr: sc.spr });

  const features = { RA, NA, NA90, W, naH, naV, topV, nOpp, ip: sc.ip, spr: sc.spr, sprStreet: sc.sprStreet };
  const base = { eH, npH, sdvH, dH, eVs, R, features, tex, WH, edgeB, edgeE };
  if (sc.toCall > 0) return facingPlan(input, base);
  return unopenedPlan(input, base);
}

/** Per-combo trap probability: tau x (0.5 .. 1.5 by strength rank inside the value region), mean tau. */
function trapShares(table, valuePool, sdvH, eH, dH, tau, WV) {
  const mt = new Float64Array(N_COMBOS);
  if (!(tau > 0) || WV <= 0) return mt;
  const score = new Float64Array(N_COMBOS);
  for (const k of table.liveList) score[k] = sdvH[k] + eH[k] - 0.5 * dH[k];
  const order = sortByScore(table.liveList, score, valuePool);
  let c = 0;
  for (let i = order.length - 1; i >= 0; i--) {
    const k = order[i]; // weakest first
    const w = valuePool[k];
    const rank = (c + 0.5 * w) / WV; // 0 = weakest value, 1 = strongest
    mt[k] = Math.min(0.9, tau * (0.5 + rank));
    c += w;
  }
  return mt;
}

// ---- size choice when betting first
function chooseBetSize(view, sc, f, tex, tweaks) {
  const street = view.street;
  const W = f.W;
  let s;
  let why;
  if (street === 'flop') {
    const threeBP = sc.potType === '3BP' || sc.potType === '4BP';
    if (threeBP) {
      s = W >= 0.55 ? 0.5 : 0.3;
      why = W >= 0.55 ? '3-bet pot, wet board' : '3-bet pot: small';
    } else if (W < 0.45 || (tex && (tex.monotone || tex.paired))) {
      s = 0.33;
      why = tex && tex.monotone ? 'monotone board: small' : tex && tex.paired ? 'paired board: small' : 'dry board: small';
    } else if (sc.role === 'aggressor' && !sc.ip) {
      s = 0.5;
      why = 'wet board, out of position: medium';
    } else {
      s = sc.role === 'aggressor' ? 0.7 : 0.5;
      why = 'wet board: big';
    }
  } else if (street === 'turn') {
    const b = view.board;
    const pairing = b.slice(0, 3).some((c) => c >> 2 === b[3] >> 2);
    if (pairing) {
      s = 0.45;
      why = 'board-pairing turn: medium';
    } else if (f.NA >= 0.1 && f.topV <= 0.05) {
      s = 1.25;
      why = 'nut advantage: overbet';
    } else {
      s = 0.7;
      why = 'turn: 70% pot';
    }
  } else {
    if (f.NA >= 0.12) {
      s = 1.35;
      why = 'nut advantage: overbet';
    } else if (!sc.ip && f.RA >= 0.5 && f.NA <= 0.02 && sc.role !== 'aggressor') {
      s = 0.3;
      why = 'block bet';
    } else {
      s = 0.75;
      why = 'river: 75% pot';
    }
  }
  const pot = view.pot;
  const S = sc.effStack - (view.bet || 0);
  const n = STREETS_LEFT[street];
  if (((f.NA > 0.1 && street !== 'flop') || sc.spr <= 3) && S > 0 && pot > 0) {
    const g = clamp(geometricSize(pot, S, n), 0.33, 1.5);
    if (Math.abs(g - s) > 0.05) {
      s = g;
      why = sc.spr <= 3 ? 'low SPR: geometric size' : 'nut advantage: geometric size';
    }
  }
  if ((street === 'river' && sc.spr <= 1.3) || sc.sprStreet <= 1) {
    s = Math.max(s, S / Math.max(1, pot));
    why = 'low SPR: all-in';
  }
  s *= tweaks.sizeMult || 1;
  return { s, why };
}

function unopenedPlan(input, b) {
  const { view, table, H, Vs, sc, tweaks = {} } = input;
  const street = view.street;
  const legal = view.legal;
  const { eH, npH, sdvH, dH, eVs, R, features: f, tex, WH, edgeB, edgeE } = b;
  const nOpp = Vs.length;
  const role = sc.role;
  const F = rangeBetFrequency({ RA: f.RA, NA: f.NA90, W: f.W, role, ip: sc.ip, street, nOpp, mult: tweaks.betFreqMult || 1 });
  const pot = view.pot;
  const canBet = legal.canRaise && legal.maxRaiseTo > (view.bet || 0);

  const { s, why } = chooseBetSize(view, sc, f, tex, tweaks);
  const to = canBet ? snapAmount((view.bet || 0) + s * pot, legal) : 0;
  const added = to - (view.bet || 0);
  const sAct = canBet ? added / Math.max(1, pot) : s; // the size actually used (after legal snapping)

  // ---- value threshold, traps, budgets
  let thetaV = POLICY.thetaV[street] + (sc.ip ? 0 : POLICY.thetaVOop) + (tweaks.valueThetaDelta || 0);
  if (nOpp > 1) thetaV = Math.max(thetaV, 1.3 / (nOpp + 1));
  const lowSpr = sc.spr <= 2;
  const trapPair = POLICY.trap[street];
  const tau = lowSpr || nOpp > 1 ? 0 : (sc.ip ? trapPair[0] : trapPair[1]) * (tweaks.trapMult ?? 1);
  const kS = POLICY.kStreet[street];
  const ratio = sAct / (1 + sAct);
  const reqV = bluffShare(sAct); // the defender's pot odds
  const mdfEach = nOpp > 1 ? 1 - Math.pow(sAct / (1 + sAct), 1 / nOpp) : mdf(sAct);

  // initial defence: top of each villain range by equity vs our whole range
  const defend = (j, eqVsBets) => {
    const V = Vs[j];
    const WV = liveMass(table, V);
    const share = Math.max(0.95 * mdfEach, shareAbove(table, V, eqVsBets, reqV));
    const out = weightedMembership(table, V, eqVsBets, share * WV, POLICY.edgeBudget * WV);
    const D = new Float32Array(N_COMBOS);
    for (const k of table.liveList) D[k] = V[k] * out[k];
    return { D, share };
  };
  let Ds = Vs.map((V, j) => defend(j, eVs[j]));

  // bluff score (flop/turn: draws without showdown value; river: no showdown value + blockers)
  const BS = new Float64Array(N_COMBOS);
  const passes = nOpp > 1 ? 1 : 2;
  let mv;
  let mt;
  let mb;
  let mm;
  let pBet;
  let eqD;
  let WV = 0;
  let WVbet = 0;
  let WB = 0;
  let WM = 0;
  let Hb = null;
  for (let pass = 0; pass < passes; pass++) {
    eqD = sweepMulti(table, Ds.map((d) => d.D)).eq;
    mv = new Float64Array(N_COMBOS);
    for (const k of table.liveList) mv[k] = above(eqD[k], thetaV, edgeE);
    // traps: every value hand checks some of the time; the most robust ones (strong now, least
    // draw-dependent) twice as often as the weakest value hands, averaging tau over the value region
    const valuePool = new Float64Array(N_COMBOS);
    for (const k of table.liveList) valuePool[k] = H[k] * mv[k];
    WV = sumWeighted(table, valuePool);
    mt = trapShares(table, valuePool, sdvH, eH, dH, tau, WV);
    WVbet = 0;
    for (const k of table.liveList) WVbet += valuePool[k] * (1 - mt[k]);
    // bluffs
    if (street === 'river') {
      const D = Ds[0].D;
      const V = Vs[0];
      const VnD = new Float32Array(N_COMBOS);
      for (const k of table.liveList) VnD[k] = Math.max(0, V[k] - D[k]);
      const cmD = cardMasses(table, D);
      const cmF = cardMasses(table, VnD);
      for (const k of table.liveList) BS[k] = 1 - eH[k] + blockedShare(cmD, D, k) - blockedShare(cmF, VnD, k);
    } else {
      for (const k of table.liveList) BS[k] = dH[k] + 0.5 * npH[k] + 0.25 * (1 - sdvH[k]) - 0.5 * (sdvH[k] > 0.45 ? 1 : 0);
    }
    const cap = WVbet * ratio * kS; // proportional to the value actually bet: river bluff share = s/(1+2s)
    WB = street === 'river' ? cap : Math.min(Math.max(0, F * WH - WVbet), cap);
    if (nOpp > 1) WB *= Math.pow(0.5, nOpp - 1);
    WB *= tweaks.bluffMult ?? 1;
    const bluffPool = new Float64Array(N_COMBOS);
    for (const k of table.liveList) bluffPool[k] = H[k] * (1 - mv[k]);
    mb = weightedMembership(table, bluffPool, BS, WB, edgeB);
    let WBsel = 0;
    for (const k of table.liveList) WBsel += bluffPool[k] * mb[k];
    // merged fill (flop/turn): the strongest remaining hands bet small to reach F
    mm = new Float64Array(N_COMBOS);
    WM = 0;
    if (street !== 'river') {
      const fill = F * WH - WVbet - WBsel;
      if (fill > 0.01 * WH) {
        const pool = new Float64Array(N_COMBOS);
        for (const k of table.liveList) pool[k] = bluffPool[k] * (1 - mb[k]);
        mm = weightedMembership(table, pool, eH, fill, edgeB);
        for (const k of table.liveList) WM += pool[k] * mm[k];
      }
    }
    pBet = new Float64Array(N_COMBOS);
    Hb = new Float32Array(N_COMBOS);
    for (const k of table.liveList) {
      const p = mv[k] * (1 - mt[k]) + (1 - mv[k]) * (mb[k] + (1 - mb[k]) * mm[k]);
      pBet[k] = canBet ? clamp(p, 0, 1) : 0;
      Hb[k] = H[k] * pBet[k];
    }
    if (pass < passes - 1) {
      const eVb = sweep(table, Hb);
      Ds = Vs.map((V, j) => defend(j, eVb));
    }
  }
  // what the bet is priced against (the same rule in 'fast' and 'full', and for the alternative sizes)
  let price = null;
  let eVbet = null;
  if (canBet) {
    let betMass = 0;
    for (const k of table.liveList) betMass += Hb[k];
    eVbet = sweep(table, betMass > 0 ? Hb : H);
    // a range that never bets has no betting range to respond to: the defender is held to MDF at every size
    price = pricingDefence(table, Vs, eVbet, sAct, betMass > 0 ? null : Vs.map(() => 1));
  }
  const pCheck = new Float64Array(N_COMBOS);
  for (const k of table.liveList) pCheck[k] = 1 - pBet[k];
  const betFreq = sumWeighted(table, H, pBet) / Math.max(1e-12, WH);
  const actions = [{ kind: 'check', p: pCheck }];
  if (canBet) actions.push({ kind: 'bet', to, s: sAct, p: pBet });
  return {
    kind: 'unopened',
    H,
    actions,
    eH,
    eqD,
    price,
    eVbet,
    R,
    Ds,
    Vs,
    mv,
    mb,
    mm,
    mt,
    npH,
    sdvH,
    dH,
    features: {
      ...f,
      F,
      size: sAct,
      sizeWhy: why,
      thetaV,
      tau,
      mdf: mdfEach,
      reqV,
      defendShare: (price ? price.Ds : Ds).map((d) => d.share),
      betFreq,
      valueShare: WVbet + WB + WM > 0 ? WVbet / (WVbet + WB + WM) : 0,
      bluffShare: WVbet + WB + WM > 0 ? WB / (WVbet + WB + WM) : 0,
      mergedShare: WVbet + WB + WM > 0 ? WM / (WVbet + WB + WM) : 0,
      valueBet: canBet ? WVbet / Math.max(1e-12, WH) : 0,
    },
    rangeFreqs: { check: 1 - betFreq, bet: betFreq },
  };
}

function facingPlan(input, b) {
  const { view, table, H, Vs, sc, tweaks = {}, aggressorIndex = 0 } = input;
  const street = view.street;
  const legal = view.legal;
  const { eH, npH, sdvH, dH, eVs, R, features: f, WH, edgeB, edgeE } = b;
  const nOpp = Vs.length;
  const pot = view.pot;
  const C = legal.callAmount;
  const ev = sc.lastAggressive;
  const add = ev ? Math.max(1, ev.amount) : Math.max(1, legal.toCall);
  const potBefore = ev ? Math.max(1, ev.potBefore) : Math.max(1, pot - add);
  const sBet = add / potBefore;
  const alpha = add / (potBefore + add);
  // defenders = players who may still respond to this bet (hero included)
  const defenders = Math.max(1, sc.active.filter((s) => !ev || s !== ev.player).length);
  const MDF = defenders > 1 ? 1 - Math.pow(alpha, 1 / defenders) : 1 - alpha;
  const behind = sc.active.filter((s) => s !== view.seat && (!ev || s !== ev.player) && postflopOrder(s, view.dealer ?? 0, view.players.length) > postflopOrder(view.seat, view.dealer ?? 0, view.players.length)).length;
  const req = clamp(requiredEquity(pot, C) + 0.03 * behind + (tweaks.reqDelta || 0), 0, 0.99);
  const facingRaise = sc.heroAggressed;
  let kappa = tweaks.kappa ?? POLICY.kappa[street];
  kappa *= tweaks.kappaMult ?? 1;
  const floorShare = facingRaise ? 0.7 * MDF : kappa * MDF;

  // committed? calling leaves < 25% of the pot behind -> pure pot odds, no realization
  const me = view.players.find((p) => p.id === view.seat) || { stack: view.stack };
  const behindAfter = me.stack - C;
  const committed = behindAfter < 0.25 * (pot + C);

  // aggressor's range (for blockers / raise EVs)
  const aggIdx = Math.max(0, aggressorIndex);
  const Vagg = Vs[aggIdx];
  const eVagg = eVs[aggIdx];
  let blkValue = null;
  if (street === 'river') {
    const VR = new Float32Array(N_COMBOS);
    for (const k of table.liveList) VR[k] = Vagg[k] * above(eVagg[k], 0.6, edgeE);
    const cm = cardMasses(table, VR);
    blkValue = new Float64Array(N_COMBOS);
    for (const k of table.liveList) blkValue[k] = blockedShare(cm, VR, k);
  }
  const DV = new Float64Array(N_COMBOS);
  const pool = new Float64Array(N_COMBOS);
  let fEVw = 0;
  for (const k of table.liveList) {
    const r = committed ? 1 : R[k];
    DV[k] = eH[k] * r + (blkValue ? 0.5 * blkValue[k] : 0.04 * npH[k]);
    const ok = eH[k] >= 0.4 * req ? 1 : 0;
    pool[k] = H[k] * ok;
    fEVw += H[k] * above(eH[k] * r, req, edgeE);
  }
  const fEV = fEVw / Math.max(1e-12, WH);
  const fDef = committed ? fEV : Math.max(fEV, floorShare);
  const mDef = weightedMembership(table, pool, DV, fDef * WH, edgeB);
  // guardrail: never fold e >= 0.85
  for (const k of table.liveList) mDef[k] = Math.max(mDef[k], above(eH[k], 0.85, 0.01));

  // ---- raises
  const canRaise = legal.canRaise && legal.maxRaiseTo > legal.toCall + (view.bet || 0);
  let mVR = new Float64Array(N_COMBOS);
  let mBR = new Float64Array(N_COMBOS);
  let raiseTo = 0;
  let rSize = 0;
  if (canRaise) {
    const mult = facingRaise ? 2.5 : POLICY.raiseMult[street];
    raiseTo = snapAmount(Math.max(legal.minRaiseTo, mult * view.currentBet), legal);
    const sprAfter = (me.stack + (view.bet || 0) - raiseTo) / Math.max(1, pot + (raiseTo - (view.bet || 0)) + (raiseTo - view.currentBet));
    if (sprAfter < 1.5) raiseTo = legal.maxRaiseTo;
    const raiseAdd = raiseTo - view.currentBet; // the raise on top of the bet
    rSize = raiseAdd / Math.max(1, pot + legal.toCall);
    const defW = new Float64Array(N_COMBOS);
    for (const k of table.liveList) defW[k] = H[k] * mDef[k];
    const WD = sumWeighted(table, defW);
    if (facingRaise) {
      // jam the top 40% of the continuing range at low SPR, else re-raise only the very top
      const sprCall = behindAfter / Math.max(1, pot + C);
      const share = sprCall <= 2 ? 0.4 : 0.1;
      const top = weightedMembership(table, defW, eH, share * WD, edgeB);
      for (const k of table.liveList) mVR[k] = Math.min(mDef[k], top[k] * (sprCall <= 2 ? 1 : above(eH[k], 0.75, edgeE)));
      if (sprCall <= 2) raiseTo = legal.maxRaiseTo;
    } else {
      // value raise = good vs the part of the bettor's range that continues vs the raise (its top 0.7 x MDF by
      // equity), at most the top raiseCap of our defend set; heads-up only (multiway: equity vs everyone)
      const thetaR = POLICY.thetaR[street] + (tweaks.raiseThetaDelta || 0);
      let eqCont = eH;
      if (nOpp === 1) {
        const WA = liveMass(table, Vagg);
        const contShare = 0.7 * mdf(rSize); // (a pot-odds term vs our whole, weaker range would keep ~all of it)
        const mC = weightedMembership(table, Vagg, eVagg, contShare * WA, POLICY.edgeBudget * WA);
        const Vc = new Float32Array(N_COMBOS);
        for (const k of table.liveList) Vc[k] = Vagg[k] * mC[k];
        eqCont = sweep(table, Vc);
      }
      const capM = weightedMembership(table, defW, eqCont, POLICY.raiseCap[street] * WD, edgeB);
      let WVR = 0;
      for (const k of table.liveList) {
        mVR[k] = Math.min(mDef[k] * above(eqCont[k], thetaR, edgeE), capM[k]);
        WVR += H[k] * mVR[k];
      }
      const budget = WVR * (rSize / (1 + rSize)) * POLICY.kRaise[street] * (tweaks.raiseBluffMult ?? 1) * (nOpp > 1 ? 0.5 : 1);
      const bp = new Float64Array(N_COMBOS);
      const BS = new Float64Array(N_COMBOS);
      for (const k of table.liveList) {
        bp[k] = H[k] * (1 - mDef[k]);
        BS[k] = street === 'river' ? 1 - eH[k] + (blkValue ? blkValue[k] : 0) : dH[k] + 0.5 * npH[k] + 0.25 * (1 - sdvH[k]) - 0.5 * (sdvH[k] > 0.45 ? 1 : 0);
      }
      if (street !== 'river' || nOpp === 1) mBR = weightedMembership(table, bp, BS, budget, edgeB);
    }
  }
  const pFold = new Float64Array(N_COMBOS);
  const pCall = new Float64Array(N_COMBOS);
  const pRaise = new Float64Array(N_COMBOS);
  for (const k of table.liveList) {
    const raise = canRaise ? clamp(mVR[k] + (1 - mDef[k]) * mBR[k], 0, 1) : 0;
    const call = clamp(mDef[k] - (canRaise ? mVR[k] : 0), 0, 1 - raise);
    pRaise[k] = raise;
    pCall[k] = call;
    pFold[k] = Math.max(0, 1 - raise - call);
  }
  const actions = [
    { kind: 'fold', p: pFold },
    { kind: 'call', p: pCall },
  ];
  if (canRaise) actions.push({ kind: 'raise', to: raiseTo, s: rSize, p: pRaise });
  const fr = (p) => sumWeighted(table, H, p) / Math.max(1e-12, WH);
  return {
    kind: 'facing',
    H,
    actions,
    eH,
    R,
    DV,
    mDef,
    Vs,
    npH,
    sdvH,
    dH,
    committed,
    features: { ...f, sBet, alpha, mdf: MDF, req, kappa, fEV, defend: fr(pCall) + fr(pRaise), floorShare, behind, committed, facingRaise },
    rangeFreqs: { fold: fr(pFold), call: fr(pCall), raise: canRaise ? fr(pRaise) : 0 },
    raiseSize: rSize,
  };
}

// ---------------------------------------------------------------- EVs for the actual combo

/**
 * The defence a bet of s x pot is priced against, for the strategy's own size and the alternative sizes alike: one
 * rule, so the EV of a bet changes smoothly with its size and is the same for the bots ('fast') and the coach ('full').
 * Each villain faces the hero's actual betting range (eVbet = the villains' equities against that range) and calls
 * with its strongest hands against it:
 *   - at the strategy's own size (overCall null): every hand that has the pot odds to call against that range (its
 *     best response), at least 95% of the size's MDF. An over-bluffed range is called more than MDF, so a bluff from
 *     it is priced as the loser it is; an under-bluffed one is still called 95% of MDF.
 *   - at another size (overCall = the factor returned for the own size): the same, but at most overCall x that size's
 *     MDF. The betting range at a size the strategy does not use is not modelled (the own size's range stands in), so
 *     the defender is assumed to over-call by no more than it does at the own size. Calling a 20x-pot jam with every
 *     hand that beats half of a range built for a third-pot bet would price a value jam at many times the pot.
 * Why not the plan's own defender (unopenedPlan `defend`): it is a fixed-point device for choosing the value
 * threshold, re-run between passes, so as a price it differed between detail 'fast' and 'full' and from the sizes next
 * to it. Returns { Ds: [{ D, share }], eqD, overCall: [per villain, >= 1] } (eqD = the hero's equities against the
 * callers).
 */
function pricingDefence(table, Vs, eVbet, s, overCall = null) {
  const mdfEach = Vs.length > 1 ? 1 - Math.pow(s / (1 + s), 1 / Vs.length) : mdf(s);
  const ks = [];
  const Ds = Vs.map((V, j) => {
    const WV = liveMass(table, V);
    const best = shareAbove(table, V, eVbet, bluffShare(s)); // the hands with the pot odds to call
    const k = overCall ? overCall[j] : Math.max(1, best / mdfEach);
    ks.push(k);
    const share = clamp(best, 0.95 * mdfEach, k * mdfEach);
    const m = weightedMembership(table, V, eVbet, share * WV, POLICY.edgeBudget * WV);
    const D = new Float32Array(N_COMBOS);
    for (const c of table.liveList) D[c] = V[c] * m[c];
    return { D, share };
  });
  return { Ds, eqD: sweepMulti(table, Ds.map((d) => d.D)).eq, overCall: ks };
}

function foldProbability(table, plan, j, k) {
  const V = plan.Vs[j];
  const D = plan.Ds[j].D;
  const mV = massDisjoint(cardMasses(table, V), V, k);
  const mD = massDisjoint(cardMasses(table, D), D, k);
  return mV > 0 ? clamp(1 - mD / mV, 0, 1) : 0;
}

function evBet(table, plan, view, k, added, ctx, sc) {
  const pot = view.pot;
  let f = 1;
  for (let j = 0; j < plan.Vs.length; j++) f *= foldProbability(table, plan, j, k);
  const lam = ctx.lambda || 0;
  if (lam > 0 && ctx.read && plan.Vs.length === 1) {
    const seat = sc.opponents[0];
    const obs = ctx.read[seat] && ctx.read[seat].foldToBet;
    if (Number.isFinite(obs)) f = (1 - lam) * f + lam * clamp(obs * Math.pow(Math.max(0.05, added / Math.max(1, pot)) / 0.5, 0.35), 0, 1);
  }
  const e = plan.eqD[k];
  const R = realization(e, { ip: sc.ip, nOpp: plan.Vs.length, street: view.street, spr: sc.spr });
  return { ev: f * pot + (1 - f) * (e * R * (pot + 2 * added) - added), foldProb: f, equityWhenCalled: e, realization: R };
}

// ---------------------------------------------------------------- range-level view

/**
 * The actor's strategy for its WHOLE perceived range in the spot of ctx.view (same ctx as postflopMix, the
 * hole cards are optional). Returns { kind: 'unopened'|'facing', actions: [{ type, to?, sizeFrac?, p:
 * Float64Array(1326) per-combo probability }], H (the range used), table, freqs {type: share of range},
 * features } or null when the spot is not a postflop decision. Used by the coach (range splits), the tests and
 * anyone who needs the policy's per-combo likelihoods.
 */
export function rangeMix(ctx) {
  const view = ctx && ctx.view;
  if (!view || !view.legal || !view.board || view.board.length < 3) return null;
  const sc = streetContext(view, view.seat);
  if (!sc.nOpp) return null;
  const H = Float32Array.from(ctx.heroRange && ctx.heroRange.length === N_COMBOS ? ctx.heroRange : new Float32Array(N_COMBOS).fill(1));
  const hk = view.hole && view.hole.length === 2 ? comboIndex(view.hole[0], view.hole[1]) : -1;
  const given = new Map((ctx.villainRanges || []).map((v) => [v.seat, v.range]));
  const opp = [...sc.opponents];
  if (sc.lastAggressive && opp.includes(sc.lastAggressive.player)) {
    opp.splice(opp.indexOf(sc.lastAggressive.player), 1);
    opp.unshift(sc.lastAggressive.player);
  }
  const Vs = opp.map((s) => (given.get(s) && given.get(s).length === N_COMBOS ? given.get(s) : new Float32Array(N_COMBOS).fill(1)));
  let table = ctx.table;
  if (!table || boardKey(table.board) !== boardKey(view.board)) {
    table = getStreetTable({ key: view.handId ?? 'nohand', seedKey: stableHandKey(view), board: view.board, ranges: [H, ...Vs], include: hk >= 0 ? [hk] : [], runouts: ctx.runouts });
  }
  const plan = rangeStrategy({ view, table, H, Vs, sc, hk, tweaks: ctx.tweaks || {} });
  const actions = plan.actions.map((a) => {
    const type = a.kind === 'bet' || a.kind === 'raise' ? (a.to >= view.legal.maxRaiseTo ? 'allin' : a.kind) : a.kind;
    return { type, to: a.to, sizeFrac: a.s, p: a.p };
  });
  const freqs = {};
  for (const a of actions) freqs[a.type] = (freqs[a.type] || 0) + sumWeighted(table, H, a.p) / Math.max(1e-12, liveMass(table, H));
  return { kind: plan.kind, actions, H, table, freqs, features: plan.features };
}

// ---------------------------------------------------------------- main entry

/** Pick an action from a mix with an RNG (bots). */
export function sampleAction(actions, rng) {
  const u = rng.next();
  let acc = 0;
  for (const a of actions) {
    acc += a.freq;
    if (u < acc) return a;
  }
  return actions[actions.length - 1];
}

const RANK = { fold: 0, check: 1, call: 1, bet: 2, raise: 2, allin: 3 };

/** Merge actions below `thr` into the neighbouring action (by aggression, then size) with the larger frequency. */
export function mergeSmall(actions, thr = POLICY.mergeBelow) {
  let list = actions.filter((a) => a.freq > 1e-9).map((a) => ({ ...a }));
  list.sort((x, y) => RANK[x.type] - RANK[y.type] || (x.to || 0) - (y.to || 0));
  for (;;) {
    if (list.length <= 1) break;
    let idx = -1;
    for (let i = 0; i < list.length; i++) if (list[i].freq < thr && (idx < 0 || list[i].freq < list[idx].freq)) idx = i;
    if (idx < 0) break;
    const left = idx > 0 ? list[idx - 1] : null;
    const right = idx < list.length - 1 ? list[idx + 1] : null;
    const target = !left ? right : !right ? left : left.freq >= right.freq ? left : right;
    target.freq += list[idx].freq;
    list.splice(idx, 1);
  }
  const s = list.reduce((a, b) => a + b.freq, 0) || 1;
  for (const a of list) a.freq /= s;
  return list;
}

function fallbackMix(view, reason) {
  const legal = view.legal;
  const out = { source: 'HEURISTIC', details: { fallback: true, warnings: [`postflop fallback: ${reason}`] } };
  if (!legal) return { ...out, actions: [] };
  let tier = 'weak';
  try {
    tier = classifyHand(view.hole, view.board).tier;
  } catch {
    /* keep default */
  }
  const strong = tier === 'monster' || tier === 'strong';
  if (legal.toCall === 0) {
    if (strong && legal.canRaise) {
      const to = snapAmount((view.bet || 0) + 0.6 * view.pot, legal);
      return { ...out, actions: [{ ...betAction(view, to, 'bet'), freq: 1, ev: 0, evBB: 0 }] };
    }
    return { ...out, actions: [{ type: 'check', freq: 1, ev: 0, evBB: 0 }] };
  }
  const req = requiredEquity(view.pot, legal.callAmount);
  const call = strong || (tier === 'medium' && req < 0.3) || (tier === 'draw' && req < 0.25);
  return { ...out, actions: [{ type: call ? 'call' : 'fold', freq: 1, ev: 0, evBB: 0 }] };
}

/**
 * The postflop decision mix for view.seat. See the header for ctx and the result format.
 */
export function postflopMix(ctx) {
  const t0 = now();
  const view = ctx && ctx.view;
  if (!view || !view.legal || !view.board || view.board.length < 3) return fallbackMix(view || {}, 'no postflop decision');
  try {
    return postflopMixInner(ctx, t0);
  } catch (err) {
    return fallbackMix(view, err && err.message ? err.message : String(err));
  }
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

function postflopMixInner(ctx, t0) {
  const view = ctx.view;
  const legal = view.legal;
  const seat = view.seat;
  const bb = view.bigBlind || 1;
  const detail = ctx.detail || 'fast';
  const tweaks = ctx.tweaks || {};
  const budget = ctx.timeBudgetMs ?? 25;
  const warnings = [];
  const sc = streetContext(view, seat);
  if (!sc.nOpp) return fallbackMix(view, 'no opponents');
  const hk = view.hole && view.hole.length === 2 ? comboIndex(view.hole[0], view.hole[1]) : -1;
  if (hk < 0) return fallbackMix(view, 'no hole cards in the view');

  // ranges: hero (perceived) + one per live opponent
  const H = Float32Array.from(ctx.heroRange && ctx.heroRange.length === N_COMBOS ? ctx.heroRange : new Float32Array(N_COMBOS).fill(1));
  let maxH = 0;
  for (let k = 0; k < N_COMBOS; k++) if (H[k] > maxH) maxH = H[k];
  if (maxH <= 0) {
    H.fill(1);
    maxH = 1;
    warnings.push('hero range was empty: using all combos');
  }
  if (!(H[hk] > 1e-6 * maxH)) H[hk] = 1e-6 * maxH; // the real hand must be part of the computation
  const given = new Map((ctx.villainRanges || []).map((v) => [v.seat, v.range]));
  // opponents ordered: the aggressor of the current bet first (raise EVs / blockers use Vs[0])
  const opp = [...sc.opponents];
  if (sc.lastAggressive && opp.includes(sc.lastAggressive.player)) {
    opp.splice(opp.indexOf(sc.lastAggressive.player), 1);
    opp.unshift(sc.lastAggressive.player);
  }
  const Vs = opp.map((s) => {
    const r = given.get(s);
    if (r && r.length === N_COMBOS) return r;
    warnings.push(`no range for seat ${s}: using all combos`);
    return new Float32Array(N_COMBOS).fill(1);
  });
  if (sc.nOpp > 1) warnings.push('multiway: equities use an independence approximation');

  // street table (shared cache keyed by hand + board unless the caller passes one)
  let table = ctx.table;
  if (!table || boardKey(table.board) !== boardKey(view.board)) {
    table = getStreetTable({ key: view.handId ?? 'nohand', seedKey: stableHandKey(view), board: view.board, ranges: [H, ...Vs], include: [hk], runouts: ctx.runouts });
  } else ensureCombos(table, [hk]);
  const tTable = now();

  // river solver (heads-up)
  let solved = null;
  const solverMode = ctx.solver || 'auto';
  if (view.street === 'river' && sc.nOpp === 1 && solverMode !== 'off') {
    const left = budget - (tTable - t0);
    const fixedIters = ctx.solverIterations > 0 ? Math.floor(ctx.solverIterations) : 0; // deterministic coach mode
    if (fixedIters || solverMode === 'force' || left >= 8) {
      try {
        solved = solveRiverSpot({
          view,
          sc,
          table,
          H,
          V: Vs[0],
          hk,
          timeMs: fixedIters ? Infinity : Math.max(4, left - 3),
          iterations: fixedIters || undefined,
          abortProjected: fixedIters > 0, // deterministic early stop (no time box in this mode)
          force: solverMode === 'force',
          snap: (to) => snapAmount(to, legal),
        });
      } catch (err) {
        warnings.push(`river solver failed: ${err.message}`);
      }
    }
  }
  if (solved && solved.converged) {
    return finishSolved(ctx, view, sc, solved, warnings, { t0, tTable });
  }

  const plan = rangeStrategy({ view, table, H, Vs, sc, hk, tweaks });
  const tPlan = now();

  // ---- actions for the real combo + EV estimates
  const k = hk;
  const pot = view.pot;
  const out = [];
  const evs = [];
  const handR = plan.R[k];
  if (plan.kind === 'unopened') {
    const evCheck = plan.eH[k] * handR * pot;
    const pB = plan.actions[1] ? plan.actions[1].p[k] : 0;
    out.push({ type: 'check', freq: 1 - pB, ev: evCheck });
    evs.push({ type: 'check', ev: evCheck, freq: 1 - pB });
    if (plan.actions[1]) {
      const a = plan.actions[1];
      const act = betAction(view, a.to, 'bet');
      const e = evBet(table, { Vs: plan.Vs, Ds: plan.price.Ds, eqD: plan.price.eqD }, view, k, a.to - (view.bet || 0), ctx, sc);
      out.push({ ...act, freq: pB, ev: e.ev, parts: { foldEquity: e.foldProb, equityWhenCalled: e.equityWhenCalled, realization: e.realization } });
      evs.push({ ...act, ev: e.ev, freq: pB });
      if (detail === 'full' && legal.canRaise) addAlternativeBets(ctx, table, plan, view, sc, k, evs);
    }
  } else {
    const C = legal.callAmount;
    const eCall = plan.eH[k];
    const evCall = plan.committed ? eCall * (pot + C) - C : eCall * handR * (pot + C) - C;
    const pF = plan.actions[0].p[k];
    const pC = plan.actions[1].p[k];
    const pR = plan.actions[2] ? plan.actions[2].p[k] : 0;
    out.push({ type: 'fold', freq: pF, ev: 0 });
    out.push({ type: 'call', freq: pC, ev: evCall });
    evs.push({ type: 'fold', ev: 0, freq: pF }, { type: 'call', ev: evCall, freq: pC });
    if (plan.actions[2]) {
      const a = plan.actions[2];
      const act = betAction(view, a.to, 'raise');
      const evR = evRaise(table, plan, view, sc, k, a.to);
      out.push({ ...act, freq: pR, ev: evR });
      evs.push({ ...act, ev: evR, freq: pR });
    }
  }
  if (offRangeGuard(out, plan.H, table, k)) {
    for (const e of evs) e.freq = (out.find((a) => a.type === e.type && (a.to || 0) === (e.to || 0)) || { freq: 0 }).freq;
    warnings.push('this hand is almost never in your range on this line: it skips bets and raises that its own EV estimate rates below checking, calling or folding');
  }
  for (const a of out) a.evBB = a.ev / bb;
  for (const a of evs) a.evBB = a.ev / bb;
  const actions = mergeSmall(out);
  const tEnd = now();
  return {
    actions,
    source: 'HEURISTIC',
    details: buildDetails(ctx, view, sc, plan, k, evs, warnings, { t0, tTable, tPlan, tEnd }, solved),
  };
}

/**
 * Off-range guard. The plan balances the hero's RANGE: each combo's row is set by where the combo ranks (by equity,
 * draws, blockers), which is what keeps bluffs and value in proportion. A combo the range model gives almost no
 * weight (below POLICY.offRange x the range's top weight: a line the hero would rarely take with this hand) takes
 * no part in that balance and only inherits the row of its neighbours in the ranking, e.g. a river bluff-raise for
 * a hand that never reaches the river this way. Such a hand keeps a bet / raise only when its own EV estimate is at
 * least the best passive action's; otherwise that frequency moves to the best passive action. In-range combos (all
 * of a bot's normal play) are untouched. Returns true when the mix changed.
 */
function offRangeGuard(out, H, table, k) {
  let top = 0;
  for (const c of table.liveList) if (H[c] > top) top = H[c];
  if (!(top > 0) || !(H[k] < POLICY.offRange * top)) return false;
  const passive = out.filter((a) => a.type === 'fold' || a.type === 'call' || a.type === 'check');
  if (!passive.length) return false;
  const best = passive.reduce((b, a) => (Number.isFinite(a.ev) && (!Number.isFinite(b.ev) || a.ev > b.ev) ? a : b));
  if (!Number.isFinite(best.ev)) return false;
  let moved = 0;
  for (const a of out) {
    if (a.type !== 'bet' && a.type !== 'raise' && a.type !== 'allin') continue;
    if (a.freq > 0 && Number.isFinite(a.ev) && a.ev < best.ev) {
      moved += a.freq;
      a.freq = 0;
    }
  }
  best.freq += moved;
  return moved > 0;
}

function evRaise(table, plan, view, sc, k, to) {
  const legal = view.legal;
  const pot = view.pot;
  const A = to - (view.bet || 0); // chips hero adds
  const Cv = to - view.currentBet; // villain's call
  const V = plan.Vs[0];
  // villain continues with the top max(0.7 MDF, pot-odds share) of its range, ranked by equity vs our raises
  const sR = Cv / Math.max(1, pot + legal.toCall);
  const mdfR = mdf(sR);
  const reqR = Cv / Math.max(1, pot + A + Cv);
  const Hr = new Float32Array(N_COMBOS);
  const pr = plan.actions[2].p;
  let any = 0;
  for (const c of table.liveList) {
    Hr[c] = plan.H[c] * pr[c];
    any += Hr[c];
  }
  const eV = any > 0 ? sweep(table, Hr) : null;
  const WV = liveMass(table, V);
  const share = eV ? Math.max(0.7 * mdfR, shareAbove(table, V, eV, reqR)) : 0.7 * mdfR;
  let D;
  if (eV) {
    const m = weightedMembership(table, V, eV, share * WV, POLICY.edgeBudget * WV);
    D = new Float32Array(N_COMBOS);
    for (const c of table.liveList) D[c] = V[c] * m[c];
  }
  const mV = massDisjoint(cardMasses(table, V), V, k);
  const mD = D ? massDisjoint(cardMasses(table, D), D, k) : share * mV;
  const f = mV > 0 ? clamp(1 - mD / mV, 0, 1) : 0;
  const e = D ? sweep(table, D)[k] : plan.eH[k];
  const R = to >= legal.maxRaiseTo ? 1 : realization(e, { ip: sc.ip, nOpp: plan.Vs.length, street: view.street, spr: sc.spr });
  return f * pot + (1 - f) * (e * R * (pot + A + Cv) - A);
}

/**
 * EV estimates of bet sizes the strategy does not use (frequency 0, shown for comparison), priced by the same rule
 * as the strategy's own size (pricingDefence), so the EV table is smooth in the size. Ranking defenders by equity
 * against the hero's WHOLE range and letting every hand above the price call (the first rule) had most of the
 * defender's range call a 20x-pot jam, pricing it at many times the pot.
 */
function addAlternativeBets(ctx, table, plan, view, sc, k, evs) {
  const legal = view.legal;
  const pot = view.pot;
  const sizes = [0.33, 0.75, 1.25];
  const seen = new Set(evs.filter((a) => a.to).map((a) => a.to));
  const targets = sizes.map((s) => snapAmount((view.bet || 0) + s * pot, legal));
  targets.push(legal.maxRaiseTo);
  for (const to of targets) {
    if (seen.has(to)) continue;
    seen.add(to);
    const added = to - (view.bet || 0);
    const d = pricingDefence(table, plan.Vs, plan.eVbet, added / Math.max(1, pot), plan.price.overCall);
    const e = evBet(table, { Vs: plan.Vs, Ds: d.Ds, eqD: d.eqD }, view, k, added, ctx, sc);
    evs.push({ ...betAction(view, to, 'bet'), ev: e.ev, evBB: e.ev / (view.bigBlind || 1), freq: 0 });
  }
}

function buildDetails(ctx, view, sc, plan, k, evs, warnings, tm, solved) {
  const tex = boardTexture(view.board);
  const bb = view.bigBlind || 1;
  const hand = {
    combo: comboText(k),
    equity: plan.eH[k],
    sdv: plan.sdvH ? plan.sdvH[k] : plan.eH[k],
    draw: plan.dH ? plan.dH[k] : 0,
    np: plan.npH ? plan.npH[k] : 0,
    realization: plan.R[k],
  };
  if (plan.kind === 'unopened') {
    hand.inValue = plan.mv[k];
    hand.inBluff = (1 - plan.mv[k]) * plan.mb[k];
    hand.trap = plan.mv[k] * plan.mt[k];
    hand.equityVsDefence = (plan.price ? plan.price.eqD : plan.eqD)[k]; // against the callers the bet is priced with
  } else {
    hand.defendScore = plan.DV[k];
    hand.inDefence = plan.mDef[k];
  }
  return {
    street: view.street,
    role: sc.role,
    ip: sc.ip,
    nOpp: sc.nOpp,
    potType: sc.potType,
    pot: view.pot,
    toCall: view.legal.toCall,
    spr: sc.spr,
    effStackBB: sc.effStack / bb,
    mode: ctx.mode || 'balanced',
    lambda: ctx.lambda || 0,
    texture: tex ? { label: tex.label, wetness: tex.wetness, description: tex.description } : null,
    features: plan.features,
    hand,
    rangeFreqs: plan.rangeFreqs,
    evs,
    solver: solved ? { iters: solved.iters, expl: solved.expl, ms: solved.ms, converged: solved.converged } : null,
    timings: { table: tm.tTable - tm.t0, plan: tm.tPlan - tm.tTable, total: tm.tEnd - tm.t0 },
    warnings,
  };
}

function finishSolved(ctx, view, sc, solved, warnings, tm) {
  const bb = view.bigBlind || 1;
  const out = solved.actions.map((a) => {
    const base = a.kind === 'check' || a.kind === 'fold' || a.kind === 'call' ? { type: a.kind } : betAction(view, a.to, a.kind === 'bet' ? 'bet' : 'raise');
    return { ...base, freq: a.freq, ev: a.ev, evBB: a.ev / bb };
  });
  const actions = mergeSmall(out);
  const tEnd = now();
  return {
    actions,
    source: 'RIVER_SOLVER',
    details: {
      street: view.street,
      role: sc.role,
      ip: sc.ip,
      nOpp: sc.nOpp,
      potType: sc.potType,
      pot: view.pot,
      toCall: view.legal.toCall,
      spr: sc.spr,
      effStackBB: sc.effStack / bb,
      mode: ctx.mode || 'balanced',
      lambda: ctx.lambda || 0,
      texture: (() => {
        const t = boardTexture(view.board);
        return t ? { label: t.label, wetness: t.wetness, description: t.description } : null;
      })(),
      features: solved.features,
      hand: solved.hand,
      rangeFreqs: solved.rangeFreqs,
      evs: out.map((a) => ({ ...a })),
      solver: { iters: solved.iters, expl: solved.expl, ms: solved.ms, converged: solved.converged },
      timings: { table: tm.tTable - tm.t0, plan: 0, total: tEnd - tm.t0 },
      warnings: [...warnings, 'river solver: CFR+ on an abstracted tree (33%/75%/all-in, one raise) for the estimated ranges'],
    },
  };
}
