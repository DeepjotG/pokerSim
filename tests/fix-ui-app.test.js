// Regression tests for the UI/app review findings (spoilers, coach timing, Mystery reveal, practice numbers...).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Controller } from '../src/ui/controller.js';
import { shownState, isSettled } from '../src/ui/shown.js';
import { gradesShowNow, heldFeedback, lossIsExact, hintsLocked, lossOf } from '../src/ui/hud.js';
import { seatAvatar, halfSheetHeight, halfFits, practiceStats, leakTable, evGapNote, sprBehindBB, sprHowLine, coachRangeEquity, rangeEquityText } from '../src/ui/overlay.js';
import { minStripHeight } from '../src/ui/table.js';
import { toastSpot } from '../src/ui/toastspot.js';
import { whoWasWho, handCounts, practiceSummary } from '../src/ui/dialogs.js';
import { didVerb, flashGivesWay } from '../src/ui/drill.js';

// Deterministic manual scheduler (same as tests/controller.test.js): runs queued callbacks in time order.
function manualScheduler() {
  let q = [];
  let id = 0;
  let now = 0;
  const api = {
    schedule(fn, ms) {
      const t = { id: ++id, at: now + (ms || 0), fn };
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
    runUntil(pred, max = 200000) {
      while (!pred() && max-- > 0) if (!api.runNext()) break;
      return pred();
    },
    get now() {
      return now;
    },
    get size() {
      return q.length;
    },
  };
  return api;
}

/** Heads-up vs a calling station; the hero jams every hand until a hand ends in an all-in run-out. */
function jamUntilRunout(c, sch) {
  for (let k = 0; k < 40; k++) {
    sch.runUntil(() => c.phase === 'hero');
    const L = c.tableState().legal;
    c.act(L.canRaise ? { type: 'raise', amount: L.maxRaiseTo } : { type: 'call' });
    sch.runUntil(() => c.session.isHandOver());
    const h = c.session.hand;
    if (h.allIn && h.allIn.board.length < 5) return h;
    sch.runUntil(() => c.phase === 'handOver');
    c.deal();
  }
  throw new Error('no all-in run-out');
}

test('UI-1: until the table has run the board out, the result, run-out cards and award are masked', () => {
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'normal', autoDeal: false } });
  const handEnds = [];
  c.on('handEnd', (d) => handEnds.push(d.state));
  c.newGame({ mode: 'cash', seats: [{ name: 'You', human: true }, { name: 'Cal', botId: 'callbot' }], smallBlind: 1, bigBlind: 2, startingStack: 40, seed: 21 });
  const h = jamUntilRunout(c, sch);
  assert.equal(handEnds.filter((s) => s.handNumber === h.number).length, 0, 'handEnd waits for the run-out animation');
  assert.equal(c.settled, false);
  const st = c.tableState();
  assert.equal(st.settled, false);
  assert.ok(st.result, 'the engine result exists (the table animates towards it)');
  assert.equal(st.board.length, 5);
  assert.deepEqual(st.shownBoard, h.allIn.board, 'shownBoard = the board when the betting ended');
  const sh = shownState(st);
  assert.equal(isSettled(sh), false);
  assert.equal(sh.result, null, 'no result before handEnd');
  assert.equal(sh.over, false);
  assert.deepEqual(sh.board, h.allIn.board, 'no run-out cards before the table deals them');
  for (const s of sh.seats) {
    assert.equal(s.won, 0);
    assert.equal(s.net, 0);
    assert.equal(s.winner, false);
    assert.equal(s.busted, false);
  }
  const awarded = st.seats.reduce((x, s) => x + s.won, 0);
  assert.ok(awarded > 0);
  assert.equal(sh.seats.reduce((x, s) => x + s.stack, 0), st.seats.reduce((x, s) => x + s.stack, 0) - awarded, 'stacks before the award');
  assert.ok(!sh.pots.some((p) => 'winners' in p), 'pot winners are not shown');
  if (sh.heroHand) assert.equal(sh.heroHand.preflop || false, sh.board.length === 0);
  // a pause in the middle of the animation must not lose the end of the hand (it used to stay in phase 'bots')
  c.setPaused(true);
  assert.equal(sch.size, 0, 'nothing runs while paused');
  c.setPaused(false);
  assert.ok(sch.runUntil(() => handEnds.some((s) => s.handNumber === h.number), 50), 'handEnd after resuming');
  assert.equal(c.phase, 'handOver');
  assert.equal(c.settled, true);
  const after = c.tableState();
  assert.equal(after.settled, true);
  assert.equal(shownState(after), after, 'a settled state is shown as is');
  assert.ok(after.result);
});

