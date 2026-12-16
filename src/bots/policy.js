// The shared parametric bot policy: one fast, rule-based decision function driven by the catalogue PARAMS
// (src/bots/catalog.js). Almost every non-optimal bot is this policy with different numbers.
//
//   decidePolicy(view, P, rng, env) -> { type, amount?, reason, tag, mix?, thinkMs? }
//
//   view  Game.viewFor(seat): public information only (own hole cards, board, legal actions, event log).
//   P     full parameter set (DEFAULTS merged with the bot's params) plus optional internal flags set by
//         src/bots/special.js (keys starting with '_', documented at INTERNAL FLAGS below).
//   rng   the bot's own seeded RNG (src/core/rng.js). The ONLY source of randomness; no wall clock anywhere, so a
//         seeded session replays identically and an undo replays the same decision.
//   env   { ctx (session.botContext(seat): tracker, hero, mode, ...), cache (per-bot scratch object; holds only pure
//         functions of the view, never RNG-derived state), cal ({ v, p, t, b, a, c } calibration knobs) }.
//
// HOW IT PLAYS (all approximations; this is a believable-opponent engine, not a solver)
//   Preflop  Hands are ranked by the bot's handRank (equity vs a random hand, multiway playability, "fishy" or
//            random). Widths come from the vpip/pfr targets times the calibration multipliers (scripts/calibrate-
//            bots.js measures the bot on the standard test table and fits them so MEASURED VPIP/PFR hit the targets).
//            Position: width(pos) = 1 - (1 - base)^e(pos), e from the players still to act behind (9-max UTG ... BTN),
//            a separate curve for the small blind and a very wide one for the heads-up button; posAware blends e
//            toward 1. Situations: raise-first-in (limp band at rate `limp`, premium traps at rate `trap`), limped
//            pots (iso-raise at rate `iso`, over-limp, check the option), facing an open (3-bet band from `threeBet`
//            with `polar` blocker bluffs, flat band at rate `flat`, blind defence from `defend` x a pot-odds-correct
//            reference width, everything shrunk by the price via `sizeSens`), facing a 3-bet after opening (fold the
//            bottom `foldTo3Bet` of the opening range, 4-bet the top), cold 3-bets, 4-bets and raise wars (jam/call
//            with a few percent). At or below `pushFoldBB` it plays jam-or-fold from a Nash-derived jam-width table
//            (generated with src/strategy/jamfold.js) scaled by its looseness; all-in calls compare matrix equity
//            against the jammer's estimated range with the pot odds.
//   Postflop Equity by Monte Carlo (`sims` trials, the bot's RNG): rangeModel 0 = vs random hands (level-0
//            thinker), 1 = vs ranges rebuilt from each opponent's actions this hand (preflop chart-like widths, then
//            every bet/raise keeps the top of the range plus a bluff floor, calls drop the nuts and the air, checks
//            drop some of the nuts), 2 = as 1 with preflop widths scaled by that player's tracked VPIP/PFR. Then a
//            rule tree: value bets above valueThresh (rising multiway), slow-plays, semi-bluffs, c-bets, barrels,
//            donk and block bets, bluffs (divided by the number of opponents); facing a bet it calls when equity
//            beats the pot odds plus callMargin (raiseFear when raised, drawChase discounts for draws, mdf blends
//            toward pot-odds defence), raises for value, check-raises, floats, and lets sticky / heroCall override
//            folds. A catalogue callRule (paramsFor puts it in P) is a hard rule no knob can undo: 'price' (the
//            Pot-Odds Robot) calls exactly when equity reaches the price plus callMargin, with no fear, noise,
//            draw premium, calibration shift or sticky/hero-call overrides; 'pairs' (the station) never folds a
//            pair made with its own cards. Fold and call reasons quote the bar the decision used (barText). Bet sizes: betSize x street multiplier, sizeNoise, sizeTell (size follows strength), overbets,
//            min-raises and jams, and a commitment rule (a raise of 40%+ of the stack becomes all-in).
//   Timing   with `tells` set, a decision carries thinkMs (slow with strong hands when tells > 0, fast when < 0);
//            tellScale(thinkMs) is the factor the table applies to its own bot delay (src/ui/controller.js,
//            src/net/room.js). It is computed from the decision alone and draws nothing from the RNG.
//   Raise wars  from the 4th raise of a street on it never makes another non-all-in raise: value hands move all-in,
//            everything else calls (capRaiseWar), so bot-vs-bot raise wars always end.
//   The calibration knobs env.cal = { v (entry widths), p (raise widths), t (3-bet band), b (c-bet rate), a (postflop
//   aggression: p -> 1 - (1 - p)^a), c (shift of the postflop call threshold) } come from src/data/bot-calibration.js
//   (brain.js resolves them; scripts/calibrate-bots.js fits them on the standard test table).
//
// INTERNAL FLAGS (set only by special.js modules, never shown as sliders)
//   _cbetFixed   c-bet frequency ignores board texture and the number of opponents (autopilot)
//   _fitOrFold   postflop it continues (bets, calls, c-bets) only with a fit: pair+ using a hole card, or 8+ outs
//   _setMine     calls raises with any pair when stacks are >= 15x the call; postflop a pocket pair that missed its
//                set (and is not an overpair) checks and folds: "no set, no bet" (set miner)
//   _allInCall   added to the equity of all-in calls (chip gambler: positive = calls jams light)
//   _icm         bubble factor for all-in calls in tournaments (> 1 = tighter; ICM pro)
//   _stickyLowSpr sticky only applies at SPR <= 3 (short-stack specialist); value of sticky there
//   _attack      { seats: [...], boost } extra aggression against specific players (hero bully, captain, grudge, bully)
//   _tight       multiplier on entry widths (moods, gears); applied on top of vpip
//
// Pure ES module, no DOM; runs in Node and in Web Workers.

import { handClass, rankOf, suitOf } from '../core/cards.js';
import { evaluate } from '../core/evaluator.js';
import { quickEquity } from '../core/equity.js';
import { ALL_CLASSES, comboCount } from '../core/ranges.js';
import { PREFLOP_EQUITY } from '../data/preflop.js';
import { classifyHand, boardTexture, tierRank } from '../strategy/handinfo.js';
import { PLAYABILITY } from '../strategy/charts.js';
import { equitiesVsRange } from '../strategy/jamfold.js';
import { N_COMBOS, COMBO_A, COMBO_B, CLASS_OF } from '../strategy/combos.js';
import { JAM_TABLE } from '../data/bot-calibration.js';

const N = 169;
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const lerp = (a, b, t) => a + (b - a) * t;
const pct = (x) => `${Math.round(x * 100)}%`;
/**
 * The calling bar in words: the pot-odds price, and the bar this style actually used when its margin, its fear of a
 * raise, players still to act or a draw premium move it (so a reason never reads "folds 50% equity, needs 28%").
 */
function barText(req, thr) {
  if (Math.abs(thr - req) < 0.005) return `needs ${pct(req)}`;
  return `price ${pct(req)}, its style calls from ${pct(Math.max(0, thr))}`;
}
const bbStr = (chips, bb) => {
  const x = Math.round((chips / bb) * 10) / 10;
  return `${Number.isInteger(x) ? x : x.toFixed(1)}bb`;
};
const CLASS_IX = new Map(ALL_CLASSES.map((l, i) => [l, i]));
const COMBOS = Float64Array.from(ALL_CLASSES, (l) => comboCount(l));
const STREET_IX = { preflop: 0, flop: 1, turn: 2, river: 3 };

/** Preflop action order by players dealt in (mirrors src/game/engine.js POSITION_NAMES). */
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
// Hand rankings: percentile of each class (0 = best, share of the 1326 combos at least as good, midpoint)
// =====================================================================================================

function percentiles(score) {
  const order = Array.from({ length: N }, (_, i) => i).sort((a, b) => score[b] - score[a]);
  const out = new Float64Array(N);
  let acc = 0;
  for (const i of order) {
    out[i] = (acc + COMBOS[i] / 2) / 1326;
    acc += COMBOS[i];
  }
  return out;
}

const EQ1 = Float64Array.from(ALL_CLASSES, (l) => (PREFLOP_EQUITY[l] ? PREFLOP_EQUITY[l][0] : 0.4));
const isPair = (l) => l.length === 2;
const isSuited = (l) => l.length === 3 && l[2] === 's';
const RANK_CHARS = '23456789TJQKA';

/** Rankings by handRank parameter. 'uniform' is handled per hand (hash of the hole cards). */
export const RANKINGS = {
  equity: percentiles(EQ1),
  playability: percentiles(PLAYABILITY),
  // recreational players' "good hands": any ace, any suited hand, two faces and pairs overweighted
  fishy: percentiles(
    Float64Array.from(ALL_CLASSES, (l, i) => {
      const hi = RANK_CHARS.indexOf(l[0]);
      const lo = RANK_CHARS.indexOf(l[1]);
      return EQ1[i] + (l[0] === 'A' ? 0.07 : 0) + (isSuited(l) ? 0.06 : 0) + (hi >= 9 && lo >= 9 ? 0.05 : 0) + (isPair(l) ? 0.07 : 0);
    }),
  ),
};
/** Population view of hand strength used for opponents' ranges. */
const POP_PCT = RANKINGS.equity;

/** Blocker / suited-connector bluff candidates for polarized re-raises. */
const BLUFF3 = new Set(['A5s', 'A4s', 'A3s', 'A2s', 'K9s', 'K8s', 'K7s', 'Q9s', 'J9s', 'T9s', '98s', '87s', '76s', '65s', '54s', 'A9s', 'A8s', 'KTs', 'QTs', 'JTs', 'K5s']);

/** Small deterministic hash (FNV-1a) of a string -> [0, 1). Used for the 'uniform' ranking (no RNG state). */
function hash01(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967296;
}

/** Percentile (0 = best) of the bot's hole cards under its ranking. */
export function handPercentile(view, rank) {
  const cls = handClass(view.hole[0], view.hole[1]);
  // handNumber + seat (not handId: handId embeds a process-wide game counter, which would break seeded replays)
  if (rank === 'uniform') return hash01(`${view.handNumber}|${view.seat}|${view.hole[0]}|${view.hole[1]}`);
  const table = RANKINGS[rank] || RANKINGS.equity;
  return table[CLASS_IX.get(cls)];
}

