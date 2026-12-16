// Regressions for the custom-bot findings of the second review (BOTS-3, BOTS-5, BOTS-6):
//   BOTS-3  an edited copy keeps the calibration knobs of its template: the first step of a slider no longer swaps
//           the template's fitted calling and aggression for borrowed ones (one Call-margin step toward folding made
//           the fish fold 8% to bets instead of 39%), and the Call margin slider only ever raises the calling bar;
//   BOTS-5  no width moves against its slider (a set-miner copy played fewer hands as its VPIP slider rose), a
//           postflop slider moves no preflop knob, and the knobs borrowed for parameter sets without a template
//           blend every calibrated bot smoothly, identical parameter sets once;
//   BOTS-6  the builder's preview shows the VPIP and PFR the bot will play (its preflop rules on the test table), not
//           the slider's own number, and the slider's help says so.
// Custom bots are built the way the app builds them: effectiveParams -> customSeatCfg -> the bridge's createBot.
// Long slider sweeps over played hands are not unit tests; each finding has one short check over played hands.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOTS, PARAMS, getBot, paramsFor } from '../src/bots/catalog.js';
import * as brain from '../src/bots/brain.js'; // a namespace: the unfixed module has no calibratedSets
import { createBot } from '../src/ui/bridge.js';
import { effectiveParams, customSeatCfg, estimateFingerprint, playedParams } from '../src/ui/botbuilder.js';
import { spotStats } from '../src/bots/preview.js';
import { STT_SPOTS } from '../src/data/stt-spots.js';
import { CALIBRATION } from '../src/data/bot-calibration.js';
import { sttSpots } from '../scripts/gen-stt-spots.js';
import { runSTT } from '../scripts/sim-bots.js';
import { RNG } from '../src/core/rng.js';
import { fullDeck } from '../src/core/cards.js';

/** The rule-based bots with fitted knobs: the templates whose copies the findings are about. */
const FITTED = BOTS.filter((b) => CALIBRATION[b.id] && b.engine !== 'advisor');
/** The templates the reviewers measured: big call shifts both ways, a tiny aggression knob, a huge entry knob. */
const FIVE = ['fish', 'maniac', 'nitreg', 'setminer', 'tag'];

/** What the builder saves: every slider value of the template, with `edits` on top. */
const saved = (base, edits = {}) => ({ id: 'x', name: 'x', base, params: { ...effectiveParams(getBot(base)), ...edits } });
const botOf = (base, edits = {}) => createBot(customSeatCfg(saved(base, edits)), { rng: new RNG(1), seat: 0 });
const knobsOf = (base, edits = {}) => botOf(base, edits).calibration;
const previewOf = (base, edits = {}) => estimateFingerprint(playedParams(getBot(base), saved(base, edits).params), getBot(base));

/** Every value a slider can take, as the builder steps it. */
function sliderValues(p) {
  const out = [];
  for (let i = 0; ; i++) {
    const x = +(p.min + i * p.step).toFixed(6);
    if (x > p.max + 1e-9) break;
    out.push(x);
  }
  return out;
}

/** The values one step above and below `at` that the slider allows. */
const oneStep = (p, at) => [at + p.step, at - p.step].map((x) => +x.toFixed(6)).filter((x) => x >= p.min - 1e-9 && x <= p.max + 1e-9);

/** One slider moved on a copy of `base`; PFR follows VPIP down, as in the builder. */
function moved(base, key, value) {
  const edits = { [key]: value };
  if (key === 'vpip' && effectiveParams(getBot(base)).pfr > value) edits.pfr = value;
  return edits;
}

// the cutoff-equivalent widths of src/bots/policy.js preflopDecide
const entryWidth = (vpip, cal) => Math.min(1, Math.max(0.003, vpip * cal.v));
const raiseWidth = (pfr, vpip, cal) => Math.min(1, Math.max(0, Math.min(pfr, vpip) * cal.p));

