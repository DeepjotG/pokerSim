// Coach review fixes (advisor.js, postflop.js, preflop.js), checked on rigged engine hands.
//   COACH-1: zero-frequency alternatives (other sizes, an all-in the strategy never makes) were priced against
//   defenders that called far too often, so a river jam into a 5bb pot showed +78bb, a 100bb open-jam with kings
//   +21bb, and the recommended play was graded against them ("loses 70bb against go all-in").

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Game } from '../src/game/engine.js';
import { parseCards } from '../src/core/cards.js';
import { advise, gradeDecision, warmUp } from '../src/strategy/advisor.js';
import { pushFoldChart } from '../src/strategy/pushfold.js';
import { loadEquityMatrix } from '../src/core/hu-matrix.js';
import { combosForClass } from '../src/core/ranges.js';
import { nashVerdict } from '../src/ui/drill.js';
import { Controller } from '../src/ui/controller.js';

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

test('COACH-1: postflop alternatives are priced against a defender that calls at most MDF', () => {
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
      // a defender continuing with at most MDF caps a value bet below 2x the pot, and a bluff loses at most the pot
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
test('COACH-8: the exploit lens stops bluffing air into a credible calling-station read', () => {
  const tracker = (profile, hands) => {
    const neutral = { vpip: 0.5, pfr: 0.35, rfi: 0.6, limp: 0.05, threeBet: 0.1, foldTo3Bet: 0.5, fourBet: 0.04, steal: 0.5, foldToSteal: 0.5, cbet: 0.6, foldToCbet: 0.42, donk: 0.05, checkRaise: 0.08, wtsd: 0.3, wsd: 0.5, wwsf: 0.45, ftb: 0.45, afq: 0.4, af: 2 };
    const P = { ...neutral, ...profile };
    const prop = (p, n) => ({ k: Math.round(p * n), n, p, ci: [Math.max(0, p - 1 / Math.sqrt(n)), Math.min(1, p + 1 / Math.sqrt(n))] });
    return {
      tendencies(i) {
        const src = i === 1 ? P : neutral;
        const n = i === 1 ? hands : 0;
        const out = { name: i === 1 ? 'Villain' : 'You', hands: n, af: src.af };
        for (const [k, v] of Object.entries(src)) if (k !== 'af') out[k] = prop(v, Math.max(0, Math.round(n * (['vpip', 'pfr'].includes(k) ? 1 : k === 'rfi' || k === 'limp' ? 0.5 : 0.3))));
        return out;
      },
    };
  };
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
