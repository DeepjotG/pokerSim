// On-table HUD layer (key H) and the small widgets the Coach & Stats overlay shares.
//
// HUD interface (called by table.js / controls.js):
//   seatHud(tracker, seat, { units, bigBlind, revealType, def, players }) -> HTMLElement | null
//     One compact badge under an opponent pod: 'VPIP/PFR/3B · n=73', greyed while n < 20, plus a read tag
//     ('Fish?', 'Reg', 'Maniac?'; the catalogue's short type when bot types are revealed). Clicking it dispatches a
//     bubbling CustomEvent 'hud-open-player' { detail: { seat } } (app.js and the overlay open the Players tab).
//   glanceLine(advice, state, settings) -> HTMLElement | null
//     'Equity 41% vs ranges · need 25% · EV call +1.8 bb · SPR 3.1' for the hero's decision. The EV figure and the
//     mini mix bar appear only when coach timing is Live (otherwise the line would give the answer away); the equity
//     shows Live and 'After I act' (like the Spot tab's numbers), not 'After the hand' / 'Off'.
//     Clicking it dispatches a bubbling CustomEvent 'hud-open-spot' (the overlay opens its Spot tab).
//
// Shared widgets (overlay.js, review.js, drill.js): icon, miniCard(s), mixBar, gradeChip, ciBar, tierChip, evText,
// actionLabel. Pure helpers (no DOM, unit-tested in tests/overlay-logic.test.js): sortActions, actionKind,
// styleRead, readTag, exploitTips, heroTargets, hudNumbers, glanceParts, evBBOf, num, gradesShowNow, heldHand,
// shownDecisions, heldFeedback, lossIsExact, lossOf, hintsLocked.
// Everything renders defensively: any advice / tracker field may be missing; nothing ever prints NaN/undefined/null.

import { el } from './dom.js';
import { fmtNum, fmtPct, fmtAmt, fmtSignedAmt, adviceActionText, cardName, gradeInfo } from './format.js';
import { RANKS, SUIT_SYMBOLS, rankOf, suitOf } from '../core/cards.js';

// ------------------------------------------------------------------ small pure helpers

/** A finite number or null. */
export function num(x) {
  return typeof x === 'number' && Number.isFinite(x) ? x : null;
}

const KIND_ORDER = { fold: 0, check: 1, call: 2, raise: 3, allin: 5 };

/** 'fold' | 'check' | 'call' | 'raise' (bet or raise) | 'allin'. */
export function actionKind(a) {
  const t = a && a.type;
  if (t === 'bet' || t === 'raise') return 'raise';
  if (t === 'fold' || t === 'check' || t === 'call' || t === 'allin') return t;
  return 'raise';
}

/** Coach actions in display order: fold, check, call, bets/raises by size, all-in. Pure (returns a copy). */
export function sortActions(actions) {
  if (!Array.isArray(actions)) return [];
  return actions
    .filter((a) => a && typeof a === 'object')
    .slice()
    .sort((a, b) => {
      const ka = KIND_ORDER[actionKind(a)];
      const kb = KIND_ORDER[actionKind(b)];
      if (ka !== kb) return ka - kb;
      return (num(a.to) ?? 0) - (num(b.to) ?? 0);
    });
}

/** EV of an advice action in big blinds (evBB, else ev / bigBlind), or null. */
export function evBBOf(a, bigBlind) {
  if (!a) return null;
  const e = num(a.evBB);
  if (e !== null) return e;
  const ev = num(a.ev);
  const bb = num(bigBlind);
  return ev !== null && bb ? ev / bb : null;
}

/** Display label of a coach action: 'Raise to 7.5 bb', 'Bet 33% pot', 'Call', 'All-in'. */
export function actionLabel(a, { bb, units = 'bb', short = false } = {}) {
  if (!a) return '';
  const kind = actionKind(a);
  if (short) {
    if (kind === 'fold') return 'Fold';
    if (kind === 'check') return 'Check';
    if (kind === 'call') return 'Call';
    if (kind === 'allin') return 'All-in';
    if (a.sizeLabel) return `${a.type === 'bet' ? 'Bet' : 'Raise'} ${a.sizeLabel}`;
    return num(a.to) !== null ? `${a.type === 'bet' ? 'Bet' : 'Raise'} ${fmtAmt(a.to, { bb, units })}` : a.type === 'bet' ? 'Bet' : 'Raise';
  }
  if ((a.type === 'bet' || a.type === 'raise') && num(a.to) === null && !a.sizeLabel) return a.type === 'bet' ? 'Bet' : 'Raise';
  const t = adviceActionText(a, { bb, units });
  return t && !/undefined|null|NaN/.test(t) ? t : kind[0].toUpperCase() + kind.slice(1);
}

