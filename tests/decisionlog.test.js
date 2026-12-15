// Stored coach advice is trimmed once nothing can show it any more (ROB-10), and saved bet presets are checked (ROB-9).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trimAdvice, trimCursor, FULL_HANDS } from '../src/ui/decisionlog.js';
import { Controller } from '../src/ui/controller.js';
import { practiceStats, leakTable } from '../src/ui/overlay.js';
import { cleanBetPresets, PRESET_OPTIONS } from '../src/ui/controls.js';

const KEPT = 500; // hands in the hand history (session.js)
const fullAdvice = () => ({ source: 'CHART', actions: [{ type: 'fold', freq: 1 }], ranges: new Array(169).fill(0.5), chart: { name: 'x', range: {} }, reasons: [{ kind: 'chart', text: 't' }] });
const keysOf = (d) => Object.keys(d.advice).sort().join(',');
const FULL = 'actions,chart,ranges,reasons,source';
const SLIM = 'actions,source,trimmed';
const BARE = 'source,trimmed';

test('ROB-10 advice is kept in full for 30 hands, as source and mix while the hand is kept, then as source only', () => {
  let reads = 0;
  const mk = (h, i) => {
    const d = { index: i, street: 'preflop', advice: fullAdvice(), grade: { grade: 'best', evLossBB: 0 } };
    Object.defineProperty(d, 'handNumber', { enumerable: true, get: () => (reads++, h) });
    return d;
  };
  const ds = [];
  const cur = trimCursor();
  const HANDS = 700;
  let calls = 0;
  for (let h = 1; h <= HANDS; h++) {
    for (let k = 0; k < 1 + (h % 3 === 0); k++) {
      ds.push(mk(h, ds.length));
      trimAdvice(ds, cur, h, h > KEPT ? h - KEPT : null); // hands h-500 .. h-1 are kept while hand h is played
      calls++;
    }
  }
  const total = reads;
  reads = 0;
  for (const d of ds) {
    const h = d.handNumber;
    const want = h >= HANDS - FULL_HANDS ? FULL : h >= HANDS - KEPT ? SLIM : BARE;
    assert.equal(keysOf(d), want, `hand ${h}`);
    assert.equal(d.advice.source, 'CHART');
    assert.equal(d.grade.grade, 'best', 'grades are never touched');
  }
  assert.ok(total <= 4 * calls, `each call looks only at decisions that changed window: ${total} reads for ${calls} calls`);
  // nothing changes on a second pass
  const before = ds.map((d) => d.advice);
  trimAdvice(ds, cur, HANDS, HANDS - KEPT);
  ds.forEach((d, i) => assert.equal(d.advice, before[i]));

  // a take-back drops the newest decisions: the next ones are still trimmed in time
  ds.length -= 2;
  for (let h = HANDS; h <= HANDS + 40; h++) {
    ds.push(mk(h, ds.length));
    trimAdvice(ds, cur, h, h - KEPT);
  }
  for (const d of ds) {
    const h = d.handNumber;
    assert.equal(keysOf(d), h >= HANDS + 40 - FULL_HANDS ? FULL : h >= HANDS + 40 - KEPT ? SLIM : BARE, `after a take-back, hand ${h}`);
  }

  // a list cut below the cursor, and a new list (new game), start again without skipping a decision
  ds.length = 5;
  ds.push(mk(900, 5));
  trimAdvice(ds, cur, 900, 400);
  assert.deepEqual(ds.map(keysOf), [BARE, BARE, BARE, BARE, BARE, FULL]);
  const fresh = [mk(1, 0), mk(2, 1)];
  trimAdvice(fresh, cur, 2, null);
  assert.deepEqual(fresh.map(keysOf), [FULL, FULL]);
  fresh.push(mk(40, 2));
  trimAdvice(fresh, cur, 40, null);
  assert.deepEqual(fresh.map(keysOf), [SLIM, SLIM, FULL], 'the first decisions of a new game are trimmed too');
});

// Deterministic manual scheduler (as in controller.test.js)
function manualScheduler() {
  let q = [];
  let id = 0;
  let now = 0;
  const api = {
    schedule(fn, ms) {
      const t = { id: ++id, at: now + (ms || 0), fn };
      q.push(t);
      return t.id;
    },
    cancel(tid) {
      q = q.filter((t) => t.id !== tid);
    },
    runNext() {
      if (!q.length) return false;
      q.sort((a, b) => a.at - b.at || a.id - b.id);
      const t = q.shift();
      now = t.at;
      t.fn();
      return true;
    },
    runUntil(pred, max = 200000) {
      while (!pred() && max-- > 0) if (!api.runNext()) break;
      return pred();
    },
  };
  return api;
}

