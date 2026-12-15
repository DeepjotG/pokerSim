// Structural checks of the preflop charts (gto-design.md "tests 1. CHARTS"): every string
// parses, exact combo counts and percentages, nesting, disjoint value/bluff sets, subset
// relations between response charts, and the seat-name -> chart-key mapping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as C from '../src/strategy/charts.js';
import { parseRange, rangeComboCount, ALL_CLASSES } from '../src/core/ranges.js';
import { POSITION_NAMES } from '../src/game/engine.js';

const set = (s) => C.classSet(s);
const union = (...xs) => new Set(xs.flatMap((x) => [...set(x || '')]));
const combos = (s) => rangeComboCount(s instanceof Set ? s : set(s));
const pct = (s) => (combos(s) / 1326) * 100;
const minus = (a, b) => [...a].filter((x) => !b.has(x));
const isSubset = (a, b) => minus(a, b).length === 0;
const near = (got, want, tol, msg) => assert.ok(Math.abs(got - want) <= tol, `${msg}: got ${got.toFixed(2)}, want ${want} ± ${tol}`);

/** Every range string of every chart object (deep). */
function allStrings(obj, path = '') {
  if (typeof obj === 'string') return [[path, obj]];
  if (!obj || typeof obj !== 'object') return [];
  return Object.entries(obj).flatMap(([k, v]) => allStrings(v, path ? `${path}.${k}` : k));
}

test('every chart string parses token by token into known classes', () => {
  const charts = {
    RFI: C.RFI,
    THREE_BET: C.THREE_BET,
    THREE_BET_VS_TIGHT_EP: C.THREE_BET_VS_TIGHT_EP,
    FLAT: C.FLAT,
    BB_DEFEND: C.BB_DEFEND,
    VS_3BET: C.VS_3BET,
    VS_4BET: C.VS_4BET,
    COLD_4BET: C.COLD_4BET,
    SQUEEZE: C.SQUEEZE,
    ISO: C.ISO,
    HU_BB_VS_LIMP: C.HU_BB_VS_LIMP,
    SB_COMPLETE_BASE: C.SB_COMPLETE_BASE,
    OVERCALL_EXTRA: C.OVERCALL_EXTRA,
    OVERLIMP: C.OVERLIMP,
    SB_COMPLETE: C.SB_COMPLETE,
    OVERCALL: C.OVERCALL,
  };
  const strings = allStrings(charts);
  assert.ok(strings.length > 60);
  const known = new Set(ALL_CLASSES);
  for (const [path, s] of strings) {
    for (const token of s.split(',').map((t) => t.trim()).filter(Boolean)) {
      const parsed = parseRange(token); // throws on a malformed token
      assert.ok(parsed.size > 0, `${path}: token "${token}" is empty`);
      for (const l of parsed) assert.ok(known.has(l), `${path}: ${l}`);
    }
  }
});

const RFI_CORE = { EP8: 164, EP7: 182, EP6: 206, EP5: 244, HJ: 294, CO: 374, BTN: 578, SB: 538, HU_SB: 1038 };
const RFI_CORE_PCT = { EP8: 12.4, EP7: 13.7, EP6: 15.5, EP5: 18.4, HJ: 22.2, CO: 28.2, BTN: 43.6, SB: 40.6, HU_SB: 78.3 };
const RFI_EFFECTIVE = { EP8: 14.6, EP7: 16.0, EP6: 17.5, EP5: 19.5, HJ: 23.7, CO: 30.8, BTN: 47.7, SB: 44.6, HU_SB: 82.4 };

test('RFI core combo counts, percentages and effective width with 50% mixes', () => {
  assert.deepEqual(Object.keys(C.RFI).sort(), Object.keys(RFI_CORE).sort());
  for (const [k, n] of Object.entries(RFI_CORE)) {
    assert.equal(combos(C.RFI[k].core), n, `${k} core combos`);
    near(pct(C.RFI[k].core), RFI_CORE_PCT[k], 0.05, `${k} core %`);
    const eff = ((combos(C.RFI[k].core) + 0.5 * combos(C.RFI[k].mix)) / 1326) * 100;
    near(eff, RFI_EFFECTIVE[k], 0.1, `${k} effective %`);
    // chartVec (what the engine uses) agrees with the string arithmetic
    near(C.rangePct(C.chartVec(C.RFI[k])) * 100, RFI_EFFECTIVE[k], 0.1, `${k} chartVec %`);
  }
});

test('RFI ranges nest from EP to the button and core/mix never overlap', () => {
  const order = ['EP8', 'EP7', 'EP6', 'EP5', 'HJ', 'CO', 'BTN'];
  for (let i = 0; i + 1 < order.length; i++) {
    const a = set(C.RFI[order[i]].core);
    const b = set(C.RFI[order[i + 1]].core);
    assert.deepEqual(minus(a, b), [], `${order[i]} core must be inside ${order[i + 1]} core`);
  }
  for (const [k, r] of Object.entries(C.RFI)) {
    const core = set(r.core);
    assert.deepEqual([...set(r.mix)].filter((l) => core.has(l)), [], `${k} core ∩ mix`);
  }
});