/** Signed EV text in the user's units: '+1.9 bb', '−0.4 bb'. */
export function evText(a, { bb, units = 'bb' } = {}) {
  const e = evBBOf(a, bb);
  if (e === null) return '–';
  if (units === 'chips' && num(bb)) return fmtSignedAmt(e * bb, { bb, units });
  if (Math.abs(e) < 0.05) return '0 bb';
  return `${e > 0 ? '+' : '−'}${fmtNum(Math.abs(e), Math.abs(e) < 10 ? 1 : 0)} bb`;
}

// ------------------------------------------------------------------ player reads (pure)

/** Typical VPIP by number of players dealt in (used to judge loose / tight). */
const BASE_VPIP = { 2: 0.62, 3: 0.42, 4: 0.34, 5: 0.29, 6: 0.25, 7: 0.22, 8: 0.2, 9: 0.18 };

const P = (s) => (s && s.n > 0 && Number.isFinite(s.p) ? s.p : null);

/**
 * Style read from tracker tendencies: { tag ('Fish', 'Station', 'Maniac', 'LAG', 'TAG', 'Nit', 'Rock', 'Reg'),
 * label ('Calling station'), descriptor ('Loose-passive'), confidence ('none'|'low'|'medium'|'high'), n }.
 * Thresholds scale with the table size (6-max baseline VPIP ~25%, heads-up ~62%).
 */
export function styleRead(t, players = 6) {
  const n = t && Number.isFinite(t.hands) ? t.hands : 0;
  if (!t || n < 8) return { tag: '?', label: 'Unknown', descriptor: 'Not enough hands', confidence: 'none', n };
  const base = BASE_VPIP[Math.max(2, Math.min(9, players | 0))] || 0.25;
  const v = P(t.vpip) ?? 0;
  const r = P(t.pfr) ?? 0;
  const ratio = v > 0.02 ? r / v : 0;
  const af = Number.isFinite(t.af) ? t.af : null;
  const postN = t.afq && t.afq.n ? t.afq.n : 0;
  const loose = v >= base * 1.35;
  const veryLoose = v >= base * 1.75;
  const tight = v <= base * 0.75;
  const nit = v <= base * 0.55;
  const passive = ratio < 0.45 || (af !== null && postN >= 10 && af < 1);
  const aggressive = ratio >= 0.6 && (af === null || postN < 10 || af >= 1.6);
  let tag;
  let label;
  if (veryLoose && (r >= base * 1.2 || (af !== null && af >= 3.5 && postN >= 10))) [tag, label] = ['Maniac', 'Maniac'];
  else if (veryLoose && passive) [tag, label] = ['Station', 'Calling station'];
  else if (loose && passive) [tag, label] = ['Fish', 'Loose-passive fish'];
  else if (loose && aggressive) [tag, label] = ['LAG', 'Loose-aggressive (LAG)'];
  else if (nit) [tag, label] = ['Nit', 'Nit'];
  else if (tight && passive) [tag, label] = ['Rock', 'Tight-passive rock'];
  else if (aggressive) [tag, label] = ['TAG', 'Tight-aggressive (TAG)'];
  else [tag, label] = ['Reg', 'Solid regular'];
  const descriptor = `${loose ? 'Loose' : tight ? 'Tight' : 'Medium'}-${aggressive ? 'aggressive' : passive ? 'passive' : 'balanced'}`;
  let confidence = n < 20 ? 'low' : n < 60 ? 'medium' : 'high';
  // a wide VPIP interval that straddles the loose / tight line lowers the confidence
  const ci = t.vpip && Array.isArray(t.vpip.ci) ? t.vpip.ci : null;
  if (ci && confidence !== 'low' && ((loose && ci[0] < base * 1.35) || (tight && ci[1] > base * 0.75))) confidence = confidence === 'high' ? 'medium' : 'low';
  return { tag, label, descriptor, confidence, n };
}

