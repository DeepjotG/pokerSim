// Regressions for the second review of the bots: timing tells that pace the bots (BOTS-7), the builder note and card
// that say what a saved copy will play (BOTS-8, BOTS-9), the Mirror reading a raise-or-fold hero (BOTS-10), the
// Overbets slider step and older saved bots (BOTS-11), and the README's counts (BOTS-4, BOTS-7).
//
// Modules are imported as namespaces so that a helper missing on older code fails its own test, not the whole file.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Session } from '../src/game/session.js';
import { RNG } from '../src/core/rng.js';
import { BOTS, PARAMS, getBot, paramsFor } from '../src/bots/catalog.js';
import * as catalog from '../src/bots/catalog.js';
import { createBot, resolveDef, paramsHash, calibrationOf } from '../src/bots/brain.js';
import * as policy from '../src/bots/policy.js';
import { SPECIALS } from '../src/bots/special.js';
import * as controller from '../src/ui/controller.js';
import * as bb from '../src/ui/botbuilder.js';
import { Room } from '../src/net/room.js';
import { sanitizeRoomRequest, PROTOCOL_VERSION } from '../src/net/protocol.js';

const SIX = (first) => [first, ...['abc', 'tag', 'fish', 'station', 'maniac'].map((id, i) => ({ name: `${id}${i}`, botId: id }))];
const STRONG = new Set(['value', 'raise-value', 'slowplay', 'xr-value', 'open', '3bet', '4bet']); // policy.js thinkTime

/** Manual scheduler (time-ordered); `onSchedule(ms)` sees every delay asked for. */
function manualScheduler() {
  let q = [];
  let id = 0;
  let now = 1_000_000;
  const api = {
    onSchedule: null,
    schedule(fn, ms) {
      if (api.onSchedule) api.onSchedule(ms);
      const t = { id: ++id, at: now + Math.max(0, Number(ms) || 0), fn };
      q.push(t);
      return t.id;
    },
    cancel(tid) {
      q = q.filter((t) => t.id !== tid);
    },
    runNext() {
      if (!q.length) return false;
      q.sort((a, b) => a.at - b.at || a.id - b.id);
      const t = q.shift();
      now = t.at;
      t.fn();
      return true;
    },
    runUntil(pred, max = 2_000_000) {
      while (!pred() && max-- > 0) if (!api.runNext()) break;
      return pred();
    },
    get now() {
      return now;
    },
  };
  return api;
}

/** A createBot whose decisions carry no timing tell (the same bots "without tells"). */
const withoutTells = (cfg, ctx) => {
  const b = createBot(cfg, ctx);
  const decide = b.decide;
  b.decide = (v, c) => {
    const d = decide(v, c);
    if (d) delete d.thinkMs;
    return d;
  };
  return b;
};

/** Cards and actions of every hand played (what "the same game" means). */
const transcript = (history) => history.map((r) => `${r.holes.flat().join(',')}|${r.board.join(',')}|${r.decisions.map((d) => `${d.seat}${d.action.type}${d.action.amount ?? ''}`).join(' ')}`);

// ------------------------------------------------------------------ BOTS-7 timing tells

test('BOTS-7 tellScale: steady tempo 1, a tell stretches or shortens it within 0.4x - 2.5x', () => {
  const { tellScale } = policy;
  assert.equal(typeof tellScale, 'function', 'policy.tellScale');
  for (const t of [null, undefined, NaN, 0, -5]) assert.equal(tellScale(t), 1, `no tell: ${t}`);
  assert.equal(tellScale(1100), 1, 'a decision that tells nothing');
  assert.ok(Math.abs(tellScale(1870) - 1.7) < 1e-9 && Math.abs(tellScale(330) - 0.4) < 1e-9);
  assert.equal(tellScale(250), 0.4, 'never faster than 0.4x');
  assert.equal(tellScale(1e6), 2.5, 'never slower than 2.5x');
  for (let t = 100; t < 4000; t += 50) assert.ok(tellScale(t + 50) >= tellScale(t), 'monotonic');
});

test('BOTS-7 botDelayMs: the speed setting times the tell; Instant stays 0; raise wars compressed', () => {
  const { botDelayMs, SPEEDS } = controller;
  assert.equal(typeof botDelayMs, 'function', 'controller.botDelayMs');
  for (const speed of ['normal', 'fast', 'turbo', 'slow']) {
    assert.equal(botDelayMs(speed), SPEEDS[speed], `${speed} without a tell`);
    assert.equal(botDelayMs(speed, { thinkMs: 1870 }), Math.round(SPEEDS[speed] * 1.7), `${speed}, slow tell`);
    assert.equal(botDelayMs(speed, { thinkMs: 330 }), Math.round(SPEEDS[speed] * 0.4), `${speed}, fast tell`);
  }
  for (const thinkMs of [null, 330, 1870, 3000]) assert.equal(botDelayMs('instant', { thinkMs }), 0, 'Instant has no delay to pace');
  assert.equal(botDelayMs('realistic', { random: () => 0.5 }), 1350);
  assert.equal(botDelayMs('realistic', { random: () => 0.5, thinkMs: 1870 }), Math.round(1350 * 1.7));
  assert.equal(botDelayMs('normal', { raises: 12 }), Math.round(650 * 0.125), 'a raise war is compressed');
  assert.equal(botDelayMs('bogus'), SPEEDS.normal);
});