test('UI-1: a hand that ends while the blinds are posted (all in from the blinds) waits for its run-out', () => {
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'normal', autoDeal: false } });
  const ends = [];
  let dealt = null;
  c.on('update', (u) => {
    if (u.events.some((e) => e.type === 'allin-runout') && dealt === null) dealt = { at: sch.now, duration: u.duration };
  });
  c.on('handEnd', () => ends.push(sch.now));
  // both players have less than a small blind: the first hand is all-in from the posts and runs out at once
  c.newGame({ mode: 'tournament', seats: [{ name: 'You', human: true, stack: 5 }, { name: 'Cal', botId: 'callbot', stack: 5 }], seed: 3 });
  assert.ok(c.session.hand.finished, 'the hand ended inside deal()');
  assert.ok(dealt && dealt.duration > 1000, 'the deal update carries the run-out timeline');
  assert.equal(c.settled, false);
  sch.runUntil(() => ends.length > 0);
  assert.ok(ends[0] >= dealt.at + dealt.duration, `handEnd at ${ends[0]} ms, the run-out ends at ${dealt.at + dealt.duration} ms`);
});

test('UI-1: shownState leaves a running hand untouched and masks a finished, unsettled one', () => {
  const running = { settled: true, result: null, board: [1, 2, 3], seats: [] };
  assert.equal(shownState(running), running);
  assert.equal(shownState(null), null);
  const st = {
    settled: false,
    street: 'river',
    board: [0, 13, 26, 39, 1],
    shownBoard: [0, 13, 26],
    heroSeat: 0,
    heroHand: { made: 'Full house' },
    result: { showdown: true, won: [0, 40], net: [-20, 20], pots: [{ amount: 40, eligible: [0, 1], winners: [1] }] },
    pots: [{ amount: 40, eligible: [0, 1], winners: [1] }],
    over: true,
    handsPlayed: 9,
    seats: [
      { seat: 0, isHero: true, stack: 0, won: 0, net: -20, winner: false, busted: true, inHand: true, cards: [51, 50] },
      { seat: 1, stack: 60, won: 40, net: 20, winner: true, busted: false, inHand: true, cards: [49, 48] },
      { seat: 2, stack: 0, won: 0, net: 0, winner: false, busted: true, inHand: false, cards: null },
    ],
  };
  const sh = shownState(st);
  assert.deepEqual(sh.board, [0, 13, 26]);
  assert.equal(sh.street, 'flop');
  assert.equal(sh.result, null);
  assert.equal(sh.over, false);
  assert.equal(sh.handsPlayed, 8);
  assert.deepEqual(sh.pots, [{ amount: 40, eligible: [0, 1] }]);
  assert.deepEqual(
    sh.seats.map((s) => [s.stack, s.won, s.net, s.winner, s.busted]),
    [
      [0, 0, 0, false, false],
      [20, 0, 0, false, false],
      [0, 0, 0, false, true],
    ],
  );
  assert.notEqual(sh.heroHand && sh.heroHand.made, 'Full house', 'the hand label follows the shown board');
  assert.equal(st.board.length, 5, 'the input is not mutated');
});

// ------------------------------------------------------------------ UI-3: coach timing holds the grades back

const dec = (index, grade, evLossBB = 0, extra = {}) => ({ index, handNumber: 1, grade: { grade, evLossBB, text: `${grade} text` }, ...extra });

