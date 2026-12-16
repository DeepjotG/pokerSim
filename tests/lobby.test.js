// Lobby (pure part): every setup the lobby can produce must build a valid Session that deals and finishes hands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGame,
  quickGame,
  normalizeSetup,
  setupLabel,
  parseSeed,
  seatPositions,
  matchAssist,
  presetDifficulty,
  DEFAULT_SETUP,
  ASSISTS,
  ASSIST_ORDER,
  CASH_DEPTHS,
  cleanSeatName,
} from '../src/ui/lobby.js';
import { estimateFingerprint, styleLabel, effectiveParams, customSeatCfg, botTraits, CUSTOM_PREFIX } from '../src/ui/botbuilder.js';
import { groupBots } from '../src/ui/botpicker.js';
import { Session, payoutsFor, DEFAULT_SCHEDULE } from '../src/game/session.js';
import { createBot, BOTS, BOT_GROUPS, TABLE_PRESETS, getBot } from '../src/ui/bridge.js';

/** Build the Session and play `hands` hands to the end (the human checks, calls small bets or folds). */
function play(game, hands = 2) {
  const s = new Session(game.session, { botFactory: createBot });
  const total0 = s.game.players.reduce((a, p) => a + p.stack, 0);
  for (let h = 0; h < hands && !s.over; h++) {
    s.startHand();
    for (let guard = 0; !s.isHandOver() && guard < 500; guard++) {
      if (s.isHumanTurn()) {
        const L = s.game.viewFor(s.hero).legal;
        s.humanAct(L.canCheck ? { type: 'check' } : L.toCall <= 3 * s.bigBlind ? { type: 'call' } : { type: 'fold' });
      } else s.runBots(50);
    }
    assert.ok(s.isHandOver(), `${game.label}: hand ${h + 1} finished`);
  }
  if (game.session.mode === 'tournament') {
    const total = s.game.players.reduce((a, p) => a + p.stack, 0);
    assert.equal(total, total0, `${game.label}: chips conserved`);
  }
  return s;
}

const names = (g) => g.session.seats.map((x) => x.name);

test('quick play on first run: 6-max cash, 100 bb, Mixed table, Clean assists', () => {
  const g = quickGame();
  assert.equal(g.label, '6-max cash · 100 bb');
  assert.equal(g.session.mode, 'cash');
  assert.equal(g.session.seats.length, 6);
  assert.deepEqual(g.session.seats[0], { name: 'You', human: true });
  assert.equal(g.session.bigBlind, 2);
  assert.equal(g.session.startingStack, 200);
  assert.equal(g.session.autoRebuy, true);
  assert.equal(g.settings.assistPreset, 'clean');
  assert.equal(g.settings.hideBotTypes, false);
  assert.equal(g.setup.preset, 'mixed');
  const mixed = TABLE_PRESETS.find((p) => p.id === 'mixed');
  assert.deepEqual(
    g.session.seats.slice(1).map((s) => s.botId),
    Array.from({ length: 5 }, (_, i) => mixed.bots[i % mixed.bots.length]),
  );
  for (const s of g.session.seats.slice(1)) assert.ok(getBot(s.botId), `${s.botId} is a catalogue bot`);
  play(g);
});