// =====================================================================================================
// Position widths
// =====================================================================================================

// Exponent of the width curve 1 - (1 - base)^e by players still to act behind a non-blind opener (index), chosen so a
// 25% cutoff base gives ratios of about 0.43 (9-max UTG) .. 0.6 (6-max UTG) .. 0.75 (HJ) .. 1.0 (CO) .. 1.8 (BTN).
const EXP_BEHIND = [1, 1.366, 2.078, 1, 0.7218, 0.5649, 0.4841, 0.4347, 0.396];
const EXP_SB = 1.366; // small blind first in, 3+ handed (about 1.3x the cutoff)
const EXP_HU = 4.6; // heads-up button: ABC ~73%, nit ~38%, maniac ~100%

function posExponent(key, posAware) {
  let e = 1;
  if (key === 'HU_SB') e = EXP_HU;
  else if (key === 'SB') e = EXP_SB;
  else if (key && key[0] === 'B' && key !== 'BB') e = EXP_BEHIND[clamp(Number(key.slice(1)), 2, 8)];
  return 1 + (e - 1) * posAware;
}

/** Width at a position from a base (cutoff-equivalent) width. */
export function posWidth(base, key, posAware) {
  const b = clamp(base, 0, 1);
  return 1 - Math.pow(1 - b, posExponent(key, posAware));
}

// Pot-odds-correct big-blind continuing width (calls + 3-bets) vs a 2.5bb open, by the opener's key
// (near-GTO charts: EP ~30%, HJ ~35%, CO ~42%, BTN ~59%, SB ~62%; heads-up ~70%).
const BB_REF = { B8: 0.24, B7: 0.26, B6: 0.28, B5: 0.3, B4: 0.35, B3: 0.42, B2: 0.59, SB: 0.62, HU_SB: 0.7 };

// =====================================================================================================
// Push/fold jam widths (share of hands) by effective stack and players behind
// =====================================================================================================

const JAM_STACKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 25];

/** First-in jam width (0..1) at `stackBB` with `behind` players to act (fallback: a fitted power law). */
export function jamWidth(stackBB, behind) {
  const nb = clamp(Math.round(behind), 1, 8);
  const row = JAM_TABLE && JAM_TABLE[nb];
  const s = clamp(stackBB, JAM_STACKS[0], JAM_STACKS[JAM_STACKS.length - 1]);
  if (row && row.length === JAM_STACKS.length) {
    let i = 0;
    while (i < JAM_STACKS.length - 2 && JAM_STACKS[i + 1] < s) i++;
    const t = (s - JAM_STACKS[i]) / (JAM_STACKS[i + 1] - JAM_STACKS[i]);
    return clamp(lerp(row[i], row[i + 1], clamp(t, 0, 1)), 0.005, 1);
  }
  const hu = 0.716 * Math.pow(s / 5, -0.418);
  return clamp(hu * Math.pow(nb, -0.85), 0.01, 1);
}

// =====================================================================================================
// Preflop situation
// =====================================================================================================

/**
 * Preflop situation of the player to act (view.seat), from the public event log.
 * key: 'B2'..'B8' (non-blind seat by players behind), 'SB', 'BB', 'HU_SB', 'HU_BB'.
 */
export function preflopInfo(view) {
  const seat = view.seat;
  const posMap = view.positions || {};
  const dealt = Object.keys(posMap).length || view.players.filter((p) => p.inHand).length;
  const order = ORDER[dealt] || ORDER[9];
  const pos = posMap[seat] || 'BTN';
  const idx = order.indexOf(pos);
  const behind = idx >= 0 ? dealt - 1 - idx : 0;
  const hu = dealt === 2;
  const keyOf = (p, b) => (hu ? (p === 'BB' ? 'HU_BB' : 'HU_SB') : p === 'BB' ? 'BB' : p === 'SB' ? 'SB' : `B${clamp(b, 2, 8)}`);
  const key = keyOf(pos, behind);
  const bb = view.bigBlind;
  let raises = 0;
  let opener = -1;
  let lastRaiser = -1;
  let lastTo = bb;
  let prevTo = bb;
  let lastAllIn = false;
  const limpers = [];
  let callers = [];
  const heroActs = [];
  const raisers = [];
  for (const e of view.events || []) {
    if (e.type !== 'action' || e.street !== 'preflop') continue;
    if (e.player === seat) heroActs.push(e.action);
    if (e.action === 'raise' || e.action === 'bet') {
      raises++;
      if (raises === 1) opener = e.player;
      prevTo = lastTo;
      lastTo = e.to;
      lastRaiser = e.player;
      lastAllIn = !!e.allIn;
      callers = [];
      raisers.push(e.player);
    } else if (e.action === 'call') {
      if (raises === 0) limpers.push(e.player);
      else callers.push(e.player);
    }
  }
  const keyForSeat = (s) => {
    const p = posMap[s];
    const i = order.indexOf(p);
    return keyOf(p, i >= 0 ? dealt - 1 - i : 0);
  };
  const heroOpened = opener === seat;
  const heroRaised = heroActs.includes('raise');
  const heroLimped = raises > 0 && heroActs[0] === 'call' && !heroRaised && raisers[0] !== seat && heroActs.length > 0 && heroLimpedFirst(view, seat);
  let kind;
  if (raises === 0) kind = limpers.length ? 'limped' : 'unopened';
  else if (raises === 1) kind = heroLimped ? 'limpVsRaise' : 'vsOpen';
  else if (raises === 2) kind = heroOpened ? 'vs3bet' : heroActs.includes('call') ? 'callerVs3bet' : heroRaised ? 'war' : 'cold3bet';
  else if (raises === 3) kind = raisers[1] === seat ? 'vs4bet' : 'cold4bet';
  else kind = 'war';
  return {
    kind,
    key,
    pos,
    behind,
    dealt,
    hu,
    raises,
    opener,
    openerKey: opener >= 0 ? keyForSeat(opener) : null,
    lastRaiser,
    lastRaiserKey: lastRaiser >= 0 ? keyForSeat(lastRaiser) : null,
    lastTo,
    prevTo,
    lastAllIn,
    limpers,
    callers,
    heroActs,
    raisers,
    keyForSeat,
    ip: lastRaiser >= 0 ? isIPPreflop(view, seat, lastRaiser) : key !== 'SB' && key !== 'BB',
  };
}

function heroLimpedFirst(view, seat) {
  for (const e of view.events || []) {
    if (e.type !== 'action' || e.street !== 'preflop') continue;
    if (e.action === 'raise') return false;
    if (e.player === seat) return e.action === 'call';
  }
  return false;
}

/** Will `seat` act after `other` on the later streets? (postflop order starts left of the dealer) */
function actsAfter(view, seat, other) {
  const n = view.players.length;
  const d = (s) => (s - view.dealer - 1 + n * 2) % n;
  return d(seat) > d(other);
}

function isIPPreflop(view, seat, raiser) {
  return actsAfter(view, seat, raiser);
}

/** Effective stack in chips: min(own stack + bet, biggest live opponent stack + bet). */
export function effectiveStack(view) {
  const me = view.stack + view.bet;
  let opp = 0;
  for (const p of view.players) if (p.id !== view.seat && p.inHand && !p.folded) opp = Math.max(opp, p.stack + p.bet);
  return Math.min(me, opp || me);
}

// =====================================================================================================
// Decision helpers
// =====================================================================================================

/**
 * A legal raise-to amount near `target`, with the bot's min-raise / jam / commitment habits. The `jam` roll is a
 * preflop habit (a "preflop jammer"); postflop all-ins come from the commitment rule and overbets.
 */
function raiseAmount(view, target, P, rng, { allowJamRoll = view.street === 'preflop' } = {}) {
  const L = view.legal;
  let to = Math.round(target);
  let how = '';
  if (P.minRaise > 0 && rng.chance(P.minRaise)) {
    to = L.minRaiseTo;
    how = 'min';
  } else if (allowJamRoll && P.jam > 0 && !(P._jamMaxBB > 0 && effectiveStack(view) / view.bigBlind > P._jamMaxBB) && rng.chance(P.jam)) {
    to = L.maxRaiseTo;
    how = 'jam';
  }
  to = clamp(to, L.minRaiseTo, L.maxRaiseTo);
  // commitment: a raise that puts 40%+ of the stack in becomes all-in
  if (to < L.maxRaiseTo && to - view.bet >= 0.4 * (view.stack + 0) && how !== 'min') {
    to = L.maxRaiseTo;
    how = how || 'commit';
  }
  if (to >= L.maxRaiseTo) how = how === 'min' ? 'min' : 'jam';
  return { to, how };
}

function dRaise(view, target, P, rng, reason, tag, mix, opts) {
  const L = view.legal;
  if (!L.canRaise) return L.toCall > 0 ? { type: 'call', reason: `${reason} (raising is closed: calls)`, tag, mix } : { type: 'check', reason, tag, mix };
  const { to, how } = raiseAmount(view, target, P, rng, opts);
  const all = to >= L.maxRaiseTo;
  const verb = L.isBet ? 'bets' : 'raises to';
  const amt = all ? 'all-in' : bbStr(to, view.bigBlind);
  return { type: all ? 'allin' : 'raise', amount: to, reason: `${reason}: ${verb} ${amt}${how === 'min' ? ' (min)' : ''}`, tag, mix };
}

function dCall(view, reason, tag, mix) {
  return view.legal.toCall > 0 ? { type: 'call', reason, tag, mix } : { type: 'check', reason, tag, mix };
}

function dFold(view, reason, tag, mix) {
  return view.legal.toCall > 0 ? { type: 'fold', reason, tag: tag || 'fold', mix } : { type: 'check', reason, tag: tag || 'check', mix };
}

function dCheck(view, reason, tag, mix) {
  return { type: 'check', reason, tag: tag || 'check', mix };
}