/** A Controller game at `speed` (spectating), with the delay asked for before each bot action and its decision. */
function controllerGame(seats, { speed = 'normal', hands = 40, seed = 4, api = null } = {}) {
  const sch = manualScheduler();
  const c = new controller.Controller({ scheduler: sch, settings: { speed, autoDealDelay: 1000 }, api });
  const acts = [];
  let turn = null;
  c.on('botTurn', ({ seat }) => {
    turn = { seat, raises: c.session.hand.raisesThisStreet };
  });
  // the first delay asked for after 'botTurn' is the bot's think time (no spectator advice here)
  sch.onSchedule = (ms) => {
    if (turn && turn.delay === undefined) turn.delay = ms;
  };
  c.on('action', ({ rec, human }) => {
    if (human || !turn) return;
    const d = c.session.decisions[c.session.decisions.length - 1];
    acts.push({ seat: rec.seat, delay: turn.delay, raises: turn.raises, tag: d.tag, type: d.action.type });
    turn = null;
  });
  c.newGame({ mode: 'cash', seats, smallBlind: 1, bigBlind: 2, startingStack: 200, seed, resetStacks: true });
  assert.ok(sch.runUntil(() => c.session.handsPlayed >= hands), 'the game runs');
  return { c, acts };
}

test('BOTS-7 single player: the Nervous beginner is slow with big hands, the Hollywood actor fast; others keep their tempo', () => {
  const seats = [{ name: 'Beginner', botId: 'beginner' }, { name: 'Hollywood', botId: 'hollywood' }, { name: 'ABC', botId: 'abc' }, { name: 'Fish', botId: 'fish' }, { name: 'TAG', botId: 'tag' }, { name: 'Station', botId: 'station' }];
  const { acts } = controllerGame(seats, { hands: 60 });
  const calm = acts.filter((a) => a.raises < 6);
  const by = (seat, f) => calm.filter((a) => a.seat === seat && f(a)).map((a) => a.delay);
  const strong = (a) => STRONG.has(a.tag);
  const quiet = (a) => !STRONG.has(a.tag) && (a.type === 'fold' || a.type === 'check'); // a slow-play check is strong
  // catalogue: tells +1 = slow with big hands (Nervous beginner), -1 = fast with big hands (Hollywood actor)
  assert.ok(by(0, strong).length >= 5 && by(0, quiet).length >= 20, `beginner sample ${by(0, strong).length} / ${by(0, quiet).length}`);
  assert.deepEqual([...new Set(by(0, strong))], [1105], 'beginner, strong: 1.7x');
  assert.deepEqual([...new Set(by(0, quiet))], [260], 'beginner, fold or check: 0.4x');
  assert.ok(by(1, strong).length >= 5, `hollywood sample ${by(1, strong).length}`);
  assert.deepEqual([...new Set(by(1, strong))], [260], 'hollywood, strong: 0.4x');
  assert.deepEqual([...new Set(by(1, quiet))], [1105], 'hollywood, fold or check: 1.7x');
  for (const seat of [2, 3, 4, 5]) assert.deepEqual([...new Set(by(seat, () => true))], [650], `seat ${seat} has no tell: a steady 650 ms`);
});

test('BOTS-7 single player: the same seeded game, cards and actions, with tells, without tells and without a table', () => {
  const seats = [{ name: 'Beginner', botId: 'beginner' }, { name: 'Hollywood', botId: 'hollywood' }, { name: 'Solver', botId: 'gto' }, { name: 'Fish', botId: 'fish' }, { name: 'Mirror', botId: 'mirror' }, { name: 'Station', botId: 'station' }];
  const a = controllerGame(seats, { hands: 25, seed: 9 });
  const b = controllerGame(seats, { hands: 25, seed: 9, api: { createBot: withoutTells } });
  const s = new Session({ mode: 'cash', seats, smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 9, resetStacks: true }, { botFactory: createBot });
  for (let h = 0; h < 25; h++) {
    s.startHand();
    s.runBots();
  }
  const ta = transcript(a.c.session.history.slice(0, 25));
  assert.deepEqual(ta, transcript(b.c.session.history.slice(0, 25)), 'tells change nothing but the pace');
  assert.deepEqual(ta, transcript(s.history), 'the controller plays the game a bare session plays');
  assert.ok(new Set(a.acts.filter((x) => x.seat === 0).map((x) => x.delay)).size > 1, 'with tells the beginner is paced by its hands');
  assert.deepEqual([...new Set(b.acts.filter((x) => x.raises < 6).map((x) => x.delay))], [650], 'without tells every bot keeps 650 ms');
  // Instant: no delays at all, the same game
  const i = controllerGame(seats, { hands: 25, seed: 9, speed: 'instant' });
  assert.deepEqual(transcript(i.c.session.history.slice(0, 25)), ta);
  assert.deepEqual([...new Set(i.acts.map((x) => x.delay))], [0]);
});