/** The HUD tag: 'Fish?' while unsure, 'Reg' when confident. */
export function readTag(read) {
  if (!read || read.confidence === 'none') return '?';
  return read.confidence === 'low' ? `${read.tag}?` : read.tag;
}

const pctI = (p) => (p === null ? '–' : `${Math.round(p * 100)}`);

/** HUD numbers: { text: '52/6/2', n, thin }. */
export function hudNumbers(t) {
  if (!t) return { text: '–/–/–', n: 0, thin: true };
  const n = Number.isFinite(t.hands) ? t.hands : 0;
  return { text: `${pctI(P(t.vpip))}/${pctI(P(t.pfr))}/${pctI(P(t.threeBet))}`, n, thin: n < 20 };
}

/**
 * Up to `max` exploit tips from the observed stats, strongest evidence first:
 * [{ text, weight, stat }]. Pure.
 */
export function exploitTips(t, players = 6, max = 3) {
  if (!t || !(t.hands >= 8)) return [];
  const tips = [];
  const base = BASE_VPIP[Math.max(2, Math.min(9, players | 0))] || 0.25;
  const add = (stat, s, minN, test, mk, baseline) => {
    const p = P(s);
    if (p === null || s.n < minN || !test(p)) return;
    tips.push({ stat, weight: Math.abs(p - baseline) * Math.sqrt(s.n), text: mk(fmtPct(p), s.n) });
  };
  add('foldToCbet', t.foldToCbet, 6, (p) => p >= 0.6, (x, n) => `Folds to c-bets ${x} (n=${n}): c-bet your misses; a small size is enough.`, 0.45);
  add('foldToCbet', t.foldToCbet, 6, (p) => p <= 0.3, (x, n) => `Rarely folds to c-bets (${x}, n=${n}): c-bet for value, give up more air.`, 0.45);
  add('wtsd', t.wtsd, 8, (p) => p >= 0.36, (x, n) => `Goes to showdown ${x} (n=${n}): value-bet thinner and bigger; cut bluffs.`, 0.28);
  add('wtsd', t.wtsd, 8, (p) => p <= 0.2, (x, n) => `Rarely reaches showdown (${x}, n=${n}): keep barrelling turns and rivers.`, 0.28);
  add('foldTo3Bet', t.foldTo3Bet, 5, (p) => p >= 0.65, (x, n) => `Folds to 3-bets ${x} (n=${n}): 3-bet it light, especially in position.`, 0.5);
  add('foldTo3Bet', t.foldTo3Bet, 5, (p) => p <= 0.3, (x, n) => `Rarely folds to 3-bets (${x}, n=${n}): 3-bet it for value only.`, 0.5);
  add('threeBet', t.threeBet, 10, (p) => p >= 0.13, (x, n) => `3-bets ${x} (n=${n}): call its 3-bets wider in position and 4-bet bluff a little.`, 0.07);
  add('foldToSteal', t.foldToSteal, 5, (p) => p >= 0.7, (x, n) => `Folds its blinds to steals ${x} (n=${n}): open wider from CO, BTN and SB.`, 0.6);
  add('limp', t.limp, 8, (p) => p >= 0.2, (x, n) => `Limps ${x} of its first-in hands (n=${n}): raise its limps with a wide value range.`, 0.03);
  add('checkRaise', t.checkRaise, 6, (p) => p >= 0.2, (x, n) => `Check-raises ${x} (n=${n}): bet thin hands less often; check back marginal made hands.`, 0.08);
  const af = Number.isFinite(t.af) ? t.af : null;
  const postN = t.afq && t.afq.n ? t.afq.n : 0;
  if (af !== null && postN >= 10 && af >= 3.5) tips.push({ stat: 'af', weight: (af - 2.5) * Math.sqrt(postN) * 0.25, text: `Very aggressive after the flop (AF ${fmtNum(af, 1)}): call down lighter and let it bluff.` });
  if (af !== null && postN >= 10 && af <= 0.8) tips.push({ stat: 'af', weight: (2 - af) * Math.sqrt(postN) * 0.25, text: `Passive after the flop (AF ${fmtNum(af, 1)}): its bets and raises mean strength; fold marginal hands.` });
  const v = P(t.vpip);
  const r = P(t.pfr);
  if (v !== null && v >= base * 1.6 && r !== null && r < v * 0.4) tips.push({ stat: 'vpip', weight: (v - base) * Math.sqrt(t.hands), text: `Plays ${fmtPct(v)} of hands but raises only ${fmtPct(r)}: isolate it and value-bet three streets.` });
  if (v !== null && v <= base * 0.55) tips.push({ stat: 'vpip', weight: (base - v) * Math.sqrt(t.hands), text: `Very tight (${fmtPct(v)} VPIP): steal its blinds and give its raises credit.` });
  if (r !== null && r >= base * 1.3) tips.push({ stat: 'pfr', weight: (r - base * 0.8) * Math.sqrt(t.hands), text: `Raises ${fmtPct(r)} of hands preflop: tighten up, 3-bet your strong hands and let it bluff.` });
  const seen = new Set();
  return tips
    .sort((a, b) => b.weight - a.weight)
    .filter((x) => (seen.has(x.stat) ? false : seen.add(x.stat)))
    .slice(0, max);
}