// One real view of every common spot of the standard test table at the bot's first preflop decision, and the 1326
// starting hands: a bot's entry and raise shares there are what it plays on that table before the flop.
const VIEWS = new Map();
sttSpots(3000, 3, (key, view) => {
  if (!VIEWS.has(key) && STT_SPOTS[key] >= 0.002) VIEWS.set(key, view);
});
const deck = fullDeck();
const HANDS = [];
for (let i = 0; i < 52; i++) for (let j = i + 1; j < 52; j++) HANDS.push([deck[i], deck[j]]);

/** Per spot (and weighted by how often the spot comes up): share of the hands that enter and that raise. */
function decisionShares(bot) {
  const spots = new Map();
  const total = { share: 0, enter: 0, raise: 0 };
  for (const [key, view] of VIEWS) {
    let enter = 0;
    let raise = 0;
    for (const hole of HANDS) {
      const d = bot.decide({ ...view, hole }, {});
      if (d.type === 'call' || d.type === 'raise' || d.type === 'allin') enter++;
      if (d.type === 'raise' || d.type === 'allin') raise++;
    }
    const s = { enter: enter / HANDS.length, raise: raise / HANDS.length };
    spots.set(key, s);
    total.share += STT_SPOTS[key];
    total.enter += STT_SPOTS[key] * s.enter;
    total.raise += STT_SPOTS[key] * s.raise;
  }
  return { spots, total };
}

const PLAYED = new Map();
/** A custom bot's stats over played hands of the standard test table (seeded: the same cards for every bot). */
function played(base, edits, hands) {
  const key = JSON.stringify([base, edits, hands]);
  if (!PLAYED.has(key)) PLAYED.set(key, runSTT(customSeatCfg(saved(base, edits)), { hands, seed: 7 }));
  return PLAYED.get(key);
}

// ------------------------------------------------------------------------------------------- BOTS-3

test('BOTS-3 an edited copy plays with the knobs of its template: no slider step moves one', () => {
  let checked = 0;
  for (const b of [...FITTED, ...BOTS.filter((x) => !FITTED.includes(x))]) {
    const eff = effectiveParams(b);
    const own = b.engine === 'advisor' ? null : brain.calibrationOf(b.id);
    let first = null;
    for (const p of PARAMS) {
      // the five measured templates: the whole range of every slider; the others: one step either way
      const values = p.options ? p.options.map((o) => o.value) : FIVE.includes(b.id) ? sliderValues(p) : oneStep(p, eff[p.key]);
      for (const x of values) {
        if (x === eff[p.key]) continue;
        if (p.key === 'pfr' && x > eff.vpip) continue; // the builder keeps PFR at or below VPIP
        const cal = knobsOf(b.id, moved(b.id, p.key, x));
        const what = `${b.id} copy, ${p.key} ${eff[p.key]} -> ${x}`;
        checked++;
        if (own) {
          // the template's own knobs: a width knob may only lose the part its template never used (a width stops at
          // 1: whale, donk bettor), so the copy still plays the template's widths at the template's sliders
          for (const k of ['t', 'b', 'a', 'c']) assert.equal(cal[k], own[k], `${what}: knob ${k} went from ${own[k]} to ${cal[k]}`);
          assert.equal(entryWidth(eff.vpip, cal), entryWidth(eff.vpip, own), `${what}: entry width at the template's VPIP`);
          assert.equal(raiseWidth(eff.pfr, eff.vpip, cal), raiseWidth(eff.pfr, eff.vpip, own), `${what}: raise width at the template's PFR`);
          assert.ok(eff.vpip * own.v > 1 ? cal.v < own.v : cal.v === own.v, `${what}: knob v went from ${own.v} to ${cal.v}`);
          assert.ok(Math.min(eff.pfr, eff.vpip) * own.p > 1 ? cal.p < own.p : cal.p === own.p, `${what}: knob p went from ${own.p} to ${cal.p}`);
        }
        // whatever the slider, the same knobs (a near-optimal template borrows them once, at its own parameters)
        first = first || cal;
        for (const k of ['v', 'p', 't', 'b', 'a', 'c']) assert.equal(cal[k], first[k], `${what}: knob ${k} differs from another edit's (${first[k]} -> ${cal[k]})`);
      }
    }
  }
  assert.ok(checked > 8000, `${checked} edits checked`);
  // an untouched copy is still its template, knob for knob
  for (const b of FITTED) assert.deepEqual({ ...knobsOf(b.id), from: undefined }, { ...brain.calibrationOf(b.id), from: undefined }, `${b.id}: untouched copy`);
});