const ATTACK_DEFAULT = { threeBet: 1, iso: 1, steal: 1, bluff: 1, cbet: 1, call: 0 };

/** Attack boost against `seat` (special modules can target players), or the neutral boost. */
function attackOn(P, seat) {
  const a = P._attack;
  if (!a || !Array.isArray(a.seats) || !a.seats.includes(seat)) return ATTACK_DEFAULT;
  return { ...ATTACK_DEFAULT, ...a.boost };
}

// =====================================================================================================
// Preflop decisions
// =====================================================================================================

function preflopDecide(view, P, rng, env, st) {
  const L = view.legal;
  const bb = view.bigBlind;
  const cal = env.cal || { v: 1, p: 1, a: 1, c: 0 };
  const cls = handClass(view.hole[0], view.hole[1]);
  const ci = CLASS_IX.get(cls);
  const pct0 = handPercentile(view, P.handRank);
  const jitter = P.noise > 0 ? P.noise * rng.normal() : 0;
  const pctH = clamp(pct0 + jitter, 0, 1);
  const effBB = effectiveStack(view) / bb;
  const loose = clamp(P.vpip / 0.21, 0.05, 5); // looseness relative to ABC
  const tight = P._tight || 1;
  const base = clamp(P.vpip * cal.v * tight, 0.003, 1); // cutoff-equivalent entry width
  const rbase = clamp(Math.min(P.pfr, P.vpip) * cal.p * tight, 0, 1); // cutoff-equivalent raise width
  const premium = EQ1[ci] >= 0.645; // 77+, ATs+, AQo+ (88 combos, top ~6.6% by equity against one random hand)
  const ctx = { cls, ci, pctH, effBB, loose, base, rbase, premium };

  // ---- push/fold depth
  if (effBB <= P.pushFoldBB + 1e-9) return pushFoldDecide(view, P, rng, env, st, ctx);

  // ---- facing an all-in, or a raise that commits most of the stack: equity vs the raiser's range
  if (L.toCall > 0 && (st.lastAllIn || L.toCall >= 0.5 * (view.stack + 0) || L.callAmount >= view.stack)) {
    return allInDecide(view, P, rng, env, st, ctx);
  }

  switch (st.kind) {
    case 'unopened':
      return rfiDecide(view, P, rng, env, st, ctx);
    case 'limped':
      return limpedDecide(view, P, rng, env, st, ctx);
    case 'vsOpen':
      return vsOpenDecide(view, P, rng, env, st, ctx);
    case 'limpVsRaise':
      return limpVsRaiseDecide(view, P, rng, env, st, ctx);
    case 'vs3bet':
      return vs3betDecide(view, P, rng, env, st, ctx);
    case 'vs4bet':
      return vs4betDecide(view, P, rng, env, st, ctx);
    default:
      return coldDecide(view, P, rng, env, st, ctx);
  }
}

/** Open size in chips (bb units x bb), smaller when short; +1bb per limper. */
function openSizeChips(view, P, rng, st, effBB, limpers = 0) {
  const bb = view.bigBlind;
  let size = P.openSize;
  if (st.key === 'HU_SB') size = Math.max(2, size * 0.8);
  if (P.sizeNoise > 0) size *= 1 + P.sizeNoise * (2 * rng.next() - 1) * 0.5;
  if (effBB < 40) size = 2 + (size - 2) * clamp((effBB - 15) / 25, 0, 1);
  size = Math.max(2, size) + limpers;
  return size * bb;
}

function rfiDecide(view, P, rng, env, st, ctx) {
  const { pctH, base, rbase, premium, cls } = ctx;
  let steal = 1;
  // stealing harder against targeted blinds (hero bully / captain)
  if (P._attack && (st.key === 'B2' || st.key === 'B3' || st.key === 'SB' || st.key === 'HU_SB')) {
    const blinds = view.players.filter((p) => p.inHand && !p.folded && p.id !== view.seat && (view.positions[p.id] === 'SB' || view.positions[p.id] === 'BB'));
    for (const p of blinds) steal = Math.max(steal, attackOn(P, p.id).steal);
  }
  const raiseW = clamp(posWidth(rbase, st.key, P.posAware) * steal, 0, 1);
  const playW = Math.max(raiseW, clamp(posWidth(base, st.key, P.posAware) * (st.key === 'SB' ? 1.15 : 1) * steal, 0, 1));
  const posName = st.pos;
  const mix = [];
  if (pctH <= raiseW) {
    if (premium && P.trap > 0 && rng.chance(P.trap)) {
      return dCall(view, `Traps: limps ${cls} from ${posName} to disguise a premium`, 'trap', [{ type: 'call', freq: P.trap }, { type: 'raise', freq: 1 - P.trap }]);
    }
    const target = openSizeChips(view, P, rng, st, ctx.effBB);
    mix.push({ type: 'raise', freq: 1 });
    return dRaise(view, target, P, rng, `Opens ${posName}: ${cls} is inside its ${pct(raiseW)} raising range`, 'open', mix);
  }
  if (pctH <= playW) {
    const limpP = st.key === 'SB' ? Math.max(P.limp, 0.5 * P.limp + 0.25 * (1 - P.sizeSens)) : P.limp;
    if (rng.chance(limpP)) return dCall(view, `Limps ${posName}: ${cls} is playable (${pct(playW)}) but not a raise`, 'limp', [{ type: 'call', freq: limpP }, { type: 'fold', freq: 1 - limpP }]);
    return dFold(view, `Folds ${cls}: playable only as a limp, and it limps ${pct(limpP)}`, 'fold');
  }
  return dFold(view, `Folds ${cls} from ${posName}: outside its ${pct(playW)} range`);
}

function limpedDecide(view, P, rng, env, st, ctx) {
  const { pctH, base, rbase, premium, cls } = ctx;
  const nL = st.limpers.length;
  let boost = 1;
  for (const s of st.limpers) boost = Math.max(boost, attackOn(P, s).iso);
  const raiseW = clamp(posWidth(rbase, st.key === 'BB' ? 'B3' : st.key, P.posAware) * 0.9 * boost, 0, 1);
  const playW = clamp(posWidth(base, st.key === 'BB' ? 'B3' : st.key, P.posAware) * (1 + 0.15 * nL), 0, 1);
  const isoP = clamp(P.iso * boost, 0, 1);
  if (pctH <= raiseW && view.legal.canRaise) {
    const trapNow = premium && P.trap > 0 && rng.chance(P.trap);
    if (!trapNow && (premium || rng.chance(isoP))) {
      const target = openSizeChips(view, P, rng, st, ctx.effBB, nL) + (st.key === 'BB' || st.key === 'SB' ? view.bigBlind : 0);
      return dRaise(view, target, P, rng, `Isolates ${nL} limper${nL > 1 ? 's' : ''} with ${cls}`, 'iso', [{ type: 'raise', freq: isoP }, { type: 'call', freq: 1 - isoP }]);
    }
  }
  if (view.legal.toCall === 0) return dCheck(view, `Checks the big blind option with ${cls}`, 'check');
  if (pctH <= playW) {
    const overP = clamp(0.45 + 0.55 * P.limp, 0, 1);
    if (pctH <= raiseW || rng.chance(overP)) return dCall(view, `Limps behind with ${cls} (good price after ${nL} limper${nL > 1 ? 's' : ''})`, 'limp');
  }
  return dFold(view, `Folds ${cls}: not worth a limp behind`);
}

/** Price adjustment: >1 shrinks continuing ranges for bigger raises, sizeSens = elasticity. */
function priceFactor(st, view, P, refBB = 2.5) {
  const m = Math.max(1.5, st.lastTo / view.bigBlind);
  return Math.pow(refBB / m, 0.9 * P.sizeSens);
}

function vsOpenDecide(view, P, rng, env, st, ctx) {
  const { pctH, base, cls, premium, ci, loose } = ctx;
  const L = view.legal;
  const bb = view.bigBlind;
  const oKey = st.lastRaiserKey || 'B3';
  const isBB = st.key === 'BB' || st.key === 'HU_BB';
  const isSB = st.key === 'SB';
  const att = attackOn(P, st.lastRaiser);
  const price = clamp(priceFactor(st, view, P), 0.15, 1.6);
  const openerLoose = { B8: 0.7, B7: 0.72, B6: 0.75, B5: 0.8, B4: 0.9, B3: 1.05, B2: 1.25, SB: 1.35, HU_SB: 1.5 }[oKey] || 1;
  const nCallers = st.callers.length;
  // 3-bet band (value top, polar share as blocker bluffs)
  let T = P.threeBet * (env.cal && env.cal.t ? env.cal.t : 1) * Math.sqrt(price) * openerLoose * att.threeBet * (nCallers ? 1.1 : 1) * (st.ip ? 1 : 0.85);
  T = clamp(T, 0, 0.6);
  const valueT = T * (1 - 0.5 * P.polar);
  // continuing width (calls + 3-bets)
  let C;
  if (isBB) {
    const ref = BB_REF[oKey] ?? 0.4;
    C = Math.max(P.defend * ref * Math.pow(loose, 0.75), base * 0.6) * price;
    C *= Math.pow(0.8, nCallers);
  } else {
    // a power curve rather than a product, so very loose players can still call most raises
    const k = 0.55 * openerLoose * price * (st.ip ? 1 : 0.85) * (isSB ? 0.85 : 1) * Math.pow(0.85, nCallers);
    C = 1 - Math.pow(1 - clamp(base, 0, 0.999), k);
  }
  C = clamp(C, 0, 1);
  const flatP = isBB ? clamp(0.5 + 0.5 * P.flat, 0, 1) : isSB ? clamp(P.flat * 0.75, 0, 1) : P.flat;
  // 3-bet for value
  if (L.canRaise && pctH <= valueT) {
    if (premium && P.trap > 0 && rng.chance(P.trap)) return dCall(view, `Traps: just calls the ${bbStr(st.lastTo, bb)} raise with ${cls}`, 'trap');
    const target = threeBetSize(view, st);
    return dRaise(view, target, P, rng, `3-bets ${cls} for value (top ${pct(valueT)})`, '3bet', [{ type: 'raise', freq: 1 }]);
  }
  // set mining: any pair with 15x implied odds
  if (P._setMine && cls.length === 2) {
    if (effectiveStack(view) >= 15 * L.toCall) return dCall(view, `Set-mines ${cls}: stacks are ${Math.floor(effectiveStack(view) / L.toCall)}x the call`, 'setmine');
  }
  // polarized 3-bet bluffs: blocker / suited hands just outside the calling range
  if (L.canRaise && P.polar > 0 && BLUFF3.has(cls) && pctH > valueT) {
    const bluffShare = T * 0.5 * P.polar;
    const pBluff = clamp(bluffShare / 0.09, 0, 0.9) * att.threeBet; // the candidate set is ~9% of hands
    if (rng.chance(pBluff)) return dRaise(view, threeBetSize(view, st), P, rng, `3-bets ${cls} as a blocker bluff`, '3bet-bluff', [{ type: 'raise', freq: pBluff }]);
  }
  if (pctH <= C) {
    if (rng.chance(flatP) || L.toCall <= 0) {
      return dCall(view, `${isBB ? 'Defends the big blind' : 'Calls'} with ${cls}: inside its ${pct(C)} continuing range vs a ${bbStr(st.lastTo, bb)} raise`, isBB ? 'defend' : 'flat', [{ type: 'call', freq: flatP }, { type: 'fold', freq: 1 - flatP }]);
    }
    // 3-bet-or-fold styles: some of the non-flats become 3-bets (merged), the rest fold
    if (L.canRaise && pctH <= C * 0.5 && rng.chance(0.35 * (1 - P.flat))) return dRaise(view, threeBetSize(view, st), P, rng, `3-bets ${cls} instead of flatting`, '3bet', null);
    return dFold(view, `Folds ${cls}: it rarely flats (${pct(flatP)})`);
  }
  return dFold(view, `Folds ${cls} to the ${bbStr(st.lastTo, bb)} raise: outside its ${pct(C)} continuing range`);
}

