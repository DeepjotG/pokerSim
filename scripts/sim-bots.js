// Bot-vs-bot simulator and fingerprint harness.
//
//   node scripts/sim-bots.js [hands=2000] [botId,botId,...|all|stt:<botId>] [seed]
//     node scripts/sim-bots.js 3000 tag,station,maniac,nit,lag,fish     one table, every seat's HUD stats + win rate
//     node scripts/sim-bots.js 2000 all                                 every catalogue bot, 3 at a time vs a fixed field
//     node scripts/sim-bots.js 4000 stt:fish                            the bot's fingerprint on the standard test table
//     node scripts/sim-bots.js 5000 vs:gto:station,fish,maniac          one bot's win rate against each opponent type:
//                                                                       heads-up, and 6-max against five of them
//
// Win rates printed here are the only win-rate checks of the project (opt-in; never unit tests). Every win rate comes
// with its 95% interval (1.96 standard errors of the per-hand result).
//
// STANDARD TEST TABLE (STT), used by scripts/calibrate-bots.js and tests/bots.test.js:
//   6-max cash, blinds 1/2, 100bb stacks restored every hand (resetStacks), the bot in seat 0 and a MIXED field of
//   five catalogue bots with frozen knobs, STT_FIELD = ABC, ABC, TAG, fish, nit (three solid regulars, one
//   loose-passive recreational player and one rock). Why this field: against five ABC bots the measured bot faces
//   so many bets that every AF comes out low; with a calling station in the field nearly every pot is checked or
//   called down and AF and WTSD cannot both reach HUD-like values. This field gives HUD-like AF / WTSD pairs (TAG
//   about 3.3 / 29%). A bot whose fingerprint names depthBB plays that stack instead (e.g. the 40bb short-stacker,
//   10bb Nash).
//   Stats use the session Tracker's definitions (walks count as hands) plus a few extras measured from the bot's own
//   decisions: limpShare (open-limps / (open-limps + open-raises)), allInRaiseShare (all-in preflop raises / all
//   preflop raises), minRaiseShare (minimum-size raises / raises when a bigger raise was possible), meanBetPot (mean
//   postflop bet as % of the pot), sizeStrengthCorr (Pearson correlation of postflop bet size with hand-strength
//   tier), rfiUtgBtnRatio (raise-first-in % under the gun / on the button).
//   Every stat also gets an uncertainty (`ci`, `n`): the Wilson 95% interval for proportions, mean +- 1.96 SE for
//   meanBetPot, a Fisher-z interval for sizeStrengthCorr, the Wilson bounds' ratio for rfiUtgBtnRatio, and for AF
//   (a ratio of per-hand counts) AF +- one hand-level standard error (the linearised, bootstrap-equivalent SE of a
//   ratio estimator). checkFingerprint applies the pass rule: the interval must intersect the
//   catalogue range (so AF must lie inside its range widened by one SE).

import { pathToFileURL } from 'node:url';
import { Session } from '../src/game/session.js';
import { createBot } from '../src/bots/brain.js';
import { BOTS, getBot } from '../src/bots/catalog.js';
import { classifyHand, tierRank } from '../src/strategy/handinfo.js';
import { RNG } from '../src/core/rng.js';
import { wilsonInterval } from '../src/core/stats.js';

/** Pearson correlation of two equal-length arrays (NaN when undefined). */
function pearson(xs, ys) {
  const n = xs.length;
  if (n < 3) return NaN;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
}

/** The STT opponents in seats 1-5. */
export const STT_FIELD = Object.freeze(['abc', 'abc', 'tag', 'fish', 'nit']);

/**
 * Frozen calibration knobs of the STT field. The field is a fixed benchmark: re-running the calibration (which may
 * move the catalogue bots' own knobs) never moves the table every fingerprint is measured against, and there is no
 * circular dependency between the field and the bots being fitted.
 */