/** Approximate targets for a solid, near-optimal player by table size (ranges, proportions). */
export function heroTargets(players = 6) {
  const n = Math.max(2, Math.min(9, players | 0));
  if (n === 2) return { vpip: [0.55, 0.75], pfr: [0.4, 0.6], threeBet: [0.12, 0.22], foldToCbet: [0.3, 0.45], wtsd: [0.3, 0.4], af: [2, 3.5] };
  if (n === 3) return { vpip: [0.38, 0.5], pfr: [0.3, 0.4], threeBet: [0.09, 0.15], foldToCbet: [0.35, 0.5], wtsd: [0.27, 0.36], af: [2, 3.5] };
  if (n <= 5) return { vpip: [0.26, 0.36], pfr: [0.21, 0.3], threeBet: [0.07, 0.12], foldToCbet: [0.38, 0.52], wtsd: [0.25, 0.33], af: [2, 3.5] };
  if (n === 6) return { vpip: [0.22, 0.28], pfr: [0.18, 0.24], threeBet: [0.06, 0.1], foldToCbet: [0.4, 0.55], wtsd: [0.25, 0.32], af: [2, 3.5] };
  return { vpip: [0.16, 0.23], pfr: [0.13, 0.19], threeBet: [0.05, 0.08], foldToCbet: [0.4, 0.55], wtsd: [0.24, 0.31], af: [2, 3.5] };
}

/**
 * Parts of the glance line (pure): [{ k, text }] plus `mix` (actions) when coach timing is Live. Equity shows Live and
 * 'After I act'; EV and the mix only Live.
 * Returns null when there is nothing useful to show.
 */
export function glanceParts(advice, state, settings = {}) {
  if (!advice || typeof advice !== 'object') return null;
  const kn = advice.keyNumbers || {};
  const timing = settings.coachTiming || 'live';
  const live = timing === 'live';
  // equity vs ranges is one of the numbers (shown live and 'After I act'); EV and the mix are the coach's answer (live)
  const showEq = live || timing === 'afterAct';
  const units = settings.units || 'bb';
  const bb = num(advice.bigBlind) || (state && num(state.bigBlind)) || null;
  const toCall = num(state && state.legal ? state.legal.toCall : advice.legal ? advice.legal.toCall : null) ?? 0;
  const eq = num(advice.hand && advice.hand.equity ? advice.hand.equity.vsRange : null) ?? num(kn.equity);
  const need = toCall > 0 ? num(kn.requiredEquity) : null;
  const spr = num(kn.spr) ?? num(advice.spot ? advice.spot.spr : null);
  const parts = [];
  if (eq !== null && showEq) parts.push({ k: 'eq', text: `Equity ${fmtPct(eq)} vs ranges` });
  if (need !== null) parts.push({ k: 'need', text: `need ${fmtPct(need)}` });
  if (live && toCall > 0) {
    const call = (advice.actions || []).find((a) => a && a.type === 'call');
    if (call && evBBOf(call, bb) !== null) parts.push({ k: 'ev', text: `EV call ${evText(call, { bb, units })}` });
  }
  if (spr !== null && (state ? state.street !== 'preflop' : true)) parts.push({ k: 'spr', text: `SPR ${fmtNum(spr, 1)}` });
  if (!parts.length) return null;
  return { parts, mix: live ? sortActions(advice.actions) : null };
}