function threeBetSize(view, st) {
  const mult = st.ip ? 3 : 4;
  return st.lastTo * (mult + st.callers.length) ;
}

function limpVsRaiseDecide(view, P, rng, env, st, ctx) {
  const { pctH, base, premium, cls } = ctx;
  const price = clamp(priceFactor(st, view, P), 0.15, 1.6);
  if (premium && view.legal.canRaise) {
    return dRaise(view, st.lastTo * 3.2, P, rng, `Limp-re-raises ${cls}: the trap is sprung`, 'limp-reraise');
  }
  const C = clamp(posWidth(base, st.key, P.posAware) * 0.6 * price, 0, 1);
  const callP = clamp(0.25 + 0.75 * P.limp, 0, 1);
  if (pctH <= C && rng.chance(callP)) return dCall(view, `Limp-calls the raise with ${cls}`, 'limp-call');
  return dFold(view, `Limp-folds ${cls} to the raise`);
}

function vs3betDecide(view, P, rng, env, st, ctx) {
  const { pctH, rbase, cls, premium, loose } = ctx;
  const L = view.legal;
  const bb = view.bigBlind;
  const openW = Math.max(0.01, posWidth(rbase, st.key, P.posAware));
  const rel = pctH / openW; // 0 = best of its opening range, 1 = worst
  const std = st.prevTo * (st.ip ? 4 : 3); // a standard 3-bet from the other side
  const bigger = clamp(st.lastTo / Math.max(1, std), 0.5, 3);
  let fold = P.foldTo3Bet + 0.15 * P.sizeSens * Math.log2(bigger) + 0.08 * P.raiseFear * (1 - P.foldTo3Bet);
  fold = clamp(fold, 0.02, 0.98);
  const cont = 1 - fold;
  const fourShare = 0.3 + 0.25 * P.polar;
  if (rel <= cont * fourShare || (premium && rel <= cont)) {
    if (L.canRaise && !(premium && P.trap > 0 && rng.chance(P.trap * 0.5))) {
      return dRaise(view, st.lastTo * 2.3, P, rng, `4-bets ${cls} for value (top ${pct(cont * fourShare * openW)})`, '4bet');
    }
    return dCall(view, `Calls the 3-bet with ${cls}`, 'call-3bet');
  }
  if (rel <= cont) {
    if (P._oopFlat3 || true) return dCall(view, `Calls the 3-bet with ${cls} (continues ${pct(cont)} of its opens)`, 'call-3bet');
  }
  // 4-bet bluffs with blockers
  if (L.canRaise && P.polar > 0.5 && (cls === 'A5s' || cls === 'A4s') && rng.chance(0.4 * P.polar)) {
    return dRaise(view, st.lastTo * 2.3, P, rng, `4-bet bluffs ${cls} with an ace blocker`, '4bet-bluff');
  }
  return dFold(view, `Folds ${cls} to the 3-bet (folds ${pct(fold)} of its opens)`, 'fold-3bet');
}

function vs4betDecide(view, P, rng, env, st, ctx) {
  const { pctH, cls, premium, ci } = ctx;
  const L = view.legal;
  const keep = clamp(0.035 * (1 - 0.6 * P.raiseFear) * (1 + 0.5 * P.polar) + (P.callMargin < 0 ? -P.callMargin * 0.05 : 0), 0.012, 0.25);
  if (pctH <= keep || premium) {
    if (EQ1[ci] >= 0.66 && L.canRaise) return dRaise(view, L.maxRaiseTo, P, rng, `5-bet jams ${cls}`, '5bet', null, { allowJamRoll: false });
    return dCall(view, `Calls the 4-bet with ${cls}`, 'call-4bet');
  }
  return dFold(view, `Folds ${cls} to the 4-bet: its 3-bet was not strong enough`);
}

/** Cold 3-bets, squeezes against a flat, 4-bets and raise wars: continue with a few percent. */
function coldDecide(view, P, rng, env, st, ctx) {
  const { pctH, cls, premium, loose, ci } = ctx;
  const L = view.legal;
  const level = st.raises; // 2 = facing a 3-bet, 3 = 4-bet, ...
  const keepByLevel = level <= 2 ? 0.05 : level === 3 ? 0.025 : 0.018;
  const keep = clamp(keepByLevel * Math.pow(loose, 0.6) * (1 - 0.5 * P.raiseFear) * (st.kind === 'callerVs3bet' ? 1.3 : 1), 0.008, 0.35);
  if (pctH <= keep) {
    // raise wars are capped: from the 4th raise on, strong hands jam, the rest call
    if (L.canRaise && (pctH <= keep * 0.4 || premium)) {
      const target = level >= 3 ? L.maxRaiseTo : st.lastTo * 2.4;
      return dRaise(view, target, P, rng, `${level >= 3 ? 'Jams' : '4-bets'} ${cls} against the ${level === 2 ? '3-bet' : `${level + 1}-bet`}`, level >= 3 ? 'jam' : '4bet');
    }
    return dCall(view, `Calls the re-raise with ${cls} (top ${pct(keep)})`, 'call');
  }
  return dFold(view, `Folds ${cls} to the ${level}-raise pot`);
}

// ---- push/fold and all-in calls ------------------------------------------------------------------

function pushFoldDecide(view, P, rng, env, st, ctx) {
  const { pctH, cls, effBB, loose } = ctx;
  const L = view.legal;
  if (L.toCall > 0 && (st.lastAllIn || L.toCall >= 0.45 * view.stack || st.raises >= 2)) return allInDecide(view, P, rng, env, st, ctx);
  const tight = P._tight || 1;
  const anteBoost = view.ante > 0 ? 1 + clamp((view.anteTotal || 0) / view.bigBlind / 1.5, 0, 0.6) * 0.35 : 1;
  if (st.raises === 0) {
    const behind = st.key === 'BB' ? 1 : Math.max(1, st.behind);
    let W = jamWidth(effBB, behind) * Math.pow(loose * tight, 0.6) * anteBoost;
    for (const p of view.players) if (p.id !== view.seat && p.inHand && !p.folded) W *= attackOn(P, p.id).steal > 1 && behind <= 2 ? 1.15 : 1;
    if (st.limpers.length) W *= 0.75;
    W = clamp(W, 0, 1);
    if (pctH <= W && L.canRaise) return { ...dRaise(view, L.maxRaiseTo, P, rng, `Jams ${cls} at ${effBB.toFixed(1)}bb: inside its ${pct(W)} push range`, 'jam', null, { allowJamRoll: false }), mix: [{ type: 'allin', freq: 1 }] };
    if (L.toCall === 0) return dCheck(view, `Checks ${cls} at ${effBB.toFixed(1)}bb`);
    if (pctH <= Math.min(1, W * 1.6) && P.limp > 0 && rng.chance(P.limp * 0.6)) return dCall(view, `Limps ${cls} short-stacked`, 'limp');
    return dFold(view, `Folds ${cls} at ${effBB.toFixed(1)}bb: outside its ${pct(W)} push range`);
  }
  // facing a small raise: re-jam or fold (rarely call)
  const rj = clamp((P.threeBet * 1.5 + 0.06) * Math.pow(loose * tight, 0.5) * (st.lastRaiserKey === 'B2' || st.lastRaiserKey === 'SB' || st.lastRaiserKey === 'HU_SB' ? 1.6 : 1), 0.02, 0.8);
  if (pctH <= rj && L.canRaise) return dRaise(view, L.maxRaiseTo, P, rng, `Re-jams ${cls} over the raise at ${effBB.toFixed(1)}bb (top ${pct(rj)})`, 'rejam', null, { allowJamRoll: false });
  if (pctH <= rj * 1.6 && L.toCall <= view.bigBlind * 1.5 && rng.chance(P.flat * 0.5)) return dCall(view, `Calls the small raise with ${cls}`, 'call');
  return dFold(view, `Folds ${cls} to the raise at ${effBB.toFixed(1)}bb`);
}

