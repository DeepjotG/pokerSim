// Small bugs found while fixing the reviews.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SPECIALS } from '../src/bots/special.js';

test('the Learner at Adaptation 0% does not exploit (it read 0 as the default 80%)', () => {
  const view = { players: [{ inHand: true, folded: false }, { inHand: true, folded: false }] };
  const opts = (adapt) => SPECIALS.adaptive.advisorOpts(view, { seat: 1, P: { adapt } }, { hero: 0 });
  assert.equal(opts(0).lambda, 0);
  assert.equal(opts(0.5).lambda, 0.5);
  assert.equal(opts(undefined).lambda, 0.8, 'no value: the default');
});

