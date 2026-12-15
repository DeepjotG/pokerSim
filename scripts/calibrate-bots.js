// Calibrates the parametric bots so their MEASURED fingerprints land in the catalogue ranges, and precomputes the
// push/fold jam-width table. Writes src/data/bot-calibration.js.
//
//   node scripts/calibrate-bots.js [--hands 8000] [--iters 8] [--jobs 4] [--only id,id] [--seed 1] [--no-jam]
//        [--verify]            only measure every bot with its current calibration (no fitting, no writing) and
//                              apply the design's pass rule (scripts/sim-bots.js checkFingerprint: 95% intervals,
//                              AF within its range +- one SE), on seed + 1000 so it is not the fitting sample
//        [--advisor]           also measure the advisor-driven bots (gto, nash, shark, leaks, adaptive)
//        [--fresh]             restart the postflop knobs (b, a, c) from neutral instead of the previous fit
//
// WHY: the policy (src/bots/policy.js) turns parameters such as vpip = 0.22 into hand ranges through position
// curves, blind play and facing-raise ranges, so the measured VPIP is not exactly the parameter. For each bot this
// script plays the standard test table (scripts/sim-bots.js runSTT: 6-max, 100bb, the mixed STT_FIELD of ABC, ABC,
// TAG, fish and nit with frozen knobs) and fits six knobs by damped fixed-point iteration (same seed each round, so
// the noise does not move the target):
//   v  entry widths      -> VPIP at the centre of its fingerprint range
//   p  raise widths      -> PFR
//   t  3-bet band        -> 3-bet % (bots with a threeBet range)
//   b  c-bet rate        -> c-bet % (bots with a cbet range)
//   a  postflop aggression (p -> 1-(1-p)^a)  -> AF inside its range
//   c  postflop call-threshold shift          -> WTSD inside its range (then fold-to-c-bet / fold-to-bet ranges, and
//                                                AF when a is pinned at its limit)
// The field's knobs are frozen in sim-bots.js (STT_FIELD_CAL), so every bot, the field's own catalogue entries
// included, is fitted independently in parallel worker threads. Bots that share a
// parameter set with another bot copy its knobs (tilter/grudge <- tag, moody/mirror <- abc: their special state is
// off on a fresh table). Gimmicks, the shapeshifter (it uses its personas' knobs) and advisor bots are not fitted.
//
// The jam table: first-in jam share (0..1) of src/strategy/jamfold.js solveFirstIn by players behind (1 = small blind
// vs big blind, exact heads-up Nash; 2..8 = button .. 9-max UTG, the independent-callers approximation) at 2-25bb.

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BOTS, getBot, paramsFor } from '../src/bots/catalog.js';
import { paramsHash } from '../src/bots/brain.js';
import { runSTT, checkFingerprint, STT_FIELD } from './sim-bots.js';
import { CALIBRATION } from '../src/data/bot-calibration.js';
import { solveFirstIn, equityMatrix } from '../src/strategy/jamfold.js';

const OUT = fileURLToPath(new URL('../src/data/bot-calibration.js', import.meta.url));
const JAM_STACKS = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 25];
const COPY = { tilter: 'tag', grudge: 'tag', moody: 'abc', mirror: 'abc' };
const SKIP = new Set(['random', 'callbot', 'raisebot', 'jambot', 'checkfold', 'shapeshifter']);
const LIMITS = { v: [0.3, 4], p: [0.3, 4], t: [0.3, 4], b: [0.2, 3], a: [0.3, 4], c: [-0.45, 0.45] };
// The call-threshold shift must not undo a calling identity: the Pot-Odds Robot ('price' rule) ignores it, so it
// stays 0; the station and the whale may be fitted to call more than their params say, never less.
const C_LIMITS = { station: [-0.45, 0], whale: [-0.45, 0] };
const limitsFor = (def) => ({ ...LIMITS, c: def.callRule === 'price' ? [0, 0] : C_LIMITS[def.id] || LIMITS.c });

const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const centre = (r) => (r[0] + r[1]) / 2;
const round = (x, d = 3) => Math.round(x * 10 ** d) / 10 ** d;