test('UI-3: grades show right after a decision only under the Live and After-I-act timings', () => {
  assert.equal(gradesShowNow({ coachTiming: 'live' }), true);
  assert.equal(gradesShowNow({ coachTiming: 'afterAct' }), true);
  assert.equal(gradesShowNow({ coachTiming: 'afterHand' }), false);
  assert.equal(gradesShowNow({ coachTiming: 'off' }), false);
});

test('UI-3: held feedback is one message after the hand, about its worst decision', () => {
  const ds = [dec(0, 'fine'), dec(1, 'mistake', 2.5), dec(2, 'inaccuracy', 0.4), dec(3, 'mistake', 1.1)];
  // 'After the hand' with the HUD layer: the grade toast of the worst decision (the latest of equal grades)
  assert.deepEqual(heldFeedback(ds, { coachTiming: 'afterHand', hud: true, mistakeAlerts: 'off' }), { decision: ds[3], kind: 'grade' });
  // without the HUD: only a mistake alert, and only when the worst grade reaches the alert level
  assert.deepEqual(heldFeedback(ds, { coachTiming: 'afterHand', hud: false, mistakeAlerts: 'mistake' }), { decision: ds[3], kind: 'alert' });
  assert.equal(heldFeedback(ds, { coachTiming: 'afterHand', hud: false, mistakeAlerts: 'blunder' }), null);
  assert.equal(heldFeedback(ds, { coachTiming: 'afterHand', hud: false, mistakeAlerts: 'off' }), null);
  // 'Off' never shows a grade toast, the HUD notwithstanding; alerts still wait for the end of the hand
  assert.deepEqual(heldFeedback(ds, { coachTiming: 'off', hud: true, mistakeAlerts: 'inaccuracy' }), { decision: ds[3], kind: 'alert' });
  assert.equal(heldFeedback(ds, { coachTiming: 'off', hud: true, mistakeAlerts: 'off' }), null);
  assert.equal(heldFeedback([], { coachTiming: 'afterHand', hud: true }), null);
  assert.equal(heldFeedback([{ index: 0, grade: null }], { coachTiming: 'afterHand', hud: true }), null);
});

// ------------------------------------------------------------------ UI-6 / UI-22: Mystery reveal, hand counts

test('UI-6: Mystery bot types stay hidden until the table has shown the end of the session, then show', () => {
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'normal', autoDeal: false, hideBotTypes: true } });
  let atGameOver = null;
  c.on('gameOver', () => (atGameOver = c.tableState()));
  c.newGame({ mode: 'tournament', seats: [{ name: 'You', human: true, stack: 300 }, { name: 'Cal', botId: 'callbot', stack: 300 }], seed: 5 });
  for (let k = 0; k < 80 && !c.session.over; k++) {
    sch.runUntil(() => c.phase === 'hero' || c.session.isHandOver());
    if (c.phase === 'hero') {
      const L = c.tableState().legal;
      c.act(L.canRaise ? { type: 'raise', amount: L.maxRaiseTo } : { type: 'call' });
    }
    sch.runUntil(() => c.session.isHandOver());
    if (c.session.over) break;
    sch.runUntil(() => c.phase === 'handOver');
    c.deal();
  }
  assert.ok(c.session.over, 'the Sit & Go ended');
  assert.equal(c.settled, false, 'the last hand is still being shown');
  assert.equal(c.tableState().seats[1].botId, null, 'no reveal before the table has shown the last hand');
  assert.equal(c.tableState().seats[1].tier, null);
  assert.ok(sch.runUntil(() => atGameOver !== null), 'gameOver');
  assert.equal(atGameOver.seats[1].botId, 'callbot', 'revealed with the end of the session');
});