// ------------------------------------------------------------------ coach timing of grades

const GRADE_RANK = ['best', 'in-mix', 'fine', 'inaccuracy', 'mistake', 'blunder'];

/**
 * Coach timing decides when a decision's grade may show (grade toast, mistake alert, the dock's grade chip): right
 * after the decision under Live and 'After I act'; under 'After the hand' and 'Off' only once the hand is over.
 */
export function gradesShowNow(settings = {}) {
  return !['afterHand', 'off'].includes(settings.coachTiming);
}

/**
 * The hand whose grades are still held back, or null (pure). Under 'After the hand' and 'Off' (the Exam preset's
 * promise: feedback after the hand only) nothing may show the grade of a decision before its hand is over, and over
 * means the table has shown it (controller.settled, when the held toast comes too). Nothing is held under Live and
 * 'After I act', without a hand, or once the game itself is over (a shared table the host ended in the middle of a
 * hand: that hand is cancelled, there is nothing left to decide).
 */
export function heldHand(controller, settings = {}) {
  if (gradesShowNow(settings || {})) return null;
  const s = controller && controller.session;
  const h = s && s.hand;
  if (!h) return null;
  const finished = typeof s.isHandOver === 'function' ? s.isHandOver() : !!h.finished;
  const over = finished ? controller.settled !== false : !!s.over;
  return over ? null : h.number;
}

/**
 * The decisions whose grades may show now: all of them, minus those of the hand still held back (heldHand). The
 * Session tab's totals, costliest list and leak finder count these, so they cannot give away the grade of a decision
 * of the hand being played. (The results sheet needs no filter: it opens only once the game is over, when nothing is
 * held.) Pure; returns the controller's own list when nothing is held.
 */
export function shownDecisions(controller, settings = {}) {
  const all = (controller && controller.decisions) || [];
  const held = heldHand(controller, settings);
  return held === null ? all : all.filter((d) => !d || d.handNumber !== held);
}

/**
 * The feedback held back during a hand (coach timing 'After the hand' / 'Off'), shown once when it is over: one toast
 * for the worst-graded decision (the latest on ties). { decision, kind: 'grade' } = the grade toast ('After the hand'
 * with the HUD layer on, as the HUD shows grade toasts); { decision, kind: 'alert' } = the mistake alert when the
 * worst grade reaches settings.mistakeAlerts; null = nothing to show. Pure.
 */
export function heldFeedback(decisions, settings = {}) {
  const graded = (Array.isArray(decisions) ? decisions : []).filter((d) => d && d.grade && GRADE_RANK.includes(d.grade.grade));
  if (!graded.length) return null;
  const rank = (d) => GRADE_RANK.indexOf(d.grade.grade);
  const worst = graded.reduce((w, d) => (rank(d) >= rank(w) ? d : w));
  if (settings.coachTiming === 'afterHand' && settings.hud) return { decision: worst, kind: 'grade' };
  const min = GRADE_RANK.indexOf(settings.mistakeAlerts);
  if (min >= 0 && rank(worst) >= min) return { decision: worst, kind: 'alert' };
  return null;
}

/** A grade's EV loss is exact only when graded against the heads-up jam/fold Nash solution; anything else is an estimate. */
export function lossIsExact(decision) {
  return !!(decision && ((decision.grade && decision.grade.exact) || (decision.advice && decision.advice.source === 'NASH_HU')));
}

/**
 * The EV (bb) a graded decision gave up, as the practice numbers count it: nothing for a play inside the coach's mix
 * ('best', 'in-mix'), whose gap to the highest-EV action is a model detail (the coach card shows it as 'Highest EV');
 * the coach's estimate for a play outside the mix ('fine', 'inaccuracy', 'mistake', 'blunder'); null when unknown.
 */
export function lossOf(grade) {
  const g = grade && typeof grade === 'object' ? grade.grade : null;
  if (!g) return null;
  if (g === 'best' || g === 'in-mix') return 0;
  const l = num(grade.evLossBB);
  return l === null ? null : Math.max(0, l);
}

/** The Exam preset promises no hints: no Hint button, no G, no 'Show hint' in the overlay (nothing to hint when watching). */
export function hintsLocked(settings = {}, spectating = false) {
  return !!settings && settings.assistPreset === 'exam' && !spectating;
}

