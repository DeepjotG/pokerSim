// Bot catalogue, brain, parametric policy and special modules.
//
// Covers: catalogue integrity and honesty; the botFactory contract (custom bots included); legality and chip
// conservation over mixed tables with EVERY bot (cash, short stacks, heads-up, antes, tournaments); gimmick
// invariants and the raise-war cap; measured fingerprints of the parametric bots on the standard test table (in
// worker threads) with ordering checks; scenario tests built from real engine states; dynamic bots (tilt, moods,
// grudges, shapeshifter, mirror, the Learner); saveState/loadState undo; determinism; decision latency; calibration
// drift. Win rates are never asserted here (see scripts/sim-bots.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { Session } from '../src/game/session.js';
import { Game } from '../src/game/engine.js';
import { RNG } from '../src/core/rng.js';
import { parseCards, handClass } from '../src/core/cards.js';
import { BOTS, BOT_GROUPS, TABLE_PRESETS, PARAMS, PARAM_KEYS, DEFAULTS, CATALOGUE_NOTES, getBot, describeParams, paramsFor } from '../src/bots/catalog.js';
import { createBot, paramsHash, resolveDef, smoothCalibration } from '../src/bots/brain.js';
import { SPECIALS, isNuts } from '../src/bots/special.js';
import { preflopInfo, posWidth, jamWidth } from '../src/bots/policy.js';
import { CALIBRATION, JAM_TABLE } from '../src/data/bot-calibration.js';
import { checkFingerprint } from '../scripts/sim-bots.js';
import { ALL_CLASSES, comboCount, combosForClass } from '../src/core/ranges.js';

const IDS = BOTS.map((b) => b.id);
const ADVISOR_IDS = BOTS.filter((b) => b.engine === 'advisor').map((b) => b.id);
const NON_ADVISOR_IDS = IDS.filter((id) => !ADVISOR_IDS.includes(id));
const GIMMICKS = ['random', 'callbot', 'raisebot', 'jambot', 'checkfold'];

// ------------------------------------------------------------------------------------------- helpers

/** Check that a raw bot decision is legal for the view (before session.legalize). Returns an error text or ''. */
function illegal(view, d) {
  const L = view.legal;
  if (!d || typeof d !== 'object') return 'no decision';
  if (typeof d.reason !== 'string' || !d.reason) return `missing reason (${d.type})`;
  switch (d.type) {
    case 'fold':
      return L.toCall > 0 ? '' : 'folded when checking was free';
    case 'check':
      return L.toCall === 0 ? '' : 'checked facing a bet';
    case 'call':
      return L.toCall > 0 ? '' : 'called nothing';
    case 'raise':
    case 'allin':
      if (!L.canRaise) return 'raised when raising was closed';
      if (!Number.isInteger(d.amount)) return `non-integer amount ${d.amount}`;
      if (d.amount < L.minRaiseTo || d.amount > L.maxRaiseTo) return `amount ${d.amount} outside [${L.minRaiseTo}, ${L.maxRaiseTo}]`;
      if (d.type === 'allin' && d.amount !== L.maxRaiseTo) return 'allin below the max';
      return '';
    default:
      return `unknown type ${d.type}`;
  }
}

/** botFactory that records every raw decision and its legality problems. */
function checkingFactory(log) {
  return (cfg, ctx) => {
    const bot = createBot(cfg, ctx);
    const decide = bot.decide;
    bot.decide = (view, c) => {
      const d = decide(view, c);
      const err = illegal(view, d);
      log.decisions++;
      if (err) log.errors.push(`${cfg.botId}: ${err} (${view.street}, toCall ${view.legal.toCall}, ${JSON.stringify(d)})`);
      if (d && d.tag === 'fallback') log.errors.push(`${cfg.botId}: fallback ${d.reason} ${bot._internal.lastError || ''}`);
      return d;
    };
    return bot;
  };
}

/** Play up to `hands` hands; `rebuy` (cash) refills busted stacks, so a short table plays all of them. */
function playTable(ids, { hands, seed, stackBB = 100, ante = 0, anteType = 'classic', mode = 'cash', stacks = null, rebuy = false }) {
  const log = { decisions: 0, errors: [] };
  const seats = ids.map((id, i) => ({ name: `${id}#${i}`, botId: id, stack: stacks ? stacks[i % stacks.length] * 2 : undefined }));
  const s = new Session({ mode, seats, smallBlind: 1, bigBlind: 2, ante, anteType, startingStack: stackBB * 2, seed, autoRebuy: rebuy, handsPerLevel: 6 }, { botFactory: checkingFactory(log) });
  const total = s.game.players.reduce((a, p) => a + p.stack, 0);
  let played = 0;
  for (let h = 0; h < hands && !s.over; h++) {
    s.startHand();
    s.runBots(2000);
    assert.ok(s.isHandOver(), `hand ${h} did not finish (raise war?)`);
    const now = s.game.players.reduce((a, p) => a + p.stack, 0);
    // a rebuy adds chips between hands only: every hand ends with the chips it started with
    assert.equal(now, rebuy ? s.game.hand.startStacks.reduce((a, x) => a + x, 0) : total, `chips not conserved after hand ${h}`);
    played++;
  }
  return { log, played, session: s };
}

/** Measure STT fingerprints in worker threads (one chunk of bots per worker). */
function measureInWorkers(ids, opts, jobs = 4) {
  const chunks = Array.from({ length: Math.min(jobs, ids.length) }, () => []);
  ids.forEach((id, i) => chunks[i % chunks.length].push(id));
  const code = `
    const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.url).then((m) => {
      const out = workerData.ids.map((id) => { const r = m.runSTT(id, workerData.opts); delete r.state; delete r.rfiByPos; return r; });
      parentPort.postMessage(out);
    }).catch((e) => parentPort.postMessage({ error: String((e && e.stack) || e) }));`;
  const url = new URL('../scripts/sim-bots.js', import.meta.url).href;
  return Promise.all(
    chunks.map(
      (ch) =>
        new Promise((resolve, reject) => {
          const w = new Worker(code, { eval: true, workerData: { url, ids: ch, opts } });
          w.once('message', (m) => (m && m.error ? reject(new Error(m.error)) : resolve(m)));
          w.once('error', reject);
        }),
    ),
  ).then((parts) => Object.fromEntries(parts.flat().map((r) => [r.id, r])));
}

/**
 * A real heads-up engine state for scenario tests: the bot is the big blind (out of position after the flop),
 * the villain opened to 6 and the bot called. On `street` the bot checked and the villain bet `betFrac` x pot
 * (facing = true) or it is the bot's turn first (facing = false). Then the bot's view gets `hole` and the board
 * `board` (cards only enter the decision through the view).
 */
function scenario({ hole, board, street = 'flop', facing = true, betFrac = 1, seed = 1 }) {
  const g = new Game({ seats: [{ name: 'bot' }, { name: 'villain' }], smallBlind: 1, bigBlind: 2, startingStack: 400, seed });
  g.startHand();
  const me = g.hand.bb;
  const vil = g.hand.sb;
  g.act({ type: 'raise', amount: 6 }); // villain (SB/button) opens
  g.act({ type: 'call' }); // bot calls
  const order = ['flop', 'turn', 'river'];
  for (const st of order) {
    // bot checks, villain bets, bot calls (earlier streets) - or stop at the target street
    if (g.hand.toAct !== me) throw new Error('unexpected order');
    if (st === street && !facing) break;
    g.act({ type: 'check' });
    const pot = g.pot;
    g.act({ type: 'raise', amount: Math.max(2, Math.round(betFrac * pot)) });
    if (st === street) break;
    g.act({ type: 'call' });
  }
  const v = g.viewFor(me);
  const h = parseCards(hole);
  const b = parseCards(board);
  const n = { flop: 3, turn: 4, river: 5 }[street];
  v.hole = h;
  v.board = b.slice(0, n);
  for (const e of v.events) if (e.type === 'street') e.board = b.slice(0, { flop: 3, turn: 4, river: 5 }[e.street]);
  void vil;
  return v;
}

/** Decision frequencies of a bot on one view (the RNG advances between samples). */
function freqs(botId, view, n = 200, seed = 9) {
  const bot = createBot({ name: botId, botId }, { rng: new RNG(seed), seat: view.seat });
  const out = {};
  for (let i = 0; i < n; i++) {
    const d = bot.decide(view, {});
    out[d.type] = (out[d.type] || 0) + 1 / n;
  }
  return out;
}

/** Preflop views of seat 0 (its first decision in each hand) from a 6-max ABC table. */
function preflopViews(n, seed = 21) {
  const s = new Session({ mode: 'cash', seats: Array.from({ length: 6 }, (_, i) => ({ name: `p${i}`, botId: 'abc' })), smallBlind: 1, bigBlind: 2, startingStack: 200, seed, resetStacks: true }, { botFactory: createBot });
  const views = [];
  while (views.length < n) {
    s.startHand();
    let got = false;
    while (!s.isHandOver()) {
      if (s.toAct === 0 && !got) {
        views.push(s.game.viewFor(0));
        got = true;
      }
      s.botAct();
    }
  }
  return views;
}

