// Shared display formatting for every UI module: amounts in bb or chips, signed results, action texts,
// card names, grade labels and bot-tier labels. Pure functions (no DOM), safe in Node tests.

import { RANKS, RANK_NAMES, SUIT_NAMES, SUIT_SYMBOLS, rankOf, suitOf } from '../core/cards.js';

// One formatter per number of decimals: building one costs about 30 µs, and a Ranges or Spot render formats
// thousands of numbers (toLocaleString builds a new one on every call).
const FORMATTERS = new Map();
function formatter(d) {
  let f = FORMATTERS.get(d);
  if (!f) FORMATTERS.set(d, (f = new Intl.NumberFormat('en-US', d === undefined ? undefined : { maximumFractionDigits: d })));
  return f;
}

/** Number with at most `d` decimals and no trailing zeros: 6 -> '6', 2.5 -> '2.5', 2.25 -> '2.3' (d=1). */
export function fmtNum(x, d = 1) {
  if (x == null || !Number.isFinite(x)) return '–';
  const r = Math.round(x * 10 ** d) / 10 ** d;
  return formatter(d).format(Object.is(r, -0) ? 0 : r);
}

/**
 * Signed number: '+12.3', '−2,000', '0' (a real minus sign, U+2212). The sign is taken from the rounded value, so a
 * number that rounds to zero is '0', never '−0' or '+0'. A result and the rate next to it use this one helper.
 */
export function fmtSigned(x, d = 1) {
  if (x == null || !Number.isFinite(x)) return '–';
  const r = Math.round(x * 10 ** d) / 10 ** d;
  const body = fmtNum(Math.abs(r), d);
  return r > 0 ? `+${body}` : r < 0 ? `−${body}` : body;
}

/** Chips as big blinds: fmtBB(12, 2) -> '6 bb'. */
export function fmtBB(chips, bb, d = 1) {
  return `${fmtNum(chips / bb, d)} bb`;
}

/** Amount in the user's units. opts = { bb, units: 'bb'|'chips' }. */
export function fmtAmt(chips, { bb, units = 'bb' } = {}) {
  if (chips == null || !Number.isFinite(chips)) return '–';
  return units === 'chips' || !bb ? formatter(undefined).format(Math.round(chips)) : fmtBB(chips, bb);
}

/** Signed amount: '+6 bb', '−2.5 bb', '0 bb' (uses a real minus sign). */
export function fmtSignedAmt(chips, opts = {}) {
  if (chips == null || !Number.isFinite(chips)) return '–';
  const body = fmtAmt(Math.abs(chips), opts);
  return chips > 0 ? `+${body}` : chips < 0 ? `−${body}` : body;
}

/** Percentage: fmtPct(0.4123) -> '41%', fmtPct(0.4123, 1) -> '41.2%'. */
export function fmtPct(p, d = 0) {
  if (p == null || !Number.isFinite(p)) return '–';
  return `${fmtNum(p * 100, d)}%`;
}

/**
 * Bubble text for an engine action ({action, to, amount, allIn} as in tableState().seats[i].lastAction or an
 * engine 'action' event): 'Fold', 'Check', 'Call 2 bb', 'Bet 4 bb', 'Raise to 12 bb', 'All-in 42 bb'.
 */
export function actionText(a, opts = {}) {
  if (!a) return '';
  const type = a.action || a.type;
  if (a.allIn && type !== 'fold' && type !== 'check') return `All-in ${fmtAmt(a.to ?? a.amount, opts)}`;
  switch (type) {
    case 'fold':
      return 'Fold';
    case 'check':
      return 'Check';
    case 'call':
      return `Call ${fmtAmt(a.amount, opts)}`;
    case 'bet':
      return `Bet ${fmtAmt(a.to ?? a.amount, opts)}`;
    case 'raise':
      return `Raise to ${fmtAmt(a.to ?? a.amount, opts)}`;
    case 'allin':
      return `All-in ${fmtAmt(a.to ?? a.amount, opts)}`;
    default:
      return String(type || '');
  }
}

/** Coach action label: {type, to, sizeLabel} -> 'Raise to 7.5 bb', 'Bet 66% pot', 'Call', 'All-in'. */
export function adviceActionText(a, opts = {}) {
  if (!a) return '';
  switch (a.type) {
    case 'fold':
      return 'Fold';
    case 'check':
      return 'Check';
    case 'call':
      return 'Call';
    case 'allin':
      return 'All-in';
    case 'bet':
      return a.sizeLabel ? `Bet ${a.sizeLabel}` : `Bet ${fmtAmt(a.to, opts)}`;
    case 'raise':
      return a.to != null ? `Raise to ${fmtAmt(a.to, opts)}` : `Raise ${a.sizeLabel || ''}`.trim();
    default:
      return String(a.type || '');
  }
}

/** 'Ace of spades'. */
export function cardName(c) {
  if (c == null || c < 0) return 'face-down card';
  return `${RANK_NAMES[rankOf(c)]} of ${SUIT_NAMES[suitOf(c)]}`;
}

/** 'A♠' ('10' for tens). */
export function cardShort(c) {
  if (c == null || c < 0) return '??';
  const r = RANKS[rankOf(c)];
  return (r === 'T' ? '10' : r) + SUIT_SYMBOLS[suitOf(c)];
}

/** Grade display: label, icon (never colour alone) and tone ('good'|'ok'|'warn'|'bad'). */
export const GRADES = {
  best: { label: 'Best', icon: '★', tone: 'good' },
  'in-mix': { label: 'Good', icon: '✓', tone: 'good' },
  fine: { label: 'Fine', icon: '✓', tone: 'ok' },
  inaccuracy: { label: 'Inaccuracy', icon: '?!', tone: 'warn' },
  mistake: { label: 'Mistake', icon: '?', tone: 'bad' },
  blunder: { label: 'Blunder', icon: '??', tone: 'bad' },
};

export function gradeInfo(g) {
  return GRADES[g] || { label: String(g || ''), icon: '', tone: 'ok' };
}

export const TIER_LABELS = {
  optimal: 'Optimal',
  strong: 'Strong',
  dynamic: 'Dynamic',
  medium: 'Regular',
  weak: 'Weak / fish',
  gimmick: 'Gimmick',
};

/** Source tags of the coach, in plain words (honest about what is exact and what is approximate). */
export const SOURCE_TEXT = {
  NASH_HU: 'Nash: exact within heads-up jam-or-fold (chip EV)',
  JAMFOLD_APPROX: 'Approximation: multi-way jam-or-fold estimate',
  CHART: 'Approximation: preflop position charts',
  HEURISTIC: 'Approximation: equity, range and board heuristics',
  RIVER_SOLVER: 'Solved river subgame (approximate ranges)',
  EXPLOIT: 'Exploit: adjusted to observed opponent stats',
};