test('UI-6: who was who lists every bot seat with the bot behind the name, never the hero', () => {
  const c = new Controller({ scheduler: manualScheduler(), settings: { hideBotTypes: true } });
  c.newGame({ mode: 'cash', seats: [{ name: 'You', human: true }, { name: 'Nora', botId: 'tag' }, { name: 'Finn', botId: 'callbot' }], smallBlind: 1, bigBlind: 2, startingStack: 200, seed: 2 });
  const rows = whoWasWho(c.session);
  assert.deepEqual(
    rows.map((r) => [r.seat, r.name, r.bot, r.tier]),
    [
      [1, 'Nora', 'Solid TAG reg', 'Strong'],
      [2, 'Finn', c.session.bots[2].def.name, rows[1].tier],
    ],
  );
  assert.ok(rows[1].tier, 'a type label');
  assert.deepEqual(whoWasWho(null), []);
});

test('UI-22: the results sheet counts the hero\'s own hands, and the table\'s hands only when they differ', () => {
  const tracker = { winrate: (i) => ({ hands: i === 0 ? 45 : 51 }) };
  assert.deepEqual(
    handCounts({ hero: 0, handsPlayed: 51, tracker }).map((x) => [x.label, x.value]),
    [
      ['Your hands', 45],
      ['Hands dealt', 51],
    ],
  );
  assert.deepEqual(handCounts({ hero: 0, handsPlayed: 45, tracker }).map((x) => [x.label, x.value]), [['Your hands', 45]]);
  // watching bots: no hero, the table's count
  assert.deepEqual(handCounts({ hero: -1, handsPlayed: 30, tracker }).map((x) => [x.label, x.value]), [['Hands dealt', 30]]);
});

// ------------------------------------------------------------------ UI-7: Mystery leaderboard avatars

test('UI-7: a hidden bot\'s leaderboard avatar names neither its tier (ring) nor its id (disc colour)', () => {
  const def = { id: 'aggro3b', tier: 'strong' };
  assert.deepEqual(seatAvatar('Nora', def, false, 24), { name: 'Nora', key: 'Nora', tier: null, hidden: true, size: 24 });
  assert.deepEqual(seatAvatar('Nora', def, true, 24), { name: 'Nora', key: 'aggro3b', tier: 'strong', hidden: false, size: 24 });
  assert.deepEqual(seatAvatar('You', null, false, 24), { name: 'You', key: 'You', tier: null, hidden: false, size: 24 });
});

// ------------------------------------------------------------------ UI-9: Exam means no hints

test('UI-9: the Exam preset locks hints for the player (not for a spectator: nothing to hint)', () => {
  assert.equal(hintsLocked({ assistPreset: 'exam' }), true);
  assert.equal(hintsLocked({ assistPreset: 'exam' }, true), false);
  for (const p of ['clean', 'guided', 'learning', 'custom']) assert.equal(hintsLocked({ assistPreset: p }), false, p);
});

// ------------------------------------------------------------------ UI-16 / COACH-17: drill panel and exact grades

test('UI-16: the flashing chart of the last verdict gives way at every new decision unless pinned', () => {
  assert.equal(flashGivesWay({ pinned: false, visible: true }), true);
  assert.equal(flashGivesWay({ pinned: true, visible: true }), false);
  assert.equal(flashGivesWay({ pinned: false, visible: false }), false);
});

test('COACH-17: an SB limp is reported as a limp, not a jam', () => {
  assert.equal(didVerb({ spot: 'sb', chosen: 'call', verb: 'jam' }), 'limp');
  assert.equal(didVerb({ spot: 'sb', chosen: 'call', allIn: true, verb: 'jam' }), 'jam', 'completing all-in is a jam');
  assert.equal(didVerb({ spot: 'sb', chosen: 'raise', verb: 'jam' }), 'jam');
  assert.equal(didVerb({ spot: 'sb', chosen: 'raise', smallRaise: true, verb: 'jam' }), 'raise');
  assert.equal(didVerb({ spot: 'sb', chosen: 'fold', verb: 'jam' }), 'fold');
  assert.equal(didVerb({ spot: 'bb', chosen: 'call', verb: 'call' }), 'call');
});