test('BOTS-7 a take-back after a bot has decided: the retried line is played as if the first one never happened', () => {
  // A: the hero calls, the next bot decides (its tell would pace it), the hero takes the call back and raises instead.
  // B: the same seeded game where the hero raises straight away. The rest of the hand must be the same.
  const seats = [{ name: 'You', human: true }, { name: 'Beginner', botId: 'beginner' }, { name: 'Hollywood', botId: 'hollywood' }, { name: 'Solver', botId: 'gto' }];
  const cfg = { mode: 'cash', seats, smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 12, resetStacks: true };
  const a = new Session(cfg, { botFactory: createBot });
  const b = new Session(cfg, { botFactory: createBot });
  let compared = 0;
  for (let h = 0; h < 40; h++) {
    for (const s of [a, b]) {
      s.startHand();
      s.runBots();
    }
    let retried = false;
    while (!a.isHandOver()) {
      const L = a.game.viewFor(a.hero).legal;
      const first = L.toCall > 0 ? { type: 'call' } : { type: 'check' };
      const second = L.canRaise ? { type: 'raise', amount: L.minRaiseTo } : L.toCall > 0 ? { type: 'fold' } : { type: 'check' };
      if (!retried) {
        const snap = a.snapshot();
        a.humanAct(first);
        if (!a.isHandOver() && !a.isHumanTurn()) {
          a.botThinkMs(); // the bot to act decides now
          a.restore(snap);
          a.humanAct(second);
          b.humanAct(second);
          retried = true;
          compared++;
        } else {
          b.humanAct(first);
        }
      } else {
        a.humanAct(first);
        b.humanAct(first);
      }
      a.runBots();
      b.runBots();
    }
    assert.ok(b.isHandOver());
    assert.deepEqual(transcript(a.history.slice(-1)), transcript(b.history.slice(-1)), `hand ${h + 1}`);
  }
  assert.ok(compared >= 10, `take-backs compared: ${compared}`);
});

/** A hosted table: the host checks or folds every turn; bots at the other seats. */
function hostedTable(botIds, { seed = 3, hide = false, createBot: cb = null, decideMs = 0, botSpeed = 'normal' } = {}) {
  const req = sanitizeRoomRequest({ name: 'Hana', cfg: { mode: 'cash', seats: [{ human: true }, { open: true }, ...botIds.map((id) => ({ name: id, botId: id }))], smallBlind: 1, bigBlind: 2, startingStack: 200 }, options: { timer: 0, botSpeed, hideBotTypes: hide } });
  assert.ok(req.ok, req.text);
  const sch = manualScheduler();
  let spent = 0; // a fake clock that moves while a bot decides (decideMs per decision)
  const make = (cfg, ctx) => {
    const b = (cb || createBot)(cfg, ctx);
    const decide = b.decide;
    b.decide = (v, c) => {
      spent += decideMs;
      return decide(v, c);
    };
    return b;
  };
  const logs = [];
  const room = new Room({ code: 'TEST23', cfg: req.cfg, options: req.options, hostName: req.hostName, scheduler: sch, now: () => sch.now + spent, rng: new RNG(seed), createBot: make, pace: 1, log: (...a) => logs.push(a.join(' ')) });
  const msgs = [];
  const thinks = [];
  let botTurn = null;
  const host = {
    id: 'host#1',
    send(m) {
      const x = JSON.parse(JSON.stringify(m));
      msgs.push(x);
      if (x.t === 'turn' && x.seat !== 0) botTurn = { seat: x.seat };
      if (x.t === 'yourTurn') sch.schedule(() => room.onMessage(host, { t: 'act', turn: x.turn, action: { type: x.legal.toCall > 0 ? 'fold' : 'check' } }), 0);
      if (x.t === 'action' && !x.human && botTurn) {
        const d = room.session.decisions[room.session.decisions.length - 1];
        thinks.push({ ...botTurn, tag: d.tag, type: d.action.type, raises: botTurn.raises });
        botTurn = null;
      }
    },
    close() {},
  };
  // the first delay asked for after a bot's 'turn' is its think time
  sch.onSchedule = (ms) => {
    if (botTurn && botTurn.delay === undefined) {
      botTurn.delay = ms;
      botTurn.raises = room.session.hand.raisesThisStreet;
    }
  };
  room.addClient(host);
  room.onMessage(host, { t: 'hello', v: PROTOCOL_VERSION, room: 'TEST23', token: room.hostToken });
  room.onMessage(host, { t: 'start' });
  return { room, sch, msgs, thinks, logs };
}

