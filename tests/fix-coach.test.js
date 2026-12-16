// Coach review fixes (advisor.js, postflop.js, preflop.js), checked on rigged engine hands.
//   COACH-1: zero-frequency alternatives (other sizes, an all-in the strategy never makes) were priced against
//   defenders that called far too often, so a river jam into a 5bb pot showed +78bb, a 100bb open-jam with kings
//   +21bb, and the recommended play was graded against them ("loses 70bb against go all-in").

//   Second review (the trim added for COACH-4 and what it rested on):
//   one price per bet: the strategy's own bet size was priced against a different defender than the sizes listed next
//   to it, and differently for the bots ('fast') and the coach ('full'): -6.3bb, +0.4bb and +1.0bb for one bet. The
//   coach then trimmed that bet and graded it a blunder while a bet half a big blind smaller stayed fine.
//   Third review: holding every defender to MDF (the first fix) made every bluff look break-even, so the coach bet
//   jack-high 150% of the pot on the river. The defender now calls with every hand that has the pot odds against the
//   hero's betting range, and over-calls MDF at the other sizes by no more than it does at the own size.
//   lenses: the trim of the balanced mix leaked into the exploit lens (a warning on a mix that had not moved).
//   ask order: a past call was priced with the caller's stack and pot at the moment the coach was asked, so the same
//   decision got different advice depending on which earlier decisions the coach had been consulted at.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../src/game/engine.js';
import { parseCards } from '../src/core/cards.js';
import { advise, clearAdvisorCache, gradeDecision, trimLosingAggression, warmUp } from '../src/strategy/advisor.js';
import { pushFoldChart } from '../src/strategy/pushfold.js';
import { loadEquityMatrix } from '../src/core/hu-matrix.js';
import { combosForClass } from '../src/core/ranges.js';
import { nashVerdict } from '../src/ui/drill.js';
import { Controller } from '../src/ui/controller.js';
import { Session } from '../src/game/session.js';
import { createBot } from '../src/bots/brain.js';
import { RangeTracker } from '../src/strategy/rangemodel.js';
import { preflopStrategy, spotFromHistory } from '../src/strategy/preflop.js';

warmUp();
const BB = 10;

/** Heads-up or ring game at 5/10 with chosen hole cards and board; other holes come from the remaining deck. */
function rigged({ n = 2, button = 0, holes = {}, board = '', stackBB = 100 }) {
  const g = new Game({ seats: Array.from({ length: n }, (_, i) => ({ name: `p${i}` })), smallBlind: BB / 2, bigBlind: BB, startingStack: stackBB * BB, seed: 11, autoRebuy: true });
  g.dealer = (button - 1 + n) % n; // startHand moves the button to the next seat
  g.startHand();
  assert.equal(g.dealer, button);
  const used = new Set();
  const want = {};
  for (const [s, h] of Object.entries(holes)) {
    want[s] = parseCards(h);
    for (const c of want[s]) used.add(c);
  }
  const bd = parseCards(board);
  for (const c of bd) used.add(c);
  const free = [];
  for (let c = 0; c < 52; c++) if (!used.has(c)) free.push(c);
  const dealt = [];
  for (const p of g.players) {
    if (!p.inHand) continue;
    p.hole = want[p.id] || [free.pop(), free.pop()];
    dealt.push(...p.hole);
  }
  g.deck.cards = [...dealt, ...bd, ...free];
  g.deck.pos = dealt.length;
  return g;
}

/** 'f' fold, 'x' check, 'c' call, 'r<bb>' raise to, 'b<pct>' bet that share of the pot. */
function play(g, tokens) {
  for (const t of tokens) {
    const L = g.legalActions();
    if (t === 'f') g.act({ type: 'fold' });
    else if (t === 'x') g.act({ type: 'check' });
    else if (t === 'c') g.act(L.toCall > 0 ? { type: 'call' } : { type: 'check' });
    else if (t[0] === 'r') g.act({ type: 'raise', amount: Math.round(Number(t.slice(1)) * BB) });
    else if (t[0] === 'b') g.act({ type: 'raise', amount: Math.max(L.minRaiseTo, Math.round((Number(t.slice(1)) / 100) * g.pot)) });
  }
  return g;
}

const AGGR = new Set(['bet', 'raise', 'allin']);
const choiceOf = (a) => (AGGR.has(a.type) ? { type: 'raise', amount: a.to } : { type: a.type });