test('COACH-17: only grades against the heads-up Nash solution are exact (no "est.")', () => {
  assert.equal(lossIsExact({ grade: { grade: 'mistake' }, advice: { source: 'NASH_HU' } }), true);
  for (const source of ['JAMFOLD_APPROX', 'CHART', 'HEURISTIC', 'RIVER_SOLVER', 'pushfold-exact']) assert.equal(lossIsExact({ grade: { grade: 'mistake' }, advice: { source } }), false, source);
  assert.equal(lossIsExact({ grade: { grade: 'mistake', exact: true } }), true);
  assert.equal(lossIsExact(null), false);
});

// ------------------------------------------------------------------ UI-4: the phone sheet at Half leaves the table usable

test('UI-4: on a phone the Half sheet leaves the table its portrait layout; a short phone opens at Peek', () => {
  // the table's portrait layout needs width / height < 0.95; phones are too narrow for a usable landscape felt
  assert.equal(minStripHeight(390), 411);
  assert.ok(390 / minStripHeight(390) < 0.95);
  assert.equal(minStripHeight(768), 326, 'a tablet can use a landscape felt (>= 310 px high)');
  // 390x844: 680 px between the top bar and the dock. It used to be 55% (374 px), leaving the table 306 px: a
  // landscape felt 196 px high where the hero's cards covered the board
  const half = halfSheetHeight(680, 390);
  assert.ok(half < Math.round(680 * 0.55));
  assert.ok(680 - half >= minStripHeight(390), `table strip ${680 - half}`);
  assert.ok(half >= 196, 'still a useful sheet');
  assert.equal(halfFits(680, 390), true);
  for (const [avail, w] of [[732, 414], [576, 360], [768, 430]]) {
    assert.ok(avail - halfSheetHeight(avail, w) >= minStripHeight(w), `${w} px wide`);
    assert.equal(halfFits(avail, w), true);
  }
  // 375x667: no Half sheet leaves room for the table, so the overlay opens at Peek there
  assert.equal(halfFits(503, 375), false);
  // a portrait tablet keeps its 55% sheet
  assert.equal(halfSheetHeight(826, 768), Math.floor(826 * 0.55));
});

// ------------------------------------------------------------------ UI-5 / UI-23: where the toasts go

test('UI-5: on a phone toasts go under the top bar, never over the floating sizing panel or the hero', () => {
  // 375x667, sizing panel open (450-538) over the stage (40-543); the hero's pod ends at 520
  const spot = toastSpot({ stage: { top: 40, bottom: 543, left: 0, width: 375 }, viewport: { width: 375, height: 667 }, sizingTop: 450, hero: { left: 140, width: 95, bottom: 520 }, stackHeight: 44 });
  assert.equal(spot.anchor, 'top');
  assert.equal(spot.top, 46);
  assert.equal(spot.left, 188);
  // Coach sheet at Half: still under the top bar
  assert.equal(toastSpot({ stage: { top: 40, bottom: 720, left: 0, width: 390 }, viewport: { width: 390, height: 844 }, sheetTop: 451, hero: { left: 150, width: 90, bottom: 445 } }).anchor, 'top');
});

test('UI-5: on desktop the stack goes beside when it does not fit between the hero and the dock', () => {
  const base = { stage: { top: 44, bottom: 660, left: 0, width: 880 }, viewport: { width: 1280, height: 800 }, hero: { left: 380, width: 120, bottom: 550 } };
  const one = toastSpot({ ...base, stackHeight: 44 });
  assert.deepEqual(one, { anchor: 'bottom', bottom: 150, left: 440, side: false }, 'one toast fits under the hero');
  const two = toastSpot({ ...base, stackHeight: 96 });
  assert.equal(two.side, true, 'two toasts would reach the hero\'s plate');
  assert.equal(two.left, 14);
  // a sizing panel floating over the stage lifts the floor
  assert.equal(toastSpot({ ...base, sizingTop: 600, stackHeight: 44 }).side, true);
  assert.equal(toastSpot({ ...base, sizingTop: 600, stackHeight: 44 }).bottom, 210);
  // a phone on its side (844x390, drawer open): the corner would cover the hero's cards, so under the top bar
  const low = toastSpot({ stage: { top: 38, bottom: 300, left: 0, width: 444 }, viewport: { width: 844, height: 390 }, hero: { left: 160, width: 110, top: 230, bottom: 270 }, stackHeight: 96, stackWidth: 310 });
  assert.deepEqual(low, { anchor: 'top', top: 44, left: 222, side: false });
});