test('BOTS-7 hosted table: the timing tell paces the bot, one RNG draw per think, the same cards and actions without tells', () => {
  const ids = ['beginner', 'hollywood', 'abc', 'gto', 'fish'];
  const a = hostedTable(ids, { seed: 5 });
  const b = hostedTable(ids, { seed: 5, createBot: withoutTells });
  for (const T of [a, b]) assert.ok(T.sch.runUntil(() => T.room.session && T.room.session.handsPlayed >= 30), 'the table plays');
  assert.deepEqual(a.logs, [], 'nothing logged');
  assert.deepEqual(transcript(a.room.session.history.slice(0, 30)), transcript(b.room.session.history.slice(0, 30)), 'tells change nothing but the pace');
  const calm = (T) => T.thinks.filter((x) => x.raises < 6);
  const seatOf = (T, id) => T.room.seats.findIndex((st) => st.def && st.def.id === id);
  const [beg, hol, abc] = ['beginner', 'hollywood', 'abc'].map((id) => seatOf(a, id));
  const mean = (xs) => xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length);
  const delays = (T, seat, f) => calm(T).filter((x) => x.seat === seat && f(x)).map((x) => x.delay);
  const strong = (x) => STRONG.has(x.tag);
  const quiet = (x) => !STRONG.has(x.tag) && (x.type === 'fold' || x.type === 'check');
  // THINK_MS normal is 600-1600 ms: x1.7 for the beginner's big hands, x0.4 when it checks or folds
  assert.ok(delays(a, beg, strong).every((ms) => ms >= 1020 && ms <= 2720) && delays(a, beg, strong).length >= 3, `beginner strong ${delays(a, beg, strong)}`);
  assert.ok(delays(a, beg, quiet).every((ms) => ms >= 240 && ms <= 640), `beginner quiet ${delays(a, beg, quiet)}`);
  assert.ok(delays(a, hol, strong).length >= 2 && delays(a, hol, quiet).length >= 10, `hollywood sample ${delays(a, hol, strong).length} / ${delays(a, hol, quiet).length}`);
  assert.ok(mean(delays(a, hol, strong)) < mean(delays(a, hol, quiet)), 'the Hollywood actor is fast with big hands');
  assert.ok(delays(a, abc, () => true).every((ms) => ms >= 600 && ms <= 1600), 'a bot without the slider keeps the plain 600-1600 ms');
  for (const x of calm(b)) assert.ok(x.delay >= 600 && x.delay <= 1600, 'without tells: the plain think time');
  // nothing about a decision or its tell ever reaches a client
  assert.ok(!a.msgs.some((m) => /thinkMs|"tag"|"reason"/.test(JSON.stringify(m))), 'no tell, tag or reason in any message');
});

test('BOTS-7 hosted table: time spent deciding is taken off the wait (a slow-thinking bot does not show it)', () => {
  const ids = ['gto', 'abc', 'fish'];
  const quick = hostedTable(ids, { seed: 8 });
  const slow = hostedTable(ids, { seed: 8, decideMs: 120 });
  for (const T of [quick, slow]) assert.ok(T.sch.runUntil(() => T.room.session && T.room.session.handsPlayed >= 12), 'the table plays');
  assert.equal(slow.thinks.length, quick.thinks.length);
  assert.ok(slow.thinks.length > 30);
  slow.thinks.forEach((x, i) => assert.equal(x.delay, Math.max(0, quick.thinks[i].delay - 120), `turn ${i}: the 120 ms spent deciding come off the wait`));
  assert.deepEqual(transcript(slow.room.session.history), transcript(quick.room.session.history.slice(0, slow.room.session.history.length)));
});

