// Regressions for the short-stack bots review (COEN-3, COEN-4, COEN-5; BOTS-1 and BOTS-2 report the same bugs).
// The rule (README, "Short-stack styles"): a bot whose template has a buy-in sits with min(buy-in, table depth) and,
// in a cash game with rebuys, cashes out above 2.5 times what it sat down with and sits back down short. It holds for
// catalogue bots and custom copies (untouched or edited) alike, at every depth, and at hosted tables, where the room
// does the cash-out between hands and counts the chips in the standings and the chip audit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGame, hostRequest, CASH_DEPTHS, HU_DEPTHS } from '../src/ui/lobby.js';
import { CUSTOM_PREFIX } from '../src/ui/botbuilder.js';
import { sanitizeRoomRequest, PROTOCOL_VERSION } from '../src/net/protocol.js';
import { Room } from '../src/net/room.js';
import { Session } from '../src/game/session.js';
import { createBot } from '../src/bots/brain.js';
import { getBot } from '../src/bots/catalog.js';
import { RNG } from '../src/core/rng.js';

const SHORT = ['shortstack', 'limp-shover']; // the catalogue's short buy-in styles (40 bb and 30 bb)
const buyInOf = (id) => getBot(id).buyInBB;
const copy = (id, base, params = {}) => ({ id, name: `Copy of ${base}`, base, params, created: 1, updated: 1 });
const pinned = (refs) => refs.map((ref) => ({ ref, pinned: true }));
const checkFold = (L) => ({ type: L.toCall > 0 ? 'fold' : 'check' });

// ------------------------------------------------------------------ single player: buildGame -> Session

/** Play a lobby game in a real Session (as the controller builds it); the hero, if any, checks or folds. */
function playGame(game, hands) {
  const s = new Session(game.session, { botFactory: createBot });
  const n = s.game.players.length;
  const out = { s, starts: [], restacks: Array(n).fill(0), rebuys: Array(n).fill(0), jams: Array(n).fill(0), events: [] };
  for (let h = 0; h < hands && !s.over; h++) {
    s.startHand();
    out.starts.push([...s.game.hand.startStacks]);
    for (const e of s.game.hand.events) {
      if (e.type === 'restack') {
        out.restacks[e.player]++;
        out.events.push(e);
      }
      if (e.type === 'rebuy') out.rebuys[e.player]++;
    }
    for (let guard = 0; !s.isHandOver() && guard < 500; guard++) {
      if (s.isHumanTurn()) {
        s.humanAct(checkFold(s.game.viewFor(s.hero).legal));
        continue;
      }
      const seat = s.toAct;
      const view = s.game.viewFor(seat);
      const rec = s.botAct();
      if (view.street === 'preflop' && rec.action.type === 'raise' && rec.action.amount >= view.legal.maxRaiseTo) out.jams[seat]++;
    }
    assert.ok(s.isHandOver(), `hand ${h + 1} finished`);
  }
  // every chip is accounted for: at the table + cashed out = first buy-ins + rebuys
  const g = s.game;
  const table = g.players.reduce((a, p) => a + p.stack, 0);
  const cashed = g.players.reduce((a, p) => a + p.cashedOut, 0);
  const bought = s.initialStacks.reduce((a, x) => a + x, 0) + g.players.reduce((a, p) => a + p.rebuys * (p.buyIn > 0 ? p.buyIn : g.startingStack), 0);
  assert.equal(table + cashed, bought, `${game.label}: chips add up`);
  return out;
}

/** A short-stack seat stays short: it never starts a hand above its cap, cashes out and sits back down with its buy-in. */
function assertStaysShort(run, seat, cfgSeat, what) {
  assert.ok(run.restacks[seat] > 0, `${what}: cashed out at least once (${run.restacks[seat]})`);
  const maxStart = Math.max(...run.starts.map((x) => x[seat]));
  assert.ok(maxStart <= cfgSeat.maxStack, `${what}: started a hand with ${maxStart} > cap ${cfgSeat.maxStack}`);
  for (const e of run.events.filter((x) => x.player === seat)) assert.equal(e.amount, cfgSeat.stack, `${what}: sits back down with its buy-in`);
}