test("BOTS-3 a higher Call margin only ever raises the calling bar, from the template's own", () => {
  const p = PARAMS.find((x) => x.key === 'callMargin');
  for (const b of FITTED) {
    const at = effectiveParams(b).callMargin;
    const own = at + brain.calibrationOf(b.id).c; // policy.js: the call bar is price + callMargin + c + ...
    const bars = sliderValues(p).map((x) => ({ x, bar: x + knobsOf(b.id, { callMargin: x }).c }));
    for (let i = 1; i < bars.length; i++) {
      assert.ok(bars[i].bar > bars[i - 1].bar + p.step / 2, `${b.id} copy: Call margin ${bars[i - 1].x} -> ${bars[i].x} moves the call bar from ${bars[i - 1].bar.toFixed(3)} to ${bars[i].bar.toFixed(3)}`);
    }
    for (const { x, bar } of bars) assert.ok(Math.abs(bar - own - (x - at)) < 1e-9, `${b.id} copy: Call margin ${x} is not ${(x - at).toFixed(2)} away from the template's bar`);
  }
});

test('BOTS-3 played: one Call-margin step moves fold-to-bet by a few points, a slider that decides nothing by nothing', () => {
  const H = 300;
  const txt = (m) => `fold-to-bet ${m.ftb.toFixed(1)} c-bet ${m.cbet.toFixed(1)} WTSD ${m.wtsd.toFixed(1)} AF ${m.af.toFixed(2)}`;
  // the fish folds as often as it does because of its fitted call shift (+0.31): a copy keeps it
  const fish = played('fish', {}, H);
  const step = played('fish', { callMargin: -0.11 }, H); // one step toward folding more (was: fold-to-bet 39 -> 8)
  assert.ok(Math.abs(step.ftb - fish.ftb) < 12 && Math.abs(step.wtsd - fish.wtsd) < 12, `fish copy, Call margin one step up: ${txt(fish)} -> ${txt(step)}`);
  // the fish never tilts, so its Tilt cool-down changes no decision, and must change no stat (was: fold-to-bet
  // 39 -> 14, as for every other slider outside the Postflop and Calling groups)
  assert.notEqual(effectiveParams(getBot('fish')).tiltDecay, 25);
  const dead = played('fish', { tiltDecay: 25 }, H);
  for (const k of ['vpip', 'pfr', 'af', 'wtsd', 'ftb', 'cbet', 'threeBet']) assert.equal(dead[k], fish[k], `fish copy, Tilt cool-down one step: ${k} moved (${txt(fish)} -> ${txt(dead)})`);
});

// ------------------------------------------------------------------------------------------- BOTS-5

test('BOTS-5 entry and raise widths never shrink when their slider rises, and the first step down is live', () => {
  const vp = PARAMS.find((x) => x.key === 'vpip');
  const pf = PARAMS.find((x) => x.key === 'pfr');
  for (const b of FITTED) {
    const eff = effectiveParams(b);
    let prev = null;
    for (const x of sliderValues(vp)) {
      const w = entryWidth(x, knobsOf(b.id, moved(b.id, 'vpip', x)));
      if (prev !== null) assert.ok(w >= prev.w - 1e-12, `${b.id} copy: VPIP ${prev.x} -> ${x} narrows the entry width ${prev.w.toFixed(3)} -> ${w.toFixed(3)}`);
      prev = { x, w };
    }
    prev = null;
    for (const x of sliderValues(pf)) {
      if (x > eff.vpip) break;
      const w = raiseWidth(x, eff.vpip, knobsOf(b.id, { pfr: x }));
      if (prev !== null) assert.ok(w >= prev.w - 1e-12, `${b.id} copy: PFR ${prev.x} -> ${x} narrows the raise width ${prev.w.toFixed(3)} -> ${w.toFixed(3)}`);
      prev = { x, w };
    }
    // one step below the template's VPIP the copy already plays a narrower range (the whale's knob used to keep its
    // slider dead from 75% down to 26%)
    const down = +(eff.vpip - vp.step).toFixed(6);
    if (down >= vp.min) assert.ok(entryWidth(down, knobsOf(b.id, moved(b.id, 'vpip', down))) < entryWidth(eff.vpip, brain.calibrationOf(b.id)), `${b.id} copy: VPIP one step down changes nothing`);
  }
});