test('every mode, size and stack option builds a valid session that deals hands', () => {
  const setups = [];
  for (let size = 2; size <= 9; size++) {
    setups.push({ mode: 'cash', size });
    setups.push({ mode: 'sng', size });
    setups.push({ mode: 'watch', size });
    setups.push({ mode: 'watch', size, watchFormat: 'sng' });
  }
  for (const depth of [...CASH_DEPTHS, 13, 500]) setups.push({ mode: 'cash', depth });
  for (const ante of ['none', 'bb', 'classic']) for (const stacks of ['rebuy', 'reset', 'off']) setups.push({ mode: 'cash', size: 6, ante, stacks });
  for (const structure of ['hyper', 'turbo', 'regular']) for (const sngStack of [500, 1000, 1500, 2000]) setups.push({ mode: 'sng', size: 6, structure, sngStack });
  for (const huDepth of [5, 10, 15, 20, 40, 100, 200]) setups.push({ mode: 'hu', huDepth });
  setups.push({ mode: 'hu', huFormat: 'sng', structure: 'hyper' });
  setups.push({ mode: 'drill' }, { mode: 'drill', drillLo: 8, drillHi: 8 }, { mode: 'drill', drillLo: 12, drillHi: 4 });
  for (const preset of [...TABLE_PRESETS.map((p) => p.id), 'random', 'mystery']) setups.push({ mode: 'cash', size: 9, preset });
  for (const raw of setups) {
    const g = buildGame({ ...raw, seed: '7' });
    const s = g.setup;
    const n = s.mode === 'hu' || s.mode === 'drill' ? 2 : s.size;
    assert.equal(g.session.seats.length, n, `${g.label}: seats`);
    const humans = g.session.seats.filter((x) => x.human).length;
    assert.equal(humans, s.mode === 'watch' ? 0 : 1, `${g.label}: human seats`);
    if (humans) assert.equal(g.session.seats[0].name, 'You');
    assert.equal(new Set(names(g)).size, n, `${g.label}: unique names`);
    for (const seat of g.session.seats.filter((x) => !x.human)) assert.ok(getBot(seat.botId), `${g.label}: ${seat.botId}`);
    assert.ok(typeof g.label === 'string' && !/undefined|NaN|null/.test(g.label), g.label);
    assert.equal(g.session.seed, 7);
    const fmt = s.mode === 'hu' ? s.huFormat : s.mode === 'watch' ? s.watchFormat : s.mode;
    if (fmt === 'sng') {
      assert.equal(g.session.mode, 'tournament');
      assert.deepEqual(g.session.schedule, DEFAULT_SCHEDULE);
      assert.ok([5, 10, 15].includes(g.session.handsPerLevel));
      assert.equal(g.session.autoRebuy, false);
    } else if (fmt === 'drill') {
      assert.equal(g.session.mode, 'pushfold');
      const lo = Math.min(s.drillLo, s.drillHi);
      assert.equal(g.session.drillStacks[0], lo);
      assert.equal(g.session.drillStacks.length, s.drillHi - s.drillLo + 1);
    } else {
      assert.equal(g.session.mode, 'cash');
      assert.ok(g.session.startingStack >= (s.mode === 'hu' ? 5 : 10) * g.session.bigBlind, `${g.label}: stack`);
    }
    play(g, fmt === 'drill' ? 4 : 2);
  }
});

test('heads-up and the drill: one opponent; antes never apply heads-up', () => {
  const hu = buildGame({ mode: 'hu', huDepth: 15, ante: 'classic', size: 9 });
  assert.equal(hu.session.seats.length, 2);
  assert.equal(hu.session.ante, 0);
  assert.equal(hu.session.startingStack, 30);
  assert.equal(hu.label, 'Heads-up cash · 15 bb');
  const husng = buildGame({ mode: 'hu', huFormat: 'sng' });
  assert.equal(husng.session.mode, 'tournament');
  assert.deepEqual(payoutsFor(husng.session.seats.length), [1]);
  const drill = buildGame({ mode: 'drill', drillLo: 5, drillHi: 9 });
  assert.equal(drill.session.mode, 'pushfold');
  assert.deepEqual(drill.session.drillStacks, [5, 6, 7, 8, 9]);
  assert.equal(drill.label, 'Push/fold drill · 5–9 bb');
  assert.equal(drill.session.seats[1].botId, drill.setup.drillRef);
  assert.equal(drill.session.drillSeat, 'both');
  assert.equal(buildGame({ mode: 'drill', drillSeat: 'nonsense' }).session.drillSeat, 'both');
  for (const [seat, pos] of [['sb', 'SB'], ['bb', 'BB']]) {
    const g = buildGame({ mode: 'drill', drillSeat: seat, seed: '3' });
    assert.equal(g.session.drillSeat, seat);
    const s = new Session(g.session, { botFactory: (sc, o) => createBot(sc, o) });
    for (let h = 0; h < 3; h++) {
      s.startHand();
      assert.equal(s.game.hand.positions[s.hero], pos);
      while (!s.isHandOver()) {
        if (s.isHumanTurn()) s.humanAct({ type: 'fold' });
        else s.runBots();
      }
    }
  }
});

test('antes, stacks and SNG take-backs map to the session and settings', () => {
  const bb = buildGame({ mode: 'cash', ante: 'bb' }).session;
  assert.deepEqual([bb.smallBlind, bb.bigBlind, bb.ante, bb.anteType], [1, 2, 2, 'bb']);
  const classic = buildGame({ mode: 'cash', ante: 'classic', depth: 40 }).session;
  assert.deepEqual([classic.smallBlind, classic.bigBlind, classic.ante, classic.anteType, classic.startingStack], [10, 20, 2, 'classic', 800]);
  assert.equal(buildGame({ mode: 'cash', stacks: 'reset' }).session.resetStacks, true);
  assert.equal(buildGame({ mode: 'cash', stacks: 'off' }).session.autoRebuy, false);
  assert.equal(buildGame({ mode: 'sng' }).settings.allowUndo, false, 'SNGs play for real');
  assert.equal(buildGame({ mode: 'sng', practiceSng: true }).settings.allowUndo, true, 'Practice SNG allows take-backs');
  const watch = buildGame({ mode: 'watch' }).settings;
  assert.deepEqual([watch.overlayOpen, watch.hud, watch.allowUndo], [false, true, false]);
});

