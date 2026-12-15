import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEquityMatrix, pairCounts, N_CLASSES } from '../src/core/hu-matrix.js';
import { ALL_CLASSES, comboCount } from '../src/core/ranges.js';
import { solvePushFold } from '../src/strategy/pushfold.js';

const ix = (l) => ALL_CLASSES.indexOf(l);

test('heads-up class equity matrix: symmetric and matches exact enumeration', async () => {
  const eq = await loadEquityMatrix();
  for (let i = 0; i < N_CLASSES; i++) {
    assert.equal(eq[i * N_CLASSES + i], 0.5);
    for (let j = 0; j < N_CLASSES; j++) assert.ok(Math.abs(eq[i * N_CLASSES + j] + eq[j * N_CLASSES + i] - 1) < 1e-9);
  }
  // exact values from full enumeration of every combo pair and every board (src/core/equity.js exact mode)
  const exact = [
    ['AA', 'KK', 0.81946],
    ['AKs', 'QQ', 0.46049],
    ['T9s', 'AKo', 0.40524],
  ];
  for (const [a, b, v] of exact) {
    const m = eq[ix(a) * N_CLASSES + ix(b)];
    assert.ok(Math.abs(m - v) < 0.004, `${a} vs ${b}: matrix ${m} vs exact ${v}`);
  }
});

test('combo-pair counts include card removal', () => {
  const w = pairCounts();
  assert.equal(w[ix('AA') * N_CLASSES + ix('AA')], 6 * 1); // the other two aces form one combo
  assert.equal(w[ix('AA') * N_CLASSES + ix('KK')], 36);
  assert.equal(w[ix('AKs') * N_CLASSES + ix('AKo')], 4 * 6); // each AKs blocks half the AKo combos
  let total = 0;
  for (let k = 0; k < w.length; k++) total += w[k];
  assert.equal(total, 1326 * 1225, 'every ordered pair of disjoint hands counted once');
});

test('push/fold Nash: near-zero exploitability and sensible ranges', async () => {
  const eq = await loadEquityMatrix();
  let prevPush = 1.01;
  for (const S of [3, 5, 10, 15, 20]) {
    const r = solvePushFold(eq, S, { iterations: 4000, target: 2e-5 });
    assert.ok(r.exploitability < 1e-4, `exploitability ${r.exploitability} at ${S}bb`);
    assert.ok(r.pushPct < prevPush, 'shoving range shrinks as stacks get deeper');
    prevPush = r.pushPct;
    assert.equal(Math.round(r.push.AA), 1);
    assert.equal(Math.round(r.call.AA), 1);
    // mixing only happens at the boundary, so total frequency mass matches the combo-weighted %
    let combos = 0;
    for (const l of ALL_CLASSES) combos += comboCount(l) * r.push[l];
    assert.ok(Math.abs(combos / 1326 - r.pushPct) < 1e-12);
  }
  // Well-known heads-up jam-or-fold equilibrium at 10bb: SB jams ~58%, BB calls ~37%.
  const r10 = solvePushFold(eq, 10, { iterations: 4000, target: 2e-5 });
  assert.ok(Math.abs(r10.pushPct - 0.58) < 0.02, `10bb push ${r10.pushPct}`);
  assert.ok(Math.abs(r10.callPct - 0.37) < 0.02, `10bb call ${r10.callPct}`);
  assert.equal(Math.round(r10.push['72o']), 0);
  assert.equal(Math.round(r10.push.K2o), 1, 'any king jams at 10bb');
  assert.equal(Math.round(r10.call.A2o), 1, 'any ace calls at 10bb');
  assert.equal(Math.round(r10.call.J8o), 0);
});

test('per-class gains over folding agree with the equilibrium strategies', async () => {
  const { loadEquityMatrix } = await import('../src/core/hu-matrix.js');
  const { solvePushFold } = await import('../src/strategy/pushfold.js');
  const eq = await loadEquityMatrix();
  const r = solvePushFold(eq, 10);
  // pure jams have positive gain, pure folds negative; mixed classes sit near 0
  for (const [label, p] of Object.entries(r.push)) {
    if (p > 0.99) assert.ok(r.pushGain[label] > -0.01, `${label} jams: gain ${r.pushGain[label]}`);
    if (p < 0.01) assert.ok(r.pushGain[label] < 0.01, `${label} folds: gain ${r.pushGain[label]}`);
  }
  for (const [label, p] of Object.entries(r.call)) {
    if (p > 0.99) assert.ok(r.callGain[label] > -0.01, `${label} calls: gain ${r.callGain[label]}`);
    if (p < 0.01) assert.ok(r.callGain[label] < 0.01, `${label} folds: gain ${r.callGain[label]}`);
  }
  assert.ok(r.callGain.AA > 5 && r.callGain['72o'] < -1, `AA ${r.callGain.AA}, 72o ${r.callGain['72o']}`);
  assert.ok(r.pushGain.AA > 1 && r.pushGain['72o'] < 0);
});
