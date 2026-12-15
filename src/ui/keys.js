// Keyboard map: one table drives both the key handler (resolveKey) and the cheat sheet (cheatSheet), so the two can
// never disagree. Letters are read from KeyboardEvent.key (layout-aware), digits from KeyboardEvent.code (so they
// also work on AZERTY). Key repeat is ignored except for bet-size steps and replay stepping.
//
//   resolveKey(e, { replay, drill }) -> { id, index?, shift?, alt? } | null
//   cheatSheet({ drill }) -> HTMLElement (grouped list of <kbd> rows)
//   isTypingTarget(target) -> true when focus is in an input / select / textarea / contenteditable

import { el } from './dom.js';

/** The keymap. `group` orders the cheat sheet; `keys` is what the sheet prints. */
export const KEYMAP = [
  { id: 'fold', group: 'Act', keys: ['F'], label: 'Fold (when checking is free, nothing happens)' },
  { id: 'passive', group: 'Act', keys: ['C'], label: 'Check or call' },
  { id: 'check', group: 'Act', keys: ['X'], label: 'Check only (never calls a bet)' },
  { id: 'raise', group: 'Act', keys: ['R', 'B'], label: 'Bet / raise to the selected size' },
  { id: 'allin', group: 'Act', keys: ['A'], label: 'Select all-in, then confirm with R or Enter' },
  { id: 'confirm', group: 'Act', keys: ['Enter'], label: 'Confirm the typed amount or an armed bet' },
  { id: 'preset', group: 'Bet size', keys: ['1', '…', '6'], label: 'Size presets for this spot (labels on the chips)' },
  { id: 'min', group: 'Bet size', keys: ['0'], label: 'Minimum raise' },
  { id: 'sizeUp', group: 'Bet size', keys: ['↑', '↓'], label: '±1 bb (Shift ±10 bb, Alt ±10% pot); mouse wheel too' },
  { id: 'space', group: 'Flow', keys: ['Space'], label: 'Deal the next hand · finish the animation · resume' },
  { id: 'skip', group: 'Flow', keys: ['S'], label: 'Skip the rest of the hand after folding' },
  { id: 'undo', group: 'Flow', keys: ['Z'], label: 'Take back your last decision (also Ctrl/⌘+Z)' },
  { id: 'pause', group: 'Flow', keys: ['P'], label: 'Pause / resume the bots and auto-deal' },
  { id: 'slower', group: 'Flow', keys: ['[', ']'], label: 'Slower / faster (Realistic, Normal, Fast, Instant)' },
  { id: 'newGame', group: 'Flow', keys: ['Shift', 'N'], label: 'New game (lobby)' },
  { id: 'overlay', group: 'Coach & view', keys: ['O'], label: 'Coach & Stats overlay' },
  { id: 'hud', group: 'Coach & view', keys: ['H'], label: 'HUD layer: seat stats, glance line, grade toasts, all-in equities' },
  { id: 'hint', group: 'Coach & view', keys: ['G'], label: 'Hint: the coach’s recommendation for this decision' },
  { id: 'tab', group: 'Coach & view', keys: ['Shift', '1…6'], label: 'Overlay tab: Spot, Ranges, Players, Review, Session, Tournament' },
  { id: 'mute', group: 'Coach & view', keys: ['M'], label: 'Sound on / off' },
  { id: 'help', group: 'Coach & view', keys: ['?'], label: 'This cheat sheet' },
  { id: 'escape', group: 'Coach & view', keys: ['Esc'], label: 'Close the top-most: dialog, overlay, armed bet, replay' },
  { id: 'rpPrev', group: 'Replay', keys: ['←', '→'], label: 'Previous / next action' },
  { id: 'rpPrevStreet', group: 'Replay', keys: ['Shift', '← →'], label: 'Previous / next street' },
  { id: 'rpStart', group: 'Replay', keys: ['Home', 'End'], label: 'Start / end of the hand' },
  { id: 'rpPlay', group: 'Replay', keys: ['Space'], label: 'Play / pause' },
  { id: 'rpExit', group: 'Replay', keys: ['Esc'], label: 'Back to the live game' },
  { id: 'jam', group: 'Push/fold drill', keys: ['J'], label: 'Jam (or call the jam)', drill: true },
  { id: 'drillFold', group: 'Push/fold drill', keys: ['F'], label: 'Fold', drill: true },
  { id: 'drillNext', group: 'Push/fold drill', keys: ['Space'], label: 'Next spot', drill: true },
];

