// Number formatting: one cached formatter per precision, same text as before (ROB-15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fmtNum, fmtAmt, fmtBB, fmtPct, fmtSignedAmt } from '../src/ui/format.js';

test('ROB-15 fmtNum and fmtAmt print what toLocaleString printed, without building a formatter per call', () => {
  const refNum = (x, d = 1) => {
    if (x == null || !Number.isFinite(x)) return '–';
    const r = Math.round(x * 10 ** d) / 10 ** d;
    return (Object.is(r, -0) ? 0 : r).toLocaleString('en-US', { maximumFractionDigits: d });
  };
  const refChips = (x) => Math.round(x).toLocaleString('en-US');
  // deterministic samples over many magnitudes and both signs
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const samples = [0, -0, 0.04, -0.04, 0.05, 0.5, 1, 2.25, 2.5, 6, 99.95, 999.999, 1000, 1234567.891, -1234567.891, 1e9, 1e-7];
  for (let i = 0; i < 3000; i++) samples.push((rnd() - 0.5) * 10 ** Math.floor(rnd() * 9 - 2));
  const expected = samples.map((x) => [0, 1, 2, 3, 4].map((d) => refNum(x, d)).concat(refNum(x), refChips(x)));

  const real = Number.prototype.toLocaleString;
  let perCall = 0;
  Number.prototype.toLocaleString = function (...a) {
    perCall++;
    return real.apply(this, a);
  };
  let got;
  try {
    got = samples.map((x) => [0, 1, 2, 3, 4].map((d) => fmtNum(x, d)).concat(fmtNum(x), fmtAmt(x, { units: 'chips' })));
  } finally {
    Number.prototype.toLocaleString = real;
  }
  assert.deepEqual(got, expected);
  assert.equal(perCall, 0, 'no formatter is built per call');

  assert.equal(fmtNum(1234567.891, 2), '1,234,567.89');
  assert.equal(fmtNum(2.25), '2.3');
  assert.equal(fmtNum(-0.04), '0');
  for (const bad of [null, undefined, NaN, Infinity, -Infinity]) assert.equal(fmtNum(bad), '–');
  assert.equal(fmtAmt(12345.6, { units: 'chips' }), '12,346');
  assert.equal(fmtAmt(12345.6, {}), '12,346', 'no big blind: chips');
  assert.equal(fmtAmt(13, { bb: 2 }), '6.5 bb');
  assert.equal(fmtBB(3000, 2), '1,500 bb');
  assert.equal(fmtPct(0.4123, 1), '41.2%');
  assert.equal(fmtSignedAmt(-5, { bb: 2 }), '−2.5 bb');
  assert.equal(fmtSignedAmt(0, { bb: 2 }), '0 bb');
});
