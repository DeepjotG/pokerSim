import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyHand, boardTexture } from '../src/strategy/handinfo.js';
import { parseCards } from '../src/core/cards.js';

const c = (h, b) => classifyHand(parseCards(h), parseCards(b));

test('made hands are described in plain language', () => {
  const cases = [
    ['AhKd', 'Kc7s2h', 'Top pair, top kicker', 'strong'],
    ['Kh3d', 'Kc7s2h', 'Top pair, weak kicker', 'medium'],
    ['AsAd', 'Kc7s2h', 'Overpair (aces)', 'strong'],
    ['8s8d', 'Kc7s2h', 'Pocket eights under the top card', 'medium'],
    ['3s3d', 'Kc7s5h', 'Underpair (threes)', 'weak'],
    ['7c7d', 'Kc7s2h', 'Set of sevens', 'monster'],
    ['Kd7d', 'Kc7s2h', 'Top two pair', 'monster'],
    ['Ad2c', 'AhAs7c', 'Trips (aces)', 'strong'],
    ['5c4d', 'Ah3s2d', 'Straight', 'monster'],
    ['AhKh', '2h5h9h', 'Nut flush', 'monster'],
    ['Ac5d', 'KsQsJsTs9s', 'Straight flush on the board', 'medium'],
  ];
  for (const [h, b, made, tier] of cases) {
    const r = c(h, b);
    assert.equal(r.made, made, `${h} on ${b}`);
    assert.equal(r.tier, tier, `${h} on ${b} tier`);
  }
});

test('draws: flush draws, open-enders, gutshots, backdoors, overcards', () => {
  let r = c('Ah9h', 'Kh7h2c');
  assert.ok(r.flushDraw && r.nutFlushDraw);
  assert.equal(r.drawOuts, 9);
  r = c('QsJs', 'Th9c2d');
  assert.equal(r.straightDraw, 'open-ended');
  assert.equal(r.overcards, 2);
  r = c('AcKc', 'QcJc2d');
  assert.equal(r.straightDraw, 'gutshot');
  assert.ok(r.comboDraw);
  assert.equal(r.drawOuts, 12, '9 flush outs + 3 extra tens');
  r = c('9c7d', 'Jh8s2c'); // T completes 7-8-9-T-J... only T: gutshot
  assert.equal(r.straightDraw, 'gutshot');
  r = c('Jc9c', 'Th8h2c');
  assert.equal(r.straightDraw, 'open-ended');
  assert.ok(r.backdoorFlush);
  r = c('KdTd', 'AhJs6c'); // only a queen fills: gutshot
  assert.equal(r.straightDraw, 'gutshot');
  r = c('6c5c', 'Ad4h2s'); // only a 3 completes a straight (A-5 or 2-6): one rank = 4 outs
  assert.equal(r.straightDraw, 'gutshot');
  r = c('9d5c', 'Ts7h6c'); // only an 8 fills (6-T or 5-9): gutshot
  assert.equal(r.straightDraw, 'gutshot');
  r = c('Td6s', 'Qc9h8d'); // J (8-Q) or 7 (6-T): double gutshot, 8 outs
  assert.equal(r.straightDraw, 'double gutshot');
  assert.equal(r.drawOuts, 8);
  // the board alone makes the straight: not a draw for us
  r = c('2c2d', 'Ts9h8d7c');
  assert.equal(r.straightDraw, null);
});

test('board texture labels', () => {
  assert.equal(boardTexture(parseCards('Kc7s2h')).label, 'dry');
  assert.equal(boardTexture(parseCards('Th9h8c')).label, 'wet');
  assert.ok(boardTexture(parseCards('2h5h9h')).monotone);
  const t = boardTexture(parseCards('QcQd4s'));
  assert.ok(t.paired && t.label === 'dry');
});