const LETTERS = {
  f: 'fold',
  c: 'passive',
  x: 'check',
  r: 'raise',
  b: 'raise',
  a: 'allin',
  s: 'skip',
  z: 'undo',
  p: 'pause',
  m: 'mute',
  o: 'overlay',
  h: 'hud',
  g: 'hint',
  j: 'jam',
};

export function isTypingTarget(t) {
  if (!t || t === document.body) return false;
  const tag = (t.tagName || '').toLowerCase();
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag === 'input') {
    const type = (t.type || 'text').toLowerCase();
    return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'color'].includes(type);
  }
  return !!t.isContentEditable;
}

/** Map a keydown event to an action id (null when the key means nothing here). */
export function resolveKey(e, { replay = false } = {}) {
  if (!e || e.isComposing) return null;
  const key = e.key || '';
  const code = e.code || '';
  const mod = e.ctrlKey || e.metaKey;

  if (key === 'Escape') return { id: 'escape' };

  if (replay) {
    if (key === 'ArrowLeft') return { id: e.shiftKey ? 'rpPrevStreet' : 'rpPrev', repeatOk: true };
    if (key === 'ArrowRight') return { id: e.shiftKey ? 'rpNextStreet' : 'rpNext', repeatOk: true };
    if (key === 'Home') return { id: 'rpStart' };
    if (key === 'End') return { id: 'rpEnd' };
    if (key === ' ' || code === 'Space') return { id: 'rpPlay' };
  }

  if (mod) {
    if (!e.altKey && !e.shiftKey && (key === 'z' || key === 'Z')) return { id: 'undo' };
    return null; // leave browser shortcuts alone
  }

  // size steps (repeat allowed; Alt = 10% of the pot)
  if (key === 'ArrowUp') return { id: 'sizeUp', shift: e.shiftKey, alt: e.altKey, repeatOk: true };
  if (key === 'ArrowDown') return { id: 'sizeDown', shift: e.shiftKey, alt: e.altKey, repeatOk: true };
  if (e.altKey) return null;

  // digits by physical key
  const dm = /^(?:Digit|Numpad)([0-9])$/.exec(code);
  if (dm) {
    const d = Number(dm[1]);
    if (e.shiftKey) return d >= 1 && d <= 6 ? { id: 'tab', index: d } : null;
    if (d === 0) return { id: 'min' };
    if (d <= 6) return { id: 'preset', index: d };
    return null;
  }

  if (key === '?') return { id: 'help' };
  if (key === ' ' || code === 'Space') return { id: 'space' };
  if (key === 'Enter') return { id: 'confirm' };
  if (key === '[') return { id: 'slower' };
  if (key === ']') return { id: 'faster' };
  if (key === 'N' && e.shiftKey) return { id: 'newGame' };

  if (key.length === 1 && !e.shiftKey) {
    const id = LETTERS[key.toLowerCase()];
    if (id) return { id };
  }
  return null;
}

/** The cheat sheet, generated from KEYMAP. */
export function cheatSheet({ drill = false, omit = [] } = {}) {
  const groups = new Map();
  const skip = new Set(omit);
  for (const k of KEYMAP) {
    if (k.drill && !drill) continue;
    if (skip.has(k.id)) continue;
    if (!groups.has(k.group)) groups.set(k.group, []);
    groups.get(k.group).push(k);
  }
  const wrap = el('div.keys-sheet');
  for (const [g, list] of groups) {
    const sec = el('section.key-group', {}, el('h3', {}, g));
    for (const k of list) {
      const combo = el('span.key-combo');
      const sep = k.keys[0] === 'Shift' ? '+' : k.id === 'raise' ? 'or' : '/';
      k.keys.forEach((x, i) => {
        if (x === '…') {
          combo.append(el('span.key-sep', {}, '…'));
          return;
        }
        if (i > 0 && k.keys[i - 1] !== '…') combo.append(el('span.key-sep', {}, sep));
        combo.append(el('kbd', {}, x));
      });
      sec.append(el('div.key-row', {}, combo, el('span.key-label', {}, k.label)));
    }
    wrap.append(sec);
  }
  wrap.append(el('p.muted.key-foot', {}, 'Shortcuts are off while you type in a field or a dialog is open (Esc still closes it). Key hints on the buttons can be turned off in Settings.'));
  return wrap;
}