test('COACH-1: postflop alternatives are priced against a defender that over-calls MDF no more than at the own size', () => {
  const spots = [
    // n2-s5 hand 53: trips on the river, checked to the hero (was: all-in 0% +78.4bb into 5bb)
    { name: 'river trips', holes: { 1: 'Qs8d' }, board: 'Ks8h3dAh8c', line: ['r2.5', 'c', 'x', 'x', 'x', 'x'] },
    { name: 'river air', holes: { 1: 'QhJh' }, board: 'Ks8h3dAc2c', line: ['r2.5', 'c', 'x', 'x', 'x', 'x'] },
    { name: 'flop top pair', holes: { 0: 'AsKs' }, board: 'Kd7c2h', line: ['r2.5', 'c', 'x'] },
    { name: 'turn overpair', holes: { 0: 'AhAd' }, board: 'Kd7c2h9s', line: ['r2.5', 'c', 'x', 'b50', 'c', 'x'] },
  ];
  for (const s of spots) {
    const g = play(rigged({ holes: s.holes, board: s.board }), s.line);
    const view = g.viewFor(g.current.id);
    const adv = advise(view, { detail: 'full', solver: 'off' });
    const pot = view.pot;
    const alts = adv.actions.filter((a) => AGGR.has(a.type) && a.freq === 0 && Number.isFinite(a.ev));
    assert.ok(alts.length >= 2, `${s.name}: alternative sizes are priced`);
    for (const a of alts) {
      // a defender over-calling MDF by a bounded factor keeps a value bet near or below 2x the pot, and a bluff's loss near the pot
      assert.ok(a.ev <= 2.5 * pot && a.ev >= -1.2 * pot, `${s.name}: ${a.type} to ${a.to / BB}bb priced at ${(a.ev / BB).toFixed(2)}bb into ${pot / BB}bb`);
    }
    assert.ok(adv.bestEV.freq > 0, `${s.name}: the grading yardstick is a played action`);
    const g2 = gradeDecision(adv, choiceOf(adv.recommended));
    assert.equal(g2.grade, 'best', `${s.name}: ${g2.text}`);
    assert.equal(g2.evLoss, 0, `${s.name}: the recommended play loses nothing`);
    for (const a of adv.actions.filter((x) => x.freq > 0)) {
      const gr = gradeDecision(adv, choiceOf(a));
      assert.ok(gr.evLoss <= pot, `${s.name}: in-mix ${a.type} is not charged more than the pot (${gr.evLossBB}bb)`);
    }
  }
});

test('COACH-1: a preflop all-in the strategy never makes is answered as a real shove', () => {
  const cases = [
    // was +21.37bb (the big blind read the jam as the 82% opening range and called 36%)
    { name: 'HU SB KK', n: 2, button: 0, seat: 0, hole: 'KcKs', line: [], maxBB: 5 },
    // was +13.46bb
    { name: '6-max BTN KK', n: 6, button: 3, seat: 3, hole: 'KcKs', line: ['f', 'f', 'f'], maxBB: 4 },
    { name: 'HU SB AK', n: 2, button: 0, seat: 0, hole: 'AhKd', line: [], maxBB: 3 },
  ];
  for (const c of cases) {
    const g = play(rigged({ n: c.n, button: c.button, holes: { [c.seat]: c.hole } }), c.line);
    const view = g.viewFor(g.current.id);
    assert.equal(view.seat, c.seat);
    const adv = advise(view, { detail: 'full' });
    const jam = adv.actions.find((a) => a.type === 'allin');
    const raise = adv.actions.find((a) => a.type === 'raise' && a.freq > 0);
    assert.ok(jam && jam.freq === 0 && raise, `${c.name}: the strategy opens small and does not jam`);
    assert.ok(jam.evBB < c.maxBB, `${c.name}: all-in priced at ${jam.evBB.toFixed(2)}bb`);
    assert.ok(jam.parts.foldEquity > 0.9, `${c.name}: opponents fold ${jam.parts.foldEquity.toFixed(3)} to a 100bb shove`);
    const gr = gradeDecision(adv, choiceOf(adv.recommended));
    assert.equal(gr.grade, 'best');
    assert.equal(gr.evLoss, 0, `${c.name}: ${gr.text}`);
  }
});

//   COACH-5: the MDF key number divided by the pot including our own blind and the raiser's earlier chips
//   ((pot - currentBet) / pot), so BB vs a 2.5bb SB open read 28.6% instead of 42.9%, and an unopened pot showed
//   an MDF and pot odds for a bet nobody made.
test('COACH-5: MDF and alpha come from the bet faced (chips added vs the pot before it); unopened pots have none', () => {
  const spots = [
    { name: 'HU BB vs SB open to 2.5', n: 2, button: 0, holes: { 1: 'Kh7d' }, line: ['r2.5'], mdf: 1.5 / 3.5 },
    { name: '6-max BB vs SB open to 3', n: 6, button: 3, holes: { 5: 'Kh7d' }, line: ['f', 'f', 'f', 'f', 'r3'], mdf: 1.5 / 4 },
    { name: '6-max CO vs BB 3-bet to 11', n: 6, button: 3, holes: { 2: 'AhJd' }, line: ['f', 'f', 'r2.5', 'f', 'f', 'r11'], mdf: 4 / 14 },
    { name: '6-max SB limps, BB raises to 4', n: 6, button: 3, holes: { 4: '9h8h' }, line: ['f', 'f', 'f', 'f', 'c', 'r4'], mdf: 2 / 5 },
    { name: '6-max BB vs BTN open to 2.5 (unchanged)', n: 6, button: 3, holes: { 5: 'Kh7d' }, line: ['f', 'f', 'f', 'r2.5', 'f'], mdf: 1.5 / 4 },
    { name: 'HU flop: BB faces a third-pot c-bet (unchanged)', n: 2, button: 0, holes: { 1: 'Kh7d' }, board: 'Ks9c2d7h3s', line: ['r2.5', 'c', 'x', 'b33'], mdf: null },
  ];
  for (const sp of spots) {
    const g = play(rigged(sp), sp.line);
    const view = g.viewFor(g.current.id);
    const adv = advise(view, { detail: 'fast', mode: 'balanced', seat: view.seat });
    const kn = adv.keyNumbers;
    const last = [...view.events].reverse().find((e) => e.type === 'action' && (e.action === 'bet' || e.action === 'raise'));
    const alpha = last.amount / (last.potBefore + last.amount);
    const want = sp.mdf ?? 1 - alpha;
    assert.ok(Math.abs(kn.mdf - want) < 1e-9, `${sp.name}: MDF ${kn.mdf} want ${want}`);
    assert.ok(Math.abs(kn.bluffBreakEven - alpha) < 1e-9, `${sp.name}: alpha ${kn.bluffBreakEven} want ${alpha}`);
    assert.ok(Math.abs(kn.requiredEquity - view.legal.callAmount / (view.pot + view.legal.callAmount)) < 1e-9, `${sp.name}: required equity`);
    // the bluff share that leaves the caller indifferent is the equity the call needs
    assert.ok(Math.abs(kn.equilibriumBluffShare - kn.requiredEquity) < 1e-9, `${sp.name}: equilibrium bluff share`);
    assert.equal(kn.unopened, false);
  }
  // UTG, nothing but the blinds in: no bet to defend against, no pot odds; alpha is the open's own
  const g = play(rigged({ n: 6, button: 3, holes: { 0: 'Js5s' } }), []);
  const view = g.viewFor(g.current.id);
  const kn = advise(view, { detail: 'fast', mode: 'balanced', seat: view.seat }).keyNumbers;
  assert.equal(kn.unopened, true);
  assert.equal(kn.mdf, null);
  assert.equal(kn.potOdds, null);
  assert.equal(kn.requiredEquity, null);
  assert.ok(kn.bluffBreakEven > 0.5 && kn.bluffBreakEven < 0.8, `open alpha ${kn.bluffBreakEven}`);
});