/** The opponent's estimated range width for an all-in or committing raise (preflop). */
function aggressorWidth(view, P, env, st) {
  const seat = st.lastRaiser;
  const bb = view.bigBlind;
  const p = view.players[seat];
  const stackBB = p ? (p.stack + p.bet) / bb : 100;
  let W;
  if (st.raises <= 1) {
    const k = st.lastRaiserKey || 'B3';
    const nb = k === 'SB' || k === 'HU_SB' ? 1 : k === 'BB' || k === 'HU_BB' ? 1 : Number(k.slice(1)) || 3;
    W = stackBB <= 26 ? jamWidth(stackBB, nb) : 0.05 + 0.03 * (nb <= 2 ? 1 : 0);
  } else W = st.raises === 2 ? (stackBB <= 30 ? 0.12 : 0.05) : st.raises === 3 ? 0.035 : 0.025;
  if (P.rangeModel >= 2 && env.ctx && env.ctx.tracker) {
    const t = safeTend(env.ctx.tracker, seat);
    if (t && t.pfr && t.pfr.n >= 15) {
      const post = (t.pfr.k + 0.17 * 20) / (t.pfr.n + 20);
      W *= clamp(Math.pow(post / 0.17, 0.9), 0.4, 6);
    }
  }
  return clamp(W, 0.01, 1);
}

function safeTend(tracker, seat) {
  try {
    return tracker && typeof tracker.tendencies === 'function' ? tracker.tendencies(seat) : null;
  } catch {
    return null;
  }
}

/** Matrix equity of class ci vs the top W of hands (equity order, soft edge). */
const topRangeCache = new Map();
function equityVsTop(ci, W) {
  const key = Math.round(W * 200);
  let eqs = topRangeCache.get(key);
  if (!eqs) {
    const w = new Float64Array(N);
    const Wr = key / 200;
    for (let i = 0; i < N; i++) w[i] = 1 / (1 + Math.exp((POP_PCT[i] - Wr) / 0.015));
    eqs = equitiesVsRange(w).equity;
    if (topRangeCache.size > 300) topRangeCache.clear();
    topRangeCache.set(key, eqs);
  }
  return eqs[ci];
}

function allInDecide(view, P, rng, env, st, ctx) {
  const { cls, ci, effBB } = ctx;
  const L = view.legal;
  const toCall = L.callAmount;
  const pot = view.pot;
  const req = toCall / (pot + toCall);
  const W = aggressorWidth(view, P, env, st);
  let e = P.rangeModel === 0 ? EQ1[ci] : equityVsTop(ci, W);
  // others still to act behind make calling worse
  const behindLive = view.players.filter((p) => p.inHand && !p.folded && !p.allIn && p.id !== view.seat && p.bet < view.currentBet).length - 1;
  let thr = req + 0.5 * (P.callMargin + (env.cal ? env.cal.c : 0)) + 0.04 * P.raiseFear + 0.03 * Math.max(0, behindLive) - (P._allInCall || 0);
  if (P._icm && P._icm > 1) thr = (P._icm * req) / (1 + (P._icm - 1) * req) + 0.5 * P.callMargin;
  thr += P.noise * 0.5 * rng.normal();
  if (P.callRule === 'price') thr = req + P.callMargin; // the Pot-Odds Robot: the price alone
  const callIt = e >= thr;
  const vs = P.rangeModel === 0 ? 'vs random hands' : `vs a ${pct(W)} ${st.lastAllIn ? 'jamming' : 'raising'} range`;
  const why = `${cls} has ${pct(e)} equity ${vs}, ${barText(req, thr)}`;
  if (!callIt) return dFold(view, `Folds: ${why}`, 'fold');
  // strong hands re-jam when it is still possible (isolation), else call
  if (L.canRaise && !st.lastAllIn && e >= thr + 0.12) return dRaise(view, L.maxRaiseTo, P, rng, `Jams: ${why}`, 'jam', null, { allowJamRoll: false });
  return dCall(view, `Calls all-in: ${why}`, 'call-allin');
}

// =====================================================================================================
// Postflop situation
// =====================================================================================================

/** Postflop situation of the player to act. */
export function postflopInfo(view) {
  const seat = view.seat;
  const street = view.street;
  const si = STREET_IX[street];
  const acts = [[], [], [], []];
  for (const e of view.events || []) if (e.type === 'action') acts[STREET_IX[e.street]].push(e);
  let pfa = -1;
  for (const e of acts[0]) if (e.action === 'raise' || e.action === 'bet') pfa = e.player;
  let prevAgg = -1;
  if (si === 1) prevAgg = pfa;
  else for (const e of acts[si - 1]) if (e.action === 'raise' || e.action === 'bet') prevAgg = e.player;
  const cur = acts[si];
  const bets = cur.filter((e) => e.action === 'bet' || e.action === 'raise');
  const heroChecked = cur.some((e) => e.player === seat && e.action === 'check');
  const heroBet = cur.some((e) => e.player === seat && (e.action === 'bet' || e.action === 'raise'));
  const lastAgg = bets.length ? bets[bets.length - 1].player : -1;
  const live = view.players.filter((p) => p.inHand && !p.folded);
  const opps = live.filter((p) => p.id !== seat);
  const canActOpps = opps.filter((p) => !p.allIn);
  const ip = canActOpps.every((p) => actsAfter(view, seat, p.id));
  const acted = new Set(cur.map((e) => e.player));
  const pfaLive = pfa >= 0 && pfa !== seat && opps.some((p) => p.id === pfa && !p.allIn);
  const donkOpp = si === 1 && pfaLive && actsAfter(view, pfa, seat) && !acted.has(pfa) && !bets.length;
  // players who still act after the hero this round (for the multiway call tax)
  const leftToAct = canActOpps.filter((p) => p.id !== lastAgg && (actsAfter(view, p.id, seat) || p.bet < view.currentBet) && p.id !== seat).length;
  return {
    street,
    si,
    pfa,
    prevAgg,
    bets: bets.length,
    heroChecked,
    heroBet,
    lastAgg,
    nOpp: opps.length,
    opps,
    ip,
    donkOpp,
    leftToAct: Math.max(0, leftToAct - (view.legal.toCall > 0 ? 1 : 0)),
    isPFA: pfa === seat,
    // c-bet: the preflop aggressor on the flop, nobody has bet yet
    cbetOpp: si === 1 && pfa === seat && !bets.length,
    // barrel: the previous street's aggressor, nobody has bet yet
    barrelOpp: si >= 2 && prevAgg === seat && !bets.length,
    probeOpp: si >= 2 && prevAgg === -1 && !bets.length,
    xrOpp: heroChecked && bets.length === 1 && view.legal.toCall > 0,
    facingRaise: view.legal.toCall > 0 && (heroBet || bets.length >= 2),
  };
}

// =====================================================================================================
// Opponent range model and equity
// =====================================================================================================

const top = (p, W, edge = 0.02) => 1 / (1 + Math.exp((p - W) / edge));

// Population preflop widths (share of hands) by the opener's key.
const OPEN_W = { B8: 0.13, B7: 0.14, B6: 0.16, B5: 0.17, B4: 0.2, B3: 0.26, B2: 0.42, SB: 0.36, HU_SB: 0.7, BB: 0.2, HU_BB: 0.3 };

/** Preflop class weights (169) for an opponent, from its preflop actions in the event log. */
function preflopClassWeights(view, seat, P, env) {
  const w = new Float64Array(N).fill(1);
  const posMap = view.positions || {};
  const dealt = Object.keys(posMap).length;
  const order = ORDER[dealt] || ORDER[9];
  const pos = posMap[seat];
  const i = order.indexOf(pos);
  const behind = i >= 0 ? dealt - 1 - i : 3;
  const key = dealt === 2 ? (pos === 'BB' ? 'HU_BB' : 'HU_SB') : pos === 'BB' ? 'BB' : pos === 'SB' ? 'SB' : `B${clamp(behind, 2, 8)}`;
  let vpipF = 1;
  let pfrF = 1;
  if (P.rangeModel >= 2 && env.ctx && env.ctx.tracker) {
    const t = safeTend(env.ctx.tracker, seat);
    if (t && t.hands >= 10) {
      const vp = (t.vpip.k + 0.25 * 20) / (t.vpip.n + 20);
      const pf = (t.pfr.k + 0.17 * 20) / (t.pfr.n + 20);
      vpipF = clamp(vp / 0.25, 0.35, 3.5);
      pfrF = clamp(pf / 0.17, 0.3, 4);
    }
  }
  const bb = view.bigBlind;
  let raises = 0;
  const mult = (f) => {
    for (let c = 0; c < N; c++) w[c] *= f(POP_PCT[c], c);
  };
  for (const e of view.events || []) {
    if (e.type !== 'action' || e.street !== 'preflop') continue;
    if (e.player === seat) {
      const a = e.action;
      if (a === 'raise' || a === 'bet') {
        const stackBB = (e.to + (view.players[seat] ? view.players[seat].stack : 0)) / bb;
        if (raises === 0) {
          const W = e.allIn && stackBB <= 26 ? jamWidth(stackBB, Math.max(1, key === 'SB' || key === 'HU_SB' ? 1 : behind)) : (OPEN_W[key] ?? 0.2) * pfrF;
          mult((p) => top(p, clamp(W, 0.02, 1)) * 0.98 + 0.02);
        } else if (raises === 1) mult((p, c) => Math.max(top(p, clamp(0.07 * pfrF, 0.02, 0.6)), BLUFF3.has(ALL_CLASSES[c]) ? 0.25 : 0.02));
        else if (raises === 2) mult((p) => top(p, clamp(0.035 * pfrF, 0.015, 0.4), 0.01) * 0.97 + 0.03);
        else mult((p) => top(p, clamp(0.025 * pfrF, 0.012, 0.3), 0.008) * 0.98 + 0.02);
      } else if (a === 'call') {
        if (raises === 0) mult((p) => top(p, clamp(0.5 * vpipF, 0.05, 1), 0.04) * (p < 0.04 ? 0.35 : 1));
        else if (raises === 1) {
          const W = key === 'BB' || key === 'HU_BB' ? 0.5 : key === 'SB' ? 0.25 : 0.2;
          mult((p) => top(p, clamp(W * vpipF, 0.04, 1), 0.03) * (p < 0.025 ? 0.4 : 1));
        } else if (raises === 2) mult((p) => top(p, clamp(0.14 * vpipF, 0.03, 0.6), 0.02) * (p < 0.012 ? 0.5 : 1));
        else mult((p) => top(p, clamp(0.05 * vpipF, 0.02, 0.4), 0.01));
      } else if (a === 'check') mult((p) => (p < 0.08 ? 0.3 : 1));
    }
    if (e.action === 'raise' || e.action === 'bet') raises++;
  }
  return w;
}