test('UI-23: with the phone sheet at Full the toasts sit at the bottom of the sheet, not over the top bar', () => {
  const spot = toastSpot({ stage: { top: 40, bottom: 720, left: 0, width: 390 }, viewport: { width: 390, height: 844 }, sheetTop: 40, hero: { left: 150, width: 90, bottom: 700 }, stackHeight: 96 });
  assert.equal(spot.anchor, 'bottom');
  assert.equal(spot.bottom, 134, 'just above the dock');
  assert.ok(844 - spot.bottom - 96 > 40 + 60, 'the whole stack stays clear of the top bar');
  // a tablet's sheet at Half: the stack sits above the sheet
  const tab = toastSpot({ stage: { top: 44, bottom: 870, left: 0, width: 768 }, viewport: { width: 768, height: 1024 }, sheetTop: 416, hero: { left: 330, width: 110, bottom: 380 }, stackHeight: 44 });
  assert.equal(tab.anchor, 'bottom');
  assert.equal(tab.bottom, 1024 - 416 + 10);
});

// ------------------------------------------------------------------ COACH-2: following the coach loses nothing

test('COACH-2: EV lost counts only plays outside the coach\'s mix (Session tab, leak finder, results sheet)', () => {
  // the advisor reports the model gap of a recommended play to the top-EV action as evLossBB (e.g. 19.1 bb for a KK
  // open heads-up); a player who follows the coach must not pile that up as 'EV lost'
  assert.equal(lossOf({ grade: 'best', evLossBB: 19.1 }), 0);
  assert.equal(lossOf({ grade: 'in-mix', evLossBB: 0.57 }), 0);
  assert.equal(lossOf({ grade: 'fine', evLossBB: 0.04 }), 0.04);
  assert.equal(lossOf({ grade: 'mistake', evLossBB: 2.5 }), 2.5);
  assert.equal(lossOf({ grade: 'blunder', evLossBB: NaN }), null);
  assert.equal(lossOf(null), null);
  const ds = [
    { street: 'preflop', toCall: 0, bigBlind: 2, position: 'SB', grade: { grade: 'best', evLossBB: 19.1 } },
    { street: 'flop', toCall: 0, bigBlind: 2, position: 'BTN', grade: { grade: 'in-mix', evLossBB: 0.57 } },
    { street: 'river', toCall: 10, bigBlind: 2, position: 'BTN', grade: { grade: 'mistake', evLossBB: 2.5 } },
    { street: 'river', toCall: 10, bigBlind: 2, position: 'CO', grade: { grade: 'fine', evLossBB: 0.03 } },
  ];
  const ps = practiceStats(ds, 4);
  assert.ok(Math.abs(ps.lostBB - 2.53) < 1e-9, `lost ${ps.lostBB}`);
  const leaks = leakTable(ds);
  assert.equal(leaks[0].key, 'river|facing');
  assert.ok(Math.abs(leaks[0].lostBB - 2.53) < 1e-9);
  assert.equal(leaks.find((r) => r.key === 'preflop|unopened').lostBB, 0, 'no phantom leak where the coach was followed');
  assert.ok(Math.abs(practiceSummary({ decisions: ds }).evLost - 2.53) < 1e-9);
});

// ------------------------------------------------------------------ COACH-3: a Best / Highest EV gap is explained