//   COACH-7: the push/fold drill offers only Fold / All-in up to 15bb, but the coach switched to jam-or-fold only at
//   12bb, so at 13-15bb it recommended a min-raise the drill does not offer and contradicted the drill's verdicts
//   (fold AA at 15bb: coach 'Blunder' with no EV, fold Q3s: coach 'Mistake' while the drill says Correct).
test('COACH-7: in the push/fold drill the coach plays the drill\'s jam-or-fold game up to 15bb', async () => {
  const eq = await loadEquityMatrix();
  const GOOD = new Set(['best', 'in-mix', 'fine']);
  const depth = 15;
  const chart = pushFoldChart(eq, depth, { sb: 0.5, ante: 0 });
  const table = (heroSeat, hole) => {
    // the drill's table: blinds 1/2 chips, both stacks depth x 2, seat 0 on the button (= small blind)
    const g = new Game({ seats: [{ name: 'a' }, { name: 'b' }], smallBlind: 1, bigBlind: 2, ante: 0, startingStack: depth * 2, seed: 3 });
    g.dealer = 1;
    g.startHand();
    const rest = [];
    for (let c = 0; c < 52; c++) if (!hole.includes(c)) rest.push(c);
    g.players[heroSeat].hole = hole.slice();
    g.players[1 - heroSeat].hole = [rest[7], rest[23]];
    if (heroSeat === 1) g.act({ type: 'raise', amount: g.legalActions().maxRaiseTo }); // the small blind jams
    return g;
  };
  const cases = { sb: ['AA', 'Q3s', 'K2o', 'J5s', '72o', 'A2o'], bb: ['K8s', 'K6s', 'Q8s', 'QJo', '22', 'A2o'] };
  for (const [role, list] of Object.entries(cases)) {
    for (const cls of list) {
      const g = table(role === 'sb' ? 0 : 1, combosForClass(cls)[0]);
      const v = g.viewFor(g.current.id);
      const adv = advise(v, { detail: 'full', mode: 'balanced', jamFoldBB: 15 });
      assert.equal(adv.source, 'NASH_HU', `${role} ${cls}: source`);
      assert.ok(!adv.actions.some((a) => a.freq > 0 && a.type === 'raise'), `${role} ${cls}: no min-raise in the mix`);
      const aggr = role === 'sb' ? { type: 'raise', amount: v.legal.maxRaiseTo } : { type: 'call' };
      for (const [choice, folded] of [[aggr, false], [{ type: 'fold' }, true]]) {
        const coachOk = GOOD.has(gradeDecision(adv, choice).grade);
        const drill = nashVerdict(chart, role, cls, folded);
        assert.equal(coachOk, drill.ok, `${role} ${cls} ${folded ? 'fold' : 'jam/call'}: coach ${coachOk} vs drill ${drill.ok}`);
      }
    }
  }
  // the drill session passes its deepest stack to the coach; other games do not
  const c = new Controller({ scheduler: { schedule: () => 0, cancel() {} }, settings: { speed: 'instant', autoDeal: false } });
  c.newGame({ mode: 'pushfold', seats: [{ name: 'You', human: true }, { name: 'nash', botId: 'nash' }], smallBlind: 1, bigBlind: 2, drillStacks: [8, 15], seed: 5 });
  assert.equal(c._ctxFor(0).jamFoldBB, 15);
  c.newGame({ mode: 'cash', seats: [{ name: 'You', human: true }, { name: 'tag', botId: 'tag' }], smallBlind: 1, bigBlind: 2, seed: 5 });
  assert.equal(c._ctxFor(0).jamFoldBB, undefined);
});