// Strength of every live combo on a board: made-hand score plus strong-draw membership.
function comboStrengths(board, live, ids, n) {
  const scores = new Int32Array(n);
  const h = [0, 0, ...board];
  for (let k = 0; k < n; k++) {
    const id = ids[k];
    h[0] = COMBO_A[id];
    h[1] = COMBO_B[id];
    scores[k] = evaluate(h);
  }
  // draws (flop/turn): flush draws and open-enders get treated as medium-strong hands
  const draw = new Uint8Array(n);
  if (board.length < 5) {
    const sc = [0, 0, 0, 0];
    let bmask = 0;
    for (const c of board) {
      sc[suitOf(c)]++;
      bmask |= 1 << rankOf(c);
    }
    for (let k = 0; k < n; k++) {
      const id = ids[k];
      const a = COMBO_A[id];
      const b = COMBO_B[id];
      if (scores[k] >> 20 >= 4) continue;
      const sa = suitOf(a);
      const sb = suitOf(b);
      if ((sa === sb && sc[sa] === 2) || (sc[sa] === 3 && sa !== sb) || (sc[sb] === 3 && sa !== sb)) draw[k] = 1;
      else if (openEnder(bmask | (1 << rankOf(a)) | (1 << rankOf(b)), bmask)) draw[k] = 1;
    }
  }
  return { scores, draw };
}

function straightOf(mask) {
  const m = (mask << 1) | ((mask >> 12) & 1);
  const s = m & (m >> 1) & (m >> 2) & (m >> 3) & (m >> 4);
  return s ? 31 - Math.clz32(s) : -1;
}

/** At least two ranks complete a straight that the board alone does not make. */
function openEnder(mask, bmask) {
  if (straightOf(mask) >= 0) return false;
  let outs = 0;
  for (let r = 0; r < 13; r++) {
    if (mask & (1 << r)) continue;
    if (straightOf(mask | (1 << r)) >= 0 && straightOf(bmask | (1 << r)) < 0) outs++;
  }
  return outs >= 2;
}

/** Apply one postflop action of an opponent to its combo weights. */
function narrow(w, board, dead, action, frac) {
  const ids = [];
  for (let k = 0; k < N_COMBOS; k++) if (w[k] > 1e-6 && !dead[COMBO_A[k]] && !dead[COMBO_B[k]]) ids.push(k);
  const n = ids.length;
  if (n < 2) return;
  const { scores, draw } = comboStrengths(board, null, ids, n);
  // weighted percentile from the top by made-hand score
  const order = Array.from({ length: n }, (_, i) => i).sort((x, y) => scores[y] - scores[x]);
  let total = 0;
  for (let k = 0; k < n; k++) total += w[ids[k]];
  const pctTop = new Float64Array(n);
  let acc = 0;
  for (let j = 0; j < n; j++) {
    const k = order[j];
    pctTop[k] = (acc + w[ids[k]] / 2) / total;
    acc += w[ids[k]];
  }
  for (let k = 0; k < n; k++) if (draw[k]) pctTop[k] = Math.min(pctTop[k], 0.42);
  let keep;
  let floor;
  if (action === 'bet' || action === 'raise') {
    keep = action === 'raise' ? 0.3 : frac >= 1.2 ? 0.35 : frac > 0.55 ? 0.45 : 0.55;
    floor = action === 'raise' ? 0.08 : 0.14;
    for (let k = 0; k < n; k++) w[ids[k]] *= floor + (1 - floor) * top(pctTop[k], keep, 0.04);
  } else if (action === 'call') {
    for (let k = 0; k < n; k++) {
      const p = pctTop[k];
      w[ids[k]] *= (p > 0.72 ? 0.3 + 0.7 * top(p, 0.72, 0.04) : 1) * (p < 0.05 ? 0.7 : 1);
    }
  } else if (action === 'check') {
    for (let k = 0; k < n; k++) if (pctTop[k] < 0.12) w[ids[k]] *= 0.55;
  }
}

/** Compact signature of the actions in a view's event log (a taken-back bet and a check give different keys). */
function eventsKey(events) {
  let h = 2166136261;
  for (const e of events) {
    const t = `${e.type}|${e.player ?? ''}|${e.action ?? ''}|${e.amount ?? ''}|${e.to ?? ''}|${e.street ?? ''};`;
    for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619);
  }
  return `${events.length}:${(h >>> 0).toString(36)}`;
}

/**
 * Combo weights (Float32Array(1326), dead cards removed) for every live opponent, rebuilt from the event log.
 * Cached per hand in env.cache under a key that covers the contents of the log, not only its length, so the cache
 * never changes a decision (an undo that replaces a bet with a check keeps the length; RULES-4).
 */
function opponentRanges(view, P, env) {
  const dead = new Uint8Array(52);
  for (const c of view.hole) dead[c] = 1;
  for (const c of view.board) dead[c] = 1;
  const sig = `${view.handId}|${view.seat}|${P.rangeModel}|${eventsKey(view.events)}|${view.board.join(',')}`;
  const cache = env.cache || {};
  if (cache.rangeSig === sig && cache.ranges) return cache.ranges;
  const out = new Map();
  const live = view.players.filter((p) => p.inHand && !p.folded && p.id !== view.seat);
  for (const p of live) {
    const cw = preflopClassWeights(view, p.id, P, env);
    const w = new Float32Array(N_COMBOS);
    for (let k = 0; k < N_COMBOS; k++) w[k] = dead[COMBO_A[k]] || dead[COMBO_B[k]] ? 0 : cw[CLASS_OF[k]];
    // postflop actions in order, each against the board of its street
    let board = [];
    let potBefore = 0;
    for (const e of view.events) {
      if (e.type === 'street') board = e.board || board;
      if (e.type !== 'action' || e.street === 'preflop' || e.player !== p.id) continue;
      const added = e.amount || 0;
      const frac = e.potBefore > 0 ? added / e.potBefore : 0.5;
      potBefore = e.potBefore;
      narrow(w, board, dead, e.action, frac);
    }
    void potBefore;
    out.set(p.id, w);
  }
  cache.rangeSig = sig;
  cache.ranges = out;
  return out;
}

/** Monte Carlo equity of the hero vs weighted opponent ranges (multiway: must beat everyone). */
function rangeEquity(hole, board, ranges, sims, rng) {
  const used = new Uint8Array(52);
  used[hole[0]] = used[hole[1]] = 1;
  for (const c of board) used[c] = 1;
  const opps = [];
  for (const w of ranges) {
    const ids = [];
    const cum = [];
    let acc = 0;
    for (let k = 0; k < N_COMBOS; k++) {
      const x = w[k];
      if (x > 1e-6 && !used[COMBO_A[k]] && !used[COMBO_B[k]]) {
        acc += x;
        ids.push(k);
        cum.push(acc);
      }
    }
    if (!ids.length) return null;
    opps.push({ ids, cum: Float64Array.from(cum), total: acc });
  }
  const deck = [];
  for (let c = 0; c < 52; c++) if (!used[c]) deck.push(c);
  const need = 5 - board.length;
  const hero = [hole[0], hole[1], ...board, 0, 0, 0, 0, 0].slice(0, 7);
  const villain = [0, 0, ...board, 0, 0, 0, 0, 0].slice(0, 7);
  const oc = new Int32Array(opps.length * 2);
  const taken = new Uint8Array(52);
  let eq = 0;
  let done = 0;
  for (let t = 0; t < sims; t++) {
    taken.fill(0);
    let ok = true;
    for (let j = 0; j < opps.length && ok; j++) {
      const o = opps[j];
      let tries = 0;
      let a;
      let b;
      do {
        const r = rng.next() * o.total;
        let lo = 0;
        let hi = o.cum.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (o.cum[mid] > r) hi = mid;
          else lo = mid + 1;
        }
        const id = o.ids[lo];
        a = COMBO_A[id];
        b = COMBO_B[id];
      } while ((taken[a] || taken[b]) && ++tries < 12);
      if (taken[a] || taken[b]) ok = false;
      else {
        taken[a] = taken[b] = 1;
        oc[2 * j] = a;
        oc[2 * j + 1] = b;
      }
    }
    if (!ok) continue;
    for (let k = 0; k < need; k++) {
      let c;
      do c = deck[(rng.next() * deck.length) | 0];
      while (taken[c]);
      taken[c] = 1;
      hero[2 + board.length + k] = c;
      villain[2 + board.length + k] = c;
    }
    const hs = evaluate(hero);
    let best = true;
    let ties = 1;
    for (let j = 0; j < opps.length; j++) {
      villain[0] = oc[2 * j];
      villain[1] = oc[2 * j + 1];
      const vs = evaluate(villain);
      if (vs > hs) {
        best = false;
        break;
      }
      if (vs === hs) ties++;
    }
    if (best) eq += 1 / ties;
    done++;
  }
  return done ? eq / done : null;
}

/** Hero equity for the postflop decision under the bot's opponent model. */
export function postflopEquity(view, P, rng, env) {
  const sims = Math.round(clamp(P.sims, 30, 2000));
  const nOpp = Math.max(1, view.opponents);
  if (P.rangeModel >= 1) {
    try {
      const ranges = opponentRanges(view, P, env);
      const e = rangeEquity(view.hole, view.board, [...ranges.values()], sims, rng);
      if (e !== null) return e;
    } catch {
      /* fall through to the level-0 estimate */
    }
  }
  return quickEquity(view.hole, view.board, nOpp, sims, rng).equity;
}

// =====================================================================================================
// Postflop decisions
// =====================================================================================================