function args() {
  const a = process.argv.slice(2);
  const get = (k, d) => {
    const i = a.indexOf(`--${k}`);
    return i >= 0 && a[i + 1] && !a[i + 1].startsWith('--') ? a[i + 1] : d;
  };
  return {
    hands: Number(get('hands', 8000)),
    iters: Number(get('iters', 8)),
    jobs: Number(get('jobs', 4)),
    seed: Number(get('seed', 1)),
    only: get('only', '') ? get('only', '').split(',') : null,
    jam: !a.includes('--no-jam'),
    verify: a.includes('--verify'),
    advisor: a.includes('--advisor'),
    fresh: a.includes('--fresh'),
  };
}

/** Distance of a measurement from the comfortable middle of its ranges (0 = all inside the inner 60%). */
function loss(def, m) {
  let L = 0;
  for (const k of ['vpip', 'pfr', 'threeBet', 'cbet', 'af', 'wtsd', 'foldToCbet', 'ftb']) {
    const r = def.fingerprint[k];
    if (!Array.isArray(r) || !Number.isFinite(m[k])) continue;
    const w = Math.max(1e-6, r[1] - r[0]);
    const lo = r[0] + 0.2 * w;
    const hi = r[1] - 0.2 * w;
    const x = m[k];
    if (x < lo) L += (lo - x) / w;
    else if (x > hi) L += (x - hi) / w;
  }
  return L;
}

/** Fit the knobs of one bot on the STT. */
function calibrateOne(id, { hands, iters, seed, start }) {
  const def = getBot(id);
  const fp = def.fingerprint;
  const lim = limitsFor(def);
  let cal = { v: 1, p: 1, t: 1, b: 1, a: 1, c: 0, ...(start || {}) };
  cal.c = clamp(cal.c, lim.c[0], lim.c[1]);
  let best = null;
  const trail = [];
  for (let it = 0; it < iters; it++) {
    const m = runSTT(id, { hands, seed, cal });
    const L = loss(def, m);
    trail.push({ cal: { ...cal }, vpip: round(m.vpip, 1), pfr: round(m.pfr, 1), threeBet: round(m.threeBet, 1), cbet: round(m.cbet, 1), af: round(m.af, 2), wtsd: round(m.wtsd, 1), loss: round(L, 3) });
    if (!best || L < best.loss) best = { cal: { ...cal }, m, loss: L };
    if (L === 0) break;
    const next = { ...cal };
    const damp = it < 3 ? 1 : 0.7;
    if (fp.vpip && m.vpip > 0) next.v = cal.v * Math.pow(centre(fp.vpip) / m.vpip, damp);
    if (fp.pfr && centre(fp.pfr) > 0 && m.pfr > 0) next.p = cal.p * Math.pow(centre(fp.pfr) / m.pfr, damp);
    if (fp.threeBet && m.threeBet > 0) next.t = cal.t * Math.pow(centre(fp.threeBet) / m.threeBet, damp);
    if (fp.cbet && m.cbet > 0) next.b = cal.b * Math.pow(centre(fp.cbet) / m.cbet, damp);
    const inner = (r, x) => x >= r[0] + 0.2 * (r[1] - r[0]) && x <= r[1] - 0.2 * (r[1] - r[0]);
    const wtsdOk = !fp.wtsd || !Number.isFinite(m.wtsd) || inner(fp.wtsd, m.wtsd);
    if (!wtsdOk) next.c = cal.c + clamp(((m.wtsd - centre(fp.wtsd)) / 100) * 0.9 * damp, -0.12, 0.12);
    else {
      // WTSD is fine: the same call-threshold knob then steers fold-to-c-bet / fold-to-bet ranges, when the bot has
      // them (folding more = a higher threshold), as long as WTSD keeps room in that direction
      for (const k of ['foldToCbet', 'ftb']) {
        const r = fp[k];
        if (!Array.isArray(r) || !Number.isFinite(m[k]) || inner(r, m[k])) continue;
        const up = m[k] < centre(r); // must fold more -> raise c -> fewer showdowns
        const room = !fp.wtsd || !Number.isFinite(m.wtsd) || (up ? m.wtsd > fp.wtsd[0] + 0.3 * (fp.wtsd[1] - fp.wtsd[0]) : m.wtsd < fp.wtsd[1] - 0.3 * (fp.wtsd[1] - fp.wtsd[0]));
        if (room) next.c = cal.c + clamp(((centre(r) - m[k]) / 100) * 0.5 * damp, -0.08, 0.08);
        break;
      }
    }
    if (fp.af && Number.isFinite(m.af) && m.af > 0 && !inner(fp.af, m.af)) {
      next.a = cal.a * Math.pow(centre(fp.af) / m.af, 0.6 * damp);
      // AF is (bets + raises) / calls: when the aggression knob is pinned at its limit, call less (or more) instead,
      // as long as WTSD has room to move in that direction
      const low = m.af < centre(fp.af);
      const pinned = low ? cal.a >= lim.a[1] * 0.97 : cal.a <= lim.a[0] * 1.03;
      const room = !fp.wtsd || !Number.isFinite(m.wtsd) || (low ? m.wtsd > fp.wtsd[0] + 0.3 * (fp.wtsd[1] - fp.wtsd[0]) : m.wtsd < fp.wtsd[1] - 0.3 * (fp.wtsd[1] - fp.wtsd[0]));
      if (pinned && wtsdOk && room) next.c = cal.c + (low ? 0.04 : -0.04) * damp;
    }
    for (const k of Object.keys(lim)) next[k] = round(clamp(next[k], lim[k][0], lim[k][1]), 4);
    cal = next;
  }
  return { id, cal: best.cal, measured: best.m, loss: best.loss, trail };
}