test('COEN-3 an untouched custom copy of a short-stack style buys in short, cashes out and plays exactly like its template', () => {
  for (const base of SHORT) {
    const customBots = [copy('c1', base)];
    const setup = (ref) => ({ mode: 'cash', size: 5, depth: 100, stacks: 'rebuy', preset: 'custom', seed: '4242', seats: pinned([ref, 'tag', 'station', 'maniac']) });
    const tpl = buildGame(setup(base), { customBots });
    const cpy = buildGame(setup(CUSTOM_PREFIX + 'c1'), { customBots });
    const t = tpl.session.seats[1];
    const c = cpy.session.seats[1];
    const bb = tpl.session.bigBlind;
    assert.equal(c.bot && c.bot.base, base, 'seated as a custom bot');
    assert.equal(t.stack, buyInOf(base) * bb, `${base}: the template buys in short`);
    assert.equal(c.stack, t.stack, `copy of ${base}: buys in like its template (${JSON.stringify(c)})`);
    assert.equal(c.maxStack, t.maxStack, `copy of ${base}: the same cash-out cap`);
    assert.equal(c.maxStack, Math.round(2.5 * c.stack));
    // the same seed deals the same cards: an untouched copy must make every stack move like the template's
    const a = playGame(tpl, 250);
    const b = playGame(cpy, 250);
    assert.deepEqual(b.starts, a.starts, `copy of ${base}: every hand starts with the template's stacks`);
    assert.deepEqual(b.restacks, a.restacks);
    assert.deepEqual(b.jams, a.jams, `copy of ${base}: the same jams`);
    assertStaysShort(b, 1, c, `copy of ${base}`);
    assert.ok(b.jams[1] > 0, `copy of ${base} jams`);
  }
});

test('COEN-3 an edited copy of a short-stack style still buys in short and cashes out above 2.5 buy-ins', () => {
  const customBots = [copy('e1', 'shortstack', { vpip: 0.3, pfr: 0.25, jam: 0.8 }), copy('e2', 'limp-shover', { limp: 0.7, vpip: 0.4 })];
  const g = buildGame({ mode: 'watch', watchFormat: 'cash', size: 4, depth: 100, stacks: 'rebuy', preset: 'custom', seed: '17', seats: pinned(['custom:e1', 'custom:e2', 'station', 'maniac']) }, { customBots });
  const [e1, e2] = g.session.seats;
  assert.deepEqual([e1.stack, e1.maxStack], [80, 200], JSON.stringify(e1));
  assert.deepEqual([e2.stack, e2.maxStack], [60, 150], JSON.stringify(e2));
  const run = playGame(g, 300);
  assertStaysShort(run, 0, e1, 'edited Short-stacker');
  assertStaysShort(run, 1, e2, 'edited Limp-shover');
});

test('COEN-5 at every lobby depth a short-stack style sits with min(buy-in, depth) and keeps a cap of 2.5x that', () => {
  const customBots = [copy('c1', 'shortstack')];
  const check = (g, depth, what) => {
    const bb = g.session.bigBlind;
    assert.equal(g.session.startingStack, depth * bb);
    for (const seat of g.session.seats) {
      if (seat.human) continue;
      const base = seat.bot ? seat.bot.base : seat.botId;
      if (!buyInOf(base)) {
        assert.ok(!('stack' in seat) && !('maxStack' in seat), `${what}: ${base} sits with the table stack`);
        continue;
      }
      const sit = Math.min(buyInOf(base), depth) * bb;
      assert.equal(seat.stack, sit, `${what} ${depth} bb: ${base} sits with ${sit} (${JSON.stringify(seat)})`);
      assert.equal(seat.maxStack, Math.round(2.5 * sit), `${what} ${depth} bb: ${base} cashes out above 2.5x ${sit}`);
    }
  };
  for (const depth of CASH_DEPTHS) {
    for (const ante of ['none', 'bb', 'classic']) {
      const g = buildGame({ mode: 'cash', size: 5, depth, ante, stacks: 'rebuy', preset: 'custom', seed: '3', seats: pinned(['shortstack', 'limp-shover', 'custom:c1', 'tag']) }, { customBots });
      check(g, depth, `cash (ante ${ante})`);
    }
    check(buildGame({ mode: 'watch', watchFormat: 'cash', size: 3, depth, preset: 'custom', seats: pinned(['shortstack', 'limp-shover', 'abc']) }, { customBots }), depth, 'watch');
  }
  for (const depth of HU_DEPTHS) {
    for (const ref of ['shortstack', 'limp-shover', 'custom:c1']) check(buildGame({ mode: 'hu', huFormat: 'cash', huDepth: depth, preset: 'custom', seats: pinned([ref]) }, { customBots }), depth, `heads-up ${ref}`);
  }
  // no own stack (so no cash-out) where there is no cash game: Sit & Go, heads-up SNG, the push/fold drill
  for (const setup of [
    { mode: 'sng', size: 6 },
    { mode: 'hu', huFormat: 'sng' },
    { mode: 'watch', watchFormat: 'sng', size: 4 },
    { mode: 'drill', drillRef: 'shortstack' },
  ]) {
    const g = buildGame({ ...setup, preset: 'custom', seats: pinned(['shortstack', 'limp-shover', 'custom:c1', 'shortstack', 'limp-shover']) }, { customBots });
    for (const seat of g.session.seats) assert.ok(!('stack' in seat) && !('maxStack' in seat), `${g.label}: ${JSON.stringify(seat)}`);
  }
});

