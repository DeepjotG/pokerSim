// Unit tests for the pure helpers behind the Coach & Stats overlay, the HUD layer, the Review tab and the push/fold
// drill panel (no DOM needed: these modules only touch `document` when a widget is built).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  num,
  actionKind,
  sortActions,
  evBBOf,
  actionLabel,
  evText,
  styleRead,
  readTag,
  hudNumbers,
  exploitTips,
  heroTargets,
  glanceParts,
} from '../src/ui/hud.js';
import { classOf, rangeStats, rangeSummary } from '../src/ui/heatmap.js';
import { practiceStats, profitByOpponent, TAB_IDS, spotFamily, spotFamilyLabel, leakTable } from '../src/ui/overlay.js';
import {
  heroActionIndexes,
  liveOppsAt,
  boardAt,
  potTotalBB,
  worstGrade,
  hindsightVerdict,
  matchAdviceAction,
  filterHands,
} from '../src/ui/review.js';
import { classifySpot, nashVerdict, drillStats, CLOSE_BB } from '../src/ui/drill.js';
import { ALL_CLASSES } from '../src/core/ranges.js';

const BAD_TEXT = /NaN|undefined|null|Infinity/;
const stat = (p, n) => ({ p, n, ci: [Math.max(0, p - 0.1), Math.min(1, p + 0.1)] });

// ------------------------------------------------------------------ hud.js

test('num and actionKind', () => {
  assert.equal(num(3), 3);
  assert.equal(num(NaN), null);
  assert.equal(num(Infinity), null);
  assert.equal(num('3'), null);
  assert.equal(actionKind({ type: 'bet' }), 'raise');
  assert.equal(actionKind({ type: 'raise' }), 'raise');
  assert.equal(actionKind({ type: 'allin' }), 'allin');
  assert.equal(actionKind({ type: 'fold' }), 'fold');
  assert.equal(actionKind(null), 'raise');
});

test('sortActions orders fold, check, call, raises by size, all-in; ignores junk; returns a copy', () => {
  const input = [{ type: 'allin', to: 200 }, { type: 'raise', to: 30 }, null, { type: 'call' }, { type: 'raise', to: 12 }, { type: 'fold' }, 'x'];
  const out = sortActions(input);
  assert.deepEqual(out.map((a) => `${a.type}${a.to ?? ''}`), ['fold', 'call', 'raise12', 'raise30', 'allin200']);
  assert.equal(input.length, 7);
  assert.deepEqual(sortActions(undefined), []);
});

test('evBBOf prefers evBB, falls back to ev / bigBlind, else null', () => {
  assert.equal(evBBOf({ evBB: 1.5, ev: 99 }, 2), 1.5);
  assert.equal(evBBOf({ ev: 3 }, 2), 1.5);
  assert.equal(evBBOf({ ev: 3 }, 0), null);
  assert.equal(evBBOf({ ev: NaN }, 2), null);
  assert.equal(evBBOf(null, 2), null);
});

test('actionLabel and evText never leak undefined / NaN', () => {
  assert.equal(actionLabel({ type: 'raise' }), 'Raise');
  assert.equal(actionLabel({ type: 'bet' }, { short: true }), 'Bet');
  assert.equal(actionLabel({ type: 'raise', sizeLabel: '2.5x' }, { short: true }), 'Raise 2.5x');
  assert.equal(actionLabel({ type: 'call' }, { short: true }), 'Call');
  assert.equal(actionLabel(null), '');
  for (const a of [{ type: 'raise', to: 7 }, { type: 'bet', to: NaN }, { type: 'allin' }, { type: 'fold' }, {}]) {
    assert.doesNotMatch(actionLabel(a, { bb: 2 }), BAD_TEXT);
    assert.doesNotMatch(actionLabel(a, { bb: 2, short: true }), BAD_TEXT);
  }
  assert.equal(evText({ evBB: 1.94 }), '+1.9 bb');
  assert.equal(evText({ evBB: -0.4 }), '−0.4 bb');
  assert.equal(evText({ evBB: 0.01 }), '0 bb');
  assert.equal(evText({ evBB: 12.4 }), '+12 bb');
  assert.equal(evText({}), '–');
  assert.equal(evText(null), '–');
});