//   COACH-8: the exploit lens kept bluffing calling stations on the river (7h6h, 0.7% equity, bet 70% at -1.27bb vs
//   check +0.03, graded 'Best') because the bluff budget only shrank and the best-response blend moved at most 35%.
/** A tracker with a fixed profile for seat `villain` after `hands` hands (everyone else: no data). */
const tracker = (profile, hands, villain = 1) => {
  const neutral = { vpip: 0.5, pfr: 0.35, rfi: 0.6, limp: 0.05, threeBet: 0.1, foldTo3Bet: 0.5, fourBet: 0.04, steal: 0.5, foldToSteal: 0.5, cbet: 0.6, foldToCbet: 0.42, donk: 0.05, checkRaise: 0.08, wtsd: 0.3, wsd: 0.5, wwsf: 0.45, ftb: 0.45, afq: 0.4, af: 2 };
  const P = { ...neutral, ...profile };
  const prop = (p, n) => ({ k: Math.round(p * n), n, p, ci: [Math.max(0, p - 1 / Math.sqrt(n)), Math.min(1, p + 1 / Math.sqrt(n))] });
  return {
    tendencies(i) {
      const src = i === villain ? P : neutral;
      const n = i === villain ? hands : 0;
      const out = { name: i === villain ? 'Villain' : 'You', hands: n, af: src.af };
      for (const [k, v] of Object.entries(src)) if (k !== 'af') out[k] = prop(v, Math.max(0, Math.round(n * (['vpip', 'pfr'].includes(k) ? 1 : k === 'rfi' || k === 'limp' ? 0.5 : 0.3))));
      return out;
    },
  };
};

test('COACH-8: the exploit lens stops bluffing air into a credible calling-station read', () => {
  const station = { vpip: 0.65, pfr: 0.08, ftb: 0.12, foldToCbet: 0.12, afq: 0.15, wtsd: 0.55, af: 0.4, foldToSteal: 0.2, threeBet: 0.02 };
  const overfolder = { vpip: 0.2, pfr: 0.14, ftb: 0.8, foldToCbet: 0.78, afq: 0.3, wtsd: 0.18, af: 1.5, foldToSteal: 0.85 };
  const aggrOf = (adv) => adv.actions.filter((a) => AGGR.has(a.type)).reduce((s, a) => s + a.freq, 0);
  const riverAir = (profile, hands) => {
    const g = play(rigged({ n: 2, button: 0, holes: { 0: '7h6h' }, board: 'KcTd4s2h3c' }), ['r2.5', 'c', 'x', 'x', 'x', 'x', 'x']);
    const view = g.viewFor(g.current.id);
    assert.equal(view.seat, 0);
    return advise(view, { tracker: tracker(profile, hands), history: [], mode: 'exploit', lambda: 0.7, detail: 'full', seat: 0 });
  };
  const vsStation = riverAir(station, 300);
  assert.equal(aggrOf(vsStation), 0, 'no river bluff into a 300-hand station read');
  const bet = { type: 'raise', amount: 44 };
  assert.ok(!['best', 'in-mix'].includes(gradeDecision(vsStation, bet).grade), 'the bluff is not graded as part of the plan');
  // an over-folder still gets bluffed: those bets are +EV under the read
  assert.ok(aggrOf(riverAir(overfolder, 300)) > 0.9, 'over-folder: keep bluffing');
  // a 12-hand sample is not a read: the lens stays at the baseline mix
  assert.ok(aggrOf(riverAir(station, 12)) > 0.5, 'small sample: baseline');
});

// One price per bet (second and third reviews). Heads-up, 100bb: the button opens T2o, c-bets K96 rainbow, is called,
// and the turn 8d is checked to it. The heuristic bets its whole range 150% of the pot here: far too many bluffs for
// that size, so the big blind can call with three quarters of its range, and ten-high with a gutshot loses money.
test('one price per bet: bots and coach see the same EV, the sizes line up, an over-bluffed bet is priced as a loser', () => {
  const g = play(rigged({ n: 2, button: 1, holes: { 1: '2cTd', 0: 'Jd9c' }, board: '9hKd6c8d3s' }), ['r2.5', 'c', 'x', 'b40', 'c', 'x']);
  const view = g.viewFor(g.current.id);
  assert.equal(view.seat, 1);
  assert.equal(view.street, 'turn');
  const pot = view.pot;
  const full = advise(view, { detail: 'full' });
  const fast = advise(view, { detail: 'fast' });
  assert.equal(full.source, 'HEURISTIC');
  const ownFast = fast.actions.find((a) => AGGR.has(a.type));
  assert.ok(ownFast && ownFast.freq > 0.5, 'the bot bets here');
  const own = full.actions.find((a) => a.type === ownFast.type && a.to === ownFast.to);
  assert.ok(own, 'the coach lists the bot\'s size');
  // the bot and the coach price it the same (it was +0.4bb against -6.3bb)
  assert.ok(Math.abs(own.ev - ownFast.ev) < 1e-6, `fast ${ownFast.ev / BB}bb, full ${own.ev / BB}bb`);
  // a 150% pot bluff needs 60% folds; against this range the big blind folds about a quarter of the time (held to
  // MDF it folded 60% exactly, and every bluff came out break-even)
  const s0 = (own.to - (view.bet || 0)) / pot;
  const alpha = s0 / (1 + s0);
  assert.ok(own.parts && own.parts.foldEquity < alpha - 0.2, `fold estimate ${own.parts && own.parts.foldEquity} against ${alpha}`);
  assert.ok(own.ev < -0.5 * pot, `the bluff is priced at ${own.ev / BB}bb into ${pot / BB}bb`);
  // ... and it sits on the line of the sizes listed next to it (it was 7bb off both)
  const sized = full.actions.filter((a) => AGGR.has(a.type) && Number.isFinite(a.ev)).sort((x, y) => x.to - y.to);
  const k = sized.indexOf(own);
  const lo = sized[k - 1];
  const hi = sized[k + 1];
  assert.ok(lo && hi, 'priced sizes on both sides');
  const line = lo.ev + ((own.to - lo.to) / (hi.to - lo.to)) * (hi.ev - lo.ev);
  assert.ok(Math.abs(own.ev - line) < 0.03 * pot, `own ${own.ev / BB}bb against ${line / BB}bb from its neighbours`);
  // the coach drops the clear loser and says so; the bot keeps playing its range
  assert.ok(full.warnings.some((w) => /moved to the passive play/.test(w)), full.warnings.join(' | '));
  assert.equal(full.actions.filter((a) => AGGR.has(a.type)).reduce((t, a) => t + a.freq, 0), 0);
  assert.equal(full.recommended.type, 'check');
  // grades: the own size, a few chips either side and the next listed size are the same mistake, not a blunder next
  // to a 'fine'
  const gr = [own.to - 5, own.to, own.to + 5, lo.to].map((amount) => gradeDecision(full, { type: 'raise', amount }));
  assert.ok(gr.every((x) => x.grade === gr[1].grade), gr.map((x) => `${x.grade}: ${x.text}`).join(' | '));
  assert.ok(['mistake', 'blunder'].includes(gr[1].grade), gr[1].text);
  assert.ok(Math.max(...gr.map((x) => x.evLoss)) - Math.min(...gr.map((x) => x.evLoss)) < 0.05 * pot, gr.map((x) => x.evLoss).join());
  assert.equal(gradeDecision(full, { type: 'check' }).grade, 'best');
});