test('COEN-5 at 20, 40, 60 and 100 bb (and heads-up 20 and 40 bb) the short-stack styles jam, stay short and the chips add up', () => {
  for (const depth of [20, 40, 60, 100]) {
    const g = buildGame({ mode: 'watch', watchFormat: 'cash', size: 4, depth, stacks: 'rebuy', preset: 'custom', seed: '777', seats: pinned(['shortstack', 'limp-shover', 'maniac', 'station']) }, { customBots: [] });
    const run = playGame(g, 300);
    for (const seat of [0, 1]) {
      const what = `${g.session.seats[seat].botId} at ${depth} bb`;
      assertStaysShort(run, seat, g.session.seats[seat], what);
      assert.ok(run.jams[seat] > 0, `${what} jams`);
    }
  }
  for (const depth of [20, 40]) {
    const g = buildGame({ mode: 'watch', watchFormat: 'cash', size: 2, depth, stacks: 'rebuy', preset: 'custom', seed: '777', seats: pinned(['shortstack', 'maniac']) }, { customBots: [] });
    const run = playGame(g, 300);
    assertStaysShort(run, 0, g.session.seats[0], `heads-up shortstack at ${depth} bb`);
    assert.ok(run.jams[0] > 0);
  }
});

test('COEN-5 neighbours: no cash-out with "Top up" or "No rebuys"; the hero is never capped', () => {
  for (const stacks of ['reset', 'off']) {
    for (const depth of [20, 40, 100]) {
      const g = buildGame({ mode: 'cash', size: 4, depth, stacks, preset: 'custom', seed: '5', seats: pinned(['shortstack', 'maniac', 'callbot']) }, { customBots: [] });
      assert.ok(g.session.seats[1].maxStack > g.session.seats[1].stack, 'the cap is set; the session decides whether it applies');
      const run = playGame(g, 120);
      assert.deepEqual(run.restacks, [0, 0, 0, 0], `${stacks} at ${depth} bb: never cashes out`);
      if (stacks === 'reset') assert.ok(run.starts.every((x) => x[1] === g.session.seats[1].stack), 'Top up: every hand starts from its buy-in');
    }
  }
  const g = buildGame({ mode: 'cash', size: 3, depth: 40, preset: 'custom', seats: pinned(['shortstack', 'callbot']) }, { customBots: [] });
  assert.deepEqual(g.session.seats[0], { name: 'You', human: true });
});

// ------------------------------------------------------------------ hosted tables: lobby -> hostRequest -> sanitizeRoomRequest -> Room

const CODE = 'SHRT23';
const BOT_TYPE_KEYS = ['botId', 'avatar', 'short', 'style', 'tier'];
// fields of the room's own bookkeeping that must never reach a client
const PRIVATE_KEYS = new Set(['maxStack', 'cashedOut', 'buyIn', 'buyIns', 'botCfg', 'def', 'reason', 'mix', 'tag', 'seed', 'token']);