test('COACH-3: the coach card explains every gap between "Best" and "Highest EV" right under it', () => {
  const own = 'The one-step EV estimate prefers check by 2.3bb, but the strategy plays bet 15bb: the range strategy mixes some hands into each action to stay balanced (bluffs, traps), while the estimate prices this hand alone.';
  const bet15 = { type: 'bet', to: 30, freq: 1, ev: 7.1, evLow: 5, evHigh: 8 };
  const bet3 = { type: 'bet', to: 6.6, freq: 0, ev: 12, evLow: 10, evHigh: 14 };
  // the advisor's own sentence wins (the card then drops it from the warnings list)
  assert.equal(evGapNote({ street: 'turn', source: 'HEURISTIC', warnings: ['EVs are model estimates, not solver values', own] }, bet15, bet3), own);
  // n2-s7 hand 78 (KhKd, turn): Best bet 15bb, Highest EV bet 3.3bb, same family, no advisor warning
  assert.match(evGapNote({ street: 'turn', source: 'HEURISTIC', warnings: ['EVs are model estimates, not solver values'] }, bet15, bet3), /^Both are bets/);
  // multiway preflop chart call with a negative one-step EV
  const call = { type: 'call', freq: 1, ev: -5.8, evLow: -7, evHigh: -4 };
  const fold = { type: 'fold', freq: 0, ev: 0, evLow: 0, evHigh: 0 };
  assert.match(evGapNote({ street: 'preflop', source: 'CHART', baseSource: 'CHART', warnings: [] }, call, fold), /chart is the better guide/);
  // overlapping EV bands: no real conflict
  assert.match(evGapNote({ street: 'flop', source: 'HEURISTIC' }, { type: 'check', freq: 0.8, ev: 1, evLow: 0.2, evHigh: 2 }, { type: 'bet', to: 4, freq: 0.2, ev: 1.3, evLow: 0.5, evHigh: 2.4 }), /uncertainty/);
  assert.match(evGapNote({ street: 'river', source: 'HEURISTIC' }, { type: 'check', freq: 1, ev: 1 }, { type: 'bet', to: 9, freq: 0, ev: 2 }), /balanced/);
  assert.match(evGapNote(null, null, null), /range/);
});

// ------------------------------------------------------------------ COACH-15: the SPR formula adds up

