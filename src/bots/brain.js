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
//      grudges, targets, personas ...) and calibration multipliers from src/data/bot-calibration.js.
//   3. `skill` (parametric bots): with that probability the decision is replaced by a sample of the advice.
//   4. `blunder`: with that probability the decision is replaced by a random legal action.
// The advisor is a near-optimal approximation (exact Nash only in heads-up jam-or-fold); if it fails, advisor bots
// fall back to the parametric policy with their catalogue parameters.

import { advise } from '../strategy/advisor.js';
import { RNG } from '../core/rng.js';
import { BOTS, PARAMS, getBot, paramsFor, customParams, PARAM_KEYS, DEFAULTS } from './catalog.js';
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
let NN_TABLE = null;

function nnTable() {
  if (!NN_TABLE) {
    NN_TABLE = [];
    for (const d of BOTS) {
      if (!CALIBRATION || !CALIBRATION[d.id] || d.engine === 'advisor') continue;
      NN_TABLE.push({ id: d.id, P: paramsFor(d) });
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
  for (const row of nnTable()) {
    const d = paramDistance(row.P, P);
    if (d < bestD) {
      bestD = d;
      best = row.id;
    }
  }
  return best ? { ...calibrationOf(best), from: best } : { ...NEUTRAL, from: null };
}

const C_CAP = 0.08; // the largest call-threshold shift a custom bot may borrow
const PLAY_KEYS = PARAMS.filter((p) => p.group === 'Postflop' || p.group === 'Calling').map((p) => p.key);

/**
 * Calibration for parameter sets that are not catalogue bots (custom bots, the mirror): an inverse-distance blend
 * of the knobs of the `k` nearest catalogue bots, so the knobs move smoothly with the sliders instead of jumping
 * when the nearest bot changes. The borrowed call shift is capped at +-0.08. With `neutralPostflop` (a postflop or
 * calling slider was edited, or the mirror copies postflop stats) the postflop knobs are neutral (a = 1, c = 0):
 * those sliders then mean exactly what they say.
 */
export function smoothCalibration(P, { neutralPostflop = false, k = 4 } = {}) {
  const near = nnTable()
    .map((row) => ({ id: row.id, d: paramDistance(row.P, P) }))
    .sort((x, y) => x.d - y.d)
    .slice(0, Math.max(1, k));
  if (!near.length) return { ...NEUTRAL, from: null };
  const acc = { v: 0, p: 0, t: 0, b: 0, a: 0, c: 0 };
  let W = 0;
  for (const n of near) {
    const w = 1 / (n.d + 1e-3);
    const c = calibrationOf(n.id);
    W += w;
    for (const key of ['v', 'p', 't', 'b', 'a']) acc[key] += w * Math.log(Math.max(1e-6, c[key]));
    acc.c += w * c.c;
  }
  const r4 = (x) => Math.round(x * 1e4) / 1e4;
  const out = { from: near[0].id };
  for (const key of ['v', 'p', 't', 'b', 'a']) out[key] = r4(Math.exp(acc[key] / W));
  out.c = r4(Math.max(-C_CAP, Math.min(C_CAP, acc.c / W)));
  if (neutralPostflop) {
    out.a = 1;
    out.c = 0;
  }
  return out;
}

/** True when a postflop or calling slider of `P` differs from the base bot's value. */
function playEdited(P, baseP) {
  return PLAY_KEYS.some((key) => P[key] !== baseP[key]);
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
    const baseP = paramsFor(getBot(def.base));
    cal = paramsHash(P) === paramsHash(baseP) ? calibrationOf(def.base) : smoothCalibration(P, { neutralPostflop: playEdited(P, baseP) });
  }
  else cal = calibrationOf(def.id);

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