test('styleRead: unknown on small samples, then loose-passive / aggressive reads', () => {
  assert.equal(styleRead(null).tag, '?');
  assert.equal(styleRead({ hands: 5 }).confidence, 'none');
  const fish = styleRead({ hands: 40, vpip: { p: 0.38, n: 40, ci: [0.34, 0.43] }, pfr: stat(0.08, 40), af: 0.8, afq: { n: 20 } }, 6);
  assert.equal(fish.tag, 'Fish');
  assert.equal(fish.confidence, 'medium');
  assert.equal(fish.descriptor, 'Loose-passive');
  const station = styleRead({ hands: 80, vpip: stat(0.6, 80), pfr: stat(0.05, 80), af: 0.5, afq: { n: 30 } }, 6);
  assert.equal(station.tag, 'Station');
  const maniac = styleRead({ hands: 80, vpip: stat(0.62, 80), pfr: stat(0.45, 80), af: 4, afq: { n: 30 } }, 6);
  assert.equal(maniac.tag, 'Maniac');
  const tag = styleRead({ hands: 120, vpip: stat(0.22, 120), pfr: stat(0.18, 120), af: 2.5, afq: { n: 40 } }, 6);
  assert.equal(tag.tag, 'TAG');
  assert.equal(tag.confidence, 'high');
  const nit = styleRead({ hands: 70, vpip: stat(0.11, 70), pfr: stat(0.08, 70) }, 6);
  assert.equal(nit.tag, 'Nit');
  // heads-up baseline is much wider: 45% VPIP is not loose there
  const hu = styleRead({ hands: 70, vpip: stat(0.45, 70), pfr: stat(0.08, 70), af: 0.8, afq: { n: 20 } }, 2);
  assert.notEqual(hu.tag, 'Fish');
  assert.notEqual(hu.tag, 'Station');
  for (const r of [fish, station, maniac, tag, nit, hu]) assert.doesNotMatch(`${r.label} ${r.descriptor}`, BAD_TEXT);
});

test('styleRead lowers confidence when the VPIP interval straddles the loose line', () => {
  const narrow = styleRead({ hands: 70, vpip: { p: 0.4, n: 70, ci: [0.36, 0.44] }, pfr: stat(0.06, 70) }, 6);
  assert.equal(narrow.confidence, 'high');
  const wide = styleRead({ hands: 70, vpip: { p: 0.4, n: 70, ci: [0.2, 0.55] }, pfr: stat(0.06, 70) }, 6);
  assert.equal(wide.confidence, 'medium');
  const wideMedium = styleRead({ hands: 30, vpip: { p: 0.4, n: 30, ci: [0.2, 0.55] }, pfr: stat(0.06, 30) }, 6);
  assert.equal(wideMedium.confidence, 'low');
  assert.equal(readTag(wideMedium), `${wideMedium.tag}?`);
});

test('readTag shows uncertainty', () => {
  assert.equal(readTag(null), '?');
  assert.equal(readTag({ confidence: 'none', tag: 'Fish' }), '?');
  assert.equal(readTag({ confidence: 'low', tag: 'Fish' }), 'Fish?');
  assert.equal(readTag({ confidence: 'medium', tag: 'Fish' }), 'Fish');
});

test('hudNumbers: VPIP/PFR/3B with dashes for unseen stats', () => {
  assert.deepEqual(hudNumbers(null), { text: '–/–/–', n: 0, thin: true });
  const h = hudNumbers({ hands: 73, vpip: stat(0.52, 73), pfr: stat(0.06, 73), threeBet: { p: 0, n: 0 } });
  assert.equal(h.text, '52/6/–');
  assert.equal(h.n, 73);
  assert.equal(h.thin, false);
  assert.equal(hudNumbers({ hands: 12, vpip: stat(0.3, 12) }).thin, true);
});

