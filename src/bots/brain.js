// Bot brains: turns a seat configuration into a playing bot for src/game/session.js (its botFactory).
//
//   createBot(seatCfg, { rng, seat, session, table }) -> bot
//     seatCfg  { name, botId }                       a catalogue bot (src/bots/catalog.js), or
//              { name, botId?, bot: { base, params, name, avatar? } }   a custom bot built in the UI on top of `base`
//     rng      the bot's own seeded RNG (session.js derives one per seat). The bot keeps THIS object as bot.rng so
//              the session can rewind it on undo; it is the only randomness the bot ever uses.
//     session / table  the session's read-only PUBLIC facade (mode, tracker, hero, stacks(), payouts(), ...).
//   bot = { def, rng, seat, decide(view, ctx), observe(publicRecord, table), state, saveState(), loadState(obj) }
//     decide   -> { type: 'fold'|'check'|'call'|'raise'|'allin', amount? (raise-to total, chips), reason, tag, mix? ,
//                  thinkMs? }. Never throws: any internal error degrades to check/fold.
//     observe  learns from a finished hand's PUBLIC record (only showdown hole cards are visible).
//     state    plain data for the UI (mood, tilt level, reads, persona under `reveal` ...); {} for simple bots.
//     saveState/loadState  plain JSON memory, so a take-back restores everything the bot learned (null = stateless).
//
// HOW A DECISION IS MADE
//   1. special-module overrides (gimmicks, jam-or-fold at short stacks, desperate shoves) - src/bots/special.js
//   2. engine 'advisor' (gto, nash, shark, adaptive, leak trainers): sample the near-optimal advice of
//      src/strategy/advisor.js with the bot's RNG, after the module's filter (leaks, counter-strategies);
//      otherwise the parametric policy (src/bots/policy.js) with parameters adjusted by the modules (tilt, moods,
//      grudges, targets, personas ...) and calibration multipliers from src/data/bot-calibration.js. A custom bot
//      plays with the multipliers of its template (customCalibration): its sliders shift the template's play.
//   3. `skill` (parametric bots): with that probability the decision is replaced by a sample of the advice.
//   4. `blunder`: with that probability the decision is replaced by a random legal action.
// The advisor is a near-optimal approximation (exact Nash only in heads-up jam-or-fold); if it fails, advisor bots
// fall back to the parametric policy with their catalogue parameters.

import { advise } from '../strategy/advisor.js';
import { RNG } from '../core/rng.js';
import { BOTS, getBot, paramsFor, customParams, PARAM_KEYS, DEFAULTS } from './catalog.js';
import { decidePolicy, finalize } from './policy.js';
import { SPECIALS, TRAITS, STATEFUL, randomAction, sampleAdvice } from './special.js';
import { CALIBRATION } from '../data/bot-calibration.js';

const NEUTRAL = Object.freeze({ v: 1, p: 1, t: 1, b: 1, a: 1, c: 0 });