// ------------------------------------------------------------------ DOM widgets

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICONS = {
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  pin: '<path d="M5.5 2.5h5M6.5 2.5v4l-2.2 2.7h7.4L9.5 6.5v-4M8 9.2v4.6"/>',
  info: '<circle cx="8" cy="8" r="6.2"/><path d="M8 7.3v4"/><circle cx="8" cy="4.9" r=".6" fill="currentColor" stroke="none"/>',
  star: '<path d="M8 1.9l1.85 3.8 4.2.6-3.05 2.95.72 4.15L8 11.45l-3.72 1.95.72-4.15L1.95 6.3l4.2-.6z"/>',
  copy: '<rect x="5.5" y="5.5" width="7.5" height="8.5" rx="1.3"/><path d="M3 10.5V3.8A1.3 1.3 0 0 1 4.3 2.5H10"/>',
  play: '<path d="M5 3.2v9.6l7.6-4.8z" fill="currentColor"/>',
  retry: '<path d="M3.2 8.4a4.8 4.8 0 1 0 1.5-3.8"/><path d="M3.4 2.6v2.9h2.9"/>',
  bulb: '<path d="M6.2 13.5h3.6M6.6 11.4h2.8M8 2.2a3.9 3.9 0 0 0-2.4 7c.5.4.8.9.8 1.5v.7h3.2v-.7c0-.6.3-1.1.8-1.5A3.9 3.9 0 0 0 8 2.2z"/>',
  chevron: '<path d="M4.5 6.2L8 9.8l3.5-3.6"/>',
  up: '<path d="M4.5 9.8L8 6.2l3.5 3.6"/>',
  eye: '<path d="M1.8 8s2.3-4.3 6.2-4.3S14.2 8 14.2 8s-2.3 4.3-6.2 4.3S1.8 8 1.8 8z"/><circle cx="8" cy="8" r="1.9"/>',
  check: '<path d="M3.2 8.4l3 3 6.6-6.8"/>',
  cross: '<path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"/>',
};

/** Inline SVG icon (16x16 grid, stroke = currentColor). */
export function icon(name, { size = 16, cls = '' } = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', `ov-icon${cls ? ' ' + cls : ''}`);
  svg.innerHTML = ICONS[name] || '';
  return svg;
}

/** A small playing card for the overlay (independent of the table's card styles). */
export function miniCard(c, { back = false, size = '' } = {}) {
  const sz = size ? `.ov-card-${size}` : '';
  if (back) return el(`span.ov-card.is-back${sz}`, { 'aria-label': 'face-down card' });
  if (c === null || c === undefined || !Number.isInteger(c) || c < 0 || c > 51) return el(`span.ov-card.is-empty${sz}`, { 'aria-hidden': 'true' });
  const r = RANKS[rankOf(c)];
  const s = suitOf(c);
  return el(`span.ov-card.s-${'cdhs'[s]}${sz}`, { 'aria-label': cardName(c), title: cardName(c) }, el('span.ov-card-r', {}, r === 'T' ? '10' : r), el('span.ov-card-s', {}, SUIT_SYMBOLS[s]));
}

/** A row of mini cards; `slots` pads with empty slots (board), `back` shows face-down cards. */
export function miniCards(cards, { slots = 0, back = false, size = '' } = {}) {
  const list = Array.isArray(cards) ? cards : [];
  const out = el('span.ov-cards');
  if (back) {
    out.append(miniCard(null, { back: true, size }), miniCard(null, { back: true, size }));
    return out;
  }
  for (const c of list) out.append(miniCard(c, { size }));
  for (let i = list.length; i < slots; i++) out.append(miniCard(null, { size }));
  return out;
}

/**
 * Frequency bar of a coach mix: one labelled segment per action (raises split by size) plus a legend.
 * opts: { bb, units, compact (no inner labels), legend (default true), ariaPrefix }.
 */