test('assists presets produce the documented settings patch', () => {
  for (const a of ASSIST_ORDER.filter((x) => x !== 'custom')) {
    const st = buildGame({ assist: a }).settings;
    assert.equal(st.assistPreset, a);
    assert.equal(st.grading, true);
    for (const [k, v] of Object.entries(ASSISTS[a].values)) assert.equal(st[k], v, `${a}.${k}`);
    assert.equal(matchAssist(ASSISTS[a].values), a);
  }
  const exam = buildGame({ assist: 'exam' }).settings;
  assert.deepEqual([exam.coachTiming, exam.allowUndo, exam.showHandStrength, exam.revealFoldedInReview], ['afterHand', false, false, false]);
  const custom = buildGame({ assist: 'custom', custom: { ...ASSISTS.clean.values, hud: true, coachTiming: 'off' } }).settings;
  assert.deepEqual([custom.assistPreset, custom.hud, custom.coachTiming], ['custom', true, 'off']);
  assert.equal(matchAssist({ ...ASSISTS.clean.values, hud: true }), 'custom');
});

test('Mystery hides bot types: neutral names, shuffled seats, deterministic per seed', () => {
  const a = buildGame({ mode: 'cash', size: 9, preset: 'mystery', seed: 'blind test' });
  assert.equal(a.setup.reveal, false);
  assert.equal(a.settings.hideBotTypes, true);
  assert.equal(a.settings.revealFoldedInReview, false);
  const botNames = new Set(BOTS.flatMap((b) => [b.name, b.short]));
  for (const s of a.session.seats.slice(1)) assert.ok(!botNames.has(s.name), `${s.name} gives nothing away`);
  const b = buildGame({ mode: 'cash', size: 9, preset: 'mystery', seed: 'blind test' });
  assert.deepEqual(a.session.seats, b.session.seats, 'same seed, same table');
  const c = buildGame({ mode: 'cash', size: 9, preset: 'mystery', seed: 'another' });
  assert.notDeepEqual(a.session.seats, c.session.seats);
  // reveal off with a normal preset hides the types too
  const hidden = buildGame({ mode: 'cash', size: 6, preset: 'mixed', reveal: false });
  assert.equal(hidden.settings.hideBotTypes, true);
  assert.ok(hidden.session.seats.slice(1).every((s) => !botNames.has(s.name)));
  play(a);
});

test('seat names are the bot names, made unique; pinned seats survive a preset change', () => {
  const fish = BOTS.find((b) => b.id === 'fish') ? 'fish' : BOTS[0].id;
  const def = getBot(fish);
  const seats = Array.from({ length: 9 }, () => ({ ref: fish, pinned: true }));
  const g = buildGame({ mode: 'cash', size: 4, preset: 'tough-regs', seats });
  const base = def.short || def.name;
  assert.deepEqual(names(g), ['You', base, `${base} 2`, `${base} 3`]);
  // unpinned seats follow the preset
  const s = normalizeSetup({ preset: 'tough-regs', seats: [{ ref: fish, pinned: true }, { ref: fish, pinned: false }] });
  const tough = TABLE_PRESETS.find((p) => p.id === 'tough-regs').bots;
  assert.equal(s.seats[0].ref, fish);
  assert.equal(s.seats[1].ref, tough[1 % tough.length]);
});