// The same invariant on whatever unopened spots a few seeded bot games reach.
test('one price per bet: every unopened postflop spot of seeded bot games', () => {
  const bots = [['tag', 'lag'], ['station', 'maniac'], ['abc', 'fish', 'tag']];
  let spots = 0;
  let worst = 0;
  let between = 0; // amounts between two listed sizes (outside both 25% windows) graded 'fine' by their EV band
  for (const [n, lineup] of bots.entries()) {
    const s = new Session(
      { mode: 'cash', seats: lineup.map((id, i) => ({ name: `${id}${i}`, botId: id })), smallBlind: BB / 2, bigBlind: BB, startingStack: (n === 1 ? 40 : 100) * BB, seed: 600 + n, autoRebuy: true },
      { botFactory: (cfg, o) => createBot(cfg, o) },
    );
    let taken = 0;
    for (let h = 0; h < 40 && taken < 12; h++) {
      s.startHand();
      for (let guard = 0; !s.isHandOver() && guard < 300; guard++) {
        const view = s.game.viewFor(s.toAct);
        if (taken < 12 && view.seat === 0 && view.board.length >= 3 && view.legal.toCall === 0 && view.legal.canRaise) {
          const full = advise(view, { detail: 'full' });
          const fast = advise(view, { detail: 'fast' });
          if (full.source === 'HEURISTIC' && fast.source === 'HEURISTIC') {
            taken++;
            spots++;
            const id = `${lineup.join(',')} hand ${view.handNumber} ${view.street}`;
            for (const a of fast.actions) {
              const b = full.actions.find((x) => x.type === a.type && (x.to || 0) === (a.to || 0));
              if (!b || !Number.isFinite(a.ev)) continue;
              assert.ok(Math.abs(a.ev - b.ev) < 1e-6, `${id}: ${a.type} ${a.to || ''} costs ${a.ev / BB}bb for the bot and ${b.ev / BB}bb for the coach`);
            }
            const sized = full.actions.filter((a) => AGGR.has(a.type) && a.type !== 'allin' && Number.isFinite(a.ev)).sort((x, y) => x.to - y.to);
            const own = sized.find((a) => a.parts);
            const k = sized.indexOf(own);
            if (own && sized[k - 1] && sized[k + 1]) {
              const lo = sized[k - 1];
              const hi = sized[k + 1];
              const line = lo.ev + ((own.to - lo.to) / (hi.to - lo.to)) * (hi.ev - lo.ev);
              worst = Math.max(worst, Math.abs(own.ev - line) / view.pot);
              assert.ok(Math.abs(own.ev - line) < 0.08 * view.pot, `${id}: bet ${own.to} at ${own.ev / BB}bb, its neighbours say ${line / BB}bb`);
            }
            // an amount between two listed sizes takes the band between theirs (it had none: one chip outside a size's
            // window was a mistake where the size itself was fine)
            const listed = full.actions.filter((a) => AGGR.has(a.type) && Number.isFinite(a.to)).sort((x, y) => x.to - y.to);
            for (let q = 1; q < listed.length; q++) {
              const c = Math.round((listed[q - 1].to + listed[q].to) / 2);
              const outside = listed.every((a) => Math.abs(a.to - c) > Math.max(1, 0.25 * Math.max(1, a.to - (view.bet || 0))));
              if (!outside || c >= view.legal.maxRaiseTo) continue;
              const gr = gradeDecision(full, { type: 'raise', amount: c });
              if (/within its uncertainty/.test(gr.text)) between++;
            }
            // the equity the reasons quote is the one the bet is priced with
            const priced = full.actions.find((a) => a.parts && Number.isFinite(a.parts.equityWhenCalled));
            const said = full.reasons.map((r) => r.text || '').map((t) => /(\d+)% against the hands that call a bet/.exec(t)).find(Boolean);
            if (priced && said) assert.ok(Math.abs(Number(said[1]) - 100 * priced.parts.equityWhenCalled) <= 0.51, `${id}: reasons say ${said[1]}%, the price uses ${priced.parts.equityWhenCalled}`);
            // the trim note comes with a move of a point or more (the bot's mix is the untrimmed one)
            if (full.warnings.some((w) => /moved to the passive play/.test(w))) {
              const m = new Map();
              const key = (a) => `${a.type}:${a.to || 0}`;
              for (const a of full.actions) m.set(key(a), (m.get(key(a)) || 0) + a.freq);
              for (const a of fast.actions) m.set(key(a), (m.get(key(a)) || 0) - a.freq);
              const moved = [...m.values()].reduce((t, v) => t + Math.abs(v), 0) / 2;
              assert.ok(moved >= 0.01, `${id}: a trim note on a move of ${moved}`);
            }
          }
        }
        s.botAct();
      }
    }
  }
  assert.ok(spots >= 20, `only ${spots} spots`);
  assert.ok(worst < 0.08, String(worst));
  assert.ok(between >= 1, `${between} amounts between two listed sizes were graded within their uncertainty`);
});