test('exploitTips: strongest evidence first, one tip per stat, max respected', () => {
  assert.deepEqual(exploitTips(null), []);
  assert.deepEqual(exploitTips({ hands: 4 }), []);
  const t = {
    hands: 90,
    vpip: stat(0.55, 90),
    pfr: stat(0.06, 90),
    foldToCbet: stat(0.75, 30),
    wtsd: stat(0.45, 40),
    foldTo3Bet: stat(0.7, 10),
    af: 0.6,
    afq: { n: 40 },
  };
  const tips = exploitTips(t, 6, 3);
  assert.equal(tips.length, 3);
  assert.equal(new Set(tips.map((x) => x.stat)).size, 3);
  for (let i = 1; i < tips.length; i++) assert.ok(tips[i - 1].weight >= tips[i].weight);
  for (const x of exploitTips(t, 6, 10)) {
    assert.doesNotMatch(x.text, BAD_TEXT);
    assert.ok(Number.isFinite(x.weight));
  }
  // ignores stats with too few observations
  const thin = exploitTips({ hands: 30, foldToCbet: stat(0.9, 2) }, 6);
  assert.equal(thin.some((x) => x.stat === 'foldToCbet'), false);
});

test('heroTargets widen as the table gets shorter', () => {
  const six = heroTargets(6);
  const hu = heroTargets(2);
  const full = heroTargets(9);
  assert.ok(hu.vpip[0] > six.vpip[0]);
  assert.ok(six.vpip[0] > full.vpip[0]);
  for (const t of [six, hu, full, heroTargets(0), heroTargets(99)]) for (const [lo, hi] of Object.values(t)) assert.ok(lo < hi);
});

test('glanceParts: equity and price; EV and mix only in live timing', () => {
  const advice = {
    bigBlind: 2,
    keyNumbers: { requiredEquity: 0.25, spr: 3.14 },
    hand: { equity: { vsRange: 0.41 } },
    actions: [{ type: 'fold', freq: 0.2 }, { type: 'call', freq: 0.8, evBB: 1.8 }],
  };
  const state = { street: 'flop', legal: { toCall: 4 } };
  const live = glanceParts(advice, state, { coachTiming: 'live' });
  assert.deepEqual(live.parts.map((p) => p.k), ['eq', 'need', 'ev', 'spr']);
  assert.equal(live.parts[0].text, 'Equity 41% vs ranges');
  assert.equal(live.parts[2].text, 'EV call +1.8 bb');
  assert.equal(live.mix.length, 2);
  const after = glanceParts(advice, state, { coachTiming: 'afterAct' });
  assert.deepEqual(after.parts.map((p) => p.k), ['eq', 'need', 'spr']);
  assert.equal(after.mix, null);
  // After the hand / Off: only the facts anyone can work out at the table
  for (const coachTiming of ['afterHand', 'off']) {
    const g = glanceParts(advice, state, { coachTiming });
    assert.deepEqual(g.parts.map((p) => p.k), ['need', 'spr']);
    assert.equal(g.mix, null);
  }
  // no price to pay: no 'need'; preflop: no SPR
  const pre = glanceParts(advice, { street: 'preflop', legal: { toCall: 0 } }, {});
  assert.deepEqual(pre.parts.map((p) => p.k), ['eq']);
  assert.equal(glanceParts(null, state, {}), null);
  assert.equal(glanceParts({}, state, {}), null);
  for (const p of live.parts) assert.doesNotMatch(p.text, BAD_TEXT);
});

// ------------------------------------------------------------------ heatmap.js

test('classOf validates hole cards', () => {
  assert.equal(classOf(null), null);
  assert.equal(classOf([1]), null);
  assert.equal(classOf([1, 99]), null);
  assert.equal(classOf([1.5, 2]), null);
  const c = classOf([12, 25]);
  assert.ok(ALL_CLASSES.includes(c));
});

test('rangeStats counts weighted combos', () => {
  assert.deepEqual(rangeStats({}), { combos: 0, pct: 0 });
  const r = rangeStats({ AA: 1, AKs: 1, AKo: 0.5, junk: 1, KK: NaN });
  assert.equal(r.combos, 6 + 4 + 6);
  assert.ok(Math.abs(r.pct - 16 / 1326) < 1e-12);
  const all = Object.fromEntries(ALL_CLASSES.map((l) => [l, 1]));
  assert.equal(rangeStats(all).combos, 1326);
});