function pickMeasured(m, seed) {
  const out = {};
  for (const k of ['vpip', 'pfr', 'af', 'wtsd', 'threeBet', 'foldTo3Bet', 'cbet', 'foldToCbet', 'checkRaise', 'donk', 'ftb', 'limpShare', 'allInRaiseShare', 'minRaiseShare', 'meanBetPot', 'sizeStrengthCorr', 'rfiUtgBtnRatio', 'bb100']) {
    if (Number.isFinite(m[k])) out[k] = round(m[k], k === 'af' || k.endsWith('Corr') || k.endsWith('Ratio') ? 2 : 1);
  }
  out.hands = m.hands;
  out.seed = seed;
  return out;
}

function jamTable() {
  const eq = equityMatrix();
  const table = {};
  for (let nb = 1; nb <= 8; nb++) {
    table[nb] = JAM_STACKS.map((S) => round(solveFirstIn(eq, { nDealt: nb + 1, seatIdx: 0, stacks: S, sb: 0.5, bb: 1, ante: 0 }).jamPct, 4));
  }
  return table;
}

function writeData(cal, jam, meta) {
  const lines = [];
  lines.push('// GENERATED by scripts/calibrate-bots.js - do not edit by hand.');
  lines.push('//');
  lines.push('// CALIBRATION[botId] = { v, p, t, b, a, c, hash, measured } : the policy knobs fitted on the standard test table');
  lines.push('// (scripts/sim-bots.js runSTT: 6-max cash, 100bb, the bot vs the mixed STT field) so that the MEASURED VPIP / PFR /');
  lines.push('// 3-bet / c-bet / AF / WTSD land inside the catalogue fingerprint ranges. `hash` is the parameter hash at calibration time (a test');
  lines.push('// fails when the catalogue changes without a re-run). `measured` is the fingerprint with these knobs.');
  lines.push('// JAM_TABLE[playersBehind][i] = first-in jam share at JAM_STACKS[i] bb from src/strategy/jamfold.js solveFirstIn');
  lines.push('// (1 behind = heads-up Nash; more = the independent-callers approximation).');
  lines.push('');
  lines.push(`export const CALIBRATION_META = ${JSON.stringify(meta)};`);
  lines.push('');
  lines.push('export const CALIBRATION = {');
  for (const id of Object.keys(cal).sort()) lines.push(`  '${id}': ${JSON.stringify(cal[id])},`);
  lines.push('};');
  lines.push('');
  lines.push(`export const JAM_STACKS = ${JSON.stringify(JAM_STACKS)};`);
  lines.push('');
  lines.push('export const JAM_TABLE = {');
  for (const nb of Object.keys(jam)) lines.push(`  ${nb}: ${JSON.stringify(jam[nb])},`);
  lines.push('};');
  lines.push('');
  writeFileSync(OUT, lines.join('\n'));
}