export const STT_FIELD_CAL = Object.freeze({
  abc: { v: 1.1287, p: 1.8623, t: 1, b: 1, a: 1.0735, c: 0.0507 },
  fish: { v: 1.4983, p: 1.4062, t: 1, b: 1, a: 1.2273, c: 0.2772 },
  nit: { v: 1.25, p: 1.3489, t: 1, b: 1, a: 1.2719, c: 0 },
  tag: { v: 1.1248, p: 1.6006, t: 1.2296, b: 0.342, a: 1.238, c: 0.0935 },
});

/**
 * Play `hands` hands on the standard test table and return the bot's fingerprint.
 * @param {string|object} bot  catalogue id, or a seat config { name, botId, bot? } (custom bots)
 * @param {object} [o]
 * @param {number} [o.hands=3000] [o.seed=1] [o.players=6] [o.stackBB=100]
 * @param {number} [o.botStackBB]     the bot's own stack (default: fingerprint.depthBB or stackBB)
 * @param {string|string[]} [o.field=STT_FIELD]  opponents (one id for every seat, or one per seat)
 * @param {object} [o.cal]            calibration override { v, p, a, c } for the bot in seat 0
 * @param {boolean} [o.heroSeat]      seat 1 is marked human and driven by its bot (for hero-targeting bots)
 * @param {boolean} [o.freeze]        reset the bot's memory after every hand (default: fingerprint.baseline)
 * @param {object|null} [o.fieldCal]  knobs of the field bots by id (default STT_FIELD_CAL; null = their own calibration)
 * @returns {object} stats (percentages 0-100 except af / ratios) + { hands, ms, msPerDecision, p95 }
 */
