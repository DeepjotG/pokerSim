// Custom bot builder: a modal that edits the shared bot PARAMS (sliders grouped Preflop / Postflop / Calling /
// Sizing / Brain) starting from any catalogue bot, with a live fingerprint estimate and an automatic style label.
// Saved bots live in the store key 'customBots' and are seated as { name, botId: base, bot: { base, params, name } }.
//
// Also exports the pure helpers shared by the lobby and the bot picker (no DOM access at import time, so they run
// in Node tests): estimateFingerprint, styleLabel, nearestBot, effectiveParams, loadCustomBots, saveCustomBots,
// customSeatCfg, botTraits, copyInfo (what a saved copy will really play: the note, the sliders it ignores) and
// autoSkill; and two small widgets used by both (fingerprintEl, pipsEl).

import { BOTS, PARAMS, getBot, customParams, ignoredParams, customCalibration, preflopStats, measuredStats } from './bridge.js';
import { load, save } from './store.js';
import { el, clear } from './dom.js';
import { avatarEl } from './avatar.js';
import { TIER_LABELS, fmtNum } from './format.js';

export const CUSTOM_PREFIX = 'custom:';
const MAX_CUSTOM = 60;
const GROUP_ORDER = ['Preflop', 'Postflop', 'Calling', 'Sizing', 'Brain'];

// ABC defaults, used by the estimator for any parameter the catalogue's PARAMS does not list.
const FALLBACK = {
  vpip: 0.21, pfr: 0.15, limp: 0.05, jam: 0, aggr: 0.75, cbet: 0.55, barrel: 0.25, bluff: 0.06, semiBluff: 0.4,
  donk: 0.05, slowplay: 0.1, checkRaise: 0.05, callMargin: 0.03, sticky: 0.1, drawChase: 0.2, heroCall: 0.05,
  raiseFear: 0.3, overbet: 0.02, blunder: 0, minRaise: 0, tilt: 0, adapt: 0, sizeTell: 0.2, threeBet: 0.04,
  posAware: 0.8,
};

// ------------------------------------------------------------------ params

const numeric = (p) => p && !p.options && Number.isFinite(p.min) && Number.isFinite(p.max) && p.max > p.min;
const editable = (p) => p && typeof p.key === 'string' && (numeric(p) || (Array.isArray(p.options) && p.options.length));

/** PARAMS that the builder can edit (numeric sliders or option lists), in catalogue order. */
export function editableParams() {
  return (Array.isArray(PARAMS) ? PARAMS : []).filter(editable);
}

function optionValue(o) {
  return o && typeof o === 'object' ? o.value : o;
}

function clampParam(p, v) {
  if (p.options) {
    const vals = p.options.map(optionValue);
    return vals.includes(v) ? v : vals.includes(p.default) ? p.default : vals[0];
  }
  let x = Number(v);
  if (!Number.isFinite(x)) x = Number.isFinite(p.default) ? p.default : p.min;
  x = Math.min(p.max, Math.max(p.min, x));
  const step = p.step > 0 ? p.step : 0.01;
  const snapped = p.min + Math.round((x - p.min) / step) * step;
  return Math.min(p.max, Math.max(p.min, +snapped.toFixed(6)));
}

/** All editable params of a catalogue bot: PARAMS defaults overridden by the bot's own params. */
export function effectiveParams(def) {
  const out = {};
  const own = (def && def.params) || {};
  for (const p of editableParams()) out[p.key] = clampParam(p, own[p.key] ?? p.default);
  return out;
}

const pv = (params, key) => {
  const v = params[key];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const p = (Array.isArray(PARAMS) ? PARAMS : []).find((x) => x.key === key);
  if (p && typeof p.default === 'number') return p.default;
  return FALLBACK[key] ?? 0;
};

// ------------------------------------------------------------------ fingerprint estimate

// A custom bot plays its template's play shifted by its sliders (src/bots/brain.js customCalibration), and so does
// the estimate: what the template measured on the 6-max 100bb test table, moved by the difference the sliders make.
// VPIP and PFR: what the bot's preflop rules give on that table with its template's calibration (preflopStats,
// src/bots/preview.js). The VPIP slider is not the VPIP it plays: the hands it does not raise enter only as often as
// Limping and Flat-call opens allow. AF and WTSD: linear models fitted (sign-constrained least squares, a few weights
// pinned so every slider moves the estimate in the intuitive direction) to the target fingerprints of the 32
// parametric bots of the catalogue. It is a rough estimate, not a simulation.
const AF_MODEL = {
  b: -0.569, aggr: 0.756, bluff: 0.371, semiBluff: 0.419, cbet: 0.201, barrel: 0.249, callLoose: -1.0, sticky: -0.3,
  drawChase: -0.016, heroCall: -0.105, pfrShare: 0.725, slowplay: -0.085, overbetXR: 0.318,
};
const WTSD_MODEL = {
  b: 32.49, callLoose: 25, callTight: -25, sticky: 10, drawChase: 6, heroCall: 10, raiseFear: -8.63, vpip: 0.59,
  jam: 23.02, aggr: -0.07, bluff: -2.22,
};
const RANDOM_BOT = { vpip: 67, pfr: 37, af: 2.5, wtsd: 36 }; // what the 'blunder' dial blends toward
// The sliders the preflop rules read (src/bots/preview.js).
const PREFLOP_KEYS = ['vpip', 'pfr', 'posAware', 'limp', 'iso', 'trap', 'threeBet', 'flat', 'polar', 'defend', 'sizeSens', 'raiseFear', 'noise'];

/**
 * The slider-driven share of a custom bot's play, before its template's anchor, Skill and Blunders:
 * { vpip, pfr, af, wtsd } (percent / ratio).
 */