function walk(x, path, fn) {
  if (Array.isArray(x)) x.forEach((v, i) => walk(v, `${path}[${i}]`, fn));
  else if (x && typeof x === 'object') {
    for (const [k, v] of Object.entries(x)) {
      fn(k, v, path ? `${path}.${k}` : k);
      walk(v, path ? `${path}.${k}` : k, fn);
    }
  }
}

/** A hosted table from a lobby setup, with a manual clock; the host's client checks, calls or folds. */
function hostedTable(setup, { customBots = [], seed = 5, friends = 1 } = {}) {
  const game = buildGame(setup, { customBots });
  const body = hostRequest(game, { name: 'Hana', friends, timer: 0, botSpeed: 'fast' });
  const req = sanitizeRoomRequest(JSON.parse(JSON.stringify(body))); // as it arrives over HTTP
  assert.ok(req.ok, req.text);
  const T = { game, body, req, q: [], now: 1e6, id: 0, logs: [], toasts: [], hands: [], violations: [], clients: [] };
  T.sch = {
    schedule: (fn, ms) => {
      T.q.push({ id: ++T.id, at: T.now + Math.max(0, Number(ms) || 0), fn });
      return T.id;
    },
    cancel: (tid) => {
      const i = T.q.findIndex((t) => t.id === tid);
      if (i >= 0) T.q.splice(i, 1);
    },
  };
  T.step = () => {
    let k = -1;
    for (let i = 0; i < T.q.length; i++) if (k < 0 || T.q[i].at < T.q[k].at || (T.q[i].at === T.q[k].at && T.q[i].id < T.q[k].id)) k = i;
    if (k < 0) return false;
    const t = T.q.splice(k, 1)[0];
    T.now = t.at;
    t.fn();
    return true;
  };
  T.room = new Room({ code: CODE, cfg: req.cfg, options: req.options, hostName: req.hostName, scheduler: T.sch, now: () => T.now, rng: new RNG(seed), pace: 0.01, log: (...a) => T.logs.push(a.map(String).join(' ')) });
  // every deal: the stacks each seat started the hand with
  const deal = T.room._deal.bind(T.room);
  T.room._deal = (...a) => {
    const ok = deal(...a);
    const h = T.room.session.hand;
    if (ok && h) T.hands.push({ number: h.number, starts: [...h.startStacks] });
    return ok;
  };
  T.host = client(T, 'Hana', T.room.hostToken);
  return T;
}

/** A client: answers its turns (check / call / fold, or `play`), joins when asked for a name, checks every message. */
function client(T, name, token = null, { play = null, rng = new RNG(T.clients.length + 77) } = {}) {
  const c = {
    id: `${name}#${T.clients.length + 1}`,
    name,
    seat: -1,
    log: [],
    closed: null,
    auto: true,
    send(obj) {
      const m = JSON.parse(JSON.stringify(obj)); // what goes over the wire
      if (m.t === 'welcome') c.seat = m.you.seat;
      c.log.push(m);
      checkMessage(T, c, m);
      if (m.t === 'toast' && c === T.host) T.toasts.push(m.text);
      if (m.t === 'needName') T.sch.schedule(() => T.room.onMessage(c, { t: 'join', name }), 10);
      if (m.t === 'yourTurn' && c.auto) {
        const L = m.legal;
        const action = play ? play(L, rng) : L.toCall > 0 ? (rng.next() < 0.5 ? { type: 'fold' } : { type: 'call' }) : { type: 'check' };
        T.sch.schedule(() => !c.closed && T.room.onMessage(c, { t: 'act', turn: m.turn, action }), 10);
      }
    },
    close(code) {
      c.closed = code;
      T.sch.schedule(() => T.room.removeClient(c), 0);
    },
    say(m) {
      T.room.onMessage(c, m);
    },
  };
  T.clients.push(c);
  T.room.addClient(c);
  T.room.onMessage(c, { t: 'hello', v: PROTOCOL_VERSION, room: CODE, ...(token ? { token } : {}) });
  return c;
}