/** Bet or raise size as a fraction of the pot, with the bot's sizing habits. */
function sizeFraction(P, rng, si, e, { polarHand = false, block = false, donk = false } = {}) {
  let f = P.betSize * [1, 0.9, 1, 1.1][si];
  if (P.sizeNoise > 0) f *= 1 + P.sizeNoise * (2 * rng.next() - 1);
  if (P.sizeTell) f *= Math.exp(P.sizeTell * 1.15 * (clamp(e, 0, 1) - 0.5) * 2);
  if (donk) f *= 0.75;
  if (block) f = 0.25 * (1 + 0.2 * (rng.next() - 0.5));
  let over = false;
  if (!block && polarHand && P.overbet > 0 && rng.chance(P.overbet)) {
    f = 1.5 + 1.5 * rng.next();
    over = true;
  }
  return { f: clamp(f, 0.15, 3.2), over };
}

function postflopDecide(view, P, rng, env) {
  const L = view.legal;
  const bb = view.bigBlind;
  const cal = env.cal || { v: 1, p: 1, a: 1, c: 0 };
  const ps = postflopInfo(view);
  const hi = classifyHand(view.hole, view.board);
  const tex = hi.texture || boardTexture(view.board);
  const n = Math.max(1, ps.nOpp);
  const si = ps.si;
  const pot = view.pot;
  const e = postflopEquity(view, P, rng, env);
  const z = P.noise > 0 ? P.noise * rng.normal() : 0;
  const strongDraw = si < 3 && (hi.flushDraw || hi.straightDraw === 'open-ended' || hi.straightDraw === 'double gutshot' || hi.comboDraw);
  const anyDraw = si < 3 && (strongDraw || hi.straightDraw === 'gutshot' || hi.overcards === 2);
  const cat = hi.category ?? 0;
  const usesHole = !hi.playsBoard;
  const topPairPlus = usesHole && (tierRank(hi.tier) >= tierRank('strong') || /^(Top pair|Overpair)/.test(hi.made || ''));
  const pairPlus = usesHole && cat >= 1 && !/board pair|on the board/i.test(hi.made || '');
  const fit = pairPlus || (hi.drawOuts || 0) >= 8;
  const air = !pairPlus && !strongDraw;
  const monster = e >= 0.85 || hi.tier === 'monster';
  // thresholds
  const vThr = Math.pow(clamp(P.valueThresh + z, 0.3, 0.95), n) + 0.05 * (n - 1);
  const aggScale = (p) => 1 - Math.pow(1 - clamp(p, 0, 1), cal.a); // calibration: more or less aggressive
  const eqTxt = `${pct(e)} equity${P.rangeModel === 0 ? (n > 1 ? ` vs ${n} random hands` : ' vs a random hand') : n > 1 ? ` vs ${n} players` : ''}`;
  const made = hi.made || hi.name || '';
  const stack = view.stack;
  const spr = pot > 0 ? effectiveStack(view) / pot : 10;
  const att = attackOn(P, ps.lastAgg >= 0 ? ps.lastAgg : ps.opps.length === 1 ? ps.opps[0].id : -1);
  const strongEnough = e >= vThr;
  void stack;

  // ---- fit-or-fold and set-miner gates
  if (P._fitOrFold && !fit) {
    return L.toCall > 0 ? dFold(view, `No fit (${made.toLowerCase()}): fit-or-fold gives up`, 'fold') : dCheck(view, `No fit (${made.toLowerCase()}): checks`);
  }
  // "no set, no bet" covers the set-mining hands (pocket pairs); its tight raising range plays normally
  const pocketPair = rankOf(view.hole[0]) === rankOf(view.hole[1]);
  const noSetNoBet = P._setMine && pocketPair && !(cat >= 3 && usesHole) && !/^Overpair/.test(made);
  if (noSetNoBet && L.toCall > 0) return dFold(view, `No set, no bet: folds ${made.toLowerCase()}`, 'fold');

  if (L.toCall === 0) {
    // ================= checked to / first to act
    const betTo = (f) => Math.max(L.minRaiseTo, Math.round(f * pot));
    // value
    if (strongEnough && !noSetNoBet) {
      const slowP = monster ? P.slowplay * (si === 3 ? 0.35 : 1) : 0;
      if (slowP > 0 && rng.chance(slowP)) return dCheck(view, `Slow-plays ${made.toLowerCase()} (${eqTxt})`, 'slowplay');
      // polarized styles check their thinner value
      if (P.polar > 0.7 && e < vThr + 0.1 && !monster && rng.chance(P.polar - 0.5)) return dCheck(view, `Checks a medium-strength ${made.toLowerCase()}: it bets polarized`, 'pot-control');
      const pBet = aggScale(P.aggr);
      if (rng.chance(pBet)) {
        const { f, over } = sizeFraction(P, rng, si, e, { polarHand: monster });
        return dRaise(view, betTo(f), P, rng, `Value-bets ${made.toLowerCase()} (${eqTxt})${over ? ', overbet' : ''}`, 'value', [{ type: 'bet', freq: pBet }, { type: 'check', freq: 1 - pBet }]);
      }
      return dCheck(view, `Checks ${made.toLowerCase()} (${eqTxt}) to keep the pot small`, 'check-value');
    }
    if (noSetNoBet) return dCheck(view, `No set, no bet: checks ${made.toLowerCase()}`);
    // semi-bluff
    if (strongDraw && rng.chance(aggScale(P.semiBluff * (ps.ip ? 1 : 0.85)))) {
      const { f } = sizeFraction(P, rng, si, Math.max(e, 0.5), {});
      return dRaise(view, betTo(f), P, rng, `Semi-bluffs a ${hi.draws.join(' + ')} (${eqTxt})`, 'semi-bluff');
    }
    // c-bet (a style that never bluffs does not c-bet air)
    if (ps.cbetOpp && !(air && P.bluff <= 0)) {
      const texF = P._cbetFixed ? 1 : tex && tex.label === 'dry' ? 1.12 : tex && tex.label === 'wet' ? 0.8 : 1;
      const multi = P._cbetFixed ? 1 : Math.pow(0.6, n - 1);
      // calibration knob b scales the c-bet branch so the MEASURED c-bet (value bets included) matches the catalogue
      const pC = aggScale(clamp(P.cbet * (cal.b ?? 1) * texF * multi * att.cbet, 0, 1));
      if (rng.chance(pC)) {
        const { f } = sizeFraction(P, rng, si, e, { polarHand: air });
        return dRaise(view, betTo(f * (P._cbetFixed ? 1 : tex && tex.label === 'dry' ? 0.85 : 1)), P, rng, `C-bets ${tex ? tex.label : ''} board with ${made.toLowerCase()} (${eqTxt})`, 'cbet', [{ type: 'bet', freq: pC }, { type: 'check', freq: 1 - pC }]);
      }
    }
    // barrel
    if (ps.barrelOpp) {
      const pB = aggScale(clamp(P.barrel * att.cbet * Math.pow(0.75, n - 1), 0, 1));
      if (rng.chance(pB)) {
        const { f } = sizeFraction(P, rng, si, e, { polarHand: air });
        return dRaise(view, betTo(f), P, rng, `Barrels the ${view.street} with ${made.toLowerCase()} (${eqTxt})`, 'barrel', [{ type: 'bet', freq: pB }, { type: 'check', freq: 1 - pB }]);
      }
    }
    // donk lead into the preflop raiser with any piece
    if (ps.donkOpp && (pairPlus || anyDraw) && rng.chance(aggScale(P.donk))) {
      const { f } = sizeFraction(P, rng, si, e, { donk: true });
      return dRaise(view, betTo(f), P, rng, `Leads into the raiser with ${made.toLowerCase()}${hi.draws.length ? ` and a ${hi.draws[0]}` : ''}`, 'donk');
    }
    // block bet: medium hand out of position on the turn or river
    if (si >= 2 && !ps.ip && pairPlus && P.blockBet > 0 && rng.chance(P.blockBet)) {
      const { f } = sizeFraction(P, rng, si, e, { block: true });
      return dRaise(view, betTo(f), P, rng, `Blocks with ${made.toLowerCase()}: small lead to set its own price`, 'block');
    }
    // bluff (prefers hands without showdown value on the river)
    if (air || (si === 3 && e < 0.3)) {
      let pBl = P.bluff * att.bluff * (ps.probeOpp ? 1.3 : 1) * (si === 3 && pairPlus ? 0.3 : 1);
      if (P.mdf > 0 && si === 3) pBl = lerp(pBl, 0.22, P.mdf);
      pBl = aggScale(clamp(pBl / n, 0, 1));
      if (rng.chance(pBl)) {
        const { f, over } = sizeFraction(P, rng, si, 0.05, { polarHand: true });
        return dRaise(view, betTo(f), P, rng, `Bluffs with ${made.toLowerCase()}${over ? ' (overbet)' : ''}`, 'bluff', [{ type: 'bet', freq: pBl }, { type: 'check', freq: 1 - pBl }]);
      }
    }
    return dCheck(view, `Checks ${made.toLowerCase()} (${eqTxt})`);
  }

  // ================= facing a bet
  const toCall = L.callAmount;
  const req = toCall / (pot + toCall);
  const fear = ps.facingRaise ? 0.15 * P.raiseFear : 0.03 * P.raiseFear;
  let thr = req + P.callMargin + cal.c + fear + 0.03 * ps.leftToAct + z * 0.5 - att.call;
  if (strongDraw) thr -= P.drawChase * 0.18;
  else if (anyDraw) thr -= P.drawChase * 0.06;
  if (P.mdf > 0) thr = lerp(thr, req, P.mdf);
  // the Pot-Odds Robot: the price and its own margin, nothing else (no read, no fear, no noise, no draw premium)
  if (P.callRule === 'price') thr = req + P.callMargin;
  const facingAllIn = L.callAmount >= stack || !L.canRaise;
  const raiseThr = ps.facingRaise ? Math.max(0.85, vThr + 0.2) : Math.max(0.7, vThr + 0.12);
  const raiseTo = () => view.currentBet * 3 + (pot - view.currentBet * 2) * 0.35;
  // the reason quotes the bar the decision used: the price alone, or the price moved by this style
  const priceTxt = barText(req, thr);
  // value raise
  if (e >= raiseThr && L.canRaise && !noSetNoBet) {
    if (monster && P.slowplay > 0 && rng.chance(P.slowplay * (si === 3 ? 0.4 : 0.8))) return dCall(view, `Slow-plays ${made.toLowerCase()}: just calls (${eqTxt})`, 'slowplay');
    const pR = aggScale(P.aggr * (ps.facingRaise ? 0.5 : 0.6));
    if (rng.chance(pR)) return dRaise(view, raiseTo(), P, rng, `Raises for value with ${made.toLowerCase()} (${eqTxt})`, 'raise-value', [{ type: 'raise', freq: pR }, { type: 'call', freq: 1 - pR }]);
    return dCall(view, `Calls with ${made.toLowerCase()} (${eqTxt}), ${priceTxt}`, 'call-value');
  }
  // thin value / protection raise: a hand good enough to bet is raised (rather than called) by aggressive styles;
  // polarized styles (polar > .7) never raise the middle of their range. After its own check this street, raises
  // are check-raises and only the checkRaise parameter governs them.
  if (strongEnough && e >= thr && L.canRaise && !facingAllIn && !noSetNoBet && P.polar <= 0.7 && !ps.heroChecked) {
    const pT = aggScale(P.aggr * (ps.facingRaise ? 0.08 : 0.3));
    if (rng.chance(pT)) return dRaise(view, raiseTo(), P, rng, `Raises ${made.toLowerCase()} for thin value and protection (${eqTxt})`, 'raise-thin', [{ type: 'raise', freq: pT }, { type: 'call', freq: 1 - pT }]);
  }
  // check-raise (value, semi-bluff, or rarely a bluff)
  if (ps.xrOpp && L.canRaise && !ps.facingRaise && P.checkRaise > 0 && !noSetNoBet) {
    const pX = aggScale(P.checkRaise);
    if (e >= vThr && rng.chance(Math.min(1, pX * 2.2))) return dRaise(view, raiseTo(), P, rng, `Check-raises ${made.toLowerCase()} for value (${eqTxt})`, 'xr-value');
    if (strongDraw && rng.chance(pX * 1.4 * clamp(P.semiBluff / 0.4, 0, 1.5))) return dRaise(view, raiseTo(), P, rng, `Check-raises a ${hi.draws[0]} as a semi-bluff`, 'xr-semi');
    if (air && P.bluff > 0 && rng.chance(pX * 0.35)) return dRaise(view, raiseTo(), P, rng, `Check-raise bluffs with ${made.toLowerCase()}`, 'xr-bluff');
  }
  // semi-bluff raise
  if (strongDraw && !ps.facingRaise && L.canRaise && rng.chance(aggScale(P.semiBluff * 0.3))) {
    return dRaise(view, raiseTo(), P, rng, `Raises its ${hi.draws.join(' + ')} as a semi-bluff`, 'raise-semi');
  }
  const stickyP = P._stickyLowSpr !== undefined ? (spr <= 3 ? P._stickyLowSpr : 0.1) : P.sticky;
  if (e >= thr) {
    // bluffy styles turn some of their calls (bluff-catchers, weak draws) into raises: the maniac's "raise any bet"
    if (L.canRaise && !facingAllIn && P.bluff > 0 && !noSetNoBet && !ps.heroChecked) {
      const pB = aggScale(P.bluff * 0.5 * (ps.facingRaise ? 0.2 : 1) * att.bluff);
      if (rng.chance(pB)) return dRaise(view, raiseTo(), P, rng, `Raises ${made.toLowerCase()} as a bluff with some equity (${eqTxt})`, 'raise-bluff', [{ type: 'raise', freq: pB }, { type: 'call', freq: 1 - pB }]);
    }
    return dCall(view, `Calls with ${made.toLowerCase()}: ${eqTxt}, ${priceTxt}`, 'call', [{ type: 'call', freq: 1 }]);
  }
  // the calling station never folds a pair it made with its own cards
  if (P.callRule === 'pairs' && pairPlus) return dCall(view, `Never folds a pair: calls with ${made.toLowerCase()} (${eqTxt}, ${priceTxt})`, 'pair-call');
  if (P.callRule === 'price') {
    if (air && !ps.facingRaise && L.canRaise && P.bluff > 0 && rng.chance(aggScale(P.bluff * 0.2 * att.bluff))) {
      return dRaise(view, raiseTo(), P, rng, `Bluff-raises with ${made.toLowerCase()}`, 'raise-bluff');
    }
    return dFold(view, `Folds ${made.toLowerCase()}: ${eqTxt}, ${priceTxt}${ps.facingRaise ? ' facing a raise' : ''}`, 'fold');
  }
  if (topPairPlus && stickyP > 0 && rng.chance(stickyP)) return dCall(view, `Will not fold ${made.toLowerCase()}`, 'sticky');
  if (si === 3 && (pairPlus || /^Ace high/i.test(hi.name || '') || rankOf(Math.max(...view.hole)) === 12) && P.heroCall > 0 && rng.chance(P.heroCall)) {
    return dCall(view, `Hero-calls with ${made.toLowerCase()} to keep the bettor honest`, 'hero-call');
  }
  if (si === 1 && ps.ip && !ps.facingRaise && !facingAllIn && P.float > 0 && req < 0.4 && rng.chance(P.float)) {
    return dCall(view, `Floats in position with ${made.toLowerCase()}, planning to take it away later`, 'float');
  }
  if (air && !ps.facingRaise && L.canRaise && P.bluff > 0 && rng.chance(aggScale(P.bluff * 0.2 * att.bluff))) {
    return dRaise(view, raiseTo(), P, rng, `Bluff-raises with ${made.toLowerCase()}`, 'raise-bluff');
  }
  return dFold(view, `Folds ${made.toLowerCase()}: ${eqTxt}, ${priceTxt}${ps.facingRaise ? ' facing a raise' : ''}`, 'fold');
}