function slidersEstimate(params, base) {
  const v = (k) => pv(params, k);
  const P = Object.fromEntries(PREFLOP_KEYS.map((k) => [k, v(k)]));
  P.handRank = params.handRank;
  P.vpip = Math.min(0.99, Math.max(0, P.vpip));
  P.pfr = Math.min(P.vpip, Math.max(0, P.pfr));
  const { vpip, pfr } = preflopStats(P, customCalibration(base));
  const vpip0 = P.vpip;
  const callLoose = Math.max(0, -v('callMargin'));
  const callTight = Math.max(0, v('callMargin'));
  const logAf =
    AF_MODEL.b +
    AF_MODEL.aggr * v('aggr') +
    AF_MODEL.bluff * v('bluff') +
    AF_MODEL.semiBluff * v('semiBluff') +
    AF_MODEL.cbet * v('cbet') +
    AF_MODEL.barrel * v('barrel') +
    AF_MODEL.callLoose * callLoose +
    AF_MODEL.sticky * v('sticky') +
    AF_MODEL.drawChase * v('drawChase') +
    AF_MODEL.heroCall * v('heroCall') +
    AF_MODEL.pfrShare * (pfr / Math.max(vpip, 1)) + // the share of its hands it raises, as it plays them
    AF_MODEL.slowplay * v('slowplay') +
    AF_MODEL.overbetXR * (v('overbet') + v('checkRaise') + v('donk'));
  const wtsd0 =
    WTSD_MODEL.b +
    WTSD_MODEL.callLoose * callLoose +
    WTSD_MODEL.callTight * callTight +
    WTSD_MODEL.sticky * v('sticky') +
    WTSD_MODEL.drawChase * v('drawChase') +
    WTSD_MODEL.heroCall * v('heroCall') +
    WTSD_MODEL.raiseFear * v('raiseFear') +
    WTSD_MODEL.vpip * vpip0 +
    WTSD_MODEL.jam * v('jam') +
    WTSD_MODEL.aggr * v('aggr') +
    WTSD_MODEL.bluff * v('bluff');
  return { vpip, pfr, af: Math.exp(logAf), wtsd: wtsd0 };
}

const NO_ANCHOR = Object.freeze({ vpip: 0, pfr: 0, af: 1, wtsd: 0 });
const ANCHORS = new Map();

/**
 * What a template measures beyond the estimate of its own sliders: its special logic (set mining, a calling rule, a
 * short buy-in ...) and what the linear models miss. Its copies keep that difference (points; a ratio for AF), so an
 * untouched copy previews what its template measured on the test table (its calibration run, else the middle of its
 * catalogue fingerprint) and the sliders move the estimate from there. None for templates the sliders do not drive
 * (Skill, mostly Blunders): estimateFingerprint blends those in.
 */
function templateAnchor(base) {
  if (ANCHORS.has(base.id)) return ANCHORS.get(base.id);
  const a = { ...NO_ANCHOR };
  const tpl = effectiveParams(base);
  const keep = 1 - Math.min(1, Math.max(0, pv(tpl, 'blunder')));
  if (keep > 0.5 && !(pv(tpl, 'skill') > 0)) {
    const f = base.fingerprint || {};
    const m = measuredStats(base.id) || { vpip: mid(f.vpip), pfr: mid(f.pfr), af: mid(f.af), wtsd: mid(f.wtsd) };
    const own = slidersEstimate(tpl, base);
    // measured = (sliders + anchor) x (1 - blunder) + random x blunder
    const raw = (k) => (Number.isFinite(m[k]) ? (m[k] - RANDOM_BOT[k] * (1 - keep)) / keep : null);
    for (const k of ['vpip', 'pfr', 'wtsd']) if (raw(k) !== null) a[k] = raw(k) - own[k];
    if (raw('af') > 0) a.af = raw('af') / own.af;
  }
  ANCHORS.set(base.id, a);
  return a;
}

/**
 * Estimated fingerprint of a custom bot: { vpip, pfr, af, wtsd } (percent / ratio) plus ranges
 * { vpip: [lo, hi], ... } that carry the estimator's typical error. `params` are the slider values it plays with,
 * `base` the catalogue bot it is a copy of (default ABC): the same sliders play differently on different templates.
 */
export function estimateFingerprint(params = {}, base = null) {
  const v = (k) => pv(params, k);
  const tpl = base || getBot('abc') || BOTS[0];
  const own = slidersEstimate(params, tpl);
  const a = tpl ? templateAnchor(tpl) : NO_ANCHOR;
  const b = Math.min(1, Math.max(0, v('blunder')));
  // Skill replaces that share of the decisions with the near-optimal mix: blend toward Solver-lite's measured stats
  const g = solverStats();
  const sk = g ? Math.min(1, Math.max(0, v('skill'))) : 0;
  const mix = (x, r, solver) => (x * (1 - sk) + (solver ?? x) * sk) * (1 - b) + r * b;
  const clampPct = (x) => Math.min(100, Math.max(0, x));
  const vpip = clampPct(mix(clampPct(own.vpip + a.vpip), RANDOM_BOT.vpip, g && g.vpip));
  const pfr = Math.min(vpip, clampPct(mix(clampPct(own.pfr + a.pfr), RANDOM_BOT.pfr, g && g.pfr)));
  const af = mix(Math.min(12, Math.max(0.05, own.af * a.af)), RANDOM_BOT.af, g && g.af);
  const wtsd = Math.min(95, Math.max(8, mix(own.wtsd + a.wtsd, RANDOM_BOT.wtsd, g && g.wtsd)));
  return {
    vpip,
    pfr,
    af,
    wtsd,
    ranges: {
      vpip: [clampPct(vpip - 3), clampPct(vpip + 3)],
      pfr: [clampPct(pfr - 3), clampPct(pfr + 3)],
      af: [af * 0.8, af * 1.25],
      wtsd: [clampPct(wtsd - 5), clampPct(wtsd + 5)],
    },
  };
}

const mid = (r) => (Array.isArray(r) && r.length === 2 && Number.isFinite(r[0]) && Number.isFinite(r[1]) ? (r[0] + r[1]) / 2 : null);

/** Mid-points of Solver-lite's catalogue fingerprint (what the Skill dial blends toward), or null. */
function solverStats() {
  const d = getBot('gto');
  const fp = d && d.fingerprint;
  if (!fp) return null;
  const out = { vpip: mid(fp.vpip), pfr: mid(fp.pfr), af: mid(fp.af), wtsd: mid(fp.wtsd) };
  return Object.values(out).every((x) => x !== null) ? out : null;
}