/** Privacy of what a client receives: no room bookkeeping, no bot types at a Mystery table, no hidden cards. */
function checkMessage(T, c, m) {
  const room = T.room;
  const fail = (text) => T.violations.length < 10 && T.violations.push(`${m.t} to ${c.name}: ${text}`);
  walk(m, '', (k, v, path) => {
    if (PRIVATE_KEYS.has(k) && !(k === 'token' && m.t === 'welcome' && path === 'you.token')) fail(`private key ${path}`);
  });
  const coach = c.seat >= 0 && room.seats[c.seat].kind === 'host';
  if (m.info && room.options.hideBotTypes && !m.info.over) for (const s of m.info.seats) for (const k of BOT_TYPE_KEYS) if (k in s) fail(`Mystery: info seat ${s.seat} has ${k}`);
  if (m.state) {
    const showdown = !!(m.state.result && m.state.result.showdown);
    const live = m.state.seats.filter((x) => x.inHand && !x.folded).length;
    for (const x of m.state.seats) {
      if (room.seats[x.seat].kind === 'bot' && room.options.hideBotTypes && !m.state.over && (x.botId !== null || x.style !== '' || x.tier !== null)) fail(`Mystery: seat ${x.seat} type shown`);
      if (x.botState !== null && !coach) fail(`bot state of seat ${x.seat} to a player without the coach`);
      if (x.seat !== c.seat && x.cards && x.cards[0] !== -1 && !(showdown && x.inHand && !x.folded && live > 1)) fail(`seat ${x.seat}'s cards without a showdown`);
    }
  }
}

function healthy(T) {
  assert.deepEqual(T.violations, [], 'privacy');
  assert.deepEqual(T.logs, [], 'room errors');
  const a = T.room.chipAudit();
  assert.ok(a.ok, `chip audit ${JSON.stringify(a)}`);
}

function runUntil(T, pred, maxSteps = 3_000_000) {
  for (let steps = 0; !pred(); steps++) {
    if (!T.step()) throw new Error(`stalled after ${T.room.session ? T.room.session.handsPlayed : 0} hands`);
    if (steps % 50 === 0) healthy(T);
    if (steps > maxSteps) throw new Error('too many steps');
  }
  healthy(T);
}

const handsPlayed = (T) => (T.room.session ? T.room.session.handsPlayed : 0);
const shortSeats = (T) => T.room.seats.map((st, i) => (st.kind === 'bot' && st.def && st.def.buyInBB > 0 ? i : -1)).filter((i) => i >= 0);

/** Every cash-out at a hosted table: toasts of the host's client, by seat name. */
function cashOuts(T) {
  const out = new Map();
  for (const t of T.toasts) {
    const m = /^(.+) cashes out (\d+) and sits back down with (\d+)$/.exec(t);
    if (m) out.set(m[1], [...(out.get(m[1]) || []), { out: Number(m[2]), back: Number(m[3]) }]);
  }
  return out;
}

const TABLE = (extra = {}) => ({ mode: 'cash', size: 6, depth: 100, stacks: 'rebuy', preset: 'custom', seed: '99', seats: pinned(['shortstack', 'custom:c1', 'station', 'limp-shover', 'maniac']), ...extra });
const COPY = [copy('c1', 'shortstack')];

test('COEN-4 the host request carries a short buy-in bot\'s cash-out cap, and the server keeps it', () => {
  const game = buildGame(TABLE(), { customBots: COPY });
  const body = hostRequest(game, { name: 'Hana', friends: 1 });
  const seats = body.cfg.seats;
  assert.deepEqual(seats.map((s) => (s.human ? 'host' : s.open ? 'open' : s.bot ? `custom:${s.bot.base}` : s.botId)), ['host', 'shortstack', 'custom:shortstack', 'open', 'limp-shover', 'maniac']);
  for (const i of [1, 2]) assert.deepEqual([seats[i].stack, seats[i].maxStack], [80, 200], JSON.stringify(seats[i]));
  assert.deepEqual([seats[4].stack, seats[4].maxStack], [60, 150]);
  assert.ok(!('stack' in seats[5]) && !('maxStack' in seats[5]));
  const req = sanitizeRoomRequest(JSON.parse(JSON.stringify(body)));
  assert.ok(req.ok, req.text);
  assert.deepEqual(req.cfg.seats.map((s) => [s.stack, s.maxStack]), [[undefined, undefined], [80, 200], [80, 200], [undefined, undefined], [60, 150], [undefined, undefined]]);
  // a table no deeper than the buy-in: the bot sits with the table's stack and still has its cap
  const shallow = sanitizeRoomRequest(hostRequest(buildGame(TABLE({ depth: 20 }), { customBots: COPY }), { name: 'Hana' }));
  assert.deepEqual(shallow.cfg.seats.map((s) => [s.stack, s.maxStack]), [[undefined, undefined], [40, 100], [40, 100], [undefined, undefined], [40, 100], [undefined, undefined]]);
});