test('rangeSummary compresses runs of pairs and kickers', () => {
  assert.equal(rangeSummary(null), 'no range');
  assert.equal(rangeSummary({}), 'no hands');
  const all = Object.fromEntries(ALL_CLASSES.map((l) => [l, 1]));
  assert.equal(rangeSummary(all), 'any two cards');
  const s = rangeSummary({ AA: 1, KK: 1, QQ: 1, TT: 1, AKs: 1, AQs: 1, AJs: 1, KQo: 1, '72o': 0.2 });
  assert.match(s, /QQ\+/);
  assert.match(s, /TT/);
  assert.match(s, /AJs\+/);
  assert.match(s, /KQo/);
  assert.match(s, /1 partial/);
  assert.doesNotMatch(s, BAD_TEXT);
});

// ------------------------------------------------------------------ overlay.js

test('TAB_IDS is in the order of the Shift+1..6 keys', () => {
  assert.deepEqual(TAB_IDS, ['spot', 'ranges', 'players', 'review', 'session', 'tournament']);
});

test('practiceStats: accuracy, EV lost and per-100 rate', () => {
  const decisions = [
    { grade: { grade: 'best', evLossBB: 0 } },
    { grade: { grade: 'in-mix', evLossBB: 0.1 } },
    { grade: { grade: 'mistake', evLossBB: 2.5 } },
    { grade: { grade: 'blunder', evLossBB: 6 } },
    { grade: null },
    { grade: { grade: 'fine', evLossBB: NaN } },
  ];
  const s = practiceStats(decisions, 50);
  assert.equal(s.graded, 5);
  assert.equal(s.good, 3);
  assert.equal(s.accuracy, 0.6);
  // a play inside the coach's mix ('best', 'in-mix') loses nothing, whatever its model gap to the top EV (COACH-2)
  assert.ok(Math.abs(s.lostBB - 8.5) < 1e-9);
  assert.ok(Math.abs(s.lostPer100 - 17) < 1e-9);
  assert.equal(s.counts.mistake, 1);
  const empty = practiceStats([], 0);
  assert.equal(empty.accuracy, null);
  assert.equal(empty.lostPer100, null);
});

test('profitByOpponent splits each pot by who paid', () => {
  const history = [
    { bigBlind: 2, result: { net: [10, -6, -4, 0] } }, // hero (0) wins 5 bb: 3 from seat 1, 2 from seat 2
    { bigBlind: 2, result: { net: [-8, 8, 0, 0] } }, // hero loses 4 bb to seat 1
    { bigBlind: 2, result: { net: [0, 3, -3, 0] } }, // hero not involved
    { bigBlind: 0, result: { net: [5, -5] } }, // ignored: no big blind
    null,
  ];
  const m = profitByOpponent(history, 0);
  assert.equal(m.get(1), 3 - 4);
  assert.equal(m.get(2), 2);
  assert.equal(m.has(3), false);
  assert.equal(profitByOpponent(history, -1).size, 0);
  assert.equal(profitByOpponent(null, 0).size, 0);
});

test('spotFamily tells raises from blinds and limps preflop, bets from checks after', () => {
  const pf = (position, toCall) => spotFamily({ street: 'preflop', position, toCall, bigBlind: 2 });
  assert.equal(pf('UTG', 2), 'preflop|unopened');
  assert.equal(pf('CO', 6), 'preflop|raised');
  assert.equal(pf('SB', 1), 'preflop|unopened');
  assert.equal(pf('SB', 5), 'preflop|raised');
  assert.equal(pf('BB', 0), 'preflop|unopened');
  assert.equal(pf('BB', 2), 'preflop|raised', 'BB facing a min-raise');
  assert.equal(spotFamily({ street: 'turn', toCall: 8 }), 'turn|facing');
  assert.equal(spotFamily({ street: 'river', toCall: 0 }), 'river|first');
  assert.equal(spotFamily(null), 'preflop|unopened');
  assert.equal(spotFamilyLabel('river|facing'), 'River, facing a bet');
  assert.equal(spotFamilyLabel('preflop|raised'), 'Preflop, facing a raise');
  assert.doesNotMatch(spotFamilyLabel('junk'), BAD_TEXT);
});