/**
 * The values a custom bot will really play with (see customParams): on a near-optimal template, Skill 100% with an
 * edited play slider counts as Skill 0%.
 */
export function playedParams(baseDef, values) {
  const eff = customParams(baseDef, values);
  return 'skill' in eff && eff.skill !== values.skill ? { ...values, skill: eff.skill } : { ...values };
}

/** True when a play slider of a copy of `def` differs from the template (customParams then drops Skill 100% to 0%). */
function shapedCopy(def, values) {
  const t = effectiveParams(def).skill;
  return playedParams(def, { ...values, skill: t }).skill !== t;
}

/**
 * Skill of a copy of a near-optimal template while the user has not set it (`auto`): 0% as soon as a play slider
 * differs from the template (the factory would count 100% as 0% anyway), the template's value again once none does.
 * Returns { skill, auto } (auto: Skill is still the automatic value); other templates keep their Skill.
 */
export function autoSkill(def, values, auto) {
  if (!def || def.engine !== 'advisor' || !('skill' in values)) return { skill: values.skill, auto: false };
  const t = effectiveParams(def).skill;
  const shaped = shapedCopy(def, values);
  if (shaped && (auto || values.skill === t)) return { skill: 0, auto: true };
  if (!shaped && auto) return { skill: t, auto: false };
  return { skill: values.skill, auto };
}

const paramLabel = (key) => {
  const p = editableParams().find((x) => x.key === key);
  return (p && p.label) || key;
};
const listText = (xs, and = 'and') => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} ${and} ${xs[xs.length - 1]}`);

/**
 * What a saved copy of `def` with these slider values will really do, by the bot factory's own rules (customParams,
 * ignoredParams): { played, ignored, own, note }.
 *   played   the values it plays with: Skill as the factory counts it, every ignored slider at the template's value
 *   ignored  { key: 'own' | 'skill' }: sliders that change nothing, because the template's own logic never reads them
 *            ('own') or because at Skill 100% the coach's mix makes the decisions ('skill')
 *   own      it ignores every style slider (the gimmicks, the Shapeshifter): show its own stats, not an estimate
 *   note     what to tell the user about it ('' = nothing special)
 */
export function copyInfo(def, values) {
  const tpl = effectiveParams(def);
  const played = playedParams(def, values);
  const ignored = def ? ignoredParams(def, values) : {};
  for (const k of Object.keys(ignored)) if (k in tpl) played[k] = tpl[k];
  const style = editableParams().filter((p) => p.group !== 'Brain');
  const own = !!def && style.length > 0 && style.every((p) => ignored[p.key] === 'own');
  return { played, ignored, own, note: def ? copyNote(def, values, tpl, played, ignored, own) : '' };
}

function copyNote(def, values, tpl, played, ignored, own) {
  const name = def.name;
  // the user's own changes that will not play
  const wasted = Object.keys(ignored).filter((k) => k in values && values[k] !== tpl[k]);
  const atSkill = wasted.length && wasted.every((k) => ignored[k] === 'skill') ? ' at Skill 100%' : '';
  const noEffect = wasted.length ? ` ${wasted.length > 1 ? `Your changes to ${listText(wasted.map(paramLabel))} have` : `Your change to ${paramLabel(wasted[0])} has`} no effect${atSkill}.` : '';
  if (own) {
    const keeps = editableParams().filter((p) => ignored[p.key] !== 'own');
    if (!keeps.length) return `${name} plays by its own fixed rule: no slider changes it.`;
    return `${name} plays by its own logic: only ${listText(keeps.map((p) => p.label))} change it.${noEffect}`;
  }
  if (def.engine === 'advisor') {
    if (played.skill >= 1) return `${name} plays from the coach's near-optimal strategy, not from these sliders. Moving a play slider turns it into a slider-driven bot (Skill drops to 0%).${noEffect}`;
    if (values.skill >= 1) return `Skill 100% would ignore your sliders, so it counts as 0%. Set Skill to 95% or less to blend ${name}'s play back in.`;
    if (played.skill <= 0) return `Skill 0%: your sliders play every decision. Raise Skill to blend ${name}'s play back in.`;
    return `Skill ${Math.round(played.skill * 100)}%: that share of its decisions still plays like ${name} (with its special logic); your sliders play the rest.`;
  }
  if (played.skill >= 1) return `Skill 100%: it plays like Solver-lite${def.engine !== 'policy' ? ' outside its own special logic' : ''}, so the sliders marked “no effect” change nothing.`;
  const parts = [];
  const skips = Object.keys(ignored).filter((k) => ignored[k] === 'own');
  if (skips.length) parts.push(`${name}'s own rules never use ${listText(skips.map(paramLabel), 'or')}.`);
  if (def.engine && def.engine !== 'policy') parts.push(`${name} has its own special logic; the sliders tune only the parts it shares with the standard bot brain.`);
  return parts.join(' ');
}

/**
 * Stats of a template that ignores every style slider (copyInfo own): its own catalogue fingerprint, blended by
 * Skill and Blunders the way estimateFingerprint blends them (of the two, only the Shapeshifter reads them). Same
 * shape as estimateFingerprint's result; a stat the catalogue leaves open is null.
 */
export function ownFingerprint(def, played) {
  const f = (def && def.fingerprint) || {};
  const g = solverStats();
  const sk = g ? Math.min(1, Math.max(0, pv(played, 'skill'))) : 0;
  const b = Math.min(1, Math.max(0, pv(played, 'blunder')));
  const mix = (x, k) => (x * (1 - sk) + ((g && g[k]) ?? x) * sk) * (1 - b) + RANDOM_BOT[k] * b;
  const out = { ranges: {} };
  for (const k of ['vpip', 'pfr', 'af', 'wtsd']) {
    const r = Array.isArray(f[k]) && f[k].length === 2 && f[k].every(Number.isFinite) ? [mix(f[k][0], k), mix(f[k][1], k)] : null;
    out.ranges[k] = r;
    out[k] = r ? (r[0] + r[1]) / 2 : null;
  }
  return out;
}