test("BOTS-5 the bot's own preflop decisions: more VPIP slider is never fewer hands, and Aggression leaves them alone", () => {
  // the set miner's copy (was: its entry width 0.613 -> 0.582 -> 0.558 -> 0.493 for VPIP 20 -> 21 -> 22 -> 24%, and it
  // measured VPIP 20.3 -> 19.1 -> 18.3)
  const sm = [0.2, 0.21, 0.22, 0.24].map((x) => decisionShares(botOf('setminer', { vpip: x })).total.enter);
  for (let i = 0; i + 1 < sm.length; i++) assert.ok(sm[i + 1] > sm[i], `set-miner copy, VPIP 20/21/22/24%: enters ${sm.map((x) => (100 * x).toFixed(1)).join(' / ')}% of hands`);
  // a postflop slider changes no preflop decision (was: v 1.67 at Aggression 40%, 1.19 at 45%: VPIP 25 -> 22)
  const a40 = decisionShares(botOf('tag', { aggr: 0.4 })).total;
  const a45 = decisionShares(botOf('tag', { aggr: 0.45 })).total;
  assert.deepEqual(a45, a40, 'TAG copy: Aggression 40% and 45% play different preflop hands');
});

test('BOTS-5 borrowed knobs blend every calibrated bot smoothly, identical parameter sets once', () => {
  // parameter sets without a template (what the mirror copies): one slider step never makes a knob jump, wherever it
  // starts (was: a block of identical bots entering the four nearest moved v by 0.34 in one step)
  for (const id of [...FIVE, 'abc', 'whale', 'blocker', 'aggro3b', 'fitorfold']) {
    const P0 = paramsFor(getBot(id));
    for (const p of PARAMS) {
      if (p.options) continue;
      let prev = null;
      for (const x of sliderValues(p)) {
        if (p.key === 'pfr' && x > P0.vpip) break;
        const P = { ...P0, [p.key]: x };
        if (p.key === 'vpip') P.pfr = Math.min(P.pfr, x);
        const cal = brain.smoothCalibration(P);
        if (prev) {
          for (const k of ['v', 'p', 't', 'b', 'a', 'c']) {
            const d = k === 'c' ? Math.abs(cal.c - prev.cal.c) : Math.abs(Math.log(cal[k] / prev.cal[k]));
            assert.ok(d < (k === 'c' ? 0.03 : 0.1), `${id}'s parameters, ${p.key} ${prev.x} -> ${x}: borrowed knob ${k} jumps from ${prev.cal[k]} to ${cal[k]}`);
          }
          // ... and a borrowed entry width never shrinks as VPIP rises
          if (p.key === 'vpip') assert.ok(entryWidth(x, cal) >= entryWidth(prev.x, prev.cal) - 1e-12, `${id}'s parameters: VPIP ${prev.x} -> ${x} narrows the borrowed entry width`);
        }
        assert.ok(Math.abs(cal.c) <= 0.08 + 1e-9, `borrowed call shift capped: ${cal.c}`);
        prev = { x, cal };
      }
    }
  }
  // the bots that copy another bot's parameters and knobs are one data point, not three
  const ids = brain.calibratedSets().map((s) => s.id);
  for (const id of ['tag', 'abc']) assert.ok(ids.includes(id), `${id} is in the blend`);
  for (const id of ['tilter', 'grudge', 'mirror', 'moody']) assert.ok(!ids.includes(id), `${id} repeats another bot's parameters and knobs`);
  assert.equal(ids.length, FITTED.length - 4);
  // the mirror's borrowed knobs stay neutral after the flop
  const mirror = brain.smoothCalibration({ ...paramsFor(getBot('abc')), vpip: 0.6, pfr: 0.06, callMargin: -0.17 }, { neutralPostflop: true });
  assert.deepEqual([mirror.a, mirror.c], [1, 0]);
});