test('typed seat names: cleaned, unique, and they stay with the seat when types are hidden', () => {
  assert.equal(cleanSeatName('  Big\u0007   Fish  '), 'Big Fish');
  assert.equal(cleanSeatName('A very long name for a seat'), 'A very long name');
  assert.equal(cleanSeatName(42), '');
  assert.equal(cleanSeatName(undefined), '');
  const fish = BOTS.find((b) => b.id === 'fish') ? 'fish' : BOTS[0].id;
  const seats = [{ ref: fish, pinned: true, name: 'Bob' }, { ref: fish, pinned: true, name: 'Bob' }, { ref: fish, pinned: true, name: 'You' }, { ref: fish, pinned: true, name: '' }];
  const g = buildGame({ mode: 'cash', size: 5, preset: 'custom', seats });
  const def = getBot(fish);
  assert.deepEqual(names(g), ['You', 'Bob', 'Bob 2', 'You 2', def.short || def.name]);
  assert.ok(g.session.seats.slice(1).every((x) => x.botId === fish));
  assert.equal(normalizeSetup({ seats: [{ ref: fish, name: '  Ann ' }] }).seats[0].name, 'Ann');
  // types hidden: the bots are shuffled between seats, the typed names are not
  const hiddenSeats = Array.from({ length: 5 }, (_, i) => ({ ref: BOTS[i % BOTS.length].id, pinned: true, name: `P${i + 1}` }));
  const h = buildGame({ mode: 'cash', size: 6, preset: 'custom', reveal: false, seed: 7, seats: hiddenSeats });
  assert.deepEqual(names(h), ['You', 'P1', 'P2', 'P3', 'P4', 'P5']);
  play(h);
});

test('custom bots are seated as { name, botId: base, bot: { base, params, name } }', () => {
  const tpl = BOTS.find((b) => b.id === 'tag') || BOTS[0];
  const cb = { id: 'b1', name: 'My nit', base: tpl.id, params: { ...effectiveParams(tpl), vpip: 0.1, pfr: 0.08 } };
  const g = buildGame({ mode: 'cash', size: 3, preset: 'custom', seats: [{ ref: CUSTOM_PREFIX + 'b1', pinned: true }] }, { customBots: [cb] });
  const seat = g.session.seats[1];
  assert.deepEqual(seat, { name: 'My nit', botId: tpl.id, bot: { base: tpl.id, params: cb.params, name: 'My nit' } });
  assert.deepEqual(customSeatCfg(cb, 'X'), { name: 'X', botId: tpl.id, bot: { base: tpl.id, params: cb.params, name: 'My nit' } });
  play(g);
  // a deleted custom bot falls back to the preset
  const gone = normalizeSetup({ preset: 'mixed', seats: [{ ref: CUSTOM_PREFIX + 'zzz', pinned: true }] }, [cb]);
  assert.ok(getBot(gone.seats[0].ref));
  assert.equal(gone.seats[0].pinned, false);
});

test('normalizeSetup clamps everything and never throws on junk', () => {
  for (const junk of [null, undefined, 42, 'x', [], { mode: 'poker', size: 99, depth: -5, drillLo: 99, drillHi: -3, seats: 'no', assist: '?', units: 'm', preset: 'nope' }]) {
    const s = normalizeSetup(junk);
    assert.ok(['cash', 'sng', 'hu', 'drill', 'watch'].includes(s.mode));
    assert.ok(s.size >= 2 && s.size <= 9);
    assert.ok(s.depth >= 10 && s.depth <= 500);
    assert.ok(s.drillLo >= 3 && s.drillLo <= s.drillHi && s.drillHi <= 15);
    assert.equal(s.seats.length, 9);
    assert.ok(s.seats.every((x) => x.ref === null || x.ref === 'mystery' || getBot(x.ref)));
    assert.ok(ASSIST_ORDER.includes(s.assist));
    assert.ok(['bb', 'chips'].includes(s.units));
    play(buildGame(junk), 1);
  }
  const s = normalizeSetup({ size: 20, depth: 3, drillLo: 12, drillHi: 4 });
  assert.deepEqual([s.size, s.depth, s.drillLo, s.drillHi], [9, 10, 4, 12]);
  assert.equal(DEFAULT_SETUP.mode, 'cash');
});

test('seed text: blank is random, digits are used as is, other text is hashed', () => {
  assert.equal(parseSeed('123'), 123);
  assert.equal(parseSeed(' 42 '), 42);
  assert.equal(parseSeed('hello'), parseSeed('hello'));
  assert.notEqual(parseSeed('hello'), parseSeed('hellp'));
  const r = parseSeed('');
  assert.ok(Number.isInteger(r) && r >= 0);
  assert.equal(buildGame({ seed: 'abc' }).session.seed, parseSeed('abc'));
  assert.deepEqual(buildGame({ seed: '99' }).session.seats, buildGame({ seed: '99' }).session.seats);
});