export function runSTT(bot, o = {}) {
  const hands = o.hands ?? 3000;
  const players = o.players ?? 6;
  const seatCfg = typeof bot === 'string' ? { name: bot, botId: bot } : bot;
  const def = getBot(seatCfg.botId || (seatCfg.bot && seatCfg.bot.base)) || getBot('abc');
  const stackBB = o.stackBB ?? 100;
  const botStackBB = o.botStackBB ?? (def.fingerprint && def.fingerprint.depthBB) ?? stackBB;
  const field = Array.isArray(o.field) ? o.field : o.field ? new Array(players - 1).fill(o.field) : STT_FIELD;
  const seats = [{ ...seatCfg, stack: botStackBB * 2 }];
  for (let i = 1; i < players; i++) seats.push({ name: `${field[(i - 1) % field.length]}#${i}`, botId: field[(i - 1) % field.length], stack: stackBB * 2, human: !!(o.heroSeat && i === 1) });
  const log = { times: [], raises: 0, allInRaises: 0, minChoices: 0, minRaises: 0, bets: [], sizes: [], tiers: [], rfiOpp: {}, rfi: {} };
  let bot0 = null;
  const fieldCal = o.fieldCal === undefined ? STT_FIELD_CAL : o.fieldCal;
  const factory = (cfg, ctx) => {
    const b = createBot(cfg, ctx);
    if (ctx.seat === 0) {
      bot0 = b;
      if (o.cal) b._internal.cal = { ...o.cal };
    } else if (fieldCal && fieldCal[cfg.botId] && !cfg.human) b._internal.cal = { ...fieldCal[cfg.botId] };
    return b;
  };
  const s = new Session({ mode: 'cash', seats, smallBlind: 1, bigBlind: 2, startingStack: stackBB * 2, seed: o.seed ?? 1, resetStacks: true }, { botFactory: factory });
  // dynamic bots whose catalogue fingerprint is their baseline (calm tilter, neutral moody, no grudge, mirror before
  // it copies anyone) are measured with their memory reset after every hand (o.freeze overrides)
  const freeze = o.freeze ?? !!(def.fingerprint && def.fingerprint.baseline);
  const frozen = freeze && bot0 ? bot0.saveState() : null;
  const heroBot = o.heroSeat ? createBot({ name: 'hero', botId: o.heroBot || field[0] }, { rng: new RNG(((o.seed ?? 1) * 7 + 13) >>> 0), seat: 1, session: s.publicView, table: s.publicView }) : null;
  // per-hand postflop (bets + raises, calls) of the bot, for the hand-level standard error of AF
  const tp = s.tracker.players[0];
  const afHands = [];
  let prevAggr = 0;
  let prevCalls = 0;
  const t0 = performance.now();
  for (let h = 0; h < hands; h++) {
    if (h > 0 && (tp.aggr !== prevAggr || tp.calls !== prevCalls)) {
      afHands.push([tp.aggr - prevAggr, tp.calls - prevCalls]);
      prevAggr = tp.aggr;
      prevCalls = tp.calls;
    }
    if (frozen) bot0.loadState(frozen);
    s.startHand();
    while (!s.isHandOver()) {
      if (s.isHumanTurn()) {
        const v = s.game.viewFor(1);
        const d = heroBot.decide(v, s.botContext(1));
        const L = v.legal;
        const a = d.type === 'raise' || d.type === 'allin' ? (L.canRaise ? { type: 'raise', amount: Math.max(L.minRaiseTo, Math.min(L.maxRaiseTo, d.amount)) } : { type: L.toCall > 0 ? 'call' : 'check' }) : d.type === 'call' && L.toCall === 0 ? { type: 'check' } : d.type === 'fold' && L.toCall === 0 ? { type: 'check' } : { type: d.type };
        s.humanAct(a);
        continue;
      }
      const seat = s.toAct;
      if (seat !== 0) {
        s.botAct();
        continue;
      }
      const v = s.game.viewFor(0);
      // min(wall clock, process CPU time): the CPU time leaves out the wait for a core on a busy machine
      const ta = performance.now();
      const ca = process.cpuUsage();
      const rec = s.botAct();
      const cpu = process.cpuUsage(ca);
      log.times.push(Math.min(performance.now() - ta, (cpu.user + cpu.system) / 1000));
      const ev = rec.event;
      if (!ev) continue;
      if (v.street === 'preflop') {
        const unopened = !(v.events || []).some((e) => e.type === 'action' && e.street === 'preflop' && (e.action === 'raise' || e.action === 'call'));
        if (unopened && v.position !== 'BB') {
          log.rfiOpp[v.position] = (log.rfiOpp[v.position] || 0) + 1;
          if (ev.action === 'raise') log.rfi[v.position] = (log.rfi[v.position] || 0) + 1;
        }
      }
      if (ev.action === 'raise' || ev.action === 'bet') {
        if (v.street === 'preflop') {
          log.raises++;
          if (ev.allIn) log.allInRaises++;
        }
        if (v.legal.maxRaiseTo > v.legal.minRaiseTo) {
          log.minChoices++;
          if (ev.to === v.legal.minRaiseTo) log.minRaises++;
        }
        if (v.street !== 'preflop' && ev.action === 'bet' && ev.potBefore > 0) {
          const frac = ev.amount / ev.potBefore;
          log.bets.push(frac);
          if (!ev.allIn) {
            log.sizes.push(frac);
            log.tiers.push(tierRank(classifyHand(v.hole, v.board).tier));
          }
        }
      }
    }
  }
  const ms = performance.now() - t0;
  if (tp.aggr !== prevAggr || tp.calls !== prevCalls) afHands.push([tp.aggr - prevAggr, tp.calls - prevCalls]);
  const t = s.tracker.tendencies(0);
  const p = (x) => (Number.isFinite(x.p) ? x.p * 100 : NaN);
  const times = log.times.slice().sort((a, b) => a - b);
  const rr = (pos) => (log.rfiOpp[pos] ? log.rfi[pos] / log.rfiOpp[pos] || 0 : NaN);
  const out = {
    id: def.id,
    hands,
    vpip: p(t.vpip),
    pfr: p(t.pfr),
    af: t.af,
    wtsd: p(t.wtsd),
    threeBet: p(t.threeBet),
    foldTo3Bet: p(t.foldTo3Bet),
    cbet: p(t.cbet),
    foldToCbet: p(t.foldToCbet),
    checkRaise: p(t.checkRaise),
    donk: p(t.donk),
    ftb: p(t.ftb),
    rfi: p(t.rfi),
    limp: p(t.limp),
    steal: p(t.steal),
    foldToSteal: p(t.foldToSteal),
    limpShare: t.limp.k + t.rfi.k ? (100 * t.limp.k) / (t.limp.k + t.rfi.k) : NaN,
    allInRaiseShare: log.raises ? (100 * log.allInRaises) / log.raises : NaN,
    minRaiseShare: log.minChoices ? (100 * log.minRaises) / log.minChoices : NaN,
    meanBetPot: log.bets.length ? (100 * log.bets.reduce((a, b) => a + b, 0)) / log.bets.length : NaN,
    sizeStrengthCorr: pearson(log.sizes, log.tiers),
    rfiUtgBtnRatio: rr('UTG') / rr('BTN'),
    rfiByPos: Object.fromEntries(Object.keys(log.rfiOpp).map((k) => [k, Math.round(1000 * rr(k)) / 10])),
    bb100: s.tracker.winrate(0).bb100,
    afSE: ratioSE(afHands),
    ms,
    msPerDecision: times.length ? times.reduce((a, b) => a + b, 0) / times.length : 0,
    p95: times.length ? times[Math.floor(0.95 * (times.length - 1))] : 0,
    decisions: times.length,
    state: bot0 ? bot0.state : null,
  };
  // sample sizes and 95% intervals (AF: +- 1 SE, the pass rule)
  const PROPS = ['vpip', 'pfr', 'wtsd', 'threeBet', 'foldTo3Bet', 'cbet', 'foldToCbet', 'checkRaise', 'donk', 'ftb', 'rfi', 'limp', 'steal', 'foldToSteal'];
  out.n = {};
  out.ci = {};
  for (const k of PROPS) {
    out.n[k] = t[k].n;
    out.ci[k] = wilsonPct(t[k].k, t[k].n);
  }
  const extras = { limpShare: [t.limp.k, t.limp.k + t.rfi.k], allInRaiseShare: [log.allInRaises, log.raises], minRaiseShare: [log.minRaises, log.minChoices] };
  for (const [k, [kk, nn]] of Object.entries(extras)) {
    out.n[k] = nn;
    out.ci[k] = wilsonPct(kk, nn);
  }
  out.n.af = afHands.length;
  out.ci.af = Number.isFinite(out.af) && Number.isFinite(out.afSE) ? [out.af - out.afSE, out.af + out.afSE] : null;
  out.n.meanBetPot = log.bets.length;
  out.ci.meanBetPot = meanCI(log.bets.map((x) => 100 * x));
  out.n.sizeStrengthCorr = log.sizes.length;
  out.ci.sizeStrengthCorr = fisherCI(out.sizeStrengthCorr, log.sizes.length);
  const u = wilsonPct(log.rfi.UTG || 0, log.rfiOpp.UTG || 0);
  const b = wilsonPct(log.rfi.BTN || 0, log.rfiOpp.BTN || 0);
  out.n.rfiUtgBtnRatio = Math.min(log.rfiOpp.UTG || 0, log.rfiOpp.BTN || 0);
  out.ci.rfiUtgBtnRatio = u && b ? [b[1] > 0 ? u[0] / b[1] : 0, b[0] > 0 ? u[1] / b[0] : Infinity] : null;
  return out;
}