test('BOTS-7 Mystery table: the bots are paced like at any table and nothing names them', () => {
  const T = hostedTable(['beginner', 'tag', 'maniac'], { seed: 13, hide: true });
  assert.ok(T.sch.runUntil(() => T.room.session && T.room.session.handsPlayed >= 15));
  const text = JSON.stringify(T.msgs);
  assert.ok(!/"botId":"|beginner|Nervous|thinkMs/i.test(text), 'no bot type and no tell in any message');
  assert.deepEqual(T.logs, []);
});

// ------------------------------------------------------------------ BOTS-8 the builder note and card (near-optimal)

test('BOTS-8 a Solver-lite copy with only Brain sliders moved plays Solver-lite: the note and the card say so', () => {
  const gto = getBot('gto');
  const values = { ...bb.effectiveParams(gto), tilt: 1, tells: 1 };
  // the factory: Skill stays 100%, every decision is the coach's mix
  const def = resolveDef({ name: 'x', botId: 'gto', bot: { base: 'gto', params: values, name: 'x' } });
  assert.equal(def.params.skill, 1);
  const card = bb.customDef({ id: 'x', name: 'x', base: 'gto', params: values });
  assert.doesNotMatch(card.summary, /tilts/i, 'the card does not promise tilting');
  assert.match(card.summary, /Plays like Solver-lite/);
  assert.deepEqual(card.fingerprint, bb.customDef({ id: 'y', name: 'y', base: 'gto', params: bb.effectiveParams(gto) }).fingerprint);
  assert.equal(typeof bb.copyInfo, 'function', 'botbuilder.copyInfo');
  const info = bb.copyInfo(gto, values);
  assert.equal(info.played.skill, 1, 'played Skill');
  assert.equal(info.ignored.tilt, 'skill');
  assert.equal(info.ignored.tells, 'skill');
  assert.match(info.note, /near-optimal strategy/);
  assert.match(info.note, /Tilt and Timing tells have no effect at Skill 100%/);
  assert.doesNotMatch(info.note, /counts as 0%/);
  // the same Tilt on a slider-driven copy does tilt, and the note does not mark it
  const blended = bb.copyInfo(gto, { ...values, skill: 0.5 });
  assert.equal(blended.ignored.tilt, undefined);
  assert.match(bb.customDef({ id: 'z', name: 'z', base: 'gto', params: { ...values, skill: 0.5 } }).summary, /tilts/i);
});

test('BOTS-8 Skill follows the play sliders: 0% when one moves, back to 100% when the last one is back', () => {
  assert.equal(typeof bb.autoSkill, 'function', 'botbuilder.autoSkill');
  for (const b of BOTS.filter((x) => x.engine === 'advisor')) {
    const tpl = bb.effectiveParams(b);
    assert.equal(tpl.skill, 1, `${b.id} plays the coach's mix`);
    let v = { ...tpl, vpip: 0.4 };
    let r = bb.autoSkill(b, v, false);
    assert.deepEqual(r, { skill: 0, auto: true }, `${b.id}: a play slider drops Skill`);
    v = { ...v, skill: r.skill, pfr: Math.min(0.3, v.vpip) };
    r = bb.autoSkill(b, v, r.auto);
    assert.deepEqual(r, { skill: 0, auto: true }, `${b.id}: still edited`);
    v = { ...v, vpip: tpl.vpip, pfr: tpl.pfr };
    r = bb.autoSkill(b, v, r.auto);
    assert.deepEqual(r, { skill: 1, auto: false }, `${b.id}: the last play slider is back`);
    // the saved bot is the template again
    const def = resolveDef({ name: 'x', botId: b.id, bot: { base: b.id, params: { ...v, skill: r.skill }, name: 'x' } });
    assert.equal(def.engine, 'advisor', `${b.id}: engine`);
    assert.equal(paramsHash(paramsFor(def)), paramsHash(paramsFor(b)), `${b.id}: params`);
  }
  const gto = getBot('gto');
  const tpl = bb.effectiveParams(gto);
  // a Skill the user set is left alone
  assert.deepEqual(bb.autoSkill(gto, { ...tpl, skill: 0.4 }, false), { skill: 0.4, auto: false });
  assert.deepEqual(bb.autoSkill(gto, { ...tpl, vpip: 0.4, skill: 0.4 }, false), { skill: 0.4, auto: false });
  // Brain sliders do not drop Skill (the factory keeps 100% for them)
  assert.deepEqual(bb.autoSkill(gto, { ...tpl, tilt: 1 }, false), { skill: 1, auto: false });
  // other templates keep their Skill
  assert.deepEqual(bb.autoSkill(getBot('abc'), { ...bb.effectiveParams(getBot('abc')), vpip: 0.4 }, false), { skill: 0, auto: false });
});

test('BOTS-8 the note follows the factory for every Skill on a near-optimal template', () => {
  const gto = getBot('gto');
  const tpl = bb.effectiveParams(gto);
  const note = (v) => bb.copyInfo(gto, { ...tpl, ...v }).note;
  assert.match(note({}), /plays from the coach's near-optimal strategy/);
  assert.match(note({ vpip: 0.4, skill: 1 }), /counts as 0%/);
  assert.match(note({ vpip: 0.4, skill: 0 }), /^Skill 0%: your sliders play every decision/);
  assert.match(note({ vpip: 0.4, skill: 0.3 }), /^Skill 30%: that share/);
  assert.match(note({ skill: 0.3 }), /^Skill 30%/, 'Skill lowered alone: a blend');
  for (const [v, skill] of [[{}, 1], [{ vpip: 0.4, skill: 1 }, 0], [{ vpip: 0.4, skill: 0.3 }, 0.3], [{ tilt: 1 }, 1]]) {
    assert.equal(bb.copyInfo(gto, { ...tpl, ...v }).played.skill, resolveDef({ bot: { base: 'gto', params: { ...tpl, ...v } } }).params.skill, JSON.stringify(v));
  }
});

// ------------------------------------------------------------------ BOTS-9 templates that ignore sliders

/** Seeded 6-max hands with a copy of `base` in seat 0, its calibration fixed to the template's. */
function copyTranscript(base, params, hands = 60, seed = 21) {
  const factory = (cfg, ctx) => {
    const b = createBot(cfg, ctx);
    if (cfg.bot) b._internal.cal = calibrationOf(base); // the calibration of edited copies is another matter
    return b;
  };
  const s = new Session({ mode: 'cash', seats: SIX({ name: 'c', botId: base, bot: { base, params, name: 'copy' } }), smallBlind: 1, bigBlind: 2, startingStack: 200, seed, resetStacks: true }, { botFactory: factory });
  for (let h = 0; h < hands; h++) {
    s.startHand();
    s.runBots(3000);
  }
  return transcript(s.history);
}

test('BOTS-9 the sliders a template ignores really change nothing (every one at its minimum vs its maximum)', () => {
  assert.equal(typeof catalog.ignoredParams, 'function', 'catalog.ignoredParams');
  const at = (p, end) => (p.options ? p.options[end ? p.options.length - 1 : 0].value : end ? p.max : p.min);
  const expectCount = { random: 47, callbot: 47, raisebot: 47, jambot: 47, checkfold: 47, shapeshifter: 44, math: 4, shortstack: 1 };
  for (const [id, n] of Object.entries(expectCount)) {
    const own = Object.entries(catalog.ignoredParams(getBot(id))).filter(([, why]) => why === 'own').map(([k]) => k);
    assert.equal(own.length, n, `${id}: ${own}`);
    const lo = {};
    const hi = {};
    for (const p of PARAMS) if (own.includes(p.key)) [lo[p.key], hi[p.key]] = [at(p, false), at(p, true)];
    assert.deepEqual(copyTranscript(id, lo), copyTranscript(id, hi), `${id}: ${own.join(', ')} change the play`);
  }
  assert.deepEqual(Object.keys(catalog.ignoredParams(getBot('math'))).sort(), ['drawChase', 'float', 'heroCall', 'sticky']);
  assert.equal(Object.keys(catalog.ignoredParams(getBot('shapeshifter'))).length, 44);
  for (const k of ['skill', 'blunder', 'sims']) assert.equal(catalog.ignoredParams(getBot('shapeshifter'))[k], undefined, `the Shapeshifter reads ${k}`);
  // the check has teeth: a slider these templates do read changes the play
  assert.notDeepEqual(copyTranscript('shapeshifter', { skill: 0.6 }), copyTranscript('shapeshifter', {}));
  assert.notDeepEqual(copyTranscript('math', { vpip: 0.5, pfr: 0.3 }), copyTranscript('math', {}));
  // an ordinary template ignores nothing
  for (const id of ['abc', 'fish', 'tag', 'mirror', 'tilter']) assert.deepEqual(catalog.ignoredParams(getBot(id)), {}, id);
});

test('BOTS-9 at Skill 100% no decision comes from the sliders the builder marks', () => {
  const cases = [
    ['gto', { tilt: 1, tells: 1, noise: 0.15, rangeModel: 0, sims: 60 }],
    ['abc', { skill: 1, vpip: 0.6, pfr: 0.4, tells: 1 }],
    ['limp-shover', { skill: 1 }],
  ];
  for (const [id, edits] of cases) {
    const params = { ...bb.effectiveParams(getBot(id)), ...edits };
    const marked = Object.entries(catalog.ignoredParams(getBot(id), params)).filter(([, w]) => w === 'skill').map(([k]) => k);
    assert.ok(marked.length >= 6, `${id}: marked ${marked}`);
    const s = new Session({ mode: 'cash', seats: SIX({ name: 'c', botId: id, bot: { base: id, params, name: 'copy' } }), smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 5, resetStacks: true }, { botFactory: createBot });
    const tags = new Set();
    for (let h = 0; h < 15; h++) {
      s.startHand();
      s.runBots(3000);
      for (const d of s.history[s.history.length - 1].decisions) if (d.seat === 0) tags.add(d.tag);
    }
    // 'skill' = the coach's mix; the limp-shover's own preflop rule (which reads VPIP, never marked) decides first
    const own = id === 'limp-shover' ? ['limp', 'limp-jam', 'fold', 'call', 'stop-and-go'] : [];
    for (const t of tags) assert.ok(t === 'skill' || own.includes(t), `${id}: a decision from the sliders (${t})`);
    if (id === 'limp-shover') assert.equal(catalog.ignoredParams(getBot(id), params).vpip, undefined);
    if (id === 'gto') assert.deepEqual(marked.sort(), ['adapt', 'noise', 'rangeModel', 'sims', 'tells', 'tilt', 'tiltDecay']);
  }
  // the Learner's counter-strategies read Adaptation even at Skill 100%
  assert.equal(catalog.ignoredParams(getBot('adaptive')).adapt, undefined);
});

test('BOTS-9 copies of gimmicks and of the Shapeshifter show the template, not an estimate from the sliders', () => {
  const cb = (base, edits) => bb.customDef({ id: 'x', name: 'x', base, params: { ...bb.effectiveParams(getBot(base)), ...edits } });
  const callbot = getBot('callbot');
  const c1 = cb('callbot', { vpip: 0.2, pfr: 0.15, skill: 0.5 });
  assert.deepEqual(c1.fingerprint.vpip, callbot.fingerprint.vpip, 'VPIP is the template’s');
  assert.deepEqual(c1.fingerprint.wtsd, callbot.fingerprint.wtsd);
  assert.equal(c1.style, callbot.style);
  assert.equal(c1.estimated, false);
  assert.match(c1.summary, /Plays like Always call\. 3 changed sliders have no effect\./);
  const c2 = cb('callbot', { blunder: 0.5 });
  assert.deepEqual(c2.fingerprint.vpip, callbot.fingerprint.vpip, 'Blunders: ignored too (the gimmick decides first)');
  assert.doesNotMatch(c2.summary, /blunders/i);
  const ff = cb('checkfold', { vpip: 0.6, pfr: 0.4, aggr: 1 });
  assert.equal(ff.fingerprint.af, null, 'a stat the catalogue leaves open stays open');
  assert.deepEqual(ff.fingerprint.vpip, [0, 0]);
  const ss = getBot('shapeshifter');
  for (const edits of [{ vpip: 0.8, pfr: 0.6 }, { vpip: 0.05, pfr: 0.03 }]) {
    const d = cb('shapeshifter', edits);
    assert.deepEqual(d.fingerprint.vpip, ss.fingerprint.vpip, JSON.stringify(edits));
    assert.equal(d.style, ss.style);
  }
  // the Shapeshifter does read Blunders: its stats move toward a random bot's
  assert.ok(cb('shapeshifter', { blunder: 0.5 }).fingerprint.vpip[0] > ss.fingerprint.vpip[0] + 10);
  // the builder note names the rule
  const note = (base, edits = {}) => bb.copyInfo(getBot(base), { ...bb.effectiveParams(getBot(base)), ...edits }).note;
  assert.equal(note('callbot'), 'Always call plays by its own fixed rule: no slider changes it.');
  assert.match(note('shapeshifter', { vpip: 0.8 }), /only Thinking depth, Skill \(play like Solver-lite\) and Blunders change it\. Your change to Hands played \(VPIP\) has no effect\./);
  assert.match(note('math'), /never use Sticky, Draw chasing, Hero calls or Float/);
  assert.equal(bb.copyInfo(getBot('callbot'), bb.effectiveParams(getBot('callbot'))).own, true);
  assert.equal(bb.copyInfo(getBot('math'), bb.effectiveParams(getBot('math'))).own, false);
});

// ------------------------------------------------------------------ BOTS-10 the Mirror

test('BOTS-10 the Mirror reads a hero who bets and raises but never calls as the most aggressive', () => {
  const mirror = SPECIALS.mirror;
  const copy = (af) => {
    const bot = { seat: 1, mem: { hands: 50, sp: { mirror: mirror.init() } } };
    const stat = (p, n = 200) => ({ k: Math.round(p * n), n, p });
    const t = { hands: 60, vpip: stat(0.95), pfr: stat(0.95), threeBet: stat(0.3, 40), limp: stat(0, 40), cbet: stat(0.9, 30), ftb: stat(0.25, 40), wtsd: stat(0.3, 40), foldTo3Bet: stat(0.3, 20), af };
    mirror.observe({}, bot, { hero: 0, tracker: { tendencies: () => t } });
    return bot.mem.sp.mirror;
  };
  const inf = copy(Infinity);
  assert.equal(inf.copied.af, 8, 'AF Infinity (no calls) is the cap, not "no data"');
  assert.deepEqual(inf.params, copy(8).params, 'the same as a very aggressive hero with a few calls');
  assert.deepEqual(inf.params, copy(40).params);
  assert.equal(inf.params.aggr, 1);
  assert.equal(copy(NaN).copied.af, 2, 'no postflop action yet: the population value');
  assert.equal(copy(1.5).copied.af, 1.5);
});

// ------------------------------------------------------------------ BOTS-11 Overbets

test('BOTS-11 the Overbets slider shows the 2% default and its lowest position switches overbets off', () => {
  for (const b of BOTS) assert.equal(bb.effectiveParams(b).overbet, paramsFor(b).overbet, `${b.id}: the builder shows the overbet it plays`);
  const abc = getBot('abc');
  const tpl = bb.effectiveParams(abc);
  assert.equal(tpl.overbet, 0.02);
  const played = (params) => createBot(bb.customSeatCfg({ id: 'x', name: 'x', base: 'abc', params }), { rng: new RNG(1), seat: 0 }).params;
  assert.equal(played({ ...tpl, overbet: 0 }).overbet, 0, 'Overbets 0% switches them off');
  assert.equal(played({ ...tpl, overbet: 0.01 }).overbet, 0.01);
  // an untouched copy is still exactly its template, for every template
  for (const b of BOTS) {
    const def = resolveDef({ name: 'x', botId: b.id, bot: { base: b.id, params: bb.effectiveParams(b), name: 'x' } });
    assert.equal(paramsHash(paramsFor(def)), paramsHash(paramsFor(b)), `${b.id}: untouched copy`);
    assert.equal(def.engine, b.engine);
  }
  // no catalogue default changed: 53 templates still play 2%
  assert.equal(BOTS.filter((b) => paramsFor(b).overbet === 0.02).length, 53);
});

/** localStorage stand-in for the saved-bot tests. */
function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m };
}