/** Plain-language style of a fingerprint (+ notable habits from the params): { label, tags: [...] }. */
export function styleLabel(fp, params = null) {
  const vpip = fp.vpip ?? 0;
  const pfr = fp.pfr ?? 0;
  const af = fp.af ?? 0;
  const wtsd = fp.wtsd ?? 30;
  const ratio = vpip > 0 ? pfr / vpip : 0;
  let label;
  if (vpip >= 50 && af >= 3.5) label = 'Maniac';
  else if (vpip >= 55 && af < 1.6) label = 'Whale';
  else if (vpip >= 40 && af < 1.2 && wtsd >= 45) label = 'Calling station';
  else if (vpip >= 28) label = af >= 2.5 || ratio >= 0.7 ? 'Loose-aggressive (LAG)' : af < 1.6 ? 'Loose-passive (fish)' : 'Loose and sticky';
  else if (vpip < 13) label = af >= 1.4 ? 'Rock / nit' : 'Weak-tight rock';
  else if (vpip < 20) label = af >= 2 ? 'Tight-aggressive nit-reg' : af < 1.5 ? 'Weak-tight' : 'Tight';
  else label = af >= 2.3 && ratio >= 0.6 ? 'Tight-aggressive (TAG)' : af < 1.5 ? 'Passive regular' : 'ABC regular';
  const tags = [];
  if (wtsd >= 42) tags.push('calls down a lot');
  else if (wtsd <= 24) tags.push('gives up easily');
  if (params) {
    const v = (k) => pv(params, k);
    if (v('blunder') >= 0.15) tags.push('random blunders');
    if (v('bluff') >= 0.3) tags.push('bluffs a lot');
    else if (v('bluff') <= 0.01 && v('semiBluff') <= 0.15) tags.push('never bluffs');
    if (v('limp') >= 0.5) tags.push('limps a lot');
    if (v('minRaise') >= 0.5) tags.push('min-raises');
    if (v('jam') >= 0.5) tags.push('shoves a lot');
    if (v('threeBet') >= 0.12) tags.push('3-bets light');
    if (v('heroCall') >= 0.5) tags.push('hero-calls rivers');
    if (v('slowplay') >= 0.5) tags.push('slow-plays monsters');
    if (v('overbet') >= 0.4) tags.push('overbets');
    if (v('sizeTell') >= 0.6) tags.push('bet size tells');
    else if (v('sizeTell') <= -0.6) tags.push('reverse size tells');
    if (v('tilt') >= 0.4) tags.push('tilts');
    if (v('adapt') >= 0.4) tags.push('adapts to you');
    if (v('posAware') <= 0.2) tags.push('ignores position');
  }
  return { label, tags: tags.slice(0, 4) };
}

/** Catalogue bot whose target fingerprint is closest to `fp` (or null). */
export function nearestBot(fp, bots = BOTS) {
  let best = null;
  let bestD = Infinity;
  for (const b of bots || []) {
    const f = b && b.fingerprint;
    const v = f && mid(f.vpip);
    const p = f && mid(f.pfr);
    if (v == null || p == null) continue;
    let d = ((fp.vpip - v) / 8) ** 2 + ((fp.pfr - p) / 6) ** 2;
    const a = mid(f.af);
    if (a != null && a > 0 && fp.af > 0) d += (Math.log(fp.af / a) / 0.35) ** 2;
    const w = mid(f.wtsd);
    if (w != null) d += ((fp.wtsd - w) / 7) ** 2;
    if (d < bestD) {
      bestD = d;
      best = b;
    }
  }
  return best;
}

/** Loose / tight / passive / aggressive traits of a catalogue bot, from its target fingerprint (for filters). */
export function botTraits(bot) {
  const f = (bot && bot.fingerprint) || {};
  const v = mid(f.vpip);
  const p = mid(f.pfr);
  const a = mid(f.af);
  const ratio = v ? (p ?? 0) / v : null;
  const loose = v != null && v >= 28;
  const tight = v != null && v <= 24 && v > 0;
  let aggressive = false;
  let passive = false;
  if (a != null) {
    aggressive = a >= 2.5;
    passive = a < 1.6;
  } else if (ratio != null && v > 0) {
    aggressive = ratio >= 0.75;
    passive = ratio < 0.3;
  }
  return { loose, tight, passive, aggressive };
}

// ------------------------------------------------------------------ saved custom bots

// Saved-bot format. Format 1 snapped Overbets to a 0.05 step: the 2% default of most templates showed as 0% and still
// played 2% (a value within half a step of the template's is not an edit), so every untouched copy was saved with 0%.
// Format 2 has a 0.01 step, where 0% switches overbets off. A format-1 bot keeps playing what it played: a value
// within half an old step of the template's reads as the template's.
const FORMAT = 2;
const FORMAT1_STEPS = { overbet: 0.05 };

function upgradeBot(c) {
  const tpl = effectiveParams(getBot(c.base));
  for (const [k, step] of Object.entries(FORMAT1_STEPS)) {
    const v = c.params[k];
    if (typeof v === 'number' && typeof tpl[k] === 'number' && Math.abs(v - tpl[k]) < step / 2 + 1e-9) c.params[k] = tpl[k];
  }
  return c;
}

function cleanBot(b) {
  if (!b || typeof b !== 'object' || typeof b.id !== 'string' || !b.id) return null;
  const name = String(b.name || '').trim().slice(0, 24) || 'My bot';
  const base = typeof b.base === 'string' && getBot(b.base) ? b.base : getBot('abc') ? 'abc' : BOTS[0] ? BOTS[0].id : 'abc';
  const params = {};
  if (b.params && typeof b.params === 'object') {
    for (const [k, v] of Object.entries(b.params)) if (typeof v === 'number' ? Number.isFinite(v) : typeof v === 'string') params[k] = v;
  }
  return { id: b.id.slice(0, 40), name, base, params, created: Number(b.created) || 0, updated: Number(b.updated) || 0, v: FORMAT };
}

// The list of this visit while it could not be saved (storage full or blocked). Without it, every reader of the
// saved list (the lobby when it opens again, Quick play, Rematch) would bring back the older stored copy, or nothing,
// and drop what the player built, changed or deleted since.
let unsaved = null;