test('COEN-4 sanitizeRoomRequest: maxStack only as whole chips above a bot seat\'s own stack (bad values are dropped)', () => {
  const ask = (seat, mode = 'cash', options = {}) => {
    const cfg = mode === 'cash' ? { mode, seats: [{ human: true }, { open: true }, seat], bigBlind: 2, smallBlind: 1, startingStack: 200 } : { mode, seats: [{ human: true }, { open: true }, seat] };
    const r = sanitizeRoomRequest({ name: 'Hana', cfg, options });
    assert.ok(r.ok, r.text);
    return r.cfg.seats[2];
  };
  const shorty = (maxStack, extra = {}) => ({ name: 'S', botId: 'shortstack', stack: 80, maxStack, ...extra });
  assert.equal(ask(shorty(200)).maxStack, 200);
  assert.equal(ask(shorty(200.4)).maxStack, 200, 'whole chips');
  assert.equal(ask(shorty('200')).maxStack, 200, 'read like the stack');
  assert.equal(ask(shorty(81)).maxStack, 81);
  assert.equal(ask(shorty(1e12)).maxStack, 1e9, 'bounded like the stack');
  assert.equal(ask(shorty(Number.MAX_VALUE)).maxStack, 1e9);
  assert.equal(ask(shorty(200), 'cash', { hideBotTypes: true }).maxStack, 200, 'Mystery tables too');
  assert.deepEqual(ask({ name: 'C', bot: { base: 'shortstack', params: {}, name: 'C' }, stack: 80, maxStack: 200 }).maxStack, 200, 'custom bots too');
  for (const bad of [undefined, null, NaN, Infinity, -Infinity, '1e400', '-1e400', -200, 0, 50, 80, 80.4, 'abc', '', '  ', true, false, [200], { v: 200 }, { valueOf: () => 200 }, '9'.repeat(40), () => 200]) {
    const s = ask(shorty(bad));
    assert.ok(!('maxStack' in s), `maxStack ${String(bad)} -> ${JSON.stringify(s)}`);
    assert.equal(s.stack, 80, 'the stack is kept');
  }
  // only with a valid stack of its own
  for (const stack of [undefined, null, 0, -80, 'x', NaN]) assert.deepEqual(Object.keys(ask({ name: 'S', botId: 'shortstack', stack, maxStack: 200 })).sort(), ['botId', 'name'], `stack ${String(stack)}`);
  assert.equal(ask({ name: 'S', botId: 'shortstack', stack: 2e9, maxStack: 3e9 }).maxStack, undefined, 'not above a stack at the bound');
  // never for the host's or a friend's seat, never in a Sit & Go
  const r = sanitizeRoomRequest({ name: 'Hana', cfg: { mode: 'cash', seats: [{ human: true, stack: 80, maxStack: 200 }, { open: true, stack: 80, maxStack: 200 }, shorty(200)] } });
  assert.deepEqual(r.cfg.seats.slice(0, 2), [{ human: true, name: 'Hana' }, { open: true }]);
  const sng = ask(shorty(200), 'tournament');
  assert.ok(!('stack' in sng) && !('maxStack' in sng), JSON.stringify(sng));
});