// Grading of sizes, pinned on seeded spots: a bet a few chips off a size the strategy plays is that size even when a
// 0% alternative is nearer; a grade that is 'fine' only because the estimates overlap says so.
test('grading sizes: a played size wins over a nearer listed alternative; "within its uncertainty" is said', () => {
  const at = (lineup, seed, hand, street, evLen) => {
    const s = new Session(
      { mode: 'cash', seats: lineup.map((id, i) => ({ name: `${id}${i}`, botId: id })), smallBlind: BB / 2, bigBlind: BB, startingStack: 100 * BB, seed, autoRebuy: true },
      { botFactory: (cfg, o) => createBot(cfg, o) },
    );
    for (let h = 0; h < hand; h++) {
      s.startHand();
      for (let guard = 0; !s.isHandOver() && guard < 300; guard++) {
        const view = s.game.viewFor(s.toAct);
        if (view.handNumber === hand && view.street === street && view.seat === 0 && view.events.length === evLen) return view;
        s.botAct();
      }
    }
    throw new Error('spot not reached');
  };
  // tag vs lag, seed 700, hand 24 flop: the strategy bets 55 chips most of the time and also lists a 61-chip size
  let view = at(['tag', 'lag'], 700, 24, 'flop', 6);
  let full = advise(view, { detail: 'full' });
  const playedSize = full.actions.find((a) => AGGR.has(a.type) && a.type !== 'allin' && a.freq >= 0.1);
  const alt = full.actions.find((a) => AGGR.has(a.type) && a.freq === 0 && a.type !== 'allin' && a.to > playedSize.to);
  assert.ok(playedSize && alt, full.actions.map((a) => `${a.type} ${a.to} ${a.freq}`).join(', '));
  const amount = playedSize.to + Math.ceil((alt.to - playedSize.to) / 2 + 0.01); // nearer to the 0% size
  assert.ok(Math.abs(amount - alt.to) < Math.abs(amount - playedSize.to));
  assert.ok(amount - playedSize.to <= 0.25 * (playedSize.to - (view.bet || 0)), 'within the played size\'s 25% window');
  const g1 = gradeDecision(full, { type: 'raise', amount });
  assert.ok(['best', 'in-mix'].includes(g1.grade), g1.text);
  // tag vs lag, seed 600, hand 7 flop: a 0% size whose band overlaps the best play's
  view = at(['tag', 'lag'], 600, 7, 'flop', 6);
  full = advise(view, { detail: 'full' });
  const wide = full.actions
    .filter((a) => AGGR.has(a.type) && a.freq === 0)
    .map((a) => ({ a, gr: gradeDecision(full, { type: 'raise', amount: a.to }) }))
    .find((x) => x.gr.grade === 'fine' && x.gr.evLoss > 0.03 * view.pot);
  assert.ok(wide, 'a fine grade with a loss over 3% of the pot');
  assert.match(wide.gr.text, /is not in the mix \(0%\)\. The estimate puts it about [\d.]+bb \(\d+% of the pot\) behind .*, which is within its uncertainty\./);
});

// Lenses (second review). The big blind holds four-high on Q-J-T and faces a half-pot c-bet: the heuristic
// bluff-raises it about half the time, at an estimated loss of more than half the pot, and the coach trims that.
test('the trim acts on the lens on screen: the balanced mix is trimmed and says so, the exploit lens warns only when its own mix moved', () => {
  const spot = () => {
    const g = play(rigged({ n: 2, button: 1, holes: { 0: '4h3s', 1: '2hKd' }, board: 'QhJcTs7d2c' }), ['r2.5', 'c', 'x', 'b50']);
    const view = g.viewFor(g.current.id);
    assert.equal(view.seat, 0);
    return view;
  };
  const aggr = (adv) => adv.actions.filter((a) => AGGR.has(a.type)).reduce((t, a) => t + a.freq, 0);
  const warned = (adv) => adv.warnings.some((w) => /moved to the passive play/.test(w));
  const tv = (A, B) => Math.max(...A.actions.map((a) => Math.abs(a.freq - ((B.actions.find((b) => b.type === a.type && (b.to || 0) === (a.to || 0)) || { freq: 0 }).freq))));
  // balanced: the bot keeps its bluff-raise, the coach drops it and says so
  const bot = advise(spot(), { detail: 'fast' });
  const coach = advise(spot(), { detail: 'full' });
  assert.ok(aggr(bot) > 0.3, `the heuristic bluff-raises here (${aggr(bot)})`);
  assert.equal(aggr(coach), 0);
  assert.ok(warned(coach));
  for (const profile of [{}, { vpip: 0.65, pfr: 0.08, ftb: 0.12, foldToCbet: 0.12, afq: 0.15, wtsd: 0.55, af: 0.4 }]) {
    const ctx = { tracker: tracker(profile, 200), history: [], mode: 'exploit', lambda: 0.7, seat: 0 };
    const lens = advise(spot(), { ...ctx, detail: 'full' });
    const lensBot = advise(spot(), { ...ctx, detail: 'fast' });
    // the warning belongs to a mix that moved by a point or more (it was shown on an unchanged exploit mix)
    assert.equal(warned(lens), tv(lens, lensBot) >= 0.01, `warning ${warned(lens)}, lens moved ${tv(lens, lensBot)}`);
    // the label says EXPLOIT only when the lens differs from the balanced lens
    assert.equal(lens.source === 'EXPLOIT', tv(lens, coach) > 0.01, `source ${lens.source}, differs by ${tv(lens, coach)}`);
    const sum = lens.actions.reduce((t, a) => t + a.freq, 0);
    assert.ok(Math.abs(sum - 1) < 1e-9);
  }
});