test('leakTable groups graded decisions by spot family or position, biggest leak first', () => {
  const g = (grade, evLossBB) => ({ grade, evLossBB });
  const ds = [
    { street: 'river', toCall: 10, bigBlind: 2, position: 'BTN', grade: g('mistake', 3) },
    { street: 'river', toCall: 12, bigBlind: 2, position: 'CO', grade: g('blunder', 4) },
    { street: 'preflop', toCall: 2, bigBlind: 2, position: 'UTG', grade: g('best', 0) },
    { street: 'flop', toCall: 0, bigBlind: 2, position: 'BTN', grade: g('inaccuracy', 0.4) },
    { street: 'flop', toCall: 0, bigBlind: 2, position: 'BTN', grade: g('fine', NaN) },
    { street: 'turn', toCall: 0, bigBlind: 2, position: 'SB', grade: null },
  ];
  const spot = leakTable(ds);
  assert.deepEqual(spot.map((r) => r.key), ['river|facing', 'flop|first', 'preflop|unopened']);
  assert.equal(spot[0].lostBB, 7);
  assert.equal(spot[0].n, 2);
  assert.equal(spot[0].bad, 2);
  assert.equal(spot[1].n, 2);
  assert.equal(spot[1].bad, 1);
  const pos = leakTable(ds, 'position');
  assert.deepEqual(pos.map((r) => r.key), ['CO', 'BTN', 'UTG']);
  assert.ok(Math.abs(pos[1].lostBB - 3.4) < 1e-9);
  assert.deepEqual(leakTable(null), []);
});

// ------------------------------------------------------------------ review.js

// Hero is seat 0 (button), seat 1 SB, seat 2 BB, seat 3 folds preflop.
const REC = {
  number: 7,
  bigBlind: 2,
  holes: [[0, 13], [1, 14], [2, 15], [3, 16]],
  events: [
    { type: 'post', player: 1, kind: 'sb', amount: 1 },
    { type: 'post', player: 2, kind: 'bb', amount: 2 },
    { type: 'action', street: 'preflop', player: 3, action: 'fold' },
    { type: 'action', street: 'preflop', player: 0, action: 'raise', to: 6 },
    { type: 'action', street: 'preflop', player: 1, action: 'fold' },
    { type: 'action', street: 'preflop', player: 2, action: 'call', to: 6 },
    { type: 'street', street: 'flop', board: [20, 21, 22], pot: 13 },
    { type: 'action', street: 'flop', player: 2, action: 'check' },
    { type: 'action', street: 'flop', player: 0, action: 'bet', to: 8 },
    { type: 'action', street: 'flop', player: 2, action: 'fold' },
    { type: 'end', showdown: false },
  ],
  result: { showdown: false, pots: [{ amount: 21 }], net: [9, -1, -6, 0] },
};

test('heroActionIndexes, liveOppsAt and boardAt follow the event list', () => {
  assert.deepEqual(heroActionIndexes(REC, 0), [3, 8]);
  assert.deepEqual(heroActionIndexes(null, 0), []);
  assert.deepEqual(liveOppsAt(REC, 3, 0), [1, 2]);
  assert.deepEqual(liveOppsAt(REC, 8, 0), [2]);
  assert.deepEqual(liveOppsAt(null, 3, 0), []);
  assert.deepEqual(boardAt(REC, 3), []);
  assert.deepEqual(boardAt(REC, 8), [20, 21, 22]);
  const b = boardAt(REC, 99);
  b.push(1);
  assert.deepEqual(REC.events[6].board, [20, 21, 22]);
});

test('potTotalBB and worstGrade', () => {
  assert.equal(potTotalBB(REC), 10.5);
  assert.equal(potTotalBB({}), 0);
  assert.equal(potTotalBB({ bigBlind: 2, result: { pots: [{ amount: NaN }, { amount: 4 }] } }), 2);
  assert.equal(worstGrade([{ grade: { grade: 'best' } }, { grade: { grade: 'mistake' } }, { grade: { grade: 'fine' } }]), 'mistake');
  assert.equal(worstGrade([{ grade: null }, {}]), null);
  assert.equal(worstGrade(undefined), null);
});