test('COEN-4 hosted cash table with rebuys: short buy-in bots cash out between hands; standings and the chip audit count it', () => {
  const T = hostedTable(TABLE(), { customBots: COPY });
  const room = T.room;
  const ann = client(T, 'Ann');
  runUntil(T, () => ann.seat === 3);
  T.host.say({ t: 'start' });
  const short = shortSeats(T);
  assert.deepEqual(short, [1, 2, 4]);
  const g = room.session.game;
  for (const i of short) {
    const bb = room.cfg.bigBlind;
    assert.equal(g.players[i].buyIn, room.seats[i].def.buyInBB * bb, `seat ${i} buys in short`);
    assert.equal(g.players[i].maxStack, Math.round(2.5 * g.players[i].buyIn), `seat ${i} has its cap`);
  }
  runUntil(T, () => handsPlayed(T) >= 400);
  // no hand starts with a short bot above its cap; each one cashed out and sat back down with its buy-in
  const outs = cashOuts(T);
  for (const i of short) {
    const p = g.players[i];
    const maxStart = Math.max(...T.hands.map((h) => h.starts[i]));
    assert.ok(maxStart <= p.maxStack, `seat ${i} started a hand with ${maxStart} > ${p.maxStack}`);
    const mine = outs.get(room.seats[i].name) || [];
    assert.ok(mine.length > 0, `seat ${i} (${room.seats[i].name}) cashed out`);
    assert.ok(mine.every((x) => x.back === p.buyIn && x.out > p.maxStack - p.buyIn), JSON.stringify(mine));
    assert.equal(room.seats[i].cashedOut, mine.reduce((a, x) => a + x.out, 0), 'the seat counts what it took off the table');
    assert.equal(p.cashedOut, room.seats[i].cashedOut);
  }
  for (const i of [0, 3, 5]) assert.ok(!outs.has(room.seats[i].name) && !room.seats[i].cashedOut, `seat ${i} never cashes out`);
  // a bot that busts rebuys for its own buy-in
  const rebuys = T.toasts.filter((t) => t.startsWith(`${room.seats[4].name} rebuys for`));
  assert.ok(rebuys.length > 0 && rebuys.every((t) => t.endsWith(` ${g.players[4].buyIn}`)), JSON.stringify(rebuys.slice(0, 3)));
  // the ledger: every cash-out is a seat's
  const a = room.chipAudit();
  assert.equal(a.cashOuts, room.seats.reduce((x, st) => x + (st.cashedOut || 0), 0));
  T.host.say({ t: 'end' });
  const standings = ann.log.find((m) => m.t === 'gameOver').standings;
  assert.equal(standings.reduce((x, r) => x + r.net, 0), 0, 'the results sum to zero');
  for (const r of standings) {
    const st = room.seats[r.seat];
    assert.equal(r.chips, g.players[r.seat].stack + st.reserved + (st.cashedOut || 0), `${r.name}: chips at the table + cashed out`);
    assert.equal(r.net, r.chips - r.boughtIn);
  }
  healthy(T);
  room.destroy();
});

test('COEN-4 Mystery hosted table: the cap moves with the bot when the room shuffles the bots; types stay hidden', () => {
  let moved = 0;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const T = hostedTable(TABLE({ reveal: false, seed: String(seed) }), { customBots: COPY, seed });
    const room = T.room;
    assert.equal(room.options.hideBotTypes, true);
    const asked = T.req.cfg.seats.map((s) => (s.human || s.open ? null : s.bot ? 'custom' : s.botId));
    room.seats.forEach((st, i) => {
      if (st.kind !== 'bot') return;
      const own = st.def.buyInBB > 0;
      assert.equal(st.botCfg.stack, own ? st.def.buyInBB * room.cfg.bigBlind : undefined, `seed ${seed} seat ${i} (${st.def.id})`);
      assert.equal(st.botCfg.maxStack, own ? Math.round(2.5 * st.botCfg.stack) : undefined, `seed ${seed} seat ${i} (${st.def.id})`);
      if ((st.def.custom ? 'custom' : st.def.id) !== asked[i]) moved++;
    });
    if (seed > 2) {
      room.destroy();
      continue;
    }
    const ann = client(T, 'Ann');
    runUntil(T, () => ann.seat >= 0);
    T.host.say({ t: 'start' });
    runUntil(T, () => handsPlayed(T) >= 200);
    const outs = cashOuts(T);
    const g = room.session.game;
    for (const i of shortSeats(T)) assert.ok(Math.max(...T.hands.map((h) => h.starts[i])) <= g.players[i].maxStack, `seed ${seed} seat ${i}`);
    for (const [name] of outs) assert.ok(shortSeats(T).some((i) => room.seats[i].name === name), `${name} cashed out but is not a short-stack bot`);
    assert.ok(outs.size > 0, 'somebody cashed out');
    assert.ok(!ann.log.some((m) => m.t === 'room' && m.info.seats.some((s) => 'botId' in s)), 'no bot type in any info before the end');
    T.host.say({ t: 'end' });
    const info = ann.log.filter((m) => m.t === 'room').at(-1).info;
    assert.ok(info.over && info.seats.filter((s) => s.kind === 'bot').every((s) => s.botId), 'types revealed at the end');
    healthy(T);
    room.destroy();
  }
  assert.ok(moved > 0, 'the room did shuffle bots over seats');
});