// ------------------------------------------------------------------------------------------- BOTS-6

test('BOTS-6 the preview shows the VPIP and PFR the bot will play, not the slider', () => {
  // an ABC copy raises 15% and limps 5% of its other playable hands: a 95% VPIP slider cannot play 95% of hands
  const wide = previewOf('abc', { vpip: 0.95 });
  assert.ok(wide.vpip > 30 && wide.vpip < 50, `ABC copy, VPIP slider 95%: preview ${wide.vpip.toFixed(1)}`);
  assert.ok(wide.pfr < 20, `... and its PFR stays near 15: ${wide.pfr.toFixed(1)}`);
  // ... until it is allowed to limp them in
  const limps = previewOf('abc', { vpip: 0.95, limp: 1 });
  assert.ok(limps.vpip > 75, `ABC copy, VPIP 95% and Limping 100%: preview ${limps.vpip.toFixed(1)}`);
  // every preflop slider moves the estimate its own way
  const up = (base, key, lo, hi, stat = 'vpip') => assert.ok(previewOf(base, { [key]: hi })[stat] > previewOf(base, { [key]: lo })[stat], `${base} copy: more ${key} must raise the previewed ${stat}`);
  up('fish', 'vpip', 0.3, 0.6);
  up('fish', 'limp', 0.2, 0.9);
  up('fish', 'pfr', 0.05, 0.3, 'pfr');
  up('fish', 'flat', 0.2, 0.9);
  up('abc', 'defend', 0.5, 1.5);
  up('tag', 'threeBet', 0.02, 0.2, 'pfr');
  // an untouched copy of any template previews inside the template's measured catalogue ranges (was: the gimmicks
  // and the Shapeshifter fell out of them once VPIP came from the preflop rules, e.g. always-raise at VPIP 74)
  for (const b of BOTS) {
    const fp = previewOf(b.id);
    for (const k of ['vpip', 'pfr']) assert.ok(fp[k] >= b.fingerprint[k][0] - 1e-9 && fp[k] <= b.fingerprint[k][1] + 1e-9, `${b.id}: untouched copy previews ${k} ${fp[k].toFixed(1)}, its range is ${b.fingerprint[k]}`);
  }
  for (const b of FITTED) {
    // ... and a fitted one exactly what its template measured on the test table
    const m = CALIBRATION[b.id].measured || CALIBRATION[CALIBRATION[b.id].copyOf].measured;
    const fp = previewOf(b.id);
    assert.ok(Math.abs(fp.vpip - m.vpip) < 0.05 && Math.abs(fp.pfr - m.pfr) < 0.05, `${b.id}: untouched copy previews VPIP ${fp.vpip.toFixed(1)} PFR ${fp.pfr.toFixed(1)}, the bot measured ${m.vpip} / ${m.pfr}`);
    assert.ok(Math.abs(fp.wtsd - m.wtsd) < 0.05 && Math.abs(fp.af / m.af - 1) < 0.005, `${b.id}: untouched copy previews AF ${fp.af.toFixed(2)} WTSD ${fp.wtsd.toFixed(1)}, the bot measured ${m.af} / ${m.wtsd}`);
    // the previewed VPIP never falls as the slider rises, and PFR never exceeds it
    let prev = -1;
    for (let x = 0.02; x <= 0.9501; x += 0.03) {
      const e = previewOf(b.id, moved(b.id, 'vpip', +x.toFixed(2)));
      assert.ok(e.vpip >= prev - 1e-9, `${b.id} copy: the previewed VPIP falls at slider ${x.toFixed(2)}`);
      assert.ok(e.pfr <= e.vpip + 1e-9 && e.vpip <= 100 && e.pfr >= 0, `${b.id} copy: previewed PFR ${e.pfr} above VPIP ${e.vpip}`);
      prev = e.vpip;
    }
  }
});