test('hindsightVerdict separates the decision from the result', () => {
  assert.equal(hindsightVerdict('best', NaN, 'call', true), '');
  assert.match(hindsightVerdict('best', 0.7, 'call', false), /unlucky/);
  assert.match(hindsightVerdict('best', 0.2, 'call', false), /they had it/);
  assert.match(hindsightVerdict('mistake', 0.3, 'call', true), /judge the decision, not the result/);
  assert.match(hindsightVerdict('mistake', 0.7, 'fold', false), /Costly fold/);
  assert.match(hindsightVerdict('best', 0.2, 'fold', false), /Good fold/);
  assert.match(hindsightVerdict(null, 0.55, 'fold', false), /best hand/);
  for (const g of [null, 'best', 'fine', 'mistake', 'blunder']) {
    for (const c of ['fold', 'call', 'raise']) {
      for (const w of [true, false]) assert.doesNotMatch(hindsightVerdict(g, 0.42, c, w), BAD_TEXT);
    }
  }
});

test('matchAdviceAction finds the same action or the nearest size', () => {
  const acts = [{ type: 'fold' }, { type: 'call' }, { type: 'raise', to: 12 }, { type: 'raise', to: 30 }, { type: 'allin', to: 200 }];
  assert.equal(matchAdviceAction(acts, { type: 'call' }), acts[1]);
  assert.equal(matchAdviceAction(acts, { type: 'check' }), null);
  assert.equal(matchAdviceAction(acts, { type: 'raise', amount: 26 }), acts[3]);
  assert.equal(matchAdviceAction(acts, { type: 'raise', amount: 150 }), acts[4]);
  assert.equal(matchAdviceAction(acts, { type: 'bet' }), acts[2]);
  assert.equal(matchAdviceAction(null, { type: 'call' }), null);
  assert.equal(matchAdviceAction(acts, null), null);
});

test('filterHands: newest first, mistakes by EV lost, big pots, showdowns, starred', () => {
  const mk = (n, { pot = 4, sd = false, lost = null, star = false } = {}) => ({
    rec: { number: n, bigBlind: 2, result: { showdown: sd, pots: [{ amount: pot * 2 }] } },
    decs: lost === null ? [{ grade: { grade: 'best', evLossBB: 0 } }] : [{ grade: { grade: 'mistake', evLossBB: lost } }],
    starred: star,
  });
  const items = [mk(1, { lost: 1 }), mk(2, { pot: 30 }), mk(3, { sd: true, lost: 4 }), mk(4, { star: true })];
  const nums = (f) => filterHands(items, f).map((x) => x.rec.number);
  assert.deepEqual(nums('all'), [4, 3, 2, 1]);
  assert.deepEqual(nums('mistakes'), [3, 1]);
  assert.deepEqual(nums('big'), [2]);
  assert.deepEqual(nums('showdowns'), [3]);
  assert.deepEqual(nums('starred'), [4]);
  assert.equal(items[0].rec.number, 1, 'input untouched');
  const many = Array.from({ length: 130 }, (_, i) => mk(i));
  assert.equal(filterHands(many, 'all').length, 100);
});

// ------------------------------------------------------------------ drill.js

test('classifySpot: SB first in, BB facing the SB jam, anything else null', () => {
  const sbFirst = [
    { type: 'post', player: 0, kind: 'sb' },
    { type: 'post', player: 1, kind: 'bb' },
    { type: 'action', street: 'preflop', player: 0, action: 'raise', allIn: true },
  ];
  assert.equal(classifySpot(sbFirst, 2, { hero: 0, sb: 0, bb: 1 }), 'sb');
  const bbFacing = [
    { type: 'post', player: 1, kind: 'sb' },
    { type: 'post', player: 0, kind: 'bb' },
    { type: 'action', street: 'preflop', player: 1, action: 'raise', allIn: true },
    { type: 'action', street: 'preflop', player: 0, action: 'call' },
  ];
  assert.equal(classifySpot(bbFacing, 3, { hero: 0, sb: 1, bb: 0 }), 'bb');
  // the SB limped: not a jam-or-fold spot
  const limp = [
    { type: 'action', street: 'preflop', player: 1, action: 'call' },
    { type: 'action', street: 'preflop', player: 0, action: 'raise', allIn: true },
  ];
  assert.equal(classifySpot(limp, 1, { hero: 0, sb: 1, bb: 0 }), null);
  // a min-raise that is not all-in
  const minRaise = [
    { type: 'action', street: 'preflop', player: 1, action: 'raise', allIn: false },
    { type: 'action', street: 'preflop', player: 0, action: 'fold' },
  ];
  assert.equal(classifySpot(minRaise, 1, { hero: 0, sb: 1, bb: 0 }), null);
  // second hero action, other player's action, out of range, postflop
  assert.equal(classifySpot(bbFacing, 2, { hero: 0, sb: 1, bb: 0 }), null);
  assert.equal(classifySpot(bbFacing, 9, { hero: 0, sb: 1, bb: 0 }), null);
  assert.equal(classifySpot([{ type: 'action', street: 'flop', player: 0, action: 'bet' }], 0, { hero: 0, sb: 0, bb: 1 }), null);
  assert.equal(classifySpot(null, 0, { hero: 0, sb: 0, bb: 1 }), null);
});