const BB_GROUP = { EP: 'BB_vs_EP', HJ: 'BB_vs_HJ', CO: 'BB_vs_CO', BTN: 'BB_vs_BTN', SB: 'BB_vs_SB', HU: 'HU_BB_vs_SB' };

test('3-bet value and bluff sets are disjoint; BB 3-bets are inside the BB continue range', () => {
  for (const [k, t] of Object.entries(C.THREE_BET)) {
    const value = union(t.value, t.valueMix);
    const bluff = set(t.bluff);
    assert.deepEqual([...value].filter((l) => bluff.has(l)), [], `${k} value ∩ bluff`);
  }
  for (const [g, id] of Object.entries(BB_GROUP)) {
    const t = C.THREE_BET[id];
    assert.ok(isSubset(union(t.value, t.bluff), set(C.BB_DEFEND[g])), `${id} ⊂ BB_DEFEND.${g}`);
  }
});

test('3-bet value / bluff / total widths match the design table', () => {
  // [value %, bluff %, total %] of all combos, mixes excluded
  const want = {
    IP_vs_EP: [2.6, 1.5, 4.1],
    IP_vs_HJ: [3.3, 2.7, 6.0],
    BTN_vs_CO: [5.3, 4.2, 9.5],
    SB_vs_EP: [3.6, 0.9, 4.5],
    SB_vs_HJ: [5.3, 2.1, 7.4],
    SB_vs_CO: [8.4, 3.6, 12.1],
    SB_vs_BTN: [12.2, 3.9, 16.1],
    BB_vs_EP: [3.3, 1.2, 4.5],
    BB_vs_HJ: [4.4, 2.1, 6.5],
    BB_vs_CO: [5.9, 4.2, 10.1],
    BB_vs_BTN: [8.7, 5.1, 13.9],
    BB_vs_SB: [11.9, 6.6, 18.6],
    HU_BB_vs_SB: [11.6, 4.2, 15.8],
  };
  assert.deepEqual(Object.keys(C.THREE_BET).sort(), Object.keys(want).sort());
  for (const [k, [v, b, t]] of Object.entries(want)) {
    const c = C.THREE_BET[k];
    near(pct(c.value), v, 0.1, `${k} value`);
    near(pct(c.bluff), b, 0.1, `${k} bluff`);
    near(pct(union(c.value, c.bluff)), t, 0.1, `${k} total`);
  }
});

test('BB continue widths are as designed and widen from EP to the button', () => {
  const want = { EP: 30.3, HJ: 37.0, CO: 46.6, BTN: 58.7, SB: 58.4, HU: 75.6 };
  for (const [g, w] of Object.entries(want)) near(pct(C.BB_DEFEND[g]), w, 0.1, `BB continue vs ${g}`);
  const seq = ['EP', 'HJ', 'CO', 'BTN'].map((g) => pct(C.BB_DEFEND[g]));
  for (let i = 1; i < seq.length; i++) assert.ok(seq[i] > seq[i - 1], 'monotone EP -> BTN');
  for (let i = 1; i < 4; i++) {
    const g = ['EP', 'HJ', 'CO', 'BTN'];
    assert.ok(isSubset(set(C.BB_DEFEND[g[i - 1]]), set(C.BB_DEFEND[g[i]])), `BB vs ${g[i - 1]} ⊂ BB vs ${g[i]}`);
  }
});

test('cold-call (flat) widths', () => {
  const want = { BTN_vs_EP: 9.0, IP_vs_EP: 4.7, BTN_vs_HJ: 9.2, CO_vs_HJ: 4.8, BTN_vs_CO: 12.1 };
  assert.deepEqual(Object.keys(C.FLAT).sort(), Object.keys(want).sort());
  for (const [k, w] of Object.entries(want)) near(pct(C.FLAT[k]), w, 0.1, `flat ${k}`);
  // over-calls (vs open + caller) keep only pairs, suited hands, AQo and KQo
  for (const [k, s] of Object.entries(C.OVERCALL)) {
    for (const l of set(s)) assert.ok(!(l.length === 3 && l[2] === 'o') || l === 'AQo' || l === 'KQo', `${k}: ${l}`);
  }
});

test('opener vs 3-bet: continue share of the opening range, 4-bet sets inside continue', () => {
  const opener = { EP_vs_IP: 'EP5', EP_vs_Blind: 'EP5', MP_vs_IP: 'CO', MP_vs_Blind: 'CO', BTN_vs_Blind: 'BTN', SB_vs_BB: 'SB', HU_SB_vs_BB: 'HU_SB' };
  const want = { EP_vs_IP: 48, EP_vs_Blind: 42, MP_vs_IP: 43, MP_vs_Blind: 51, BTN_vs_Blind: 47, SB_vs_BB: 45 };
  for (const [k, c] of Object.entries(C.VS_3BET)) {
    const cont = set(c.continue);
    const open = set(C.RFI[opener[k]].core);
    const share = (combos(cont) / combos(open)) * 100;
    if (want[k] != null) near(share, want[k], 1, `${k} continue as % of ${opener[k]} opens`);
    assert.ok(isSubset(cont, open), `${k}: continue ⊂ opener core`);
    assert.ok(isSubset(union(c.value4, c.bluff4, c.value4Mix), cont), `${k}: 4-bets ⊂ continue`);
  }
  near(pct(C.VS_3BET.EP_vs_IP.continue), 8.7, 0.1, 'EP vs IP continue');
  near(pct(C.VS_3BET.BTN_vs_Blind.continue), 20.4, 0.1, 'BTN vs blind continue');
  // 3-bettor vs 4-bet: jam sets are premium-only
  assert.deepEqual([...set(C.VS_4BET.vs_EP.jam)].sort(), ['AA', 'AKs', 'KK'].sort());
});