const Z95 = 1.96;

/** Wilson 95% interval of k/n in percent (null without data). */
function wilsonPct(k, n) {
  return n > 0 ? wilsonInterval(k, n, Z95).map((x) => 100 * x) : null;
}

/** mean +- 1.96 standard errors (null below 2 samples). */
function meanCI(xs) {
  const n = xs.length;
  if (n < 2) return null;
  const m = xs.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (n - 1));
  return [m - (Z95 * sd) / Math.sqrt(n), m + (Z95 * sd) / Math.sqrt(n)];
}

/** 95% interval of a Pearson correlation by the Fisher z transform (null below 4 samples). */
function fisherCI(r, n) {
  if (!Number.isFinite(r) || n < 4) return null;
  const z = Math.atanh(Math.max(-0.999999, Math.min(0.999999, r)));
  const se = 1 / Math.sqrt(n - 3);
  return [Math.tanh(z - Z95 * se), Math.tanh(z + Z95 * se)];
}

/**
 * Standard error of a ratio of sums R = sum(a) / sum(c) over independent units (here: hands, so the correlation of
 * several actions in one hand is respected). This is the linearised (delta-method) form, which a bootstrap over hands
 * reproduces for samples of this size: SE = sqrt(n/(n-1) * sum((a_i - R c_i)^2)) / sum(c).
 */