// The same two rules on the spots of a seeded game with a real tracker: the exploit lens and the exploit bot agree
// unless the coach says it trimmed (or the balanced answer came from the river solver, which only the coach runs).
test('exploit lens and exploit bot agree unless the coach trimmed', () => {
  const lineup = ['station', 'maniac'];
  const s = new Session(
    { mode: 'cash', seats: lineup.map((id, i) => ({ name: `${id}${i}`, botId: id })), smallBlind: BB / 2, bigBlind: BB, startingStack: 40 * BB, seed: 9001, autoRebuy: true },
    { botFactory: (cfg, o) => createBot(cfg, o) },
  );
  const tv = (A, B) => Math.max(...A.actions.map((a) => Math.abs(a.freq - ((B.actions.find((b) => b.type === a.type && (b.to || 0) === (a.to || 0)) || { freq: 0 }).freq))));
  let spots = 0;
  for (let h = 0; h < 60 && spots < 25; h++) {
    s.startHand();
    for (let guard = 0; !s.isHandOver() && guard < 300; guard++) {
      if (h >= 12 && s.toAct === 1 && spots < 25) {
        const view = s.game.viewFor(1);
        const ctx = { tracker: s.trackerView, history: s.publicHistory, lambda: 0.7, mode: 'exploit' };
        const lens = advise(view, { ...ctx, detail: 'full' });
        if (view.street !== 'preflop') {
          const lensBot = advise(view, { ...ctx, detail: 'fast' });
          const balanced = advise(view, { ...ctx, mode: 'balanced', detail: 'full' });
          const trimmedNote = lens.warnings.some((w) => /moved to the passive play/.test(w));
          const id = `hand ${view.handNumber} ${view.street}`;
          if (!trimmedNote && balanced.source !== 'RIVER_SOLVER') assert.ok(tv(lens, lensBot) <= 0.01, `${id}: lens and bot differ by ${tv(lens, lensBot)}`);
          if (trimmedNote) assert.ok(tv(lens, lensBot) >= 0.01, `${id}: a trim note on a lens that moved ${tv(lens, lensBot)} from the bot's mix`);
          assert.equal(lens.source === 'EXPLOIT', tv(lens, balanced) > 0.01, `${id}: source ${lens.source}`);
          spots++;
        }
      }
      s.botAct();
    }
  }
  assert.ok(spots >= 15, `only ${spots} spots`);
});

// The trim itself: how much it moves, and that it reports it.
test('the clear-loser trim: partial below the full-cut margin, leftovers under 2% go too, nothing without a passive play', () => {
  const S = { pot: 100, bb: 10, heroBet: 0, currentBet: 0, callAmount: 0 };
  const core = { street: 'river', source: 'HEURISTIC', baseSource: 'HEURISTIC', realization: 1, solver: null };
  // sure: a bet with no EV band (always folds out the caller, so neither estimate error moves it): the margin is the
  // 10% of the pot floor. wide: a bluff called half the time, whose band is several times that.
  const sure = { foldEquity: 1, equityWhenCalled: 0.75, realization: 1 };
  const wide = { foldEquity: 0.5, equityWhenCalled: 0, realization: 1 };
  const mix = (betEV, betFreq = 0.6, parts = sure) => [
    { type: 'check', freq: 1 - betFreq, ev: 20 },
    { type: 'bet', to: 50, freq: betFreq, ev: betEV, parts },
  ];
  // a loss of 9% of the pot is inside the margin: untouched
  let a = mix(11);
  assert.equal(trimLosingAggression(a, S, core), 0);
  assert.equal(a[1].freq, 0.6);
  // halfway to the full cut (the margin plus a further 20% of the pot): half of the bet moves to the check
  a = mix(0);
  assert.ok(Math.abs(trimLosingAggression(a, S, core) - 0.3) < 1e-9);
  assert.ok(Math.abs(a[1].freq - 0.3) < 1e-9 && Math.abs(a[0].freq - 0.7) < 1e-9);
  // beyond it: all of it
  a = mix(-15);
  assert.ok(Math.abs(trimLosingAggression(a, S, core) - 0.6) < 1e-9);
  assert.equal(a[1].freq, 0);
  assert.ok(Math.abs(a[0].freq - 1) < 1e-9);
  // a leftover under the 2% merge threshold goes too (a 3% bluff trimmed by half does not stay at 1.5%)
  a = mix(0, 0.03);
  assert.ok(Math.abs(trimLosingAggression(a, S, core) - 0.03) < 1e-9);
  assert.equal(a[1].freq, 0);
  // an uncertain bet needs a bigger loss: 15% of the pot trims the sure bet and leaves the wide-band bluff alone
  a = mix(5);
  assert.ok(trimLosingAggression(a, S, core) > 0.1);
  a = mix(5, 0.6, wide);
  assert.equal(trimLosingAggression(a, S, core), 0);
  // the frequency goes to the best passive play
  a = [{ type: 'fold', freq: 0.1, ev: 0 }, { type: 'call', freq: 0.1, ev: 12 }, { type: 'raise', to: 150, freq: 0.8, ev: -40, parts: sure }];
  assert.ok(Math.abs(trimLosingAggression(a, { ...S, currentBet: 50, callAmount: 50 }, core) - 0.8) < 1e-9);
  assert.ok(Math.abs(a[1].freq - 0.9) < 1e-9 && a[0].freq === 0.1);
  // no passive play with an EV: nothing to move to
  assert.equal(trimLosingAggression([{ type: 'bet', to: 50, freq: 1, ev: -50, parts: sure }], S, core), 0);
});