/** The player's custom bots: the saved list (validated), or this visit's list while it could not be saved. */
export function loadCustomBots() {
  if (unsaved) return unsaved.map((b) => ({ ...b, params: { ...b.params } }));
  const raw = load('customBots', []);
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const b of raw) {
    const c = cleanBot(b);
    if (c && !seen.has(c.id)) {
      seen.add(c.id);
      out.push(Number(b.v) >= FORMAT ? c : upgradeBot(c));
    }
  }
  return out.slice(0, MAX_CUSTOM);
}

/** Save the list. Returns false when it could not be saved: it then stays the list for this visit (loadCustomBots). */
export function saveCustomBots(list) {
  const clean = (list || []).map(cleanBot).filter(Boolean).slice(0, MAX_CUSTOM);
  const ok = save('customBots', clean);
  unsaved = ok ? null : clean;
  return ok;
}

/** Session seat config for a saved custom bot. */
export function customSeatCfg(cb, name = cb.name) {
  return { name, botId: cb.base, bot: { base: cb.base, params: { ...cb.params }, name: cb.name } };
}

/**
 * The biggest differences between a custom bot and its template, e.g. ['Hands played (VPIP) 22% → 12%'], leaving out
 * the keys of `skip` (sliders that change nothing, copyInfo).
 */
export function paramChanges(cb, max = 3, skip = null) {
  const tpl = effectiveParams(getBot(cb.base));
  const out = [];
  for (const p of editableParams()) {
    if (!(p.key in (cb.params || {})) || (skip && skip[p.key])) continue;
    const a = tpl[p.key];
    const b = clampParam(p, cb.params[p.key]);
    if (a === b) continue;
    const size = p.options ? 0.5 : Math.abs(b - a) / (p.max - p.min);
    out.push({ size, text: `${p.label || p.key} ${fmtParam(p, a)} → ${fmtParam(p, b)}` });
  }
  return out
    .sort((x, y) => y.size - x.size)
    .slice(0, max)
    .map((x) => x.text);
}

/**
 * Style label and stats of a custom bot as it will play (copyInfo `info`): an estimate from its sliders, or the
 * template's own stats when it ignores every style slider.
 */
function copyStyle(def, info) {
  if (!info.own) {
    const fp = estimateFingerprint(info.played, def); // anchored on what the template measured
    return { fp, style: styleLabel(fp, info.played) };
  }
  const fp = ownFingerprint(def, info.played);
  const tags = styleLabel({ vpip: fp.vpip ?? 0, pfr: fp.pfr ?? 0, af: fp.af ?? 0, wtsd: fp.wtsd ?? 30 }, { blunder: info.played.blunder }).tags;
  return { fp, style: { label: def.style || def.name, tags } };
}

/** Pseudo catalogue entry for a custom bot (for cards, avatars and the preview). */
export function customDef(cb) {
  const base = getBot(cb.base);
  const values = { ...effectiveParams(base), ...cb.params };
  const info = copyInfo(base, values);
  const { fp, style } = copyStyle(base, info);
  const baseName = base ? base.name : cb.base;
  const changes = paramChanges(cb, 3, info.ignored);
  // changed sliders that will not play (the template ignores them, or Skill 100% does)
  const unused = paramChanges(cb, 99).length - paramChanges(cb, 99, info.ignored).length;
  const r = (x) => Math.round(x);
  const span = (rg, f) => (rg ? [f(rg[0]), f(rg[1])] : null);
  return {
    id: CUSTOM_PREFIX + cb.id,
    customId: cb.id,
    custom: true,
    name: cb.name,
    short: cb.name,
    tier: 'custom',
    difficulty: base ? base.difficulty : null,
    style: style.label,
    summary: `${style.tags.length ? `${style.tags[0][0].toUpperCase()}${style.tags.slice(0, 3).join(', ').slice(1)}. ` : ''}${
      changes.length ? `Changed from ${baseName}: ${changes.join('; ')}.` : unused ? `Plays like ${baseName}.` : `Same settings as ${baseName}.`
    }${unused ? ` ${unused > 1 ? `${unused} changed sliders have` : 'A changed slider has'} no effect.` : ''}`,
    howToBeat: '',
    base: cb.base,
    baseName,
    fingerprint: {
      vpip: span(fp.ranges.vpip, r),
      pfr: span(fp.ranges.pfr, r),
      af: span(fp.ranges.af, (x) => +x.toFixed(1)),
      wtsd: span(fp.ranges.wtsd, r),
    },
    estimated: !info.own,
  };
}

// ------------------------------------------------------------------ shared widgets

/** Difficulty pips ●●●○○ with an accessible label. */
export function pipsEl(d, { cls = '' } = {}) {
  const n = Number.isFinite(d) ? Math.max(0, Math.min(5, Math.round(d))) : null;
  const wrap = el(`span.bp-pips${cls ? '.' + cls : ''}`, { role: 'img', 'aria-label': n == null ? 'Difficulty unknown' : `Difficulty ${n} of 5`, title: n == null ? 'Difficulty unknown' : `Difficulty ${n} of 5` });
  for (let i = 1; i <= 5; i++) wrap.append(el(`i${n != null && i <= n ? '.on' : ''}`, { 'aria-hidden': 'true' }));
  return wrap;
}

const FP_ROWS = [
  { key: 'vpip', label: 'VPIP', max: 100, unit: '%', what: 'hands played' },
  { key: 'pfr', label: 'PFR', max: 100, unit: '%', what: 'preflop raises' },
  { key: 'af', label: 'AF', max: 8, unit: '', what: 'aggression factor (bets and raises per call)' },
  { key: 'wtsd', label: 'WTSD', max: 100, unit: '%', what: 'went to showdown' },
];

function fmtRange(r, row) {
  const d = row.key === 'af' ? 1 : 0;
  const a = fmtNum(r[0], d);
  const b = fmtNum(r[1], d);
  return `${a === b ? a : `${a}–${b}`}${row.unit}`;
}

/**
 * Target fingerprint as four range bars (VPIP / PFR / AF / WTSD). fp = { vpip:[lo,hi]|null, ... };
 * opts.point = { vpip, pfr, af, wtsd } draws a marker at the point estimate (builder).
 */