test('BOTS-11 bots saved before the finer step keep playing what they played; new ones keep 0%', () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const store = memoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { value: store, configurable: true, writable: true });
  try {
    // what the old builder saved for an untouched Solver-lite copy and an ABC copy: every slider, Overbets snapped to 0
    const old = (base) => ({ ...bb.effectiveParams(getBot(base)), overbet: 0 });
    const legacy = [
      { id: 'a', name: 'My solver', base: 'gto', params: old('gto'), created: 1, updated: 1 },
      { id: 'b', name: 'Loose ABC', base: 'abc', params: { ...old('abc'), vpip: 0.3 }, created: 1, updated: 1 },
      { id: 'c', name: 'Overbettor', base: 'overbettor', params: { ...old('overbettor'), overbet: 0.6 }, created: 1, updated: 1 },
      { id: 'd', name: 'Some', base: 'abc', params: { ...old('abc'), overbet: 0.05 }, created: 1, updated: 1 },
    ];
    store.setItem('pokersim.v2.customBots', JSON.stringify(legacy));
    const loaded = bb.loadCustomBots();
    const seat = (cb) => resolveDef(bb.customSeatCfg(cb));
    assert.equal(seat(loaded[0]).engine, 'advisor', 'an untouched Solver-lite copy is still Solver-lite');
    assert.equal(paramsHash(paramsFor(seat(loaded[0]))), paramsHash(paramsFor(getBot('gto'))));
    assert.equal(paramsFor(seat(loaded[1])).overbet, 0.02, 'the old 0% played 2%: it still does');
    assert.equal(paramsFor(seat(loaded[1])).vpip, 0.3);
    assert.equal(paramsFor(seat(loaded[2])).overbet, 0.6);
    assert.equal(paramsFor(seat(loaded[3])).overbet, 0.05, 'an old 5% was an edit and stays one');
    // saved again (format 2) and a new bot with Overbets 0%: both survive a reload unchanged
    const fresh = { id: 'e', name: 'No overbets', base: 'abc', params: { ...bb.effectiveParams(getBot('abc')), overbet: 0 }, created: 2, updated: 2 };
    assert.ok(bb.saveCustomBots([...loaded, fresh]));
    const again = bb.loadCustomBots();
    assert.ok(again.every((c) => c.v === 2), 'saved with the format');
    assert.equal(paramsFor(seat(again.find((c) => c.id === 'e'))).overbet, 0, 'a new 0% stays off');
    assert.equal(seat(again.find((c) => c.id === 'a')).engine, 'advisor');
  } finally {
    if (had) Object.defineProperty(globalThis, 'localStorage', had);
    else delete globalThis.localStorage;
  }
});

// ------------------------------------------------------------------ README counts

test('BOTS-4/BOTS-7 README: slider, parameter and coach-driven bot counts match the catalogue', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const sliders = PARAMS.filter((p) => !p.options).length;
  const choices = PARAMS.filter((p) => p.options).length;
  assert.match(readme, new RegExp(`with ${sliders} sliders and ${choices} style choices`));
  assert.match(readme, new RegExp(`catalogue \\(${BOTS.length} bots, ${PARAMS.length} parameters\\)`));
  assert.ok(PARAMS.some((p) => p.key === 'tells'), 'Timing tells is a slider (BOTS-7 kept it)');
  const advisor = BOTS.filter((b) => b.engine === 'advisor').length;
  // tests/bots.test.js plays three advisor tables of 30 hands each and asserts that count
  assert.match(readme, new RegExp(`the ${advisor} coach-driven bots play 90 more hands`));
});