/** Share of preflop views in which the bot puts money in voluntarily (same RNG state for every view). */
function entryRate(bot, views) {
  let k = 0;
  const st = bot.rng.getState();
  for (const v of views) {
    bot.rng.setState(st);
    const d = bot.decide(v, {});
    if (d.type === 'call' || d.type === 'raise' || d.type === 'allin') k++;
  }
  return k / views.length;
}

const fakeTable = (over = {}) => ({ mode: 'cash', hero: -1, tracker: null, stacks: () => [], payouts: () => [1], names: () => ['a', 'b', 'c', 'd', 'e', 'f'], ...over });

// ------------------------------------------------------------------------------------------- catalogue

test('catalogue: every bot is complete, honest and grouped', () => {
  const required = ['gto', 'nash', 'shark', 'tag', 'lag', 'abc', 'nit', 'station', 'fish', 'whale', 'maniac', 'random', 'callbot', 'raisebot', 'jambot', 'checkfold', 'tilter', 'adaptive'];
  for (const id of required) assert.ok(getBot(id), `missing ${id}`);
  const later = ['icm-pro', 'bubble-bully', 'chip-gambler', 'desperado', 'limp-shover', 'leak-turn-overfold', 'leak-no-3bet-bluff', 'leak-bb-overfold', 'leak-river-passive', 'leak-calls-3bets-oop', 'hero-bully', 'table-captain', 'big-opener'];
  for (const id of later) assert.ok(getBot(id), `missing ${id}`);
  assert.ok(BOTS.length >= 46, `${BOTS.length} bots`);
  assert.equal(new Set(IDS).size, IDS.length, 'duplicate ids');
  const tiers = new Set(['optimal', 'strong', 'dynamic', 'medium', 'weak', 'gimmick']);
  for (const b of BOTS) {
    assert.ok(b.name && b.short && b.short.length <= 10, `${b.id} short name`);
    assert.ok(typeof b.avatar === 'string' && b.avatar.length > 0, `${b.id} avatar`);
    assert.ok(tiers.has(b.tier), `${b.id} tier`);
    assert.ok(b.difficulty >= 1 && b.difficulty <= 5, `${b.id} difficulty`);
    assert.ok(b.summary && b.howToBeat && b.style, `${b.id} texts`);
    assert.ok(['policy', 'advisor', 'special'].includes(b.engine), `${b.id} engine`);
    if (b.special) assert.ok(SPECIALS[b.special], `${b.id} special module ${b.special}`);
    for (const k of Object.keys(b.params)) assert.ok(PARAM_KEYS.includes(k), `${b.id} unknown param ${k}`);
    const fp = b.fingerprint;
    for (const k of ['vpip', 'pfr', 'af', 'wtsd']) assert.ok(fp[k] === null || (Array.isArray(fp[k]) && fp[k][0] <= fp[k][1]), `${b.id} fingerprint ${k}`);
    const text = `${b.summary} ${b.howToBeat}`.toLowerCase();
    assert.ok(!/unbeatable|cannot beat|can't beat|you cannot|impossible to beat|solved/.test(text), `${b.id} dishonest text`);
    assert.ok(BOT_GROUPS.some((g) => (g.tiers && g.tiers.includes(b.tier)) || (g.ids && g.ids.includes(b.id))), `${b.id} in no group`);
  }
  for (const id of ['gto', 'nash']) assert.ok(getBot(id).summary.includes('near-optimal approximation; exact Nash only in heads-up jam-or-fold'), `${id} honesty note`);
  assert.ok(BOT_GROUPS.some((g) => /silly|stupid/i.test(g.label)), 'silly group');
  assert.ok(BOT_GROUPS.some((g) => g.label === 'Leak trainers'), 'leak trainers group');
  for (const g of BOT_GROUPS) for (const id of g.ids || []) assert.ok(getBot(id), `group ${g.id}: ${id}`);
  for (const id of ['mixed', 'fish-tank', 'tough-regs', 'all-optimal', 'maniacs', 'stations', 'tilt-city', 'readers', 'shortstack', 'live-low']) assert.ok(TABLE_PRESETS.some((p) => p.id === id), `preset ${id}`);
  for (const p of TABLE_PRESETS) for (const id of p.bots) assert.ok(getBot(id), `preset ${p.id}: ${id}`);
  const live = TABLE_PRESETS.find((p) => p.id === 'live-low').bots;
  for (const id of ['limper', 'fish', 'station', 'big-opener', 'whale', 'abc']) assert.ok(live.includes(id), `live-low has ${id}`);
  // every catalogue change against the first draft is documented with a reason
  assert.ok(CATALOGUE_NOTES.length > 0);
  for (const n of CATALOGUE_NOTES) {
    assert.ok(Array.isArray(n.ids) && n.ids.length && typeof n.change === 'string' && n.change && typeof n.why === 'string' && n.why, 'note shape');
    for (const id of n.ids) assert.ok(id === '*' || getBot(id), `note for unknown bot ${id}`);
  }
});

test('catalogue: PARAMS are well-formed and describeParams reads them', () => {
  for (const p of PARAMS) {
    assert.ok(p.key && p.label && p.help && ['Preflop', 'Postflop', 'Calling', 'Sizing', 'Brain'].includes(p.group), p.key);
    if (p.options) assert.ok(p.options.some((o) => o.value === p.default), `${p.key} default option`);
    else assert.ok(p.default >= p.min && p.default <= p.max && p.step > 0, `${p.key} range`);
  }
  for (const k of ['skill', 'blunder', 'iso', 'vpip', 'pfr', 'rangeModel', 'tilt']) assert.ok(PARAM_KEYS.includes(k), k);
  for (const b of BOTS) {
    const P = paramsFor(b);
    for (const p of PARAMS) if (!p.options) assert.ok(P[p.key] >= p.min - 1e-9 && P[p.key] <= p.max + 1e-9, `${b.id}.${p.key}=${P[p.key]} outside [${p.min}, ${p.max}]`);
  }
  assert.equal(describeParams({}), 'ABC defaults');
  assert.match(describeParams({ vpip: 0.6, bluff: 0.5 }), /VPIP|hands|bluff/i);
});

test('calibration: every fitted bot matches its catalogue parameters (no drift) and the jam table is sane', () => {
  for (const [id, c] of Object.entries(CALIBRATION)) {
    const def = getBot(id);
    assert.ok(def, `calibration for unknown bot ${id}`);
    assert.equal(c.hash, paramsHash(paramsFor(def)), `${id}: catalogue changed since calibration (re-run scripts/calibrate-bots.js)`);
    for (const k of ['v', 'p', 'a']) assert.ok(c[k] > 0.2 && c[k] < 5, `${id}.${k}`);
  }
  for (const b of BOTS) if (b.engine !== 'advisor' && !GIMMICKS.includes(b.id) && b.id !== 'shapeshifter') assert.ok(CALIBRATION[b.id], `${b.id} not calibrated`);
  assert.ok(JAM_TABLE, 'jam table missing');
  // heads-up small blind at 10bb jams about 58%; 9-max UTG about 9%; widths shrink with depth and players behind
  assert.ok(Math.abs(jamWidth(10, 1) - 0.583) < 0.02, `HU 10bb ${jamWidth(10, 1)}`);
  assert.ok(Math.abs(jamWidth(10, 8) - 0.092) < 0.02, `9-max UTG 10bb ${jamWidth(10, 8)}`);
  for (let nb = 1; nb <= 8; nb++) assert.ok(jamWidth(5, nb) > jamWidth(20, nb), `depth ${nb}`);
  for (let nb = 1; nb < 8; nb++) assert.ok(jamWidth(10, nb) > jamWidth(10, nb + 1), `behind ${nb}`);
});

// ------------------------------------------------------------------------------------------- brain contract

test('createBot follows the botFactory contract, including custom bots', () => {
  const rng = new RNG(5);
  const bot = createBot({ name: 'x', botId: 'tag' }, { rng, seat: 2, session: fakeTable(), table: fakeTable() });
  assert.equal(bot.rng, rng, 'the bot keeps the RNG object it was given');
  assert.equal(bot.def.id, 'tag');
  for (const k of ['decide', 'observe', 'saveState', 'loadState']) assert.equal(typeof bot[k], 'function', k);
  assert.deepEqual(JSON.parse(JSON.stringify(bot.state)), bot.state, 'state is plain data');
  // custom bot on a base, with unknown keys dropped
  const custom = createBot({ name: 'seat 3', botId: 'station', bot: { base: 'station', params: { vpip: 0.3, bluff: 0.2, bogus: 9 }, name: 'My fish', avatar: '🐟' } }, { rng: new RNG(1), seat: 3 });
  assert.equal(custom.def.custom, true);
  assert.equal(custom.def.base, 'station');
  assert.equal(custom.def.name, 'My fish');
  assert.equal(custom.def.avatar, '🐟');
  assert.ok(custom.def.short.length <= 10);
  assert.equal(custom.params.vpip, 0.3);
  assert.equal(custom.params.bluff, 0.2);
  assert.equal(custom.params.callMargin, getBot('station').params.callMargin);
  assert.ok(!('bogus' in custom.params));
  // unknown base -> ABC; an untouched advisor base keeps its engine, an edited one becomes parametric
  assert.equal(resolveDef({ bot: { base: 'nope', params: {} } }).base, 'abc');
  assert.equal(resolveDef({ bot: { base: 'gto', params: {} } }).engine, 'advisor');
  assert.equal(resolveDef({ bot: { base: 'gto', params: { vpip: 0.4 } } }).engine, 'policy');
  // decide never throws, even on garbage
  const d = bot.decide({ legal: { toCall: 0 } }, {});
  assert.equal(d.type, 'check');
});

// ------------------------------------------------------------------------------------------- legality

test('legality: every non-advisor bot plays thousands of legal hands in mixed games, chips conserved', () => {
  const ids = NON_ADVISOR_IDS;
  const tables = [];
  for (let k = 0; k < ids.length; k += 8) tables.push(ids.slice(k, k + 8).concat(ids.slice(0, Math.max(0, 8 - (ids.length - k)))));
  let decisions = 0;
  let hands = 0;
  const errors = [];
  tables.forEach((t, i) => {
    const a = playTable(t, { hands: 400, seed: 100 + i });
    const b = playTable(t.slice(0, 6), { hands: 150, seed: 200 + i, stackBB: 18, ante: i % 2 ? 2 : 1, anteType: i % 2 ? 'bb' : 'classic', stacks: [18, 9, 30, 4, 60, 13] });
    const c = playTable([t[0], t[1]], { hands: 100, seed: 300 + i, stackBB: 40 });
    for (const r of [a, b, c]) {
      decisions += r.log.decisions;
      hands += r.played;
      errors.push(...r.log.errors);
    }
  });
  // two sit-and-gos to the end (blinds rise every 6 hands)
  for (const [i, t] of [ids.slice(0, 9), ids.slice(-9)].entries()) {
    const r = playTable(t, { hands: 400, seed: 400 + i, mode: 'tournament' });
    assert.ok(r.session.over, 'tournament finished');
    decisions += r.log.decisions;
    hands += r.played;
    errors.push(...r.log.errors);
  }
  assert.deepEqual(errors.slice(0, 10), [], `${errors.length} illegal decisions`);
  assert.ok(hands >= 3500 && decisions >= 15000, `${hands} hands, ${decisions} decisions`);
});

test('legality: the advisor-driven bots play legal hands (cash, short, heads-up)', () => {
  const r1 = playTable(ADVISOR_IDS.slice(0, 9), { hands: 30, seed: 7 });
  // the short tables rebuy: without it, heads-up at 10bb ends when one bot is broke (5 hands with this seed)
  const r2 = playTable(['nash', 'gto', 'shark', 'nash', 'adaptive', 'leak-bb-overfold'], { hands: 30, seed: 8, stackBB: 12, rebuy: true });
  const r3 = playTable(['nash', 'gto'], { hands: 30, seed: 9, stackBB: 10, rebuy: true });
  const errors = [...r1.log.errors, ...r2.log.errors, ...r3.log.errors];
  assert.deepEqual(errors.slice(0, 10), [], `${errors.length} illegal decisions`);
  // README: "the 9 coach-driven bots play 90 more hands"
  assert.equal(ADVISOR_IDS.length, 9, 'coach-driven bots (README)');
  assert.deepEqual([r1.played, r2.played, r3.played], [30, 30, 30], 'hands played per table (README: 90 in all)');
});

test('gimmicks keep their invariants and raise wars always end', () => {
  const check = (id, fn, opts = {}) => {
    const log = [];
    const factory = (cfg, ctx) => {
      const b = createBot(cfg, ctx);
      if (cfg.botId === id) {
        const dec = b.decide;
        b.decide = (v, c) => {
          const d = dec(v, c);
          log.push([v, d]);
          return d;
        };
      }
      return b;
    };
    const seats = [id, 'tag', 'fish', 'raisebot', 'maniac', 'abc'].map((x, i) => ({ name: `${x}${i}`, botId: x }));
    const s = new Session({ mode: 'cash', seats, smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 31, resetStacks: true, ...opts }, { botFactory: factory });
    for (let h = 0; h < 150; h++) {
      s.startHand();
      s.runBots(2000);
      assert.ok(s.isHandOver());
    }
    assert.ok(log.length > 100, `${id}: ${log.length} decisions`);
    for (const [v, d] of log) fn(v, d);
  };
  check('callbot', (v, d) => assert.equal(d.type, v.legal.toCall > 0 ? 'call' : 'check'));
  check('checkfold', (v, d) => assert.equal(d.type, v.legal.toCall > 0 ? 'fold' : 'check'));
  check('jambot', (v, d) => assert.equal(d.type, v.legal.canRaise ? 'allin' : v.legal.toCall > 0 ? 'call' : 'check'));
  check('raisebot', (v, d) => {
    if (v.legal.canRaise && v.raisesThisStreet < 4) assert.ok(d.amount === v.legal.minRaiseTo, 'min-raise');
    else assert.ok(d.type === 'call' || d.type === 'check', 'calls after the 4th raise');
  });
  check('random', (v, d) => {
    if (v.legal.toCall === 0) assert.notEqual(d.type, 'fold', 'never folds a free check');
    if (v.raisesThisStreet >= 4) assert.ok(d.type !== 'raise' && d.type !== 'allin', 'no 5th raise');
  });
  // a table of raise-happy bots: every street's raise count stays bounded
  const s = new Session({ mode: 'cash', seats: ['raisebot', 'raisebot', 'minraiser', 'raisebot', 'maniac', 'random'].map((x, i) => ({ name: `${x}${i}`, botId: x })), smallBlind: 1, bigBlind: 2, startingStack: 2000, seed: 3, resetStacks: true }, { botFactory: createBot });
  let maxRaises = 0;
  for (let h = 0; h < 120; h++) {
    s.startHand();
    s.runBots(2000);
    assert.ok(s.isHandOver(), 'hand ends');
    const per = {};
    for (const e of s.history[s.history.length - 1].events) if (e.type === 'action' && e.action === 'raise') per[e.street] = (per[e.street] || 0) + 1;
    maxRaises = Math.max(maxRaises, ...Object.values(per), 0);
  }
  assert.ok(maxRaises <= 8, `at most ${maxRaises} raises in a street`);
});

// ------------------------------------------------------------------------------------------- fingerprints

const FINGERPRINTED = NON_ADVISOR_IDS.filter((id) => id !== 'shapeshifter' && id !== 'random');
let measured = null;
let measuredAdvisor = null;
/** STT fingerprints of every non-advisor bot, measured once in worker threads (started by the test below). */
function measuredFingerprints() {
  if (!measured) {
    measured = measureInWorkers([...FINGERPRINTED, 'random'], { hands: 1500, seed: 4242 });
    measured.catch(() => {}); // reported by the tests that await it
  }
  return measured;
}
/** A short STT sample of the advisor-driven Solver-lite and Nash (about 8 ms per decision), in one more worker. */
function measuredAdvisorFingerprints() {
  if (!measuredAdvisor) {
    measuredAdvisor = measureInWorkers(['gto', 'nash'], { hands: 500, seed: 4242 }, 1);
    measuredAdvisor.catch(() => {});
  }
  return measuredAdvisor;
}

// The STT fingerprints (about 40 s of CPU in worker threads) start here, after this file's legality checks: they
// overlap with the main-thread tests below but not with the timing checks of the other test files when the whole
// suite runs. The tests that await them are at the end of this file.
test('fingerprints: start the STT measurements in worker threads', () => {
  void measuredFingerprints();
  void measuredAdvisorFingerprints();
});

// ------------------------------------------------------------------------------------------- scenarios

test('scenarios: sticky, trapper, draw chaser, honest, set miner', () => {
  // sticky does not fold top pair good kicker to big bets
  for (const street of ['flop', 'turn', 'river']) {
    const v = scenario({ hole: 'Ac Kd', board: 'Kh 8s 3c 2d 5h', street, betFrac: 1 });
    const f = freqs('sticky', v);
    assert.ok((f.fold || 0) <= 0.12, `sticky folds TPTK on the ${street} ${(f.fold || 0).toFixed(2)}`);
  }
  // trapper checks (or just calls) flopped sets
  const tv = scenario({ hole: '7s 7d', board: '7h Kc 2s', street: 'flop', facing: false });
  assert.ok((freqs('trapper', tv).check || 0) >= 0.65, 'trapper checks its set');
  const tf = scenario({ hole: '7s 7d', board: '7h Kc 2s', street: 'flop', facing: true, betFrac: 0.6 });
  assert.ok((freqs('trapper', tf).call || 0) >= 0.65, 'trapper flats with its set');
  // the draw chaser calls a pot-sized bet with a flush draw (and rarely raises it)
  const dv = scenario({ hole: '9h 8h', board: 'Kh 7h 2c', street: 'flop', betFrac: 1 });
  const dc = freqs('drawchaser', dv);
  assert.ok((dc.call || 0) >= 0.85 && !dc.fold, `draw chaser calls ${JSON.stringify(dc)}`);
  // ... while the nit folds it more often
  assert.ok((freqs('nit', dv).fold || 0) > (freqs('drawchaser', dv).fold || 0));
  // honest never bluffs the river with air
  const hv = scenario({ hole: '4c 3d', board: 'Kh Qs 8c 9d Jh', street: 'river', facing: false });
  assert.equal(freqs('honest', hv).raise || 0, 0, 'honest bluffed');
  // the set miner folds an unimproved small pair to a flop bet
  const sv = scenario({ hole: '4c 4d', board: 'Kh Qs 8c', street: 'flop', betFrac: 0.5 });
  assert.ok((freqs('setminer', sv).fold || 0) >= 0.8, 'set miner folds');
  // the station calls a pair down
  const st = scenario({ hole: '6c 5d', board: 'Kh 6s 2c 9d Jh', street: 'river', betFrac: 0.75 });
  assert.ok((freqs('station', st).call || 0) >= 0.8, 'station calls');
});

/** Sampled decisions (type, tag, reason) of a bot on one view. */
function decisions(botId, view, n = 120, seed = 9) {
  const bot = createBot({ name: botId, botId }, { rng: new RNG(seed), seat: view.seat });
  return Array.from({ length: n }, () => bot.decide(view, {}));
}

// equity and calling bar quoted by a facing-bet reason ("44% equity ..., needs 33%" or "..., price 28%, its style
// calls from 69%"), or null
function quotedBar(reason) {
  const eq = /(\d+)% equity/.exec(reason);
  const bar = /its style calls from (\d+)%/.exec(reason) || /needs (\d+)%/.exec(reason);
  return eq && bar ? { eq: Number(eq[1]), bar: Number(bar[1]), styled: /its style/.test(reason) } : null;
}

const PAIR_SPOTS = [
  { hole: '3c 4d', board: 'Kh 8s 3d 2c Qh', what: 'bottom pair' },
  { hole: '6c 6d', board: 'Kh Qs 8d 2c 9h', what: 'underpair' },
  { hole: '9c Td', board: 'Kh 9s 3d 2c 5h', what: 'second pair' },
  { hole: 'Kc 2d', board: 'Kh 9s 7d Jc 5h', what: 'top pair, weak kicker' },
  { hole: 'Ac 7d', board: '7h Ks Qd Jc 5h', what: 'third pair' },
];

test('BOTS-3 the calling station never folds a pair it made, at any street or bet size', () => {
  for (const s of PAIR_SPOTS) {
    for (const street of ['flop', 'turn', 'river']) {
      for (const betFrac of [0.5, 1, 2]) {
        const f = freqs('station', scenario({ ...s, street, betFrac }), 60);
        assert.ok(!f.fold, `station folds ${s.what} on the ${street} to a ${betFrac}x pot bet: ${JSON.stringify(f)}`);
      }
    }
  }
});

test('BOTS-3 the Pot-Odds Robot calls exactly when its equity vs random hands reaches the price', () => {
  let calls = 0;
  let folds = 0;
  const spots = [...PAIR_SPOTS, { hole: '4c 5d', board: 'Kh Qs 9d 2c 8h', what: 'air' }, { hole: 'Ac 2c', board: 'Kh Qs 9c 3c 7d', what: 'ace high' }, { hole: '8c 9c', board: 'Kc 7s 2c 4d Jh', what: 'flush draw' }];
  for (const s of spots) {
    for (const street of ['flop', 'turn', 'river']) {
      for (const betFrac of [0.33, 0.75, 1.5, 3]) {
        for (const d of decisions('math', scenario({ ...s, street, betFrac }), 30)) {
          if (d.type !== 'call' && d.type !== 'fold') continue;
          const q = quotedBar(d.reason);
          if (!q) continue; // value calls and raises
          assert.ok(!q.styled, `math quotes a style bar: ${d.reason}`);
          assert.match(d.reason, /random hand/, d.reason);
          if (d.type === 'call') calls++, assert.ok(q.eq >= q.bar, `math calls below the price: ${d.reason}`);
          else folds++, assert.ok(q.eq <= q.bar, `math folds at or above the price: ${d.reason}`);
        }
      }
    }
  }
  assert.ok(calls > 20 && folds > 20, `both sides covered: ${calls} calls, ${folds} folds`);
});

test('BOTS-4 fold and call reasons quote the bar the decision used, for every parametric style', () => {
  const ids = ['fish', 'station', 'nitreg', 'trapper', 'setminer', 'tag', 'abc', 'beginner', 'whale', 'nit', 'weaktight', 'lag'];
  const spots = [...PAIR_SPOTS, { hole: 'Ac 2c', board: 'Kh Qs 9c 3c 7d', what: 'ace high' }, { hole: 'Ah Kd', board: 'As 8s 4d 9c 2h', what: 'top pair top kicker' }];
  let checked = 0;
  for (const id of ids) {
    for (const s of spots) {
      for (const street of ['flop', 'river']) {
        for (const betFrac of [0.5, 1.5]) {
          for (const d of decisions(id, scenario({ ...s, street, betFrac }), 12)) {
            if (d.tag !== 'fold' && d.tag !== 'call') continue;
            const q = quotedBar(d.reason);
            if (!q) continue;
            checked++;
            // rounded percentages: allow one point
            if (d.tag === 'fold') assert.ok(q.eq <= q.bar + 1, `${id} folds above its quoted bar: ${d.reason}`);
            else assert.ok(q.eq + 1 >= q.bar, `${id} calls below its quoted bar: ${d.reason}`);
          }
        }
      }
    }
  }
  assert.ok(checked > 200, `checked ${checked}`);
});

test('positions: 9-max seats and heads-up are recognised; sensible bots open the heads-up button wide', () => {
  const g = new Game({ seats: Array.from({ length: 9 }, (_, i) => ({ name: `p${i}` })), smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 4 });
  g.startHand();
  const keys = [];
  while (!g.hand.finished && keys.length < 9) {
    const v = g.viewFor(g.hand.toAct);
    const st = preflopInfo(v);
    keys.push(`${v.position}:${st.key}`);
    g.act(v.legal.toCall > 0 ? { type: 'fold' } : { type: 'check' });
  }
  assert.deepEqual(keys.slice(0, 7), ['UTG:B8', 'UTG+1:B7', 'UTG+2:B6', 'LJ:B5', 'HJ:B4', 'CO:B3', 'BTN:B2']);
  // heads-up: the button is the small blind
  const hu = new Game({ seats: [{ name: 'a' }, { name: 'b' }], smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 1 });
  hu.startHand();
  assert.equal(preflopInfo(hu.viewFor(hu.hand.toAct)).key, 'HU_SB');
  // heads-up button open rate for sensible bots: about 70-85%
  for (const id of ['abc', 'tag', 'gto']) {
    let opens = 0;
    let n = 0;
    const s = new Session({ mode: 'cash', seats: [{ name: 'a', botId: id }, { name: 'b', botId: 'abc' }], smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 12, resetStacks: true }, { botFactory: createBot });
    for (let h = 0; h < 300; h++) {
      s.startHand();
      while (!s.isHandOver()) {
        const seat = s.toAct;
        const v = s.game.viewFor(seat);
        const r = s.botAct();
        if (seat === 0 && v.street === 'preflop' && v.position === 'SB' && !v.events.some((e) => e.type === 'action')) {
          n++;
          if (r.action.type === 'raise') opens++;
        }
      }
    }
    const rate = opens / n;
    assert.ok(rate >= 0.62 && rate <= 0.92, `${id} opens ${(rate * 100).toFixed(0)}% of heads-up buttons`);
  }
  // position width curve: tighter up front, wider on the button
  assert.ok(posWidth(0.25, 'B8', 1) < posWidth(0.25, 'B5', 1) && posWidth(0.25, 'B5', 1) < posWidth(0.25, 'B3', 1) && posWidth(0.25, 'B3', 1) < posWidth(0.25, 'B2', 1));
  assert.equal(posWidth(0.25, 'B8', 0), posWidth(0.25, 'B2', 0));
});

test('push/fold: Nash jams or folds at 15bb or less; jam-or-fold bots never min-raise there', () => {
  const s = new Session({ mode: 'cash', seats: [{ name: 'n', botId: 'nash' }, { name: 'a', botId: 'abc' }], smallBlind: 1, bigBlind: 2, startingStack: 20, seed: 5, resetStacks: true }, { botFactory: createBot });
  let jams = 0;
  let firstIn = 0;
  for (let h = 0; h < 200; h++) {
    s.startHand();
    while (!s.isHandOver()) {
      const seat = s.toAct;
      const v = s.game.viewFor(seat);
      const r = s.botAct();
      if (seat !== 0 || v.street !== 'preflop') continue;
      if (r.action.type === 'raise') assert.equal(r.action.amount, v.legal.maxRaiseTo, 'Nash only jams');
      if (v.position === 'SB' && !v.events.some((e) => e.type === 'action')) {
        firstIn++;
        if (r.action.type === 'raise') jams++;
      }
    }
  }
  const rate = jams / firstIn;
  assert.ok(rate > 0.5 && rate < 0.67, `heads-up 10bb jam rate ${rate.toFixed(3)} (Nash: 58%)`);
  // K2o always jams heads-up at 10bb
  const g = new Game({ seats: [{ name: 'a' }, { name: 'b' }], smallBlind: 1, bigBlind: 2, startingStack: 20, seed: 2 });
  g.startHand();
  const v = g.viewFor(g.hand.toAct);
  v.hole = parseCards('Kd 2c');
  assert.equal(handClass(v.hole[0], v.hole[1]), 'K2o');
  assert.ok(Math.abs((freqs('nash', v, 20).allin || 0) - 1) < 1e-9, 'K2o jams');
});

test('leak trainers: each filter changes exactly its spot', () => {
  const advice = (acts) => ({ actions: acts, reasons: [{ kind: 'x', text: 'base' }], source: 'TEST' });
  const bot = (leak) => ({ def: { leak }, P: {}, seat: 0, mem: { sp: {} } });
  // turn over-fold: fold x2 facing a turn bet, untouched on the flop
  const turn = scenario({ hole: 'Ac 9d', board: 'Kh 8s 3c 2d 5h', street: 'turn', betFrac: 0.7 });
  const a1 = SPECIALS.leak.filter(advice([{ type: 'fold', freq: 0.3 }, { type: 'call', freq: 0.7 }]), turn, bot('turnOverfold'));
  assert.ok(Math.abs(a1.actions[0].freq - 0.6) < 1e-9 && Math.abs(a1.actions[1].freq - 0.4) < 1e-9);
  const flop = scenario({ hole: 'Ac 9d', board: 'Kh 8s 3c', street: 'flop', betFrac: 0.7 });
  assert.equal(SPECIALS.leak.filter(advice([{ type: 'fold', freq: 0.3 }, { type: 'call', freq: 0.7 }]), flop, bot('turnOverfold')).actions[0].freq, 0.3);
  // river passive: no river bets without the nuts
  const river = scenario({ hole: 'Ac 9d', board: 'Kh 8s 3c 2d 5h', street: 'river', facing: false });
  const a2 = SPECIALS.leak.filter(advice([{ type: 'check', freq: 0.4 }, { type: 'bet', to: 30, freq: 0.6 }]), river, bot('riverPassive'));
  assert.equal(a2.actions.find((a) => a.type === 'bet').freq, 0);
  assert.equal(a2.actions.find((a) => a.type === 'check').freq, 1);
  assert.ok(isNuts(parseCards('As Ks'), parseCards('Qs Js Ts 2d 3c')));
  assert.ok(!isNuts(parseCards('Ac Ad'), parseCards('Qs Js Ts 2d 3c')));
});

/** The big blind's view after folds to a button open of `openBB` (6-max) with hole cards set per call. */
function bbVsSteal(openBB = 2.5) {
  const g = new Game({ seats: Array.from({ length: 6 }, (_, i) => ({ name: `p${i}` })), smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 5 });
  g.startHand();
  const pos = (s) => g.viewFor(s).positions[s];
  while (pos(g.hand.toAct) !== 'BTN') g.act({ type: 'fold' });
  g.act({ type: 'raise', amount: openBB * 2 });
  g.act({ type: 'fold' }); // small blind
  assert.equal(pos(g.hand.toAct), 'BB');
  return g.viewFor(g.hand.toAct);
}

const mixFreq = (d, type) => (d.mix || []).filter((a) => a.type === type).reduce((s, a) => s + a.freq, 0);

test('BOTS-2 the big-blind over-folder folds 1.6x as often as Solver-lite vs a steal, weakest hands first', () => {
  const view = bbVsSteal();
  const leak = createBot({ name: 'l', botId: 'leak-bb-overfold' }, { rng: new RNG(1), seat: view.seat });
  const base = createBot({ name: 'g', botId: 'gto' }, { rng: new RNG(1), seat: view.seat });
  let w = 0;
  let fBase = 0;
  let fLeak = 0;
  const byClass = {};
  for (const cls of ALL_CLASSES) {
    const [c1] = combosForClass(cls);
    const v = { ...view, hole: c1.slice() };
    const k = comboCount(cls);
    const fb = mixFreq(base.decide(v, {}), 'fold');
    const dl = leak.decide(v, {});
    const fl = mixFreq(dl, 'fold');
    byClass[cls] = { fb, fl };
    w += k;
    fBase += k * fb;
    fLeak += k * fl;
    if (dl.type !== 'fold') assert.doesNotMatch(dl.reason, /^Leak/, `${cls} ${dl.type} with the leak's reason: ${dl.reason}`);
  }
  const ratio = fLeak / fBase;
  assert.ok(ratio > 1.5 && ratio < 1.7, `fold share ${(fBase / w).toFixed(3)} -> ${(fLeak / w).toFixed(3)} (x${ratio.toFixed(2)})`);
  // the strongest hands still defend exactly as the baseline does; the leak only ever adds folds
  for (const cls of ['AA', 'KK', 'AKs', 'AQo', 'JJ']) assert.ok(Math.abs(byClass[cls].fl - byClass[cls].fb) < 1e-9, cls);
  for (const [cls, r] of Object.entries(byClass)) assert.ok(r.fl >= r.fb - 1e-9, `${cls} folds less with the leak`);
});

test('BOTS-2 the turn over-folder folds its weak bluff-catchers to a turn bet and keeps its strong hands', () => {
  const leakVsBase = (hole, board) => {
    const v = scenario({ hole, board, street: 'turn', betFrac: 0.7 });
    const leak = createBot({ name: 'l', botId: 'leak-turn-overfold' }, { rng: new RNG(1), seat: v.seat });
    const base = createBot({ name: 'g', botId: 'gto' }, { rng: new RNG(1), seat: v.seat });
    return { leak: leak.decide(v, {}), base: base.decide(v, {}) };
  };
  const set = leakVsBase('Kc Kd', 'Kh 8s 3c 2d 5h');
  assert.equal(mixFreq(set.leak, 'fold'), mixFreq(set.base, 'fold'), 'a set is never folded');
  const weak = leakVsBase('Jc Td', 'Kh 8s 3c Jd 5h');
  assert.ok(mixFreq(weak.leak, 'fold') >= Math.min(1, mixFreq(weak.base, 'fold') + 0.4), `second pair: base ${JSON.stringify(weak.base.mix)} leak ${JSON.stringify(weak.leak.mix)}`);
});

// ------------------------------------------------------------------------------------------- dynamic bots

function badBeat(seat, lossBB = 60) {
  return {
    number: 1,
    bigBlind: 2,
    startStacks: [200, 200, 200],
    holes: [parseCards('Ac Ad'), parseCards('Kc Kd'), []],
    board: parseCards('2h 7s 9c Kh 3d'),
    events: [],
    result: { showdown: true, net: seat === 0 ? [-lossBB * 2, lossBB * 2, 0] : [lossBB * 2, -lossBB * 2, 0], won: [0, lossBB * 4, 0], pots: [{ amount: lossBB * 4, eligible: [0, 1], winners: [1], allInEquity: [0.82, 0.18] }] },
  };
}

test('tilt: a bad beat sets the tilter steaming and it plays far looser until it cools down', () => {
  const views = preflopViews(300);
  const bot = createBot({ name: 't', botId: 'tilter' }, { rng: new RNG(3), seat: 0, table: fakeTable() });
  const calm = entryRate(bot, views);
  assert.equal(bot.state.mood, 'calm');
  bot.observe(badBeat(0), fakeTable());
  assert.ok(['full tilt', 'steaming'].includes(bot.state.mood), bot.state.mood);
  assert.match(bot.state.trigger, /bad beat/);
  const tilted = entryRate(bot, views);
  assert.ok(tilted >= calm * 1.6, `calm ${calm.toFixed(2)} tilted ${tilted.toFixed(2)}`);
  // ... and it cools down: 80 quiet hands later it is calm again
  const quiet = { number: 2, bigBlind: 2, startStacks: [200, 200, 200], holes: [[], [], []], board: [], events: [], result: { showdown: false, net: [0, 0, 0], won: [0, 0, 0], pots: [] } };
  for (let i = 0; i < 80; i++) bot.observe(quiet, fakeTable());
  assert.equal(bot.state.mood, 'calm');
  // a normal bot never tilts
  const abc = createBot({ name: 'a', botId: 'abc' }, { rng: new RNG(3), seat: 0 });
  abc.observe(badBeat(0), fakeTable());
  assert.deepEqual(abc.state, {});
});

test('moody: profit protection, chasing, card-dead frustration and the heater', () => {
  const views = preflopViews(300, 33);
  const mk = () => createBot({ name: 'm', botId: 'moody' }, { rng: new RNG(4), seat: 0 });
  const neutral = mk();
  const base = entryRate(neutral, views);
  const set = (b, patch) => {
    const st = b.saveState();
    Object.assign(st.sp.moody, patch);
    b.loadState(st);
    return b;
  };
  const up = set(mk(), { net: 80 });
  assert.equal(up.state.mood, 'protecting');
  const down = set(mk(), { net: -80 });
  assert.equal(down.state.mood, 'stuck');
  assert.ok(entryRate(up, views) < base && base < entryRate(down, views), 'up < neutral < stuck');
  const dead = mk();
  const fold = { number: 1, bigBlind: 2, startStacks: [200, 200], holes: [[], []], board: [], events: [{ type: 'action', street: 'preflop', player: 0, action: 'fold' }], result: { showdown: false, net: [0, 0], won: [0, 0], pots: [] } };
  for (let i = 0; i < 15; i++) dead.observe(fold, fakeTable());
  assert.equal(dead.state.mood, 'frustrated');
  assert.ok(entryRate(dead, views) > base * 1.5);
  const hot = mk();
  const win = { ...fold, result: { showdown: false, net: [50 * 2, -100], won: [100, 0], pots: [] } };
  hot.observe(win, fakeTable());
  assert.equal(hot.state.mood, 'heater');
});

test('grudge: losing a big pot to a player makes it 3-bet that player much more', () => {
  // a 3-handed spot: seat 1 opens, seat 2 folds, the grudge bot (seat 0) faces the raise
  let view = null;
  for (let seed = 1; seed < 50 && !view; seed++) {
    const g = new Game({ seats: [{ name: 'g' }, { name: 'a' }, { name: 'b' }], smallBlind: 1, bigBlind: 2, startingStack: 200, seed });
    g.startHand();
    if (g.hand.toAct !== 1) continue;
    g.act({ type: 'raise', amount: 5 });
    if (g.hand.toAct !== 2) continue;
    g.act({ type: 'fold' });
    if (g.hand.toAct === 0) view = g.viewFor(0);
  }
  assert.ok(view, 'spot found');
  const rates = (bot) => {
    let r = 0;
    const st = bot.rng.getState();
    const N = 400;
    const views = preflopViews(1); // just to reuse the helper's warm-up
    void views;
    for (let i = 0; i < N; i++) {
      // vary the hole cards across the deck
      const v = { ...view, hole: [(i * 7) % 52, (i * 7 + 13 + (i % 3)) % 52] };
      if (v.hole[0] === v.hole[1] || view.board.includes(v.hole[0])) continue;
      bot.rng.setState(st);
      const d = bot.decide(v, {});
      if (d.type === 'raise' || d.type === 'allin') r++;
    }
    return r / N;
  };
  const calm = createBot({ name: 'g', botId: 'grudge' }, { rng: new RNG(8), seat: 0, table: fakeTable() });
  const angry = createBot({ name: 'g', botId: 'grudge' }, { rng: new RNG(8), seat: 0, table: fakeTable() });
  angry.observe(badBeat(0, 60), fakeTable());
  assert.equal(angry.state.grudge, 'b');
  const base = rates(calm);
  const hot = rates(angry);
  assert.ok(hot >= 2 * base && hot > 0.05, `3-bet vs target ${hot.toFixed(3)} vs baseline ${base.toFixed(3)}`);
  // resentment decays 4% per hand
  const quiet = { number: 2, bigBlind: 2, startStacks: [200, 200, 200], holes: [[], [], []], board: [], events: [], result: { showdown: false, net: [0, 0, 0], won: [0, 0, 0], pots: [] } };
  for (let i = 0; i < 120; i++) angry.observe(quiet, fakeTable());
  assert.equal(angry.state.grudge, 'none');
});

test('shapeshifter: changes persona every 40-120 hands and its VPIP moves with it', () => {
  const s = new Session({ mode: 'cash', seats: ['shapeshifter', 'abc', 'abc', 'abc', 'abc', 'abc'].map((x, i) => ({ name: `${x}${i}`, botId: x })), smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 77, resetStacks: true }, { botFactory: createBot });
  const bot = s.bots[0];
  const seg = [];
  for (let h = 0; h < 700; h++) {
    const g = bot._internal.mem.sp.shapeshifter.seg;
    s.startHand();
    s.runBots();
    const rec = s.history[s.history.length - 1];
    const vp = rec.events.some((e) => e.type === 'action' && e.street === 'preflop' && e.player === 0 && (e.action === 'call' || e.action === 'raise'));
    (seg[g] = seg[g] || { persona: bot._internal.mem.sp.shapeshifter.persona, n: 0, k: 0 }).n++;
    if (vp) seg[g].k++;
  }
  const m = bot._internal.mem.sp.shapeshifter;
  assert.ok(m.seg >= 4, `${m.seg} switches`);
  assert.ok(new Set(seg.filter(Boolean).map((x) => x.persona)).size >= 3, 'several personas');
  const rates = seg.filter((x) => x && x.n >= 30).map((x) => x.k / x.n);
  assert.ok(Math.max(...rates) - Math.min(...rates) >= 0.15, `segment VPIPs ${rates.map((r) => r.toFixed(2))}`);
  assert.equal(typeof bot.state.gear, 'number');
  assert.ok(bot.state.reveal && typeof bot.state.reveal.persona === 'string', 'persona only under reveal');
});

test('mirror: copies the hero\'s style from its tracked stats', () => {
  const s = new Session({ mode: 'cash', seats: [{ name: 'mirror', botId: 'mirror' }, { name: 'hero', human: true }, ...['abc', 'abc', 'abc', 'abc'].map((x, i) => ({ name: `${x}${i}`, botId: x }))], smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 9, resetStacks: true }, { botFactory: createBot });
  const hero = createBot({ name: 'h', botId: 'station' }, { rng: new RNG(1), seat: 1 });
  for (let h = 0; h < 160; h++) {
    s.startHand();
    while (!s.isHandOver()) {
      if (s.isHumanTurn()) {
        const v = s.game.viewFor(1);
        const d = hero.decide(v, s.botContext(1));
        s.humanAct(d.type === 'raise' || d.type === 'allin' ? { type: 'raise', amount: d.amount } : { type: d.type });
      } else s.botAct();
    }
  }
  const st = s.bots[0].state;
  assert.equal(st.copying, 'your style');
  assert.ok(st.vpip >= 35, `copied hero VPIP ${st.vpip}`);
  assert.ok(s.bots[0].params && s.bots[0]._internal.mem.sp.mirror.params.vpip >= 0.3, 'mirror loosened up');
});

/** The mirror's play from hand `from` on, against a "human" seat driven by a catalogue bot's decisions. */
function mirrorAgainst(heroBotId, hands = 450, from = 100) {
  const s = new Session({ mode: 'cash', seats: [{ name: 'mirror', botId: 'mirror' }, { name: 'hero', human: true }, ...['abc', 'abc', 'tag', 'abc'].map((x, i) => ({ name: `${x}${i}`, botId: x }))], smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 9, resetStacks: true }, { botFactory: createBot });
  const hero = createBot({ name: 'h', botId: heroBotId }, { rng: new RNG(1), seat: 1 });
  let at = null;
  for (let h = 0; h < hands; h++) {
    if (h === from) at = { ...s.tracker.players[0] };
    s.startHand();
    while (!s.isHandOver()) {
      if (s.isHumanTurn()) {
        const d = hero.decide(s.game.viewFor(1), s.botContext(1));
        s.humanAct(d.type === 'raise' || d.type === 'allin' ? { type: 'raise', amount: d.amount } : { type: d.type });
      } else s.botAct();
    }
  }
  const end = s.tracker.players[0];
  const d = (k) => end[k] - at[k];
  return { vpip: (100 * d('vpip')) / d('hands'), af: d('aggr') / Math.max(1, d('calls')), ftb: (100 * d('foldedToBet')) / Math.max(1, d('facedBet')), wtsd: (100 * d('wtsd')) / Math.max(1, d('sawFlop')) };
}

test('BOTS-6 the mirror copies postflop style the right way round: a caller is mirrored as a caller, a nit folds', () => {
  const station = mirrorAgainst('station');
  const maniac = mirrorAgainst('maniac');
  const nit = mirrorAgainst('nit');
  const f = (m) => `VPIP ${m.vpip.toFixed(0)} AF ${m.af.toFixed(2)} FtB ${m.ftb.toFixed(0)} WTSD ${m.wtsd.toFixed(0)}`;
  const all = `station hero -> ${f(station)}; maniac hero -> ${f(maniac)}; nit hero -> ${f(nit)}`;
  assert.ok(station.af < 1.2 && station.af < maniac.af - 0.3, `a passive hero is mirrored passively: ${all}`);
  assert.ok(station.ftb < nit.ftb - 10, `a hero who never folds is mirrored as one who folds less: ${all}`);
  assert.ok(station.wtsd > nit.wtsd + 8, `... and who goes to showdown more: ${all}`);
  assert.ok(station.vpip > nit.vpip + 15 && maniac.vpip > nit.vpip + 15, `loose heroes are mirrored loose: ${all}`);
  // its postflop sliders are the copied numbers themselves: no borrowed calibration shift
  const cal = smoothCalibration({ ...paramsFor(getBot('abc')), vpip: 0.6, pfr: 0.06, callMargin: -0.17 }, { neutralPostflop: true });
  assert.equal(cal.a, 1);
  assert.equal(cal.c, 0);
});

test('BOTS-7 custom bots: smooth calibration, and the call slider only ever makes it fold more', () => {
  const abc = paramsFor(getBot('abc'));
  // an untouched copy keeps its template's calibration; knobs borrowed for a parameter set move smoothly with it
  const copy = createBot({ name: 'c', botId: 'abc', bot: { base: 'abc', params: {}, name: 'c' } }, { rng: new RNG(1), seat: 0 });
  assert.deepEqual({ ...copy.calibration, from: undefined }, { ...createBot({ name: 'a', botId: 'abc' }, { rng: new RNG(1), seat: 0 }).calibration, from: undefined });
  let prev = null;
  for (let x = -0.3; x <= 0.1001; x += 0.01) {
    const cal = smoothCalibration({ ...abc, vpip: 0.45, pfr: 0.06, limp: 0.7, callMargin: Math.round(x * 100) / 100 });
    assert.ok(Math.abs(cal.c) <= 0.08 + 1e-9, `borrowed call shift capped: ${cal.c}`);
    if (prev) for (const k of ['v', 'p', 'a']) assert.ok(Math.abs(Math.log(cal[k] / prev[k])) < 0.25, `${k} jumps from ${prev[k]} to ${cal[k]} at callMargin ${x.toFixed(2)}`);
    prev = cal;
  }
  // played out: fold-to-bet rises with the slider and VPIP does not move with it
  const play = (callMargin) => {
    const seats = [{ name: 'c', botId: 'abc', bot: { base: 'abc', params: { vpip: 0.45, pfr: 0.06, limp: 0.7, callMargin }, name: 'sweep' } }, ...['abc', 'tag', 'lag', 'abc', 'fish'].map((id, i) => ({ name: `${id}${i}`, botId: id }))];
    const s = new Session({ mode: 'cash', seats, smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 5, resetStacks: true }, { botFactory: createBot });
    for (let h = 0; h < 900; h++) {
      s.startHand();
      s.runBots();
    }
    // an edited copy keeps its template's knobs (tests/fix-review2-botsa.test.js): the slider alone moves the bar
    assert.equal(s.bots[0].calibration.c, CALIBRATION.abc.c, 'an edited calling slider keeps the call shift of its template');
    assert.equal(s.bots[0].calibration.a, CALIBRATION.abc.a);
    const t = s.tracker.tendencies(0);
    return { ftb: 100 * t.ftb.p, vpip: 100 * t.vpip.p };
  };
  const r = [-0.3, -0.15, 0, 0.1].map(play);
  const txt = r.map((x) => `${x.ftb.toFixed(0)}% (VPIP ${x.vpip.toFixed(0)})`).join(' -> ');
  for (let i = 0; i + 1 < r.length; i++) assert.ok(r[i + 1].ftb > r[i].ftb + 4, `fold-to-bet must rise with the call slider: ${txt}`);
  assert.ok(Math.max(...r.map((x) => x.vpip)) - Math.min(...r.map((x) => x.vpip)) < 7, `VPIP moves with the call slider: ${txt}`);
});

test('BOTS-5 custom bots on near-optimal templates: an untouched copy is the template, edited sliders take effect', async () => {
  const { effectiveParams, estimateFingerprint, playedParams } = await import('../src/ui/botbuilder.js');
  // the builder snaps sliders to their steps: that alone must never count as an edit
  for (const b of BOTS) {
    const def = resolveDef({ name: 'x', botId: b.id, bot: { base: b.id, params: effectiveParams(b), name: 'x' } });
    assert.equal(paramsHash(paramsFor(def)), paramsHash(paramsFor(b)), `${b.id}: untouched copy changed its params`);
    assert.equal(def.engine, b.engine, `${b.id}: untouched copy changed engine`);
    assert.equal(def.special, b.special, `${b.id}: untouched copy lost its special logic`);
  }
  // an edited Solver-lite: Skill drops to 0 and the sliders play
  const gto = getBot('gto');
  const wild = { ...effectiveParams(gto), vpip: 0.9, pfr: 0.6, bluff: 0.9, aggr: 1 };
  const def = resolveDef({ name: 'x', botId: 'gto', bot: { base: 'gto', params: wild, name: 'wild' } });
  assert.equal(def.engine, 'policy');
  assert.equal(def.params.skill, 0);
  const views = preflopViews(200);
  const base = entryRate(createBot({ name: 'g', botId: 'gto' }, { rng: new RNG(3), seat: 0 }), views);
  const custom = entryRate(createBot({ name: 'w', botId: 'gto', bot: { base: 'gto', params: wild, name: 'wild' } }, { rng: new RNG(3), seat: 0 }), views);
  assert.ok(custom > base + 0.25, `edited sliders must change its play: enters ${custom.toFixed(2)} vs Solver-lite ${base.toFixed(2)}`);
  // the builder preview shows what will be played (this copy plays VPIP 76 on the standard test table)
  assert.equal(playedParams(gto, wild).skill, 0);
  assert.ok(estimateFingerprint(playedParams(gto, wild), gto).vpip > 65);
  const fpCopy = estimateFingerprint(playedParams(gto, effectiveParams(gto)), gto);
  assert.ok(fpCopy.vpip >= gto.fingerprint.vpip[0] && fpCopy.vpip <= gto.fingerprint.vpip[1], `an untouched copy previews as Solver-lite: VPIP ${fpCopy.vpip}`);
  // with Skill below 100% the near-optimal share keeps the template's special logic (the leak)
  const leaky = resolveDef({ name: 'x', botId: 'leak-river-passive', bot: { base: 'leak-river-passive', params: { ...effectiveParams(getBot('leak-river-passive')), vpip: 0.4, skill: 0.8 }, name: 'l' } });
  assert.equal(leaky.special, 'leak');
  assert.equal(leaky.params.skill, 0.8);
  assert.equal(leaky.advisorBase, true);
});

test('the Learner reads the hero and counters only on solid evidence', () => {
  const learner = SPECIALS.adaptive;
  const bot = { P: { adapt: 0.8 }, seat: 0, table: { hero: 1 }, mem: { hands: 0, sp: { adaptive: learner.init() } } };
  // hero folds to the opener's flop c-bet every time
  const cbetFold = { number: 1, positions: { 0: 'SB', 1: 'BB' }, events: [{ type: 'action', street: 'preflop', player: 0, action: 'raise' }, { type: 'action', street: 'preflop', player: 1, action: 'call' }, { type: 'action', street: 'flop', player: 1, action: 'check' }, { type: 'action', street: 'flop', player: 0, action: 'bet' }, { type: 'action', street: 'flop', player: 1, action: 'fold' }] };
  for (let i = 0; i < 6; i++) learner.observe(cbetFold, bot, { hero: 1 });
  assert.equal(learner.state(bot).reads, 0, 'no read on 6 hands');
  for (let i = 0; i < 40; i++) learner.observe(cbetFold, bot, { hero: 1 });
  const st = learner.state(bot);
  assert.ok(st.reads >= 1 && st.learned.some((r) => r.stat === 'foldCbet'), JSON.stringify(st));
  // the counter: as the preflop raiser, heads-up, checked to on the flop -> c-bet (almost) always
  const g = new Game({ seats: [{ name: 'L' }, { name: 'H' }], smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 3 });
  g.startHand();
  // make seat 0 the button (preflop raiser) if needed
  let tries = 0;
  while (g.hand.sb !== 0 && tries++ < 5) {
    while (!g.hand.finished) g.act({ type: 'fold' });
    g.startHand();
  }
  g.act({ type: 'raise', amount: 6 });
  g.act({ type: 'call' });
  g.act({ type: 'check' });
  const v = g.viewFor(0);
  const adv = { actions: [{ type: 'check', freq: 0.55 }, { type: 'bet', to: 6, freq: 0.45 }], reasons: [] };
  const out = learner.filter(adv, v, bot, { hero: 1 });
  assert.ok(out.actions.find((a) => a.type === 'bet').freq >= 0.85, JSON.stringify(out.actions));
  assert.match(out.reasons[0].text, /c-bet/);
});

// ------------------------------------------------------------------------------------------- undo and determinism

test('saveState/loadState: stateful bots replay the same decisions after a rewind', () => {
  for (const id of ['tilter', 'moody', 'grudge', 'mirror', 'shapeshifter', 'lag', 'adaptive']) {
    const s = new Session({ mode: 'cash', seats: [{ name: id, botId: id }, { name: 'hero', human: true }, ...['maniac', 'station', 'abc', 'lag'].map((x, i) => ({ name: `${x}${i}`, botId: x }))], smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 15, resetStacks: true }, { botFactory: createBot });
    const hero = createBot({ name: 'h', botId: 'fish' }, { rng: new RNG(2), seat: 1 });
    const bot = s.bots[0];
    const views = [];
    const play = (n) => {
      for (let h = 0; h < n; h++) {
        s.startHand();
        while (!s.isHandOver()) {
          if (s.isHumanTurn()) {
            const v = s.game.viewFor(1);
            const d = hero.decide(v, s.botContext(1));
            s.humanAct(d.type === 'raise' || d.type === 'allin' ? { type: 'raise', amount: d.amount } : { type: d.type });
            continue;
          }
          if (s.toAct === 0 && views.length < 40) views.push(s.game.viewFor(0));
          s.botAct();
        }
      }
    };
    play(70);
    const saved = bot.saveState();
    const rngState = bot.rng.getState();
    const tracker = s.tracker.saveState();
    const ctx = { ...s.botContext(0), history: s.publicHistory.slice() };
    const decideAll = () =>
      views.map((v) => {
        bot.rng.setState(rngState);
        const d = bot.decide(v, ctx);
        return `${d.type}:${d.amount ?? ''}:${d.reason}`;
      });
    const before = decideAll();
    play(90);
    s.tracker.loadState(tracker);
    assert.notDeepEqual(bot.saveState(), saved, `${id} memory unchanged after 90 hands`);
    bot.loadState(saved);
    assert.deepEqual(decideAll(), before, `${id} decisions differ after loadState`);
    assert.deepEqual(JSON.parse(JSON.stringify(bot.state)), bot.state, `${id} state is plain data`);
  }
});

test('determinism: the same seeded session replays identically', () => {
  const ids = ['tilter', 'shapeshifter', 'random', 'whale', 'moody', 'grudge', 'lag', 'limp-shover'];
  const run = () => {
    const s = new Session({ mode: 'cash', seats: ids.map((x, i) => ({ name: `${x}${i}`, botId: x })), smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 99, autoRebuy: true }, { botFactory: createBot });
    for (let h = 0; h < 150; h++) {
      s.startHand();
      s.runBots();
    }
    return JSON.stringify(s.history.map((r) => [r.events, r.decisions.map((d) => [d.seat, d.action, d.reason])]));
  };
  assert.equal(run(), run());
});

// Advisor-driven bots seed their private randomness (flop runout samples, tie-breaks) from the hand NUMBER, the board
// and the action count, never from view.handId, which embeds the engine's process-wide game counter: a second session
// in the same process gets other handIds and must still replay the same history.
test('determinism: advisor-driven bots replay identically in a later session of the same process', () => {
  const ids = ['gto', 'shark', 'adaptive', 'tag'];
  const run = () => {
    const s = new Session({ mode: 'cash', seats: ids.map((x, i) => ({ name: `${x}${i}`, botId: x })), smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 4242, autoRebuy: true }, { botFactory: createBot });
    for (let h = 0; h < 16; h++) {
      s.startHand();
      s.runBots();
    }
    return { gameId: s.game.id, sig: JSON.stringify(s.history.map((r) => [r.events, r.decisions.map((d) => [d.seat, d.action, d.reason])])) };
  };
  const a = run();
  const b = run();
  assert.notEqual(b.gameId, a.gameId, 'the second session has another game id, so other handIds');
  assert.ok(a.sig.includes('"flop"'), 'the sample reaches postflop streets');
  assert.equal(b.sig, a.sig);
});

// ------------------------------------------------------------------------------------------- measured fingerprints

// Pass rule (scripts/sim-bots.js checkFingerprint): the 95% interval of every proportion (Wilson)
// and extra must intersect the catalogue range. AF must lie inside its range widened by its hand-level SE: one SE in
// the calibration (5000-hand samples, kept by `calibrate-bots.js --verify`), 1.96 SE here, where each bot plays 1500 hands.
test('fingerprints: every parametric and special bot lands in its catalogue ranges on the STT', async () => {
  const M = await measuredFingerprints();
  const out = [];
  const f = (x) => (Number.isFinite(x) ? Number(x.toFixed(2)) : x);
  for (const id of FINGERPRINTED) {
    for (const c of checkFingerprint(getBot(id), M[id], { afZ: 1.96 })) {
      if (!c.ok) out.push(`${id}.${c.key}=${f(c.value)} (interval ${c.ci ? c.ci.map(f).join('..') : '-'}) outside [${c.range}]`);
    }
  }
  assert.deepEqual(out, []);
});

// The optimal-tier ranges are set from measured advisor play (5000 hands); this short sample guards against drift
// in the advisor (src/strategy) that would make the catalogue description wrong.
test('fingerprints: the advisor-driven Solver-lite and Nash shover match their measured catalogue ranges', async () => {
  const M = await measuredAdvisorFingerprints();
  const out = [];
  for (const id of ['gto', 'nash']) {
    for (const c of checkFingerprint(getBot(id), M[id], { afZ: 1.96 })) if (!c.ok) out.push(`${id}.${c.key}=${c.value} (interval ${c.ci}) outside [${c.range}]`);
  }
  assert.deepEqual(out, []);
});

test('fingerprints: style orderings hold', async () => {
  const M = await measuredFingerprints();
  const order = (key, ids) => {
    for (let i = 0; i + 1 < ids.length; i++) assert.ok(M[ids[i]][key] > M[ids[i + 1]][key], `${key}: ${ids[i]} (${M[ids[i]][key].toFixed(2)}) > ${ids[i + 1]} (${M[ids[i + 1]][key].toFixed(2)})`);
  };
  order('vpip', ['whale', 'maniac', 'station', 'fish', 'lag', 'tag', 'nitreg', 'nit']);
  order('pfr', ['maniac', 'lag', 'tag', 'fish', 'station']);
  order('af', ['maniac', 'lag', 'fish', 'station']);
  order('af', ['maniac', 'tag', 'fish']);
  // LAG vs TAG: the hand-level standard error of their AF difference is about 1 at 1500 hands, so a strict order is
  // a coin flip (z = +0.08 on this seed before the bots' random streams were re-derived): LAG must not be
  // significantly less aggressive than TAG
  const zAf = (M.lag.af - M.tag.af) / Math.hypot(M.lag.afSE, M.tag.afSE);
  assert.ok(zAf > -1.96, `af: lag (${M.lag.af.toFixed(2)}) not below tag (${M.tag.af.toFixed(2)}) beyond sampling error (z ${zAf.toFixed(2)})`);
  // The first draft also asked for TAG > weak-tight here; on the STT a passive player reaches showdown whenever the
  // field checks behind, so weak-tight's WTSD is not below the TAG's (see CATALOGUE_NOTES) - its fold-to-bet is high
  order('wtsd', ['callbot', 'station', 'fish', 'tag']);
  assert.ok(M.random.vpip > 50 && M.random.pfr > 25, 'random plays most hands');
});

test('performance: parametric decisions are fast (p95 < 10 ms)', async () => {
  const M = await measuredFingerprints();
  for (const id of FINGERPRINTED) assert.ok(M[id].p95 < 10, `${id} p95 ${M[id].p95.toFixed(2)} ms`);
});

test('scenarios: STT extras for sizing and position styles', async () => {
  const M = await measuredFingerprints();
  assert.ok(M.minraiser.minRaiseShare >= 80, `minraiser ${M.minraiser.minRaiseShare}`);
  assert.ok(M.beginner.sizeStrengthCorr > 0.35, `beginner bets bigger when strong ${M.beginner.sizeStrengthCorr}`);
  assert.ok(M.hollywood.sizeStrengthCorr < -0.25, `hollywood reverses ${M.hollywood.sizeStrengthCorr}`);
  assert.ok(M.donk.donk >= 30, `donk leads ${M.donk.donk}`);
  assert.ok(M.overbettor.meanBetPot >= 100, `overbettor ${M.overbettor.meanBetPot}`);
  assert.ok(M.punter.allInRaiseShare >= 65 && M.jambot.allInRaiseShare >= 99, 'jammers jam');
  assert.ok(M.fish.limpShare >= 55 && M.limper.limpShare >= 65, 'limpers limp');
  assert.ok(M.posblind.rfiUtgBtnRatio > 0.7 && M.abc.rfiUtgBtnRatio < 0.6, `position-blind ${M.posblind.rfiUtgBtnRatio} vs ABC ${M.abc.rfiUtgBtnRatio}`);
});