test('nashVerdict: pure jams, pure folds and mixed hands', () => {
  const chart = {
    push: { AA: 1, '72o': 0, K9o: 0.5 },
    pushGain: { AA: 4.2, '72o': -0.6, K9o: 0.01 },
    call: { AA: 1, '72o': 0 },
    callGain: { AA: 6, '72o': -1.1 },
  };
  assert.deepEqual(nashVerdict(chart, 'sb', 'AA', false), { ok: true, mixed: false, close: false, freq: 1, gain: 4.2, evLoss: 0, verb: 'jam' });
  const foldAces = nashVerdict(chart, 'sb', 'AA', true);
  assert.equal(foldAces.ok, false);
  assert.equal(foldAces.evLoss, 4.2);
  const jamTrash = nashVerdict(chart, 'sb', '72o', false);
  assert.equal(jamTrash.ok, false);
  assert.equal(jamTrash.evLoss, 0.6);
  assert.equal(nashVerdict(chart, 'sb', '72o', true).ok, true);
  const mixed = nashVerdict(chart, 'sb', 'K9o', true);
  assert.equal(mixed.mixed, true);
  assert.equal(mixed.ok, true);
  const callAces = nashVerdict(chart, 'bb', 'AA', false);
  assert.equal(callAces.verb, 'call');
  assert.equal(callAces.ok, true);
  assert.equal(nashVerdict(chart, 'bb', '72o', false).evLoss, 1.1);
  assert.equal(nashVerdict(chart, 'sb', 'QQ', false), null);
  // off the chart by less than CLOSE_BB: a close call that keeps the streak (the small loss still counts)
  const near = { push: { '97o': 0 }, pushGain: { '97o': -0.02 }, call: {}, callGain: {} };
  const close = nashVerdict(near, 'sb', '97o', false);
  assert.equal(close.close, true);
  assert.equal(close.ok, true);
  assert.ok(Math.abs(close.evLoss - 0.02) < 1e-12);
  assert.ok(CLOSE_BB > 0.02 && CLOSE_BB <= 0.1);
  assert.equal(nashVerdict(near, 'sb', '97o', true).close, false);
  assert.equal(nashVerdict(null, 'sb', 'AA', false), null);
  assert.equal(nashVerdict({ push: { AA: 1 } }, 'sb', 'AA', true).evLoss, null);
});

test('drillStats: streak, best run, accuracy and EV lost', () => {
  const list = [{ ok: true, evLoss: 0 }, { ok: false, evLoss: 1.5 }, { ok: true }, { ok: true }, { ok: true, evLoss: NaN }, { ok: false, evLoss: 0.5 }, { ok: true }, {}, null];
  const s = drillStats(list);
  assert.equal(s.n, 7);
  assert.equal(s.ok, 5);
  assert.ok(Math.abs(s.accuracy - 5 / 7) < 1e-12);
  assert.equal(s.streak, 1);
  assert.equal(s.best, 3);
  assert.equal(s.lostBB, 2);
  assert.deepEqual(drillStats([]), { n: 0, ok: 0, accuracy: null, streak: 0, best: 0, lostBB: 0 });
  assert.equal(drillStats(undefined).n, 0);
});