function runWorkers(ids, opts, jobs) {
  return new Promise((resolve, reject) => {
    const results = [];
    let next = 0;
    let active = 0;
    const startOne = () => {
      if (next >= ids.length) {
        if (active === 0) resolve(results);
        return;
      }
      const id = ids[next++];
      active++;
      const w = new Worker(fileURLToPath(import.meta.url), { workerData: { id, ...opts } });
      w.on('message', (r) => {
        results.push(r);
        const m = r.measured;
        console.log(`${id.padEnd(20)} loss ${r.loss.toFixed(3)}  vpip ${m.vpip.toFixed(1)} pfr ${m.pfr.toFixed(1)} 3b ${Number.isFinite(m.threeBet) ? m.threeBet.toFixed(1) : '-'} af ${Number.isFinite(m.af) ? m.af.toFixed(2) : '-'} wtsd ${m.wtsd.toFixed(1)}  knobs ${JSON.stringify(r.cal)}`);
      });
      w.on('error', reject);
      w.on('exit', () => {
        active--;
        startOne();
      });
    };
    for (let k = 0; k < Math.max(1, jobs); k++) startOne();
  });
}

async function main() {
  const o = args();
  const t0 = Date.now();
  if (o.verify) {
    const ids = (o.only || BOTS.map((b) => b.id)).filter((id) => o.advisor || getBot(id).engine !== 'advisor');
    const res = await runWorkers(ids, { hands: o.hands, seed: o.seed + 1000, verifyOnly: true }, o.jobs);
    let bad = 0;
    for (const r of res.sort((a, b) => a.id.localeCompare(b.id))) {
      const checks = checkFingerprint(getBot(r.id), r.measured);
      const out = checks.filter((c) => !c.ok);
      bad += out.length ? 1 : 0;
      const f2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : String(x));
      console.log(`${r.id.padEnd(20)} ${out.length ? 'OUT ' + out.map((c) => `${c.key}=${f2(c.value)} (${c.ci ? c.ci.map(f2).join('..') : '-'}) [${c.range}]`).join(' ') : 'ok'}  (${r.measured.msPerDecision.toFixed(2)} ms/dec, p95 ${r.measured.p95.toFixed(2)})`);
    }
    console.log(`\n${bad} bots with stats outside their ranges; ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    return;
  }
  const jam = o.jam ? jamTable() : null;
  const prev = { ...CALIBRATION };
  const ids = (o.only || BOTS.map((b) => b.id)).filter((id) => !SKIP.has(id) && !COPY[id] && getBot(id).engine !== 'advisor');
  const out = { ...prev };
  const record = (r) => {
    const P = paramsFor(getBot(r.id));
    out[r.id] = { ...r.cal, hash: paramsHash(P), measured: pickMeasured(r.measured, o.seed) };
  };
  // hands and seed per bot are in each entry's measured.hands / measured.seed (a partial --only run keeps the other
  // bots' entries)
  const meta = { table: `STT: 6-max cash, 100bb, bot in seat 0 vs ${STT_FIELD.join(', ')} (frozen knobs)` };
  const jamData = jam || (await import('../src/data/bot-calibration.js')).JAM_TABLE;
  const res = await runWorkers(ids, { hands: o.hands, iters: o.iters, seed: o.seed, fresh: o.fresh }, o.jobs);
  for (const r of res) record(r);
  for (const [id, from] of Object.entries(COPY)) {
    if (!out[from]) continue;
    const { measured, hash, ...knobs } = out[from];
    out[id] = { ...knobs, hash: paramsHash(paramsFor(getBot(id))), copyOf: from };
  }
  writeData(out, jamData, meta);
  console.log(`\nwrote ${OUT} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
}

if (isMainThread) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  const d = workerData;
  if (d.verifyOnly) {
    const m = runSTT(d.id, { hands: d.hands, seed: d.seed });
    parentPort.postMessage({ id: d.id, cal: null, measured: m, loss: loss(getBot(d.id), m) });
  } else {
    // warm start from the previous fit; --fresh keeps only the preflop knobs and restarts the postflop ones
    const prev = CALIBRATION[d.id];
    const start = !prev || prev.copyOf ? null : d.fresh ? { v: prev.v, p: prev.p, t: prev.t ?? 1, b: 1, a: 1, c: 0 } : { v: prev.v, p: prev.p, t: prev.t ?? 1, b: prev.b ?? 1, a: prev.a, c: prev.c };
    parentPort.postMessage(calibrateOne(d.id, { hands: d.hands, iters: d.iters, seed: d.seed, start }));
  }
}
