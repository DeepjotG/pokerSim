// Saved settings: read even when storage is full, and never trusted blindly (ROB-8, ROB-9).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { load, save, loadSettings, saveSettings, validSetting, DEFAULT_SETTINGS, SETTING_CHOICES, SETTING_LIMITS } from '../src/ui/store.js';

const PREFIX = 'pokersim.v2.';

/** A localStorage stand-in. full: every write throws (quota), reads still work. */
function fakeStorage(initial = {}, { full = false, blocked = false } = {}) {
  const map = new Map(Object.entries(initial));
  const guard = () => {
    if (blocked) throw new Error('SecurityError');
  };
  return {
    writes: 0,
    getItem(k) {
      guard();
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      guard();
      this.writes++;
      if (full) throw new Error('QuotaExceededError');
      map.set(k, String(v));
    },
    removeItem(k) {
      guard();
      map.delete(k);
    },
    map,
  };
}

function withStorage(storage, fn) {
  const had = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  try {
    return fn(storage);
  } finally {
    if (had) Object.defineProperty(globalThis, 'localStorage', had);
    else delete globalThis.localStorage;
  }
}

const stored = (settings) => ({ [`${PREFIX}settings`]: JSON.stringify(settings) });

test('ROB-8 a full storage is still read: saved settings and objects come back, writes fail quietly', () => {
  withStorage(fakeStorage({ ...stored({ speed: 'fast', hud: true, volume: 0.25 }), [`${PREFIX}customBots`]: JSON.stringify([{ name: 'Mine' }]) }, { full: true }), (s) => {
    const got = loadSettings();
    assert.equal(got.speed, 'fast');
    assert.equal(got.hud, true);
    assert.equal(got.volume, 0.25);
    assert.deepEqual(load('customBots', []), [{ name: 'Mine' }]);
    assert.equal(s.writes, 0, 'reading never writes (no probe)');
    assert.equal(save('x', 1), false, 'a failed write reports false');
    assert.equal(saveSettings(got), false);
  });
  // storage that throws on every access, or is missing: defaults, no exception
  withStorage(fakeStorage({}, { blocked: true }), () => {
    assert.deepEqual(loadSettings(), DEFAULT_SETTINGS);
    assert.equal(load('anything', 'fallback'), 'fallback');
    assert.equal(save('x', 1), false);
  });
  withStorage(undefined, () => assert.deepEqual(loadSettings(), DEFAULT_SETTINGS));
});

test('ROB-9 stored settings are checked: unknown choices, nulls, wrong types and out-of-range numbers fall back', () => {
  // every choice setting: each allowed value is kept, anything else gives the default
  for (const [key, choices] of Object.entries(SETTING_CHOICES)) {
    assert.ok(choices.includes(DEFAULT_SETTINGS[key]), `${key}: the default is one of its choices`);
    for (const v of choices) assert.equal(withStorage(fakeStorage(stored({ [key]: v })), () => loadSettings()[key]), v, `${key} = ${v}`);
    for (const bad of [null, '', 'nope', 0, true, [], {}]) {
      assert.equal(withStorage(fakeStorage(stored({ [key]: bad })), () => loadSettings()[key]), DEFAULT_SETTINGS[key], `${key} = ${JSON.stringify(bad)} must fall back`);
    }
  }
  // numbers: clamped to their limits; not-a-number and null fall back
  for (const [key, [lo, hi]] of Object.entries(SETTING_LIMITS)) {
    assert.equal(validSetting(key, lo - 5), lo);
    assert.equal(validSetting(key, hi + 5), hi);
    assert.equal(validSetting(key, (lo + hi) / 2), (lo + hi) / 2);
    for (const bad of [null, 'x', NaN, Infinity, true]) assert.equal(withStorage(fakeStorage(stored({ [key]: bad })), () => loadSettings()[key]), DEFAULT_SETTINGS[key], `${key} = ${String(bad)}`);
  }
  // switches: only true / false
  for (const [key, d] of Object.entries(DEFAULT_SETTINGS)) {
    if (typeof d !== 'boolean') continue;
    assert.equal(validSetting(key, !d), !d);
    for (const bad of [null, 'true', 1, 0]) assert.equal(validSetting(key, bad), undefined, `${key} = ${JSON.stringify(bad)}`);
  }
  // the one three-way setting: null (only when watching), true, false
  for (const v of [null, true, false]) assert.equal(validSetting('showBotCards', v), v);
  assert.equal(validSetting('showBotCards', 'yes'), undefined);
  // unknown and inherited keys are dropped; a damaged store gives the defaults
  const junk = withStorage(fakeStorage(stored({ nope: 1, toString: 'x', constructor: 'y', speed: 'fast' })), () => loadSettings());
  assert.deepEqual(Object.keys(junk).sort(), Object.keys(DEFAULT_SETTINGS).sort());
  assert.equal(junk.speed, 'fast');
  for (const raw of ['"a string"', '42', 'true', 'null', '[1,2]', '{not json']) {
    assert.deepEqual(withStorage(fakeStorage({ [`${PREFIX}settings`]: raw }), () => loadSettings()), DEFAULT_SETTINGS, `stored ${raw}`);
  }
  // every setting has a type the check understands
  for (const [key, d] of Object.entries(DEFAULT_SETTINGS)) {
    assert.ok(d === null || ['boolean', 'number', 'string'].includes(typeof d), key);
    if (typeof d === 'string') assert.ok(SETTING_CHOICES[key], `${key}: a text setting needs its list of choices`);
    assert.equal(validSetting(key, d), d, `${key}: the default passes its own check`);
  }
});