test('limp and squeeze charts', () => {
  near(pct(C.ISO.BTN), 27.3, 0.1, 'BTN iso');
  near(pct(C.SB_COMPLETE), 31.4, 0.1, 'SB complete');
  for (const k of ['CO', 'BTN']) {
    assert.ok(isSubset(set(C.OVERLIMP[k]), set(C.RFI[k].core)), `over-limp ${k} ⊂ RFI core`);
    assert.deepEqual([...set(C.OVERLIMP[k])].filter((l) => set(C.ISO[k]).has(l)), [], `over-limp ${k} ∩ iso`);
  }
  assert.deepEqual([...set(C.HU_BB_VS_LIMP.value)].filter((l) => set(C.HU_BB_VS_LIMP.bluff).has(l)), []);
  assert.ok(isSubset(set(C.SQUEEZE.valueVsEP), set(C.SQUEEZE.value)) || isSubset(set(C.SQUEEZE.value), set(C.SQUEEZE.valueVsEP)));
});

test('position names map to chart keys by players behind', () => {
  const cases = [
    ['UTG', 6, 'EP5'],
    ['UTG', 7, 'EP6'],
    ['UTG', 8, 'EP7'],
    ['UTG+1', 8, 'EP6'],
    ['UTG', 9, 'EP8'],
    ['UTG+2', 9, 'EP6'],
    ['LJ', 9, 'EP5'],
    ['HJ', 5, 'HJ'],
    ['CO', 4, 'CO'],
    ['BTN', 3, 'BTN'],
    ['SB', 3, 'SB'],
    ['BB', 9, 'BB'],
    ['SB', 2, 'HU_SB'],
    ['BB', 2, 'HU_BB'],
  ];
  for (const [pos, n, key] of cases) assert.equal(C.chartKeyFor(pos, n), key, `${pos} with ${n} dealt`);
  // the action order mirrors the engine, and every non-BB seat at every table size has an RFI chart
  assert.deepEqual(C.PREFLOP_ORDER, POSITION_NAMES);
  for (let n = 2; n <= 9; n++) {
    for (const pos of POSITION_NAMES[n]) {
      const key = C.chartKeyFor(pos, n);
      if (key === 'BB' || key === 'HU_BB') continue;
      assert.ok(C.RFI[key], `${pos}@${n} -> ${key}`);
    }
  }
  // unknown names never throw
  assert.equal(typeof C.chartKeyFor('MP', 7), 'string');
});

test('range helpers: vec/chartVec weights, scaleRange keeps the floor and hits the target', () => {
  const w = C.chartVec(C.RFI.CO);
  assert.equal(w[C.CLASS_INDEX.AA], 1);
  const mixLabel = [...set(C.RFI.CO.mix)][0];
  assert.equal(w[C.CLASS_INDEX[mixLabel]], 0.5);
  const base = C.rangeMass(w);
  for (const f of [0.6, 0.85, 1.2, 1.4]) {
    const s = C.scaleRange(w, f);
    near(C.rangeMass(s), Math.min(base * f, 1326), 1e-6, `scale x${f}`);
    for (const x of s) assert.ok(x >= 0 && x <= 1);
  }
  const keep = C.vec('QQ+, AKs');
  const narrow = C.scaleRange(C.vec('22+, AKs, AQs'), 0.2, { keep });
  for (const l of ['AA', 'KK', 'QQ', 'AKs']) assert.equal(narrow[C.CLASS_INDEX[l]], 1, `kept ${l}`);
  const pairs = C.scaleRange(C.vec('AA'), 3, { eligible: (l) => l.length === 2 });
  for (const l of set(C.compactRange(new Set(ALL_CLASSES.filter((l, i) => pairs[i] > 0))))) assert.equal(l.length, 2);
  assert.ok(C.compactRange(set(C.RFI.EP5.core)).length > 0);
});

test('chart catalogue lists every chart with valid frequencies', () => {
  const cat = C.chartCatalogue();
  assert.ok(cat.length >= 40);
  const ids = new Set();
  for (const c of cat) {
    assert.ok(c.id && c.name && c.group && c.actions);
    assert.ok(!ids.has(c.id), `duplicate ${c.id}`);
    ids.add(c.id);
    for (const range of Object.values(c.actions)) {
      for (const [l, f] of Object.entries(range)) {
        assert.ok(ALL_CLASSES.includes(l), l);
        assert.ok(f > 0 && f <= 1, `${c.id} ${l} ${f}`);
      }
    }
  }
});