test('labels read well for every mode', () => {
  assert.equal(setupLabel(normalizeSetup({ mode: 'cash', size: 9, depth: 40, ante: 'bb' })), '9-max cash · 40 bb · BB ante');
  assert.equal(setupLabel(normalizeSetup({ mode: 'cash', size: 2 })), 'Heads-up cash · 100 bb');
  assert.equal(setupLabel(normalizeSetup({ mode: 'sng', size: 6, structure: 'hyper' })), 'SNG · 6 players · Hyper');
  assert.equal(setupLabel(normalizeSetup({ mode: 'hu', huFormat: 'sng', structure: 'regular' })), 'Heads-up SNG · Regular');
  assert.equal(setupLabel(normalizeSetup({ mode: 'drill', drillLo: 7, drillHi: 7 })), 'Push/fold drill · 7 bb');
  assert.equal(setupLabel(normalizeSetup({ mode: 'watch', size: 4, watchFormat: 'sng' })), 'Watch bots · 4-player SNG');
});

test('preview seat positions: hero bottom-centre, symmetric, all near the rail', () => {
  for (let n = 2; n <= 9; n++) {
    const p = seatPositions(n);
    assert.equal(p.length, n);
    assert.ok(Math.abs(p[0][0] - 50) < 1e-9 && p[0][1] > 100, `n=${n}: first seat bottom-centre`);
    for (const [x, y] of p) assert.ok(x > -10 && x < 110 && y > -10 && y < 110, `n=${n}: ${x},${y}`);
    // mirror symmetry around the vertical axis: every seat has a twin at (100 - x, y)
    for (const [x, y] of p) assert.ok(p.some(([u, v]) => Math.abs(u - (100 - x)) < 1e-6 && Math.abs(v - y) < 1e-6), `n=${n}: twin of ${x},${y}`);
    // no two seats closer than a seat width (in a 2:1 box, percent of height)
    for (let i = 0; i < n; i++)
      for (let j = i + 1; j < n; j++) {
        const dx = (p[i][0] - p[j][0]) * 2;
        const dy = p[i][1] - p[j][1];
        assert.ok(Math.hypot(dx, dy) > 40, `n=${n}: seats ${i} and ${j} apart`);
      }
  }
});

test('fingerprint estimate moves the right way with the sliders', () => {
  const tpl = BOTS.find((b) => b.id === 'tag') || BOTS[0];
  const base = effectiveParams(tpl);
  const fp = estimateFingerprint(base, tpl);
  assert.ok(Number.isFinite(fp.vpip) && Number.isFinite(fp.pfr) && Number.isFinite(fp.af) && Number.isFinite(fp.wtsd));
  assert.ok(estimateFingerprint({ ...base, aggr: Math.min(1, (base.aggr ?? 0.5) + 0.4) }, tpl).af > fp.af, 'more aggression, higher AF');
  assert.ok(estimateFingerprint({ ...base, callMargin: -0.15 }, tpl).wtsd > estimateFingerprint({ ...base, callMargin: 0.1 }, tpl).wtsd, 'looser calls, more showdowns');
  assert.ok(estimateFingerprint({ ...base, vpip: 0.6, pfr: 0.1 }, tpl).vpip > fp.vpip);
  // the estimate is what the bot will play, not the slider's own number (tests/fix-review2-botsa.test.js)
  const allRaise = estimateFingerprint({ ...base, pfr: 0.9, vpip: 0.2 }, tpl);
  assert.ok(allRaise.pfr <= allRaise.vpip + 1e-9 && allRaise.vpip < 30, 'PFR never above VPIP');
  for (const k of ['vpip', 'pfr', 'af', 'wtsd']) assert.ok(fp.ranges[k][0] <= fp[k] && fp[k] <= fp.ranges[k][1]);
  const nit = styleLabel(estimateFingerprint({ ...base, vpip: 0.1, pfr: 0.08 }, tpl), { ...base, vpip: 0.1, pfr: 0.08 });
  assert.match(nit.label, /tight|nit|rock/i);
  // a wide VPIP slider alone is not a loose bot: the hands it does not raise need Limping to come in
  const loose = { ...base, vpip: 0.55, pfr: 0.04, limp: 0.6, aggr: 0.1, callMargin: -0.2 };
  const station = styleLabel(estimateFingerprint(loose, tpl), loose);
  assert.match(station.label, /loose|station|passive|fish|whale/i);
});

test('picker helpers: groups resolve to catalogue bots, traits are consistent', () => {
  for (const g of BOT_GROUPS) assert.ok(groupBots(g).every((b) => getBot(b.id)), g.id);
  for (const b of BOTS) {
    const t = botTraits(b);
    assert.ok(!(t.loose && t.tight), `${b.id}: not both loose and tight`);
    assert.ok(!(t.passive && t.aggressive), `${b.id}: not both passive and aggressive`);
  }
  for (const p of TABLE_PRESETS) {
    const d = presetDifficulty(p);
    assert.ok(d == null || (d >= 1 && d <= 5), p.id);
  }
});