export function ratioSE(units) {
  const n = units.length;
  let A = 0;
  let C = 0;
  for (const [a, c] of units) {
    A += a;
    C += c;
  }
  if (n < 2 || C === 0) return NaN;
  const R = A / C;
  let ss = 0;
  for (const [a, c] of units) ss += (a - R * c) ** 2;
  return Math.sqrt((ss * n) / (n - 1)) / C;
}

/** Does a measured value fall inside a fingerprint range [lo, hi] (percent units)? */
export function inRange(x, r, slack = 0) {
  return Array.isArray(r) && Number.isFinite(x) && x >= r[0] - slack && x <= r[1] + slack;
}

/** Fingerprint keys checked against the catalogue (tracker stats + extras). */
export const FP_KEYS = ['vpip', 'pfr', 'af', 'wtsd', 'threeBet', 'foldTo3Bet', 'cbet', 'foldToCbet', 'checkRaise', 'donk', 'ftb', 'limpShare', 'allInRaiseShare', 'minRaiseShare', 'meanBetPot', 'sizeStrengthCorr', 'rfiUtgBtnRatio'];

/**
 * Compare a measurement with a bot's catalogue fingerprint: [{ key, value, range, ci, ok }].
 * Pass rule: a stat passes when its interval (m.ci: 95% for proportions and the other
 * extras, +- one hand-level SE for AF) intersects the catalogue range. A measurement without an interval for a key
 * needs its point value inside the range. An infeasible range is fixed in the catalogue, never by widening this rule.
 * @param {object} [o]
 * @param {number} [o.afZ=1]  AF band in standard errors. The design's one SE assumes 5000-hand samples; the unit
 *                            test, which measures 1500 hands per bot, uses the 95% level (1.96) like every other stat.
 */
export function checkFingerprint(def, m, { afZ = 1 } = {}) {
  const out = [];
  for (const k of FP_KEYS) {
    const r = def.fingerprint && def.fingerprint[k];
    if (!Array.isArray(r)) continue;
    let ci = m.ci && m.ci[k];
    if (k === 'af' && Number.isFinite(m.af) && Number.isFinite(m.afSE)) ci = [m.af - afZ * m.afSE, m.af + afZ * m.afSE];
    const eps = 1e-9 * Math.max(1, Math.abs(r[0]), Math.abs(r[1])); // floating-point slack only (100% vs [100, 100])
    const ok = Array.isArray(ci) && Number.isFinite(m[k]) ? ci[1] >= r[0] - eps && ci[0] <= r[1] + eps : inRange(m[k], r, eps);
    out.push({ key: k, value: m[k], range: r, ci: ci || null, ok });
  }
  return out;
}

const fmt = (x, d = 0) => (Number.isFinite(x) ? x.toFixed(d) : '-');

function runTable(ids, label, hands, seed) {
  const pct = (x) => (Number.isFinite(x.p) ? `${(x.p * 100).toFixed(0)}%`.padStart(4) : '  - ');
  const seats = ids.map((id, i) => ({ name: `${id}#${i}`, botId: id }));
  const s = new Session({ mode: 'cash', seats, smallBlind: 1, bigBlind: 2, startingStack: 200, seed }, { botFactory: createBot });
  const t0 = performance.now();
  for (let h = 0; h < hands; h++) {
    s.startHand();
    s.runBots();
  }
  const ms = performance.now() - t0;
  console.log(`\n${label}: ${hands} hands, ${(ms / hands).toFixed(1)} ms/hand`);
  console.log('bot'.padEnd(22), 'VPIP PFR  3B   AF   WTSD CBet FtCB Limp  bb/100 (95% interval)');
  ids.forEach((id, i) => {
    const t = s.tracker.tendencies(i);
    const w = s.tracker.winrate(i);
    console.log(`${id}#${i}`.padEnd(22), pct(t.vpip), pct(t.pfr), pct(t.threeBet), fmt(t.af, 1).padStart(4), pct(t.wtsd), pct(t.cbet), pct(t.foldToCbet), pct(t.limp), w.bb100.toFixed(1).padStart(7), `± ${(1.96 * w.se100).toFixed(1)}`);
  });
}