/** Stable hash of a parameter set (detects catalogue edits made after the last calibration run). */
export function paramsHash(P) {
  const keys = Object.keys(P).filter((k) => k[0] !== '_').sort();
  let s = '';
  for (const k of keys) s += `${k}=${typeof P[k] === 'number' ? Math.round(P[k] * 1e6) / 1e6 : P[k]};`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Calibration knobs { v, p, t, b, a, c } of a catalogue bot (neutral when it has none). */
export function calibrationOf(id) {
  const c = CALIBRATION && CALIBRATION[id];
  return c ? { v: c.v ?? 1, p: c.p ?? 1, t: c.t ?? 1, b: c.b ?? 1, a: c.a ?? 1, c: c.c ?? 0 } : { ...NEUTRAL };
}

// Keys that shape the preflop widths and the postflop aggression / calling the calibration corrects.
const NN_KEYS = { vpip: 6, pfr: 6, posAware: 1, limp: 1.5, flat: 1, defend: 1, threeBet: 3, foldTo3Bet: 1, iso: 0.5, aggr: 1, bluff: 1.5, cbet: 1, callMargin: 2, sticky: 1, raiseFear: 1 };
const KNOB_KEYS = ['v', 'p', 't', 'b', 'a'];
let NN_TABLE = null;

/**
 * The calibrated rule-based bots, one row { id, P, cal } per distinct parameter set: bots that share their parameters
 * and knobs (tilter and grudge copy the TAG, moody and the mirror copy ABC) count once, or a blend would weigh them
 * three times.
 */
export function calibratedSets() {
  if (!NN_TABLE) {
    NN_TABLE = [];
    const seen = new Set();
    const fitted = BOTS.filter((d) => CALIBRATION && CALIBRATION[d.id] && d.engine !== 'advisor');
    // the bot that was fitted comes before the bots that copy its knobs, so the row carries its id
    for (const d of [...fitted.filter((x) => !CALIBRATION[x.id].copyOf), ...fitted.filter((x) => CALIBRATION[x.id].copyOf)]) {
      const P = paramsFor(d);
      const cal = calibrationOf(d.id);
      const same = [P.handRank, ...Object.keys(NN_KEYS).map((k) => P[k]), ...KNOB_KEYS.map((k) => cal[k]), cal.c].join('|');
      if (seen.has(same)) continue;
      seen.add(same);
      NN_TABLE.push({ id: d.id, P, cal });
    }
  }
  return NN_TABLE;
}

/** Weighted squared distance between two parameter sets on the keys that drive the measured stats. */
function paramDistance(A, B) {
  let d = A.handRank === B.handRank ? 0 : 0.05;
  for (const [k, w] of Object.entries(NN_KEYS)) {
    const a = Number(A[k]);
    const b = Number(B[k]);
    if (Number.isFinite(a) && Number.isFinite(b)) d += w * (a - b) * (a - b);
  }
  return d;
}

/** The knobs of the catalogue bot with the nearest parameters (kept for tools; bots use smoothCalibration). */
export function nearestCalibration(P) {
  let best = null;
  let bestD = Infinity;
  for (const row of calibratedSets()) {
    const d = paramDistance(row.P, P);
    if (d < bestD) {
      bestD = d;
      best = row.id;
    }
  }
  return best ? { ...calibrationOf(best), from: best } : { ...NEUTRAL, from: null };
}

const C_CAP = 0.08; // the largest call-threshold shift a parameter set may borrow from other bots
const KERNEL_WIDTH = 0.1; // squared parameter distance at which a bot's weight has dropped to a quarter

/**
 * Calibration for parameter sets that have no fitted knobs of their own (what the mirror copies, the parametric
 * stand-in of a near-optimal bot): a blend of the knobs of ALL calibrated bots, weighted by a smooth kernel of the
 * parameter distance d, 1 / (d + 0.1)^2. Every bot takes part (no cut at the k nearest, where a bot entering or
 * leaving the cut made the knobs jump), so the knobs move smoothly with the parameters. The borrowed call shift is
 * capped at +-0.08. With `neutralPostflop` (the mirror copies postflop stats) the postflop knobs are neutral
 * (a = 1, c = 0): its postflop parameters then mean exactly what they say.
 */
export function smoothCalibration(P, { neutralPostflop = false } = {}) {
  const rows = calibratedSets();
  if (!rows.length) return { ...NEUTRAL, from: null };
  const acc = { v: 0, p: 0, t: 0, b: 0, a: 0, c: 0 };
  let W = 0;
  let from = null;
  let fromD = Infinity;
  for (const row of rows) {
    const d = paramDistance(row.P, P);
    const w = 1 / ((d + KERNEL_WIDTH) * (d + KERNEL_WIDTH));
    W += w;
    for (const key of KNOB_KEYS) acc[key] += w * Math.log(Math.max(1e-6, row.cal[key]));
    acc.c += w * row.cal.c;
    if (d < fromD) {
      fromD = d;
      from = row.id;
    }
  }
  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  const out = { from };
  for (const key of KNOB_KEYS) out[key] = r4(Math.exp(acc[key] / W));
  out.c = r4(Math.max(-C_CAP, Math.min(C_CAP, acc.c / W)));
  if (neutralPostflop) {
    out.a = 1;
    out.c = 0;
  }
  return out;
}

/**
 * A width knob as the template really plays it. Widths stop at 1 (every hand), so the part of a knob beyond
 * 1 / slider does nothing in the template (whale, donk bettor) and would only keep the copy's slider dead until it
 * had dropped below 1 / knob. Rounded up, so the template's own width still reaches 1.
 */
function playedKnob(knob, slider) {
  return slider > 0 && knob * slider > 1 ? Math.ceil(1e4 / slider) / 1e4 : knob;
}

/**
 * Calibration of an edited custom bot: the knobs its template plays with, whatever the sliders say. The knobs are
 * what makes the template play its label (the fish folds as often as it does because of its call shift), so a copy
 * keeps all six and every slider shifts its play from there: one step is a small step, a slider that changes no
 * decision changes nothing, and a higher Call margin can only raise the calling threshold. Knobs borrowed from the
 * bots with the nearest parameters did none of that: play jumped at the first edit, a width could shrink while its
 * slider rose, and a bot's knobs are hardly better guessed from its neighbours than from the average of all bots.
 * A near-optimal template plays the advisor's mix, not the policy: its slider-driven copy borrows knobs, once, at
 * the template's own parameters.
 */
export function customCalibration(base) {
  const P = paramsFor(base);
  const cal = base && base.engine === 'advisor' ? smoothCalibration(P) : { ...calibrationOf(base && base.id), from: base ? base.id : null };
  return { ...cal, v: playedKnob(cal.v, P.vpip), p: playedKnob(cal.p, Math.min(P.pfr, P.vpip)) };
}

/** Resolve the bot definition for a seat (catalogue bot or custom bot). */
export function resolveDef(seatCfg = {}) {
  const custom = seatCfg.bot && typeof seatCfg.bot === 'object' ? seatCfg.bot : null;
  if (!custom) return getBot(seatCfg.botId) || getBot('abc');
  const base = getBot(custom.base) || getBot(seatCfg.botId) || getBot('abc');
  const params = {};
  for (const [k, v] of Object.entries(custom.params || {})) if (PARAM_KEYS.includes(k)) params[k] = v;
  const merged = customParams(base, params);
  const basis = paramsFor(base);
  const changed = PARAM_KEYS.some((k) => k in merged && merged[k] !== basis[k]);
  const name = String(custom.name || seatCfg.name || `${base.name} (custom)`);
  return {
    ...base,
    id: 'custom',
    base: base.id,
    custom: true,
    name,
    short: name.slice(0, 10),
    avatar: custom.avatar || base.avatar,
    params: merged,
    // a near-optimal base keeps its engine only while its sliders are untouched; edited, it becomes a parametric
    // bot whose `skill` slider sets how often it still follows the advice (customParams: 0 once a play slider
    // moved). That share keeps the base's special logic (its leak, exploit mode or learning).
    engine: base.engine === 'advisor' && changed ? 'policy' : base.engine,
    special: base.special,
    advisorBase: base.engine === 'advisor',
    summary: `Custom bot based on ${base.name}.`,
  };
}

/**
 * Create a bot for a seat. Works as session.js's botFactory.
 * @param {object} seatCfg { name, botId, bot? }
 * @param {{ rng?: RNG, seat?: number, session?: object, table?: object }} opts
 */
export function createBot(seatCfg = {}, { rng = null, seat = -1, session = null, table = null } = {}) {
  const def = resolveDef(seatCfg);
  const P = paramsFor(def);
  const mods = [];
  if (def.special && SPECIALS[def.special]) mods.push({ name: def.special, m: SPECIALS[def.special] });
  if (P.tilt > 0 && def.special !== 'tilt') mods.push({ name: 'tilt', m: TRAITS.tilt });
  if (P.adapt > 0 && def.engine !== 'advisor' && def.special !== 'adaptive') mods.push({ name: 'adapt', m: TRAITS.adapt });
  let cal;
  if (def.custom) {
    // an untouched copy is its template; an edited copy keeps the template's knobs and lets the sliders do the rest
    const base = getBot(def.base);
    cal = paramsHash(P) === paramsHash(paramsFor(base)) ? calibrationOf(def.base) : customCalibration(base);
  } else cal = calibrationOf(def.id);

  const bot = {
    def,
    rng: rng || new RNG(0x5eed + Math.max(0, seat)),
    seat,
    table: table || session || null,
    P,
    cal,
    mods,
    mem: { hands: 0, net: 0, sp: {} },
    cache: {},
  };
  for (const { name, m } of mods) if (m.init) bot.mem.sp[name] = m.init(bot);
  const stateful = mods.some(({ name }) => STATEFUL.has(name));

  /** Parametric-policy decision with the modules' parameter changes. */
  function policyDecision(view, ctx) {
    let Q = P;
    for (const { m } of mods) if (m.params) Q = m.params(Q, view, bot, ctx) || Q;
    const c = Q._calId ? calibrationOf(Q._calId) : Q._calGeneric ? smoothCalibration(Q, { neutralPostflop: true }) : bot.cal;
    return decidePolicy(view, Q, bot.rng, { ctx, cache: bot.cache, cal: c });
  }

  /** A sample of the near-optimal advice (after the modules' filters), or null if the advisor is unavailable. */
  function advisorDecision(view, ctx, { useMods = true } = {}) {
    const opts = { tracker: ctx.tracker, rng: bot.rng, mode: 'balanced', detail: 'fast', history: ctx.history, level: ctx.level, seat: view.seat };
    if (useMods) for (const { m } of mods) if (m.advisorOpts) Object.assign(opts, m.advisorOpts(view, bot, ctx) || {});
    const mode = ctx.mode || (bot.table && bot.table.mode);
    if (mode === 'tournament' && bot.table && typeof bot.table.payouts === 'function') opts.icm = { payouts: bot.table.payouts() };
    let advice = advise(view, opts);
    if (!advice || !Array.isArray(advice.actions) || !advice.actions.length) return null;
    if (useMods) for (const { m } of mods) if (m.filter) advice = m.filter(advice, view, bot, ctx) || advice;
    return sampleAdvice(advice, view, bot.rng);
  }

  function decideInner(view, ctx) {
    const env = { ctx, cache: bot.cache, cal: bot.cal };
    for (const { m } of mods) {
      if (!m.decide) continue;
      const d = m.decide(view, bot, ctx, env);
      if (d) return d;
    }
    let d = null;
    if (def.engine === 'advisor') {
      try {
        d = advisorDecision(view, ctx);
      } catch (err) {
        d = null;
        bot.lastError = `advisor: ${err && err.message}`;
      }
      if (d && !d.reason) d.reason = 'Near-optimal mix';
    }
    if (!d) d = policyDecision(view, ctx);
    if (def.engine !== 'advisor' && P.skill > 0 && bot.rng.chance(P.skill)) {
      try {
        // an edited near-optimal template keeps its special logic (leak, exploit mode, learning) in this share
        const a = advisorDecision(view, ctx, { useMods: !!def.advisorBase });
        if (a) d = { ...a, reason: `Plays it like Solver-lite: ${a.reason}`, tag: 'skill' };
      } catch (err) {
        bot.lastError = `advisor: ${err && err.message}`;
      }
    }
    if (P.blunder > 0 && bot.rng.chance(P.blunder)) d = { ...randomAction(view, bot.rng), reason: 'Blunders: a random action', tag: 'blunder' };
    return d;
  }

  const api = {
    def,
    rng: bot.rng,
    seat,
    /** Decide an action for `view` (session.botContext(seat) as ctx). */
    decide(view, ctx = {}) {
      try {
        return finalize(view, decideInner(view, ctx || {}));
      } catch (err) {
        bot.lastError = String(err && err.message);
        const L = view && view.legal;
        return { type: L && L.toCall > 0 ? 'fold' : 'check', reason: 'Fallback: something went wrong, so it plays safe', tag: 'fallback' };
      }
    },
    /** Learn from a finished hand (public record: hole cards only for showdowns). */
    observe(rec, tbl) {
      if (!rec || seat < 0) return;
      if (tbl && !bot.table) bot.table = tbl;
      try {
        bot.mem.hands++;
        bot.mem.net += (rec.result && rec.result.net && rec.result.net[seat]) || 0;
        for (const { m } of mods) if (m.observe) m.observe(rec, bot, tbl || bot.table);
      } catch (err) {
        bot.lastError = String(err && err.message);
      }
    },
    /** Plain-data state for the UI (empty for simple bots). */
    get state() {
      const out = {};
      for (const { m } of mods) {
        if (!m.state) continue;
        try {
          Object.assign(out, m.state(bot));
        } catch {
          /* UI state is best-effort */
        }
      }
      return out;
    },
    /** Everything the bot learned, as plain JSON (null for stateless bots). */
    saveState() {
      return stateful || mods.some(({ m }) => m.observe) ? JSON.parse(JSON.stringify(bot.mem)) : null;
    },
    /** Drop per-hand caches (opponent ranges): Session.restore calls it, so a taken-back line leaves no trace (RULES-4). */
    clearCache() {
      bot.cache = {};
    },
    loadState(obj) {
      if (!obj || typeof obj !== 'object') return;
      bot.mem = JSON.parse(JSON.stringify(obj));
      if (!bot.mem.sp) bot.mem.sp = {};
      for (const { name, m } of mods) if (m.init && !bot.mem.sp[name]) bot.mem.sp[name] = m.init(bot);
    },
    /** Parameters in use (catalogue + custom overrides), for the UI and tests. */
    get params() {
      return { ...P };
    },
    /** Calibration multipliers in use. */
    get calibration() {
      return { ...cal };
    },
    /** Internal handle for tests (memory, modules). Not part of the session contract. */
    _internal: bot,
  };
  return api;
}

export { DEFAULTS };