export function fingerprintEl(fp, { point = null, label = 'Target stats' } = {}) {
  const dl = el('dl.bp-fp', { 'aria-label': label });
  for (const row of FP_ROWS) {
    const r = fp && Array.isArray(fp[row.key]) && fp[row.key].every(Number.isFinite) ? fp[row.key] : null;
    const bar = el('span.bp-fp-bar', { 'aria-hidden': 'true' });
    if (r) {
      const lo = Math.max(0, Math.min(1, r[0] / row.max));
      const hi = Math.max(0, Math.min(1, r[1] / row.max));
      bar.append(el('span.bp-fp-range', { style: { left: `${lo * 100}%`, width: `${Math.max(0.03, hi - lo) * 100}%` } }));
      const pt = point && Number.isFinite(point[row.key]) ? Math.max(0, Math.min(1, point[row.key] / row.max)) : null;
      if (pt != null) bar.append(el('span.bp-fp-point', { style: { left: `${pt * 100}%` } }));
    } else bar.classList.add('is-empty');
    const text = r ? (point && Number.isFinite(point[row.key]) ? `≈${fmtNum(point[row.key], row.key === 'af' ? 1 : 0)}${row.unit}` : fmtRange(r, row)) : 'n/a';
    dl.append(
      el('div.bp-fp-row', { title: `${row.label}: ${row.what}${r ? ` — ${fmtRange(r, row)}` : ' — not applicable'}` }, el('dt', {}, row.label), el('dd', {}, bar, el('span.bp-fp-val', {}, text))),
    );
  }
  return dl;
}

/** Generated avatar for a catalogue or custom bot. */
export function botAvatar(def, { size = 44, hidden = false } = {}) {
  if (!def) return avatarEl({ name: '?', hidden: true, size });
  return avatarEl({ name: def.short || def.name, key: def.custom ? def.id : def.id, tier: def.tier, hidden, size });
}

export function tierLabel(tier) {
  return tier === 'custom' ? 'Custom' : TIER_LABELS[tier] || 'Bot';
}

// ------------------------------------------------------------------ builder modal

function fmtParam(p, v) {
  if (p.options) {
    const o = p.options.find((x) => optionValue(x) === v);
    return o && typeof o === 'object' ? o.label || String(o.value) : String(v);
  }
  const step = p.step > 0 ? p.step : 0.01;
  const decimals = Math.min(3, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)));
  if (p.min >= 0 && p.max <= 1 && step < 1) return `${fmtNum(v * 100, decimals > 2 ? 1 : 0)}%`;
  if (p.min < 0) {
    const s = fmtNum(Math.abs(v), Math.max(2, decimals));
    return v > 0 ? `+${s}` : v < 0 ? `−${s}` : s;
  }
  return fmtNum(v, decimals);
}

let uid = 0;

function focusables(root) {
  return [...root.querySelectorAll('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea, summary, [href], [tabindex]:not([tabindex="-1"])')].filter(
    (n) => n.offsetParent !== null || n === document.activeElement,
  );
}

// Modal layers (the picker drawer, the builder dialog): one document-level key handler serves the topmost layer, so
// Esc and the Tab trap keep working even when focus was lost (e.g. the focused button was re-rendered away).
const layers = [];