/**
 * Win rate of `hero` (seat 0) against `players - 1` copies of `opp`: 1/2 blinds, 100 bb restored every hand, so
 * every hand is the same game. Returns { bb100, half } with half = 1.96 standard errors (the 95% interval).
 */
export function runVersus(hero, opp, players, hands, seed) {
  const seats = [{ name: hero, botId: hero }, ...Array.from({ length: players - 1 }, (_, i) => ({ name: `${opp}#${i + 1}`, botId: opp }))];
  const s = new Session({ mode: 'cash', seats, smallBlind: 1, bigBlind: 2, startingStack: 200, seed, resetStacks: true }, { botFactory: createBot });
  for (let h = 0; h < hands; h++) {
    s.startHand();
    s.runBots();
  }
  const w = s.tracker.winrate(0);
  return { bb100: w.bb100, half: 1.96 * w.se100, hands: w.hands };
}

function main() {
  const hands = Number(process.argv[2] || 2000);
  const arg = process.argv[3] || 'all';
  const seed = Number(process.argv[4] || 7);
  if (arg.startsWith('stt:')) {
    for (const id of arg.slice(4).split(',')) {
      const m = runSTT(id, { hands, seed });
      const def = getBot(id);
      console.log(`\n${id} on the STT (${hands} hands, ${fmt(m.msPerDecision, 2)} ms/decision, p95 ${fmt(m.p95, 2)} ms, ${fmt(m.bb100, 1)} bb/100)`);
      for (const c of checkFingerprint(def, m)) {
        const d = c.key === 'af' || c.key.endsWith('Corr') || c.key.endsWith('Ratio') ? 2 : 1;
        const ci = c.ci ? `(${fmt(c.ci[0], d)}..${fmt(c.ci[1], d)})` : '';
        console.log(`  ${c.key.padEnd(18)} ${fmt(c.value, d).padStart(7)} ${ci.padEnd(16)} [${c.range.join(', ')}] ${c.ok ? 'ok' : 'OUT'}`);
      }
    }
    return;
  }
  if (arg.startsWith('vs:')) {
    const [, hero, list] = arg.split(':');
    const opps = String(list || '').split(',').filter(Boolean);
    if (!getBot(hero) || !opps.length || opps.some((id) => !getBot(id))) {
      console.error('usage: node scripts/sim-bots.js <hands> vs:<bot>:<opponent>,<opponent>,... [seed]');
      process.exitCode = 1;
      return;
    }
    const show = (r) => `${r.bb100 >= 0 ? '+' : ''}${r.bb100.toFixed(0)} ± ${r.half.toFixed(0)}`.padStart(12);
    console.log(`\n${hero}: bb/100 ± 95% interval over ${hands} hands per cell (100 bb, seed ${seed})`);
    console.log('opponent'.padEnd(18), 'heads-up'.padStart(12), '6-max vs 5'.padStart(12));
    for (const opp of opps) console.log(opp.padEnd(18), show(runVersus(hero, opp, 2, hands, seed)), show(runVersus(hero, opp, 6, hands, seed)));
    return;
  }
  if (arg === 'all') {
    const ids = BOTS.map((b) => b.id);
    for (let k = 0; k < ids.length; k += 3) {
      const group = ids.slice(k, k + 3);
      // three catalogue bots against a fixed reference field (solid regular + station + optimal)
      runTable([...group, 'tag', 'station', 'gto'].slice(0, 6), `group ${k / 3 + 1}`, hands, seed);
    }
  } else runTable(arg.split(','), 'table', hands, seed);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