// COACH-9 (chart confidence), which had no test: a pure chart answer is 'high', a mixed one 'medium', never 'low'.
test('COACH-9: chart answers are high confidence when pure, medium when mixed, whatever the EV estimate says', () => {
  const g = new Game({ seats: Array.from({ length: 6 }, (_, i) => ({ name: `p${i}` })), smallBlind: BB / 2, bigBlind: BB, startingStack: 100 * BB, seed: 11, autoRebuy: true });
  g.startHand();
  const view = g.viewFor(g.current.id);
  const seen = { high: 0, medium: 0 };
  for (const cls of ['AA', 'AKs', 'KTo', '72o', 'QJo', 'K8s', 'T8s', '55', 'A5s']) {
    view.hole = combosForClass(cls)[0];
    const adv = advise(view, { detail: 'full' });
    assert.equal(adv.source, 'CHART', cls);
    const top = Math.max(adv.actions.filter((a) => a.type === 'fold').reduce((t, a) => t + a.freq, 0), adv.actions.filter((a) => AGGR.has(a.type)).reduce((t, a) => t + a.freq, 0), adv.actions.filter((a) => a.type === 'call' || a.type === 'check').reduce((t, a) => t + a.freq, 0));
    assert.equal(adv.confidence, top >= 0.9 ? 'high' : 'medium', `${cls}: ${adv.confidence} with ${top}`);
    seen[adv.confidence]++;
  }
  assert.ok(seen.high >= 4 && seen.medium >= 1, JSON.stringify(seen));
});

// Ask order (second review). The big blind calls a flop bet with 95bb behind, then check-raises all-in on the turn.
// Its flop call used to be priced with whatever it had behind when the coach was next asked: 95bb if that was before
// the shove, nothing if it was after.
test('a call is priced at the time of the call: ranges and advice do not depend on when the coach was asked', () => {
  const hand = () => {
    const g = rigged({ n: 2, button: 1, holes: { 1: 'AhJd', 0: '9c9d' }, board: 'Jc7s2h5d3c' });
    const views = [];
    for (const t of ['r2.5', 'c', 'x', 'b50', 'c', 'x', 'b75', 'r100']) {
      if (g.current.id === 1) views.push(g.viewFor(1));
      play(g, [t]);
    }
    const target = g.viewFor(g.current.id);
    assert.equal(target.seat, 1);
    assert.equal(target.street, 'turn');
    assert.equal(target.players[0].stack, 0, 'the big blind is all-in');
    return { views, target };
  };
  const { views, target } = hand();
  assert.equal(views.length, 3);
  const tracker = () => new RangeTracker({ preflopStrategy: (spot) => preflopStrategy(spot), spotFromHistory });
  const cold = tracker();
  cold.update(target);
  const ref = cold.range(0);
  assert.ok(ref.some((w) => w > 0 && w < 0.999), 'the range was narrowed');
  for (let mask = 1; mask < 1 << views.length; mask++) {
    const warm = tracker();
    for (let i = 0; i < views.length; i++) if (mask & (1 << i)) warm.update(views[i]);
    warm.update(target);
    const r = warm.range(0);
    let d = 0;
    for (let k = 0; k < r.length; k++) d = Math.max(d, Math.abs(r[k] - ref[k]));
    assert.ok(d < 1e-6, `asked at ${views.filter((_, i) => mask & (1 << i)).map((v) => v.street).join('+')} first: the big blind's range differs by ${d}`);
  }
  // and the advice with it
  clearAdvisorCache();
  const coldAdv = advise(target, { detail: 'full' });
  clearAdvisorCache();
  for (const v of views) advise(v, { detail: 'full' });
  const warmAdv = advise(target, { detail: 'full' });
  for (const a of coldAdv.actions) {
    const b = warmAdv.actions.find((x) => x.type === a.type && (x.to || 0) === (a.to || 0));
    assert.ok(b && Math.abs(a.freq - b.freq) < 1e-6 && Math.abs((a.ev || 0) - (b.ev || 0)) < 1e-6, `${a.type}: ${a.freq} at ${a.ev} cold, ${b && b.freq} at ${b && b.ev} warm`);
  }
});