// =====================================================================================================
// Main entry
// =====================================================================================================

/**
 * Decide an action for `view` with the parameter set P.
 * @returns {{ type: 'fold'|'check'|'call'|'raise'|'allin', amount?: number, reason: string, tag: string,
 *   mix?: Array, thinkMs?: number }} amounts are raise-to totals in chips (legal).
 */
export function decidePolicy(view, P, rng, env = {}) {
  const L = view.legal;
  let d;
  if (view.street === 'preflop') d = preflopDecide(view, P, rng, env, preflopInfo(view));
  else d = postflopDecide(view, P, rng, env);
  d = capRaiseWar(view, finalize(view, d));
  if (P.tells) d.thinkMs = thinkTime(view, P, d);
  void L;
  return d;
}

/** Tags of raises made for value: in a raise war they become all-in instead of a call. */
const WAR_VALUE_TAGS = new Set(['value', 'raise-value', 'xr-value', 'slowplay', '4bet', '5bet', 'jam', 'rejam', 'allin', 'open']);

/**
 * Raise wars end: from the 4th bet/raise of a street on (view.raisesThisStreet >= 4) a raise is either all-in (value
 * tags, or `strong` = true) or turns into a call. Gimmick and parametric bots never min-raise back and forth.
 */
export function capRaiseWar(view, d, strong) {
  if (!d || d.type !== 'raise' || (view.raisesThisStreet || 0) < 4) return d;
  const L = view.legal;
  const what = String(d.reason || '').replace(/: (bets|raises to) .*$/, '');
  if (strong ?? WAR_VALUE_TAGS.has(d.tag)) return { ...d, type: 'allin', amount: L.maxRaiseTo, reason: `${what}: moves all-in (${view.raisesThisStreet} raises already)` };
  return { ...d, type: L.toCall > 0 ? 'call' : 'check', amount: undefined, reason: `${what}: just calls (${view.raisesThisStreet} raises already)` };
}

/** Make sure the decision is legal (amount within bounds, no folding when checking is free). */
export function finalize(view, d) {
  const L = view.legal;
  if (!d) return { type: L.toCall > 0 ? 'fold' : 'check', reason: 'no decision', tag: 'fallback' };
  if (d.type === 'raise' || d.type === 'bet' || d.type === 'allin') {
    if (!L.canRaise) return { ...d, type: L.toCall > 0 ? 'call' : 'check', amount: undefined };
    let to = d.type === 'allin' ? L.maxRaiseTo : Math.round(d.amount);
    if (!Number.isFinite(to)) to = L.minRaiseTo;
    to = clamp(to, L.minRaiseTo, L.maxRaiseTo);
    return { ...d, type: to >= L.maxRaiseTo ? 'allin' : 'raise', amount: to };
  }
  if (d.type === 'call') return L.toCall > 0 ? d : { ...d, type: 'check' };
  if (d.type === 'fold') return L.toCall > 0 ? d : { ...d, type: 'check' };
  return L.toCall > 0 ? { ...d, type: 'fold' } : { ...d, type: 'check' };
}

/** Think time (ms) of a decision that tells nothing: the steady tempo the timing tells are measured against. */
const STEADY_THINK_MS = 1100;

/** Suggested think time (ms) for timing tells: strength-correlated (tells > 0) or reversed (tells < 0). */
function thinkTime(view, P, d) {
  const strong = d.tag === 'value' || d.tag === 'raise-value' || d.tag === 'slowplay' || d.tag === 'xr-value' || d.tag === 'open' || d.tag === '3bet' || d.tag === '4bet';
  const s = strong ? 1 : d.type === 'fold' || d.type === 'check' ? 0 : 0.5;
  return Math.round(clamp(STEADY_THINK_MS * (1 + 0.7 * P.tells * (s - 0.5) * 2), 250, 3000));
}

/**
 * Timing tells at the table: the factor by which a decision's thinkMs stretches (or shortens) the table's normal bot
 * delay, kept within 0.4x - 2.5x so a tell never stalls the game or turns into an instant action. 1 without a tell.
 */
export function tellScale(thinkMs) {
  if (!Number.isFinite(thinkMs) || thinkMs <= 0) return 1;
  return clamp(thinkMs / STEADY_THINK_MS, 0.4, 2.5);
}