test('COACH-15: the SPR "How computed" line divides the stack behind by the pot, so it adds up facing a bet', async () => {
  const { Game } = await import('../src/game/engine.js');
  const { advise } = await import('../src/strategy/advisor.js');
  const { parseCards } = await import('../src/core/cards.js');
  // HU 100bb at 5/10: SB opens 2.5bb, BB calls; flop: BB checks, SB bets 33%, BB raises to 3x, SB faces the raise
  const g = new Game({ seats: [{ name: 'p0' }, { name: 'p1' }], smallBlind: 5, bigBlind: 10, startingStack: 1000, seed: 11 });
  g.dealer = 1;
  g.startHand();
  assert.equal(g.dealer, 0);
  const holes = { 0: parseCards('AsQs'), 1: parseCards('Kh7d') };
  const board = parseCards('Ks9c2d7h3s');
  const used = new Set([...holes[0], ...holes[1], ...board]);
  g.players[0].hole = holes[0];
  g.players[1].hole = holes[1];
  g.deck.cards = [...holes[0], ...holes[1], ...board, ...Array.from({ length: 52 }, (_, c) => c).filter((c) => !used.has(c))];
  g.deck.pos = 4;
  g.act({ type: 'raise', amount: 25 });
  g.act({ type: 'call' });
  g.act({ type: 'check' });
  g.act({ type: 'raise', amount: Math.round(0.33 * g.pot) }); // the engine's 'raise' to an amount is also a bet
  g.act({ type: 'raise', amount: 3 * g.hand.currentBet });
  const view = g.viewFor(g.current.id);
  assert.equal(view.seat, 0);
  const adv = advise(view, { detail: 'full', mode: 'balanced', seat: view.seat });
  const kn = adv.keyNumbers;
  const potBB = adv.spot.potBB;
  assert.ok(kn.effStackBB / potBB - kn.spr > 0.2, 'the spot: the effective stack still counts this street\'s bets');
  const behind = sprBehindBB({ spr: kn.spr, potBB, behindBB: kn.effBehindBB ?? null });
  const line = sprHowLine({ spr: kn.spr, potBB, behindBB: behind, effBB: kn.effStackBB });
  const m = line.match(/^SPR: effective stack behind ([\d.]+) bb ÷ pot ([\d.]+) bb = ([\d.]+)/);
  assert.ok(m, line);
  assert.equal((Number(m[1]) / Number(m[2])).toFixed(1), m[3], `the shown numbers divide out to the shown SPR: ${line}`);
  assert.equal(m[1], '92.4'); // 100bb - 2.5bb preflop - the raise to 5.1bb the stacks have behind
  assert.match(line, /this street's bets count in the pot, not in the 97\.5 bb effective stack/);
  // no bets this street: the stack behind is the effective stack and the line stays short
  assert.equal(sprHowLine({ spr: 19.5, potBB: 5, behindBB: 97.5, effBB: 97.5 }), 'SPR: effective stack behind 97.5 bb ÷ pot 5 bb = 19.5.');
  // the coach's own figure wins when it gives one; nothing to show without a pot
  assert.equal(sprBehindBB({ spr: 7.83, potBB: 11.8, behindBB: 92.4 }), 92.4);
  assert.equal(sprBehindBB({ spr: 7.83, potBB: 0 }), null);
  assert.equal(sprBehindBB({ spr: null, potBB: 11.8 }), null);
});

// ------------------------------------------------------------------ COACH-10: Ranges tab equity = the coach's equity

test('COACH-10: heads-up after the flop the Ranges tab shows the coach\'s equity; a grid recomputation is marked approximate', async () => {
  const { Game } = await import('../src/game/engine.js');
  const { advise } = await import('../src/strategy/advisor.js');
  const { parseCards } = await import('../src/core/cards.js');
  // HU river on a four-heart board, hero 9dAs without a heart (review hand 6: 9dAs on 9h7h7d3h2h)
  const g = new Game({ seats: [{ name: 'p0' }, { name: 'p1' }], smallBlind: 5, bigBlind: 10, startingStack: 1000, seed: 11 });
  g.dealer = 1;
  g.startHand();
  const holes = { 0: parseCards('9dAs'), 1: parseCards('KcQc') };
  const board = parseCards('9h7h7d3h2h');
  const used = new Set([...holes[0], ...holes[1], ...board]);
  g.players[0].hole = holes[0];
  g.players[1].hole = holes[1];
  g.deck.cards = [...holes[0], ...holes[1], ...board, ...Array.from({ length: 52 }, (_, c) => c).filter((c) => !used.has(c))];
  g.deck.pos = 4;
  g.act({ type: 'raise', amount: 25 }); // SB (hero) opens, BB calls; checked down to the river
  g.act({ type: 'call' });
  while (g.hand.street !== 'river') g.act({ type: 'check' });
  const view = g.viewFor(g.current.id);
  const adv = advise(view, { detail: 'full', mode: 'balanced', seat: view.seat });
  assert.equal(adv.street, 'river');
  const v = adv.ranges.villains[0];
  assert.equal(adv.ranges.villains.length, 1);
  const spotEq = adv.hand.equity.vsRange;
  assert.ok(Number.isFinite(spotEq));
  assert.equal(coachRangeEquity(adv, v), spotEq, 'the same number as the Spot tab');
  assert.equal(rangeEquityText(coachRangeEquity(adv, v), false), `Your equity vs this range: ${Math.round(spotEq * 100)}%`);
  // no per-villain figure from the coach: preflop and multiway fall back to the grid, labelled as approximate
  assert.equal(coachRangeEquity({ ...adv, street: 'preflop', spot: { street: 'preflop' } }, v), null);
  const two = { ...adv, ranges: { ...adv.ranges, villains: [v, { ...v, seat: 5 }] } };
  assert.equal(coachRangeEquity(two, v), null);
  assert.equal(coachRangeEquity(two, { ...v, equity: 0.42 }), 0.42, 'a per-villain figure from the coach wins');
  assert.equal(rangeEquityText(0.586, true), 'Your equity vs this range: ~59% (approx., hand-class averages)');
  assert.equal(rangeEquityText(undefined, true), 'Your equity vs this range: …');
  assert.equal(rangeEquityText(null, true), '');
});