test('ROB-10 in a real game: old decisions weigh under 2 KB, the Review still has the coach mix, the Session numbers do not move', () => {
  const sch = manualScheduler();
  const c = new Controller({ scheduler: sch, settings: { speed: 'instant', autoDealDelay: 0 } });
  let adv = 0;
  c.on('advice', () => adv++);
  c.newGame({ mode: 'cash', seats: [{ name: 'You', human: true }, ...['tag', 'fish', 'station'].map((id) => ({ name: id, botId: id }))], smallBlind: 1, bigBlind: 2, seed: 5 });
  const HANDS = 48;
  const untrimmed = []; // what the Session tab reads, copied before any trimming
  c.on('graded', ({ decision: d }) => untrimmed.push({ handNumber: d.handNumber, street: d.street, position: d.position, toCall: d.toCall, bigBlind: d.bigBlind, grade: structuredClone(d.grade) }));
  while (c.session.handsPlayed < HANDS) {
    assert.ok(sch.runUntil(() => c.phase === 'hero' || c.session.handsPlayed >= HANDS), 'the game keeps going');
    if (c.phase !== 'hero') break;
    const n0 = adv;
    sch.runUntil(() => adv > n0);
    const a = c.currentAdvice();
    // every third decision is a fold or a check instead of the coach's play, so that some decisions lose EV
    const off = c.decisions.length % 3 === 2;
    const st = c.tableState();
    c.act(off ? { type: st.legal.canCheck ? 'check' : 'fold' } : { type: a.recommended.type, amount: a.recommended.to });
  }
  const ds = c.decisions;
  const newest = ds[ds.length - 1].handNumber;
  const size = (x) => JSON.stringify(x).length;
  const old = ds.filter((d) => d.handNumber < newest - FULL_HANDS);
  const recent = ds.filter((d) => d.handNumber >= newest - FULL_HANDS);
  assert.ok(old.length >= 8 && recent.length >= 20, `enough decisions on both sides (${old.length} old, ${recent.length} recent)`);
  for (const d of old) {
    assert.equal(keysOf(d), SLIM, `hand ${d.handNumber}`);
    assert.ok(Array.isArray(d.advice.actions) && d.advice.actions.length >= 1, 'the mix the Review shows is kept');
    assert.ok(size(d) < 2000, `an old decision is small: ${size(d)} bytes`);
  }
  for (const d of recent) assert.ok(d.advice && d.advice.spot && !d.advice.trimmed, 'recent decisions keep the full advice');
  assert.ok(recent.some((d) => d.advice.ranges), 'recent decisions keep the ranges');
  assert.ok(recent.reduce((a, d) => a + size(d), 0) / recent.length > 5000, 'full advice is large: that is why it is trimmed');
  // Session tab: same numbers from the trimmed list as from the untrimmed facts
  assert.deepEqual(practiceStats(ds, HANDS), practiceStats(untrimmed, HANDS));
  assert.deepEqual(leakTable(ds, 'spot'), leakTable(untrimmed, 'spot'));
  assert.deepEqual(leakTable(ds, 'position'), leakTable(untrimmed, 'position'));
  assert.ok(practiceStats(ds, HANDS).graded === ds.length && ds.length > 30);
});

test('ROB-9 saved bet presets are checked: known spots and sizes only, at most six, menu order', () => {
  assert.deepEqual(cleanBetPresets({ open: [3, 2, 'pot', 99, '2.5'], bet: [50, 33], junk: [1], vsOpen: 'pot', raise: [] }), { open: [2, 3], bet: [33, 50] });
  assert.deepEqual(cleanBetPresets({ bet: [...PRESET_OPTIONS.bet] }), { bet: PRESET_OPTIONS.bet.slice(0, 6) });
  assert.deepEqual(cleanBetPresets({ vsOpen: ['pot', 3] }), { vsOpen: [3, 'pot'] });
  for (const bad of [null, undefined, 'abc', 5, true, [], [2, 3], {}, { open: [] }, { open: 'pot' }, { open: [99] }, { open: { 0: 2 } }]) assert.equal(cleanBetPresets(bad), null, JSON.stringify(bad));
  const made = cleanBetPresets(JSON.parse('{"__proto__":{"open":[2]},"constructor":[3]}'));
  assert.equal(made, null, 'inherited or odd keys are not presets');
});
