// The overlay repaints a tab at most every few hundred ms during a burst of table updates (makePacer). The last update
// of a burst used to be dropped until the next one came, so the Review's live log could stay one action behind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makePacer } from '../src/ui/overlay.js';

function fakeClock() {
  let t = 0;
  const timers = [];
  return {
    now: () => t,
    set: (f, ms) => {
      const h = { at: t + ms, f, live: true };
      timers.push(h);
      return h;
    },
    clear: (h) => {
      h.live = false;
    },
    advance(ms) {
      t += ms;
      for (const h of timers.filter((x) => x.live && x.at <= t).sort((a, b) => a.at - b.at)) {
        h.live = false;
        h.f();
      }
    },
  };
}

test('a burst repaints at once, at most every 150 ms, and once more after its last update', () => {
  const c = fakeClock();
  const p = makePacer(c.now, c.set, c.clear);
  const runs = [];
  const update = () => p.run('review', 150, () => runs.push(c.now()));
  update(); // t=0: at once
  c.advance(40);
  update(); // t=40: inside the window, a trailing run is set for t=150
  c.advance(40);
  update(); // t=80: the trailing run is already set
  assert.deepEqual(runs, [0]);
  c.advance(70); // t=150
  assert.deepEqual(runs, [0, 150], 'the last update of the burst is painted');
  c.advance(500);
  update(); // t=650: a new burst paints at once
  assert.deepEqual(runs, [0, 150, 650]);
});

test('keys are paced on their own, and stop() cancels a pending run', () => {
  const c = fakeClock();
  const p = makePacer(c.now, c.set, c.clear);
  const runs = [];
  p.run('spot', 180, () => runs.push('spot'));
  p.run('review', 150, () => runs.push('review'));
  c.advance(10);
  p.run('review', 150, () => runs.push('review late'));
  p.stop();
  c.advance(1000);
  assert.deepEqual(runs, ['spot', 'review']);
});