function onLayerKey(e) {
  const top = layers[layers.length - 1];
  if (!top || (e.key !== 'Escape' && e.key !== 'Tab')) return;
  const t = e.target;
  if (e.key === 'Escape') {
    // a search box with text clears itself first
    if (t && t.matches && t.matches('input[type="search"]') && t.value) return;
    e.stopPropagation();
    e.preventDefault();
    top.onEscape();
    return;
  }
  const list = focusables(top.box);
  if (!list.length) return;
  const first = list[0];
  const last = list[list.length - 1];
  if (!top.box.contains(document.activeElement)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  } else if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

/** Make `box` the topmost modal layer: Esc calls onEscape, Tab stays inside. Returns the function that removes it. */
export function pushLayer(box, onEscape) {
  const layer = { box, onEscape };
  layers.push(layer);
  if (layers.length === 1) document.addEventListener('keydown', onLayerKey, true);
  return () => {
    const i = layers.indexOf(layer);
    if (i >= 0) layers.splice(i, 1);
    if (!layers.length) document.removeEventListener('keydown', onLayerKey, true);
  };
}

/**
 * Open the builder.
 * opts = { host (element to mount into), template (catalogue bot id to start from), editing (saved custom bot to edit),
 *          seatLabel (string: shows 'Save & seat it'), onSave(customBot, { assign }), onClose() }
 * Returns { close() }.
 */
export function openBotBuilder({ host, template = null, editing = null, seatLabel = null, onSave = () => {}, onClose = () => {} } = {}) {
  const n = ++uid;
  const opener = document.activeElement;
  const fallbackId = getBot('abc') ? 'abc' : BOTS[0] ? BOTS[0].id : null;
  let base = editing ? editing.base : template && getBot(template) ? template : fallbackId;
  const baseDef = () => getBot(base);
  const params = editableParams(); // before `values`: pickParams reads it (editing a saved bot)
  let values = editing ? { ...effectiveParams(getBot(editing.base)), ...pickParams(editing.params) } : effectiveParams(baseDef());
  let name = editing ? editing.name : baseDef() ? `${(baseDef().short || baseDef().name).slice(0, 14)} copy` : 'My bot';
  let dirty = false;
  // Skill of a near-optimal template follows its play sliders until the user sets it (autoSkill); a saved 0% next to
  // an edited play slider is what that rule sets, so it keeps following
  let skillAuto = !!editing && values.skill === 0 && autoSkill(baseDef(), values, true).auto;
  const followSkill = () => {
    const r = autoSkill(baseDef(), values, skillAuto);
    values.skill = r.skill;
    skillAuto = r.auto;
  };

  function pickParams(src) {
    const out = {};
    for (const p of params) if (src && p.key in src) out[p.key] = clampParam(p, src[p.key]);
    return out;
  }

  // ---- header + identity
  const title = el(`h2.bb-title#bb-title-${n}`, {}, editing ? `Edit “${editing.name}”` : 'Create a bot');
  const closeBtn = el('button.bb-icon-btn', { type: 'button', 'aria-label': 'Close the bot builder', title: 'Close (Esc)' }, closeIcon());
  const nameInput = el(`input.bb-input#bb-name-${n}`, { type: 'text', maxlength: '20', autocomplete: 'off', spellcheck: 'false', value: name, 'aria-describedby': `bb-name-err-${n}` });
  const nameErr = el(`p.bb-error#bb-name-err-${n}`, { 'aria-live': 'polite' });
  const tplSelect = el(`select.bb-select#bb-tpl-${n}`, {});
  const tiers = [];
  for (const b of BOTS) if (!tiers.includes(b.tier)) tiers.push(b.tier);
  for (const t of tiers) {
    const og = el('optgroup', { label: tierLabel(t) });
    for (const b of BOTS.filter((x) => x.tier === t)) og.append(el('option', { value: b.id }, b.name));
    tplSelect.append(og);
  }
  tplSelect.value = base || '';
  const tplNote = el('p.bb-note');
  const identity = el(
    'div.bb-identity',
    {},
    el('div.bb-field', {}, el('label.bb-label', { for: `bb-name-${n}` }, 'Name'), nameInput, nameErr),
    el('div.bb-field', {}, el('label.bb-label', { for: `bb-tpl-${n}` }, 'Start from'), tplSelect),
  );

  // ---- sliders, grouped
  const groups = [];
  for (const p of params) {
    const g = p.group || 'Other';
    if (!groups.includes(g)) groups.push(g);
  }
  groups.sort((a, b) => (GROUP_ORDER.indexOf(a) + 1 || 99) - (GROUP_ORDER.indexOf(b) + 1 || 99));
  const rows = new Map(); // key -> { input, out, row, p }
  const groupEls = new Map();
  const sliderBox = el('div.bb-groups');
  groups.forEach((g, gi) => {
    const list = params.filter((p) => (p.group || 'Other') === g);
    const badge = el('span.bb-changed-count');
    const det = el('details.bb-group', { open: gi === 0 }, el('summary.bb-group-head', {}, el('span.bb-group-name', {}, g), el('span.bb-group-n', {}, `${list.length}`), badge));
    const body = el('div.bb-group-body');
    for (const p of list) {
      const id = `bb-p-${n}-${p.key}`;
      let input;
      if (p.options) {
        input = el(`select.bb-select#${id}`, {}, p.options.map((o) => el('option', { value: String(optionValue(o)) }, typeof o === 'object' ? o.label || String(o.value) : String(o))));
      } else {
        input = el(`input.bb-range#${id}`, { type: 'range', min: String(p.min), max: String(p.max), step: String(p.step > 0 ? p.step : 0.01) });
      }
      const out = el('output.bb-val', { for: id });
      const reset = el('button.bb-reset', { type: 'button', title: 'Back to the template value', 'aria-label': `Reset ${p.label} to the template value` }, '↺');
      // shown when this slider changes nothing on this template (copyInfo)
      const hint = el(`p.bb-unused#${id}-unused`, { hidden: true });
      const row = el(
        `div.bb-row${p.options ? '.is-option' : ''}`,
        { 'data-key': p.key },
        el('div.bb-row-head', {}, el('label.bb-row-label', { for: id }, p.label || p.key), reset, out),
        input,
        hint,
        p.help ? el('p.bb-help', {}, p.help) : null,
      );
      const onInput = () => {
        const raw = p.options ? input.value : Number(input.value);
        const opt = p.options ? p.options.map(optionValue).find((x) => String(x) === raw) : raw;
        values[p.key] = clampParam(p, opt);
        // PFR can never exceed VPIP
        if (p.key === 'vpip' && 'pfr' in values && values.pfr > values.vpip) values.pfr = values.vpip;
        if (p.key === 'pfr' && 'vpip' in values && values.pfr > values.vpip) values.pfr = values.vpip;
        // a near-optimal template: moving a play slider drops Skill from 100% to 0% so the sliders take effect, and
        // putting the last one back restores it, until the user sets Skill
        if (p.key === 'skill') skillAuto = false;
        else followSkill();
        dirty = true;
        sync();
      };
      input.addEventListener('input', onInput);
      input.addEventListener('change', onInput);
      reset.addEventListener('click', () => {
        const t = effectiveParams(baseDef());
        values[p.key] = t[p.key];
        if (p.key === 'skill') skillAuto = false;
        else followSkill();
        sync();
        // a switched-off slider cannot take the focus (and its reset button is hidden now): back to its group
        (input.disabled ? det.querySelector('summary') : input).focus();
      });
      rows.set(p.key, { input, out, row, p, reset, hint });
      body.append(row);
    }
    det.append(body);
    groupEls.set(g, { det, badge, keys: list.map((p) => p.key) });
    sliderBox.append(det);
  });
  if (!params.length) sliderBox.append(el('p.bb-empty', {}, 'This catalogue has no adjustable parameters.'));

  // ---- prediction panel
  const predStyle = el('p.bb-style');
  const predTags = el('div.bb-tags');
  const predFp = el('div.bb-fp');
  const predNear = el('p.bb-near');
  const predFine = el('p.bb-fine');
  const pred = el(
    'section.bb-pred',
    { 'aria-label': 'Predicted style', 'aria-live': 'polite' },
    el('h3.bb-pred-h', {}, 'Predicted style'),
    predStyle,
    predTags,
    predFp,
    predNear,
    predFine,
  );

  // ---- footer
  const randomBtn = el('button.bb-btn.bb-btn-ghost', { type: 'button' }, 'Randomize');
  const resetAll = el('button.bb-btn.bb-btn-ghost', { type: 'button' }, 'Reset to template');
  const cancelBtn = el('button.bb-btn', { type: 'button' }, 'Cancel');
  const saveBtn = el('button.bb-btn.bb-btn-primary', { type: 'button', 'data-action': 'save' }, editing ? 'Save changes' : 'Save bot');
  const seatBtn = seatLabel ? el('button.bb-btn.bb-btn-primary', { type: 'button', 'data-action': 'save-seat' }, `Save & use for ${seatLabel}`) : null;
  const foot = el('footer.bb-foot', {}, el('div.bb-foot-left', {}, randomBtn, resetAll), el('div.bb-foot-right', {}, cancelBtn, saveBtn, seatBtn));

  const dialog = el(
    'div.bb-dialog',
    { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': `bb-title-${n}` },
    el('header.bb-head', {}, title, closeBtn),
    el('div.bb-body', {}, el('div.bb-main', {}, identity, tplNote, sliderBox), el('aside.bb-side', {}, pred)),
    foot,
  );
  const backdrop = el('div.bb-backdrop', {}, dialog);

  function sync() {
    const tpl = effectiveParams(baseDef());
    const def = baseDef();
    const info = copyInfo(def, values);
    for (const [key, r] of rows) {
      const v = values[key];
      if (r.p.options) r.input.value = String(v);
      else if (Number(r.input.value) !== v) r.input.value = String(v);
      r.out.textContent = fmtParam(r.p, v);
      const changed = v !== tpl[key];
      r.row.classList.toggle('is-changed', changed);
      r.reset.hidden = !changed;
      if (!r.p.options) {
        const frac = (v - r.p.min) / (r.p.max - r.p.min);
        r.input.style.setProperty('--fill', `${Math.round(frac * 1000) / 10}%`);
        r.input.setAttribute('aria-valuetext', fmtParam(r.p, v));
      }
      // a slider the template never reads is switched off; one that Skill 100% overrides stays movable
      const why = info.ignored[key];
      r.row.classList.toggle('is-unused', !!why);
      r.input.disabled = why === 'own';
      r.hint.hidden = !why;
      r.hint.textContent = why === 'own' ? `Not used by ${def.name}` : why ? 'No effect at Skill 100%' : '';
      if (why) r.input.setAttribute('aria-describedby', r.hint.id);
      else r.input.removeAttribute('aria-describedby');
    }
    for (const g of groupEls.values()) {
      const c = g.keys.filter((k) => values[k] !== tpl[k]).length;
      g.badge.textContent = c ? `${c} changed` : '';
    }
    // the note, the preview and the saved bot's card all describe what the bot factory will play (copyInfo)
    tplNote.textContent = info.note;
    tplNote.hidden = !tplNote.textContent;
    const { fp, style: st } = copyStyle(def, info);
    predStyle.textContent = st.label;
    clear(predTags).append(...st.tags.map((t) => el('span.bb-tag', {}, t)));
    clear(predFp).append(info.own ? fingerprintEl(fp.ranges, { label: `${def.name}: target stats` }) : fingerprintEl(fp.ranges, { point: fp, label: 'Estimated stats' }));
    predFine.textContent = info.own
      ? `${def.name}’s own target stats: it ignores the style sliders.`
      : 'Rough estimate for a 6-max table with 100 bb stacks, from the template and the sliders — not a simulation.';
    const near = info.own ? def : nearestBot(fp);
    clear(predNear);
    if (near) predNear.append(el('span.bb-near-l', {}, 'Closest catalogue bot'), el('span.bb-near-b', {}, botAvatar(near, { size: 24 }), el('span', {}, near.name)));
  }

  function setTemplate(id) {
    base = id;
    values = effectiveParams(baseDef());
    skillAuto = false;
    if (!dirtyName) {
      const d = baseDef();
      name = d ? `${(d.short || d.name).slice(0, 14)} copy` : name;
      nameInput.value = name;
    }
    sync();
  }
  let dirtyName = !!editing;
  nameInput.addEventListener('input', () => {
    dirtyName = true;
    nameErr.textContent = '';
    nameInput.removeAttribute('aria-invalid');
  });
  tplSelect.addEventListener('change', () => setTemplate(tplSelect.value));
  resetAll.addEventListener('click', () => {
    values = effectiveParams(baseDef());
    skillAuto = false;
    sync();
  });
  randomBtn.addEventListener('click', () => {
    // sliders the template never reads stay at its values
    const unused = ignoredParams(baseDef());
    const tpl = effectiveParams(baseDef());
    for (const p of params) {
      if (unused[p.key] === 'own') values[p.key] = tpl[p.key];
      else if (p.options) values[p.key] = optionValue(p.options[Math.floor(Math.random() * p.options.length)]);
      else values[p.key] = clampParam(p, p.min + Math.random() * (p.max - p.min));
    }
    // keep the result playable: no more than a little blundering, PFR <= VPIP
    if ('blunder' in values && unused.blunder !== 'own') values.blunder = clampParam(rows.get('blunder').p, Math.random() * 0.2);
    if ('vpip' in values && 'pfr' in values && values.pfr > values.vpip) values.pfr = values.vpip;
    skillAuto = false;
    dirty = true;
    sync();
  });

  function doSave(assign) {
    const nm = nameInput.value.trim();
    if (!nm) {
      nameErr.textContent = 'Give your bot a name.';
      nameInput.setAttribute('aria-invalid', 'true');
      nameInput.focus();
      return;
    }
    const now = Date.now();
    const bot = {
      id: editing ? editing.id : `b${now.toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`,
      name: nm.slice(0, 20),
      base,
      params: { ...values },
      created: editing ? editing.created || now : now,
      updated: now,
    };
    close(true);
    try {
      onSave(bot, { assign });
    } catch (err) {
      console.error('[botbuilder] onSave failed:', err);
    }
  }
  saveBtn.addEventListener('click', () => doSave(false));
  if (seatBtn) seatBtn.addEventListener('click', () => doSave(true));
  cancelBtn.addEventListener('click', () => close());
  closeBtn.addEventListener('click', () => close());
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close();
  });
  const popLayer = pushLayer(dialog, () => close());

  let closed = false;
  function close(saved = false) {
    if (closed) return;
    closed = true;
    popLayer();
    backdrop.remove();
    try {
      onClose({ saved, dirty });
    } catch (err) {
      console.error('[botbuilder] onClose failed:', err);
    }
    if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus();
  }

  sync();
  host.append(backdrop);
  nameInput.focus();
  nameInput.select();
  return { close: () => close(), el: dialog };
}

export function closeIcon() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '20');
  svg.setAttribute('height', '20');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M6 6l12 12M18 6L6 18');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('fill', 'none');
  svg.append(path);
  return svg;
}