export function mixBar(actions, { bb, units = 'bb', compact = false, legend = true, ariaPrefix = 'Coach mix' } = {}) {
  const acts = sortActions(actions).filter((a) => num(a.freq) !== null && a.freq > 0.004);
  const wrap = el(`div.ov-mix${compact ? '.is-compact' : ''}`);
  if (!acts.length) {
    wrap.append(el('div.ov-mix-bar.is-empty', { role: 'img', 'aria-label': `${ariaPrefix}: not available` }));
    return wrap;
  }
  const total = acts.reduce((s, a) => s + a.freq, 0) || 1;
  const raises = acts.filter((a) => actionKind(a) === 'raise');
  const desc = acts.map((a) => `${actionLabel(a, { bb, units })} ${fmtPct(a.freq / total)}`);
  const bar = el('div.ov-mix-bar', { role: 'img', 'aria-label': `${ariaPrefix}: ${desc.join(', ')}` });
  const items = [];
  acts.forEach((a) => {
    const f = a.freq / total;
    const kind = actionKind(a);
    const seg = el(`span.ov-mix-seg.k-${kind}`, { title: `${actionLabel(a, { bb, units })}: ${fmtPct(f)}` });
    seg.style.flex = `${Math.max(0.0001, f)} 1 0px`;
    if (kind === 'raise' && raises.length > 1) {
      const i = raises.indexOf(a);
      seg.style.setProperty('--shade', `${Math.round(25 + (55 * i) / Math.max(1, raises.length - 1))}%`);
    }
    // label + share: the share comes first in the DOM and the row is reversed (css/overlay.css), so a label that does
    // not fit wraps onto a hidden second line and the share stays centred; a container query drops the share too
    if (!compact && f >= 0.04) seg.append(el('span.ov-mix-in', {}, el('span.ov-mix-in-p', {}, fmtPct(f)), el('span.ov-mix-in-l', {}, actionLabel(a, { bb, units, short: true }))));
    bar.append(seg);
    items.push({ a, f, kind, seg });
  });
  wrap.append(bar);
  if (legend) {
    const lg = el('ul.ov-mix-legend', { 'aria-hidden': 'true' });
    for (const it of items) {
      const sw = el(`span.ov-sw.k-${it.kind}`);
      if (it.seg.style.getPropertyValue('--shade')) sw.style.setProperty('--shade', it.seg.style.getPropertyValue('--shade'));
      lg.append(el('li', {}, sw, el('span', {}, actionLabel(it.a, { bb, units })), el('b', {}, fmtPct(it.f))));
    }
    wrap.append(lg);
  }
  return wrap;
}

/**
 * Grade chip: icon + word (never colour alone) and, below 'Good', the EV loss in bb ('est.' unless exact).
 * grade: gradeDecision() result or a grade id. opts: { exact, compact }.
 */
export function gradeChip(grade, { exact = false, compact = false } = {}) {
  const g = typeof grade === 'string' ? grade : grade && grade.grade;
  if (!g) return el('span.ov-grade.tone-none', {}, 'Not graded');
  const info = gradeInfo(g);
  const chip = el(`span.ov-grade.tone-${info.tone}`, { 'data-grade': g }, el('span.ov-grade-ic', { 'aria-hidden': 'true' }, info.icon), el('span.ov-grade-tx', {}, info.label));
  const loss = typeof grade === 'object' ? num(grade.evLossBB) : null;
  if (!compact && loss !== null && loss >= 0.005 && g !== 'best' && g !== 'in-mix') {
    chip.append(el('span.ov-grade-loss', {}, `−${fmtNum(loss, loss < 1 ? 2 : 1)} bb ${exact ? 'exact' : 'est.'}`));
  }
  return chip;
}

/**
 * Proportion bar with its 95% interval shaded: point marker at p, band [lo, hi], optional target band.
 * opts: { target: [lo, hi], thin }.
 */
export function ciBar(p, ci, { target = null, thin = false } = {}) {
  const bar = el(`span.ov-ci${thin ? '.is-thin' : ''}`, { 'aria-hidden': 'true' });
  const clamp = (x) => Math.max(0, Math.min(1, x));
  if (target && num(target[0]) !== null && num(target[1]) !== null) {
    const t = el('span.ov-ci-target');
    t.style.left = `${clamp(target[0]) * 100}%`;
    t.style.width = `${Math.max(1, (clamp(target[1]) - clamp(target[0])) * 100)}%`;
    bar.append(t);
  }
  if (Array.isArray(ci) && num(ci[0]) !== null && num(ci[1]) !== null && num(p) !== null) {
    const b = el('span.ov-ci-band');
    b.style.left = `${clamp(ci[0]) * 100}%`;
    b.style.width = `${Math.max(1, (clamp(ci[1]) - clamp(ci[0])) * 100)}%`;
    bar.append(b);
  }
  if (num(p) !== null) {
    const m = el('span.ov-ci-pt');
    m.style.left = `${clamp(p) * 100}%`;
    bar.append(m);
  }
  return bar;
}