test('COEN-4 neighbours: seat changes between hands keep the audit; no cash-out without rebuys or in a Sit & Go', () => {
  // a guest joins, sits out, comes back and leaves; another is removed by the host; the short bots keep cashing out
  const T = hostedTable(TABLE({ seats: pinned(['shortstack', 'callbot', 'station', 'limp-shover', 'maniac']) }), { friends: 2 });
  const room = T.room;
  const ann = client(T, 'Ann');
  runUntil(T, () => ann.seat >= 0);
  T.host.say({ t: 'start' });
  runUntil(T, () => handsPlayed(T) >= 60);
  ann.say({ t: 'sitOut', on: true });
  runUntil(T, () => handsPlayed(T) >= 90);
  assert.equal(room.seats[ann.seat].sittingOut, true);
  ann.say({ t: 'sitOut', on: false });
  runUntil(T, () => handsPlayed(T) >= 130);
  ann.say({ t: 'leave' });
  const bob = client(T, 'Bob');
  runUntil(T, () => bob.seat >= 0 && handsPlayed(T) >= 170);
  T.host.say({ t: 'kick', seat: bob.seat });
  runUntil(T, () => handsPlayed(T) >= 260);
  const outs = cashOuts(T);
  assert.ok((outs.get(room.seats[1].name) || []).length > 0 && (outs.get(room.seats[4].name) || []).length > 0, JSON.stringify([...outs.keys()]));
  T.host.say({ t: 'end' });
  const st = T.host.log.find((m) => m.t === 'gameOver').standings;
  for (const r of st) assert.equal(r.net, r.chips - r.boughtIn);
  healthy(T);
  room.destroy();

  // No rebuys: the cap travels to the room, but nobody cashes out
  const off = hostedTable(TABLE({ stacks: 'off' }), { customBots: COPY, friends: 1 });
  assert.equal(off.room.options.autoRebuy, false);
  assert.equal(off.req.cfg.seats[1].maxStack, 200);
  off.host.say({ t: 'start' });
  runUntil(off, () => handsPlayed(off) >= 40 || off.room.waiting || off.room.over);
  assert.equal(cashOuts(off).size, 0);
  assert.equal(off.room.ledger.cashOuts, 0);
  healthy(off);
  off.room.destroy();

  // Sit & Go: no own stacks, no caps, no cash-outs
  const sng = hostedTable({ mode: 'sng', size: 4, preset: 'custom', seats: pinned(['shortstack', 'limp-shover', 'custom:c1']) }, { customBots: COPY });
  assert.ok(sng.req.cfg.seats.every((s) => !('stack' in s) && !('maxStack' in s)), JSON.stringify(sng.req.cfg.seats));
  const cleo = client(sng, 'Cleo', null, { play: checkFold });
  runUntil(sng, () => cleo.seat >= 0);
  sng.host.say({ t: 'start' });
  runUntil(sng, () => sng.room.over || handsPlayed(sng) >= 150);
  assert.equal(cashOuts(sng).size, 0);
  assert.ok(sng.room.session.game.players.every((p) => p.maxStack === null));
  healthy(sng);
  sng.room.destroy();
});