test('BOTS-6 the preflop model agrees with the policy itself, spot by spot', () => {
  const sets = [
    ['abc', null],
    ['fish', null],
    ['maniac', null],
    ['aggro3b', null],
    ['nit', null],
    ['limper', null],
    ['station', null],
    ['abc', { vpip: 0.6, limp: 0.5, noise: 0.1 }],
    ['tag', { vpip: 0.9, pfr: 0.05, flat: 0.2, polar: 1, threeBet: 0.25, trap: 0.5 }],
    ['abc', { vpip: 0.5, defend: 1.8, sizeSens: 0, iso: 1, raiseFear: 1, handRank: 'playability' }],
  ];
  for (const [base, edits] of sets) {
    const bot = edits ? botOf(base, edits) : createBot({ name: base, botId: base }, { rng: new RNG(7), seat: 0 });
    const who = `${base}${edits ? ` copy ${JSON.stringify(edits)}` : ''}`;
    const { spots, total } = decisionShares(bot);
    const model = { enter: 0, raise: 0 };
    for (const [key, s] of spots) {
      const m = spotStats(key, bot.params, bot.calibration);
      assert.ok(Math.abs(m.enter - s.enter) < 0.045, `${who}, ${key}: the model enters ${m.enter.toFixed(3)}, the policy ${s.enter.toFixed(3)}`);
      assert.ok(Math.abs(m.raise - s.raise) < 0.045, `${who}, ${key}: the model raises ${m.raise.toFixed(3)}, the policy ${s.raise.toFixed(3)}`);
      model.enter += m.share * m.enter;
      model.raise += m.share * m.raise;
    }
    assert.ok(total.share > 0.95, `${who}: spots covering ${(100 * total.share).toFixed(1)}% of hands`);
    assert.ok(Math.abs(model.enter - total.enter) < 0.01, `${who}: VPIP model ${(100 * model.enter).toFixed(1)}, policy ${(100 * total.enter).toFixed(1)}`);
    assert.ok(Math.abs(model.raise - total.raise) < 0.01, `${who}: PFR model ${(100 * model.raise).toFixed(1)}, policy ${(100 * total.raise).toFixed(1)}`);
  }
});

test('BOTS-6 played: the preview lands within a few points of the VPIP and PFR it plays', () => {
  const m = played('abc', { vpip: 0.6 }, 600);
  const fp = previewOf('abc', { vpip: 0.6 });
  // was: preview 60, played about 38 (and 32 with the template's knobs)
  const what = `ABC copy, VPIP slider 60%: preview VPIP ${fp.vpip.toFixed(1)} PFR ${fp.pfr.toFixed(1)}, played VPIP ${m.vpip.toFixed(1)} PFR ${m.pfr.toFixed(1)}`;
  assert.ok(Math.abs(fp.vpip - m.vpip) < 4 && Math.abs(fp.pfr - m.pfr) < 4, what);
});

test('BOTS-6 the help says what the VPIP slider does, and the test-table spots are current', () => {
  const help = PARAMS.find((p) => p.key === 'vpip').help;
  assert.doesNotMatch(help, /lands near|Target share/i, 'the VPIP slider is not the VPIP a custom bot plays');
  assert.match(help, /Limping/);
  assert.match(help, /Flat-call opens/);
  // a fresh, smaller sample of the same table: re-run scripts/gen-stt-spots.js if the field or the policy changed
  const fresh = sttSpots(20000, 5);
  const kinds = {};
  for (const [key, share] of Object.entries(STT_SPOTS)) {
    const now = fresh[key] || 0;
    if (share >= 0.01) assert.ok(Math.abs(now - share) < 0.007, `${key}: ${(100 * share).toFixed(2)}% in src/data/stt-spots.js, ${(100 * now).toFixed(2)}% dealt now`);
    const kind = key.split('|')[0];
    kinds[kind] = (kinds[kind] || 0) + share - now;
  }
  for (const [kind, d] of Object.entries(kinds)) assert.ok(Math.abs(d) < 0.012, `${kind} spots: off by ${(100 * d).toFixed(2)} points`);
  const total = Object.values(STT_SPOTS).reduce((a, b) => a + b, 0);
  assert.ok(total > 0.999 && total < 1.0001, `the spots cover ${(100 * total).toFixed(2)}% of hands`);
});