const TIER_WORDS = { air: 'Air', weak: 'Weak', draw: 'Draw', medium: 'Medium', strong: 'Strong', monster: 'Monster' };

/** Hand-strength tier chip (air / weak / draw / medium / strong / monster). */
export function tierChip(tier) {
  if (!tier || !TIER_WORDS[tier]) return null;
  return el(`span.ov-tier.t-${tier}`, {}, TIER_WORDS[tier]);
}

// ------------------------------------------------------------------ HUD: seat badge

/**
 * Seat badge for the on-table HUD layer. Returns null without a tracker or seat.
 * opts: { units, bigBlind, revealType (bot types visible), def (catalogue entry), players (table size) }.
 */
export function seatHud(tracker, seat, { revealType = false, def = null, players } = {}) {
  if (!tracker || typeof tracker.tendencies !== 'function' || seat == null || seat < 0) return null;
  let t;
  try {
    t = tracker.tendencies(seat);
  } catch {
    return null;
  }
  if (!t) return null;
  const nPlayers = players || (Array.isArray(tracker.players) ? tracker.players.length : 6);
  const h = hudNumbers(t);
  const read = styleRead(t, nPlayers);
  const tag = revealType && def && def.short ? def.short : readTag(read);
  const name = t.name || `Seat ${seat + 1}`;
  const label = `${name}: VPIP ${fmtPct(P(t.vpip))}, PFR ${fmtPct(P(t.pfr))}, 3-bet ${fmtPct(P(t.threeBet))}, ${h.n} hands. Read: ${tag === '?' ? 'unknown' : tag}. Open player stats.`;
  const fcb = P(t.foldToCbet);
  const af = Number.isFinite(t.af) ? fmtNum(t.af, 1) : '–';
  const btn = el(
    `button.hud-seat${h.thin ? '.is-thin' : ''}`,
    { type: 'button', 'data-seat': String(seat), 'aria-label': label, title: `VPIP / PFR / 3-bet · hands\nFold to c-bet ${fmtPct(fcb)} · AF ${af}${h.thin ? '\nSmall sample: numbers are unreliable below 20 hands' : ''}` },
    el('span.hud-seat-nums', {}, h.text),
    el('span.hud-seat-n', {}, `n=${h.n}`),
    tag && tag !== '?' ? el(`span.hud-seat-tag.r-${(read.tag || 'x').toLowerCase()}`, {}, tag) : null,
  );
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    btn.dispatchEvent(new CustomEvent('hud-open-player', { bubbles: true, detail: { seat } }));
  });
  return btn;
}

// ------------------------------------------------------------------ HUD: glance line

/**
 * One-line summary of the hero's decision for the dock's hero strip (or the phone sheet's peek bar).
 * Returns null when it is not the hero's turn or there is no advice.
 */
export function glanceLine(advice, state, settings = {}) {
  if (!advice || !state) return null;
  if (state.heroSeat == null || state.heroSeat < 0 || state.toAct !== state.heroSeat || !state.legal) return null;
  const g = glanceParts(advice, state, settings);
  if (!g) return null;
  const bb = num(advice.bigBlind) || num(state.bigBlind);
  const units = settings.units || 'bb';
  const btn = el('button.hud-glance', { type: 'button', title: 'Open the Spot tab of Coach & Stats (O)' });
  if (g.mix && g.mix.length) btn.append(mixBar(g.mix, { bb, units, compact: true, legend: false }));
  const line = el('span.hud-glance-text');
  g.parts.forEach((p, i) => {
    if (i) line.append(el('span.hud-dot', { 'aria-hidden': 'true' }, ' · '));
    line.append(el(`span.hud-g-${p.k}`, {}, p.text));
  });
  btn.append(line);
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    btn.dispatchEvent(new CustomEvent('hud-open-spot', { bubbles: true }));
  });
  return btn;
}
