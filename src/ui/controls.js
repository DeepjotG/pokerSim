// The action dock: three fixed buttons (Fold | Check/Call | Bet/Raise) with amounts and key hints, the bet-sizing
// panel (context presets, logarithmic slider with magnetic ticks, amount box, readout), misclick guards, the
// two-step all-in, pre-actions while waiting, the between-hands bar (Next hand with an auto-deal countdown,
// Review, Retry), spectator controls, and the hero strip (hand-strength label, effective stack, HUD glance line,
// Hint / Undo / Skip). The dock keeps the same height in every state, so the felt never jumps.
// Push/fold drill against a jam-or-fold bot (catalogue params.pushFoldBB >= the effective stack, read through
// bridge.getBot): only Fold / All-in first in, or Fold / Call facing the jam; one press, no sizing row.
//
// Multiplayer (features.mp): no take-backs, skips or Next hand (the server deals), the between-hands bar says what
// the room is doing (the countdown to its next deal, paused, waiting for players), a player who is away or sitting
// out gets I'm back, and watchers get Take a seat / Leave. Without the coach (features.coach false) the Hint, the
// glance line and Review are not part of the page at all.
// API: mountControls(root, { controller, getSettings, setSettings, features, actions }) -> {
//   render(state), heroTurn(view, legal), advice(advice, seat), graded(decision), handEnd(state, record),
//   setCountdown(ms, note), key(id, e) -> handled?, setReplay(node), applySettings(), disarm() -> was armed? }
// actions = { hint, undo, skip, nextHand, review, retryHand, newGame, results, togglePause, slower, faster,
//             toggleShowCards, takeSeat, leave, toast(text, kind) }
// The dock dispatches document CustomEvent 'sizechange' { to, legal } whenever the selected bet size changes.

import { el, clear } from './dom.js';
import { fmtAmt, fmtNum, gradeInfo } from './format.js';
import * as hudMod from './hud.js';
import { getBot } from './bridge.js';
import { shownState } from './shown.js';

/** Bet-size presets per context (the Settings drawer lets the user pick at most 6 per context). */
export const PRESET_OPTIONS = {
  open: [2, 2.2, 2.5, 3, 3.5, 4, 5],
  vsOpen: [2.5, 3, 3.5, 4, 5, 'pot'],
  vs3bet: [2, 2.2, 2.5, 3, 'pot'],
  bet: [25, 33, 50, 66, 75, 100, 125, 150, 200],
  raise: [2, 2.5, 3, 4, 5, 'pot'],
};
export const DEFAULT_PRESETS = {
  open: [2, 2.2, 2.5, 3, 4],
  vsOpen: [3, 3.5, 4, 'pot'],
  vs3bet: [2.2, 2.5, 'pot'],
  bet: [33, 50, 66, 75, 100, 150],
  raise: [2.5, 3, 4, 'pot'],
};
/**
 * Saved bet presets, checked: { context: [options...] } with only known contexts and options (at most 6 each, in
 * the menu's order), or null when nothing valid is left. Storage may hold anything (hand-edited, older versions).
 */
export function cleanBetPresets(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const ctx of Object.keys(PRESET_OPTIONS)) {
    if (!Object.prototype.hasOwnProperty.call(raw, ctx) || !Array.isArray(raw[ctx])) continue;
    const picks = PRESET_OPTIONS[ctx].filter((x) => raw[ctx].includes(x)).slice(0, 6);
    if (picks.length) out[ctx] = picks;
  }
  return Object.keys(out).length ? out : null;
}

export const PRESET_CONTEXTS = {
  open: 'Preflop, unopened (bb, +1 bb per limper)',
  vsOpen: 'Preflop, facing an open (x the raise)',
  vs3bet: 'Facing a 3-bet or more (x the raise)',
  bet: 'Postflop bet (% of pot)',
  raise: 'Facing a bet (x the bet)',
};
const DEFAULT_PICK = { open: 2.5, vsOpen: 3, vs3bet: 2.2, bet: 66, raise: 3 };

export function presetLabel(ctx, p) {
  if (p === 'pot') return 'Pot';
  if (ctx === 'open') return `${fmtNum(p)}bb`;
  if (ctx === 'bet') return `${p}%`;
  return `${fmtNum(p)}x`;
}

/** The sizing context of a hero decision. view = engine viewFor(hero), legal = view.legal. */
export function sizingContext(view, legal) {
  const bb = view.bigBlind;
  const raises = view.raisesThisStreet || 0;
  let kind;
  let limpers = 0;
  if (view.street === 'preflop') {
    kind = raises === 0 ? 'open' : raises === 1 ? 'vsOpen' : 'vs3bet';
    if (raises === 0) for (const e of view.events || []) if (e.type === 'action' && e.street === 'preflop' && e.action === 'call') limpers++;
  } else kind = view.currentBet > 0 ? 'raise' : 'bet';
  return { kind, bb, limpers, pot: view.pot, currentBet: view.currentBet, heroBet: view.bet, stack: view.stack, toCall: legal.toCall, min: legal.minRaiseTo, max: legal.maxRaiseTo, isBet: legal.isBet, street: view.street };
}

/** Raise-to amount (chips) of a preset in a context (not clamped). */
export function presetTo(ctx, p) {
  const potRaise = ctx.currentBet + ctx.pot + ctx.toCall;
  if (p === 'pot') return Math.round(ctx.kind === 'bet' ? ctx.pot : potRaise);
  switch (ctx.kind) {
    case 'open':
      return Math.round(p * ctx.bb + ctx.limpers * ctx.bb);
    case 'bet':
      return Math.round((p / 100) * ctx.pot);
    default:
      return Math.round(p * ctx.currentBet);
  }
}

// ------------------------------------------------------------------ what the dock shows (pure)
// st is a table state as the UI may show it (shownState): it has no result before the table has shown it.

/** The hand on the table is over and its end has been shown. */
const handShown = (st) => !!st.result || st.phase === 'handOver';

/**
 * The player holds cards in a hand that is still being played. heroInHand alone is not that: a finished hand stays
 * on the table until the next deal, which a waiting or paused table may not make for a long time.
 */
const heroPlaying = (st) => !!st.heroInHand && !handShown(st);

/**
 * A shared table: the server plays this player's hands (away: check or fold) or deals them out (sitting out)
 * until they say they are back. A player who sat out during a hand still plays that hand first.
 */
export function heroOut(st) {
  const hero = st && st.heroSeat >= 0 ? st.seats[st.heroSeat] : null;
  if (!hero || st.over) return false;
  return !!(hero.away || (hero.sittingOut && !heroPlaying(st)));
}

/** The dock row for a table state. shared: a multiplayer table. */
export function dockMode(st, { shared = false, replay = false } = {}) {
  if (!st) return 'idle';
  if (replay) return 'replay';
  if (st.spectating) return 'spectator';
  if (st.over && (st.phase === 'gameOver' || st.result)) return 'over';
  if (st.phase === 'hero' && st.legal) return 'act';
  if (shared && heroOut(st)) return 'away';
  if (st.result || st.phase === 'handOver' || st.settled === false) return 'between';
  if (st.heroInHand) return 'pre';
  return 'folded';
}

/** The folded row's line: why the player has no cards to play in the hand on the table. */
export function foldedNote(st, { shared = false } = {}) {
  const me = st.heroSeat >= 0 ? st.seats[st.heroSeat] : null;
  if (shared && me && !me.inHand) {
    // seated, not dealt in. Waiting for the big blind is asked before "no chips": a friend who just sat down has
    // none on the table yet (the room takes the buy-in between two hands)
    if (me.waitingForBB) return 'You are dealt in when the big blind reaches you.';
    if (me.stack > 0) return 'You are dealt in from the next hand.';
  }
  if (me && me.stack <= 0 && !me.inHand) return 'You are out of chips.';
  return 'You folded. The hand plays on.';
}

/** The away row's line (heroOut): what the room does for the player until they are back. */
export function awayNote(st) {
  const me = st.seats[st.heroSeat];
  if (me.away && heroPlaying(st)) return 'You are away: your hand is checked or folded for you.';
  return me.sittingOut ? 'You are sitting out: no cards until you are back.' : 'You are away: your hands are checked or folded for you.';
}

/**
 * A shared table deals by itself. What the bar says between two hands: { text, ms } (ms > 0: the countdown ring runs
 * that long). left = ms until the room's next deal (null: not known, as after a reload). It depends on what the room
 * says now, not on what was known when the hand ended: a table learns that it waits for players only when its
 * next deal fails.
 */
export function nextDealNote({ paused = false, waiting = false, host = false, left = null } = {}) {
  if (paused) return { text: host ? 'Paused: press P to resume.' : 'The host paused the game: the next hand waits.', ms: 0 };
  if (waiting) return { text: 'Waiting for players: the next hand starts when 2 can play.', ms: 0 };
  if (left > 0) return { text: `Next hand in ${Math.max(1, Math.round(left / 1000))} s`, ms: left };
  return { text: 'Next hand in a moment.', ms: 0 };
}

// ------------------------------------------------------------------ icons

const ICON = {
  hint: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.7.7 1 1.5 1 2.5h6c0-1 .3-1.8 1-2.5A6 6 0 0 0 12 3z"/></svg>',
  undo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></svg>',
  skip: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5l9 7-9 7zM18 5v14"/></svg>',
  review: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16M4 10h16M4 15h10M4 20h7"/></svg>',
  retry: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.4-5.7"/><path d="M4 4v5h5"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M16 5v14"/></svg>',
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5l12 7-12 7z"/></svg>',
  eye: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  trophy: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0z"/><path d="M17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3"/></svg>',
  slower: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 6l-6 6 6 6M19 6l-6 6 6 6"/></svg>',
  faster: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 6l6 6-6 6M5 6l6 6-6 6"/></svg>',
};

const GUARD_MS = 300;
const SWAP_GUARD_MS = 400; // after the hero acts: clicks and keys meant for the act row that land on its replacement
const PHONE = '(max-width: 640px)';

export function mountControls(root, { controller, getSettings, setSettings, features = {}, actions = {} } = {}) {
  const S = () => getSettings() || {};
  const shared = !!features.mp; // a multiplayer table: the server deals and nothing can be taken back
  const coachOn = features.coach !== false; // the training layer (hints, glance line, review) exists here
  const isPhone = () => {
    try {
      return matchMedia(PHONE).matches;
    } catch {
      return false;
    }
  };
  const call = (name, ...args) => {
    try {
      return actions[name] && actions[name](...args);
    } catch (err) {
      console.error(`[controls] action ${name} failed:`, err);
      return undefined;
    }
  };

  // ---- hero strip
  const tierDot = el('span.tier-dot');
  const hlMade = el('span.hl-made');
  const hlDraws = el('span.hl-draws');
  const handLabel = el('div.hand-label', {}, tierDot, hlMade, hlDraws);
  const dsSub = el('div.ds-sub');
  const glance = el('div.glance-slot');
  const pbtn = (id, icon, label, key, onclick) =>
    el(`button.pbtn${id ? '#' + id : ''}`, { type: 'button', onclick, title: `${label} (${key})`, 'aria-label': label }, el('span', { html: ICON[icon] }), el('span.pb-label', {}, label), el('kbd.hint', {}, key));
  const btnHint = pbtn('btn-hint', 'hint', 'Hint', 'G', () => call('hint'));
  const btnUndo = pbtn('btn-undo', 'undo', 'Undo', 'Z', () => call('undo'));
  const btnSkip = pbtn('btn-skip', 'skip', 'Skip hand', 'S', () => call('skip'));
  const strip = el('div.dock-strip', {}, el('div.ds-top', {}, handLabel, dsSub), glance, el('div.ds-practice', {}, btnHint, btnUndo, btnSkip));

  // ---- sizing panel
  const presetsRow = el('div.size-presets', { role: 'group', 'aria-label': 'Bet size presets' });
  const allinChip = el('button.size-chip#act-allin', { type: 'button', dataset: { to: '0' }, 'aria-pressed': 'false', title: 'Select all-in, then confirm with R or Enter (A)' }, 'All-in');
  allinChip.addEventListener('click', () => selectAllIn());
  const ticks = el('div.slider-ticks', { 'aria-hidden': 'true' });
  const slider = el('input#size-slider', { type: 'range', min: '0', max: '1000', step: '1', value: '0', 'aria-label': 'Bet size' });
  const minus = el('button.step-btn', { type: 'button', 'aria-label': 'Smaller bet (Down arrow)' }, '−');
  const plus = el('button.step-btn', { type: 'button', 'aria-label': 'Bigger bet (Up arrow)' }, '+');
  const sizeInput = el('input#size-input', { type: 'text', inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Bet amount' });
  const unitEl = el('span.unit', {}, 'bb');
  const readout = el('div.size-readout', { 'aria-live': 'off' });
  const sizing = el(
    'div.sizing',
    { hidden: true },
    presetsRow,
    el('div.size-row', {}, minus, el('div.slider-wrap', {}, ticks, slider), plus, el('div.size-box', {}, sizeInput, unitEl)),
    readout,
  );
  const psLabel = el('div.ps-label');
  const psHint = el('button.pbtn', { type: 'button', title: 'Hint (G)', 'aria-label': 'Hint', onclick: () => call('hint') }, el('span', { html: ICON.hint }), el('span.pb-label', {}, 'Hint'));
  const psUndo = el('button.pbtn', { type: 'button', title: 'Undo (Z)', 'aria-label': 'Undo', onclick: () => call('undo') }, el('span', { html: ICON.undo }), el('span.pb-label', {}, 'Undo'));
  const phoneStrip = el('div.phone-strip', {}, psLabel, el('div.ds-practice', {}, psHint, psUndo));
  const status = el('div.dock-status');
  const upper = el('div.dock-upper', {}, sizing, phoneStrip, status);

  // ---- action row
  const actBtn = (id, cls, verb, key) => {
    const v = el('span.act-verb', {}, verb);
    const a = el('span.act-amt');
    const sub = el('span.act-sub');
    const text = el('span.act-text', {}, v, a, sub);
    const k = el('kbd.act-key', {}, key);
    const b = el(`button.act.${cls}#${id}`, { type: 'button' }, text, k);
    b._p = { v, a, sub, text, k, label: '' };
    return b;
  };
  const bFold = actBtn('act-fold', 'fold', 'Fold', 'F');
  const bPassive = actBtn('act-passive', 'passive', 'Check', 'C');
  const bRaise = actBtn('act-raise', 'raise', 'Raise', 'R');
  bFold.addEventListener('click', () => doAct('fold', 'click'));
  bPassive.addEventListener('click', () => doAct('passive', 'click'));
  bRaise.addEventListener('click', () => doAct('raise', 'click'));
  const actRow = el('div.dock-row.act-row', {}, bFold, bPassive, bRaise);

  // ---- pre-actions
  const preBtn = (pre, label) => el('button.pre-action', { type: 'button', dataset: { pre }, 'aria-pressed': 'false' }, label);
  const pCheckFold = preBtn('checkFold', 'Check / Fold');
  const pMid = preBtn('check', 'Check');
  const pCallAny = preBtn('callAny', 'Call any');
  for (const b of [pCheckFold, pMid, pCallAny]) b.addEventListener('click', swapGuarded(() => togglePre(b.dataset.pre)));
  const preRow = el('div.dock-row.pre-row', { hidden: true, role: 'group', 'aria-label': 'Pre-select an action' }, pCheckFold, pMid, pCallAny);

  // ---- between hands
  const cd = el('span.countdown', { hidden: true, html: '<svg viewBox="0 0 22 22" aria-hidden="true"><circle class="cd-bg" cx="11" cy="11" r="8.5"/><circle class="cd-fg" cx="11" cy="11" r="8.5" pathLength="100"/></svg>' });
  const dealNext = el('button.wide-btn.primary#deal-next', { type: 'button', onclick: swapGuarded(() => call('nextHand')) }, cd, el('span', {}, 'Next hand'), el('kbd.hint', {}, 'Space'));
  const bReview = el('button.wide-btn#review-hand', { type: 'button', onclick: swapGuarded(() => call('review')) }, el('span', { html: ICON.review }), 'Review');
  const bRetry = el('button.wide-btn#retry-hand', { type: 'button', onclick: swapGuarded(() => call('retryHand')) }, el('span', { html: ICON.retry }), 'Retry hand');
  const betweenRow = el('div.dock-row.between-row', { hidden: true }, bRetry, bReview, dealNext);

  // ---- folded / waiting for the hand to finish
  const foldedEl = el('div.dock-status.span-2');
  const bSkipHand = el('button.wide-btn.primary#skip-hand', { type: 'button', onclick: swapGuarded(() => call('skip')) }, el('span', { html: ICON.skip }), 'Skip hand', el('kbd.hint', {}, 'S'));
  const foldedRow = el('div.dock-row.folded-row', { hidden: true }, foldedEl, bSkipHand);

  // ---- spectator
  const spPause = el('button.wide-btn#spec-pause', { type: 'button', onclick: swapGuarded(() => call('togglePause')) });
  const spCards = el('button.wide-btn#spec-cards', { type: 'button', onclick: swapGuarded(() => call('toggleShowCards')) });
  const spSkip = el('button.wide-btn#spec-skip', { type: 'button', onclick: swapGuarded(() => call('skip')) }, el('span', { html: ICON.skip }), 'Next hand', el('kbd.hint', {}, 'S'));
  const spectRow = el('div.dock-row.spect-row', { hidden: true }, spPause, spCards, spSkip);

  // ---- session over
  const ovReview = el('button.wide-btn', { type: 'button', onclick: swapGuarded(() => call('review')) }, el('span', { html: ICON.review }), 'Review');
  const ovNew = el('button.wide-btn', { type: 'button', onclick: swapGuarded(() => call('newGame')) }, el('span', { html: ICON.plus }), 'New game');
  const ovResults = el('button.wide-btn.primary#show-results', { type: 'button', onclick: swapGuarded(() => call('results')) }, el('span', { html: ICON.trophy }), 'Results');
  const overRow = el('div.dock-row.over-row', { hidden: true }, ovReview, ovNew, ovResults);

  const replayRow = el('div.dock-row.replay-row', { hidden: true });
  // ---- a shared table: sitting out, or away (the clock ran out twice): one press brings the player back
  const awayEl = el('div.dock-status.span-2');
  const bBack = el('button.wide-btn.primary#im-back', { type: 'button', onclick: swapGuarded(() => call('imBack')) }, 'I’m back');
  const awayRow = el('div.dock-row.away-row', { hidden: true }, awayEl, bBack);
  const main = el('div.dock-main', {}, upper, actRow, preRow, betweenRow, foldedRow, spectRow, overRow, replayRow, awayRow);
  for (const r of [actRow, preRow, betweenRow, foldedRow, spectRow, overRow, replayRow, awayRow]) r.style.gridArea = '2 / 1';
  clear(root).append(strip, main);

  // ---- a shared table: what single-player practice has and a multiplayer table does not
  const mpNext = el('p.mp-next', { role: 'status' }, el('span.mp-next-text'));
  const spTake = el('button.wide-btn.primary#spec-take-seat', { type: 'button', hidden: true, onclick: swapGuarded(() => call('takeSeat')) }, 'Take a seat');
  const spLeave = el('button.wide-btn#spec-leave', { type: 'button', onclick: swapGuarded(() => call('leave')) }, 'Leave');
  const spNote = el('div.dock-status.span-2.spec-note');
  if (shared) {
    for (const b of [btnUndo, psUndo, btnSkip, bRetry, bSkipHand, spPause, spCards, spSkip]) b.remove();
    dealNext.replaceWith(mpNext);
    mpNext.prepend(cd);
    foldedEl.classList.add('span-3');
    spectRow.append(spNote, spTake, spLeave);
    clear(ovNew).append(el('span', { html: ICON.plus }), 'Leave table');
  }
  if (!coachOn) for (const b of [btnHint, psHint, glance, bReview, ovReview]) b.remove();

  // ------------------------------------------------------------------ state
  let mode = 'idle';
  let state = null;
  let view = null; // engine view at the hero's decision
  let legal = null;
  let jamFold = null; // { facingJam } in a push/fold drill against a jam-or-fold bot (see jamFoldSpot)
  let ctx = null;
  let presets = []; // [{ id, label, to, key }]
  let size = 0;
  let allinSelected = false;
  let armed = null; // null | 'confirm' | 'allin' | 'phone'
  let armTimer = null;
  let phoneArmed = false;
  let guardUntil = 0;
  let swapGuardUntil = 0;
  let preCall = null; // UI-level 'Call X' pre-action { amount }
  let lastAdvice = null;
  let gradeShowUntil = 0;
  let lastGrade = null;
  let lastGradeExact = false; // graded against the heads-up jam/fold Nash solution (exact): no 'est.'
  let replayNode = null;
  let decisionSeq = 0;
  let ringFor = null; // a shared table: the deal the countdown ring is running for (controller.nextDealAt)

  const bbOf = () => (state && state.bigBlind) || (view && view.bigBlind) || 2;
  const U = () => ({ bb: bbOf(), units: S().units || 'bb' });
  const amt = (x) => fmtAmt(x, U());

  // ------------------------------------------------------------------ helpers

  function setBtn(b, { verb, amount = '', sub = '', disabled = false, kind } = {}) {
    const p = b._p;
    const label = `${verb}|${amount}|${sub}|${disabled}`;
    const changed = p.label !== label;
    if (changed) {
      p.v.textContent = verb;
      p.a.textContent = amount;
      p.a.hidden = !amount;
      p.sub.textContent = sub;
      p.sub.hidden = !sub;
      p.text.classList.toggle('has-amt', !!amount);
      b.disabled = disabled;
      p.label = label;
      b.setAttribute('aria-label', `${verb}${amount ? ` ${amount}` : ''}${sub ? `, ${sub}` : ''}`);
    }
    if (kind) b.dataset.kind = kind;
    return changed;
  }

  // Every dock row sits in the same grid cell, so once the hero acts the act row is replaced in place: the second click
  // of a double-click (or a quick second tap) would land on the pre-action, Retry, Review or Skip button now under the
  // pointer. Those buttons ignore a click that is the second of a double-click or comes within SWAP_GUARD_MS (ROB-1/2).
  function swapGuarded(fn) {
    return (e) => {
      if ((e && e.detail > 1) || performance.now() < swapGuardUntil) return;
      fn(e);
    };
  }

  function guard() {
    guardUntil = performance.now() + GUARD_MS;
    for (const b of [bFold, bPassive, bRaise]) {
      b.classList.remove('guard');
      void b.offsetWidth;
      b.classList.add('guard');
    }
  }

  function setMode(m) {
    if (mode === m && m !== 'act') return;
    const prev = mode;
    mode = m;
    root.dataset.mode = m;
    if (prev === 'act' && m !== 'act') swapGuardUntil = performance.now() + SWAP_GUARD_MS;
    actRow.hidden = !(m === 'act' || m === 'idle');
    preRow.hidden = m !== 'pre';
    betweenRow.hidden = m !== 'between';
    foldedRow.hidden = m !== 'folded';
    spectRow.hidden = m !== 'spectator';
    overRow.hidden = m !== 'over';
    replayRow.hidden = m !== 'replay';
    awayRow.hidden = m !== 'away';
    if (m !== 'act') {
      disarm();
      // a push/fold jam-or-fold spot hides slots: restore the fixed three-button row
      actRow.classList.remove('jamfold');
      bPassive.hidden = false;
      bRaise.hidden = false;
    }
    if (m === 'idle') {
      setBtn(bFold, { verb: 'Fold', disabled: true });
      setBtn(bPassive, { verb: 'Check', disabled: true });
      setBtn(bRaise, { verb: 'Raise', disabled: true });
    }
    if (prev !== m) paintUpper();
  }

  const modeFor = (st) => dockMode(st, { shared, replay: !!replayNode });

  // ------------------------------------------------------------------ hero strip

  function paintStrip() {
    const st = state;
    const set = S();
    const hero = st && st.heroSeat >= 0 ? st.seats[st.heroSeat] : null;
    const hh = st && st.heroHand;
    if (st && st.spectating && shared) {
      tierDot.hidden = true;
      hlMade.textContent = 'Watching';
      hlDraws.textContent = st.handNumber ? `hand #${st.handNumber}` : '';
      dsSub.textContent = 'Hole cards stay hidden unless they are shown down.';
      psLabel.textContent = 'Watching';
    } else if (shared && hero && !st.heroInHand && !st.over && !(st.result && (st.result.won[st.heroSeat] || st.result.net[st.heroSeat])) && (hero.sittingOut || hero.waitingForBB || hero.away)) {
      tierDot.hidden = true;
      hlMade.textContent = hero.waitingForBB ? 'Waiting for the big blind' : hero.sittingOut ? 'You are sitting out' : 'You are away';
      hlDraws.textContent = '';
      psLabel.textContent = hlMade.textContent;
    } else if (st && st.spectating) {
      tierDot.hidden = true;
      hlMade.textContent = 'Watching the bots';
      hlDraws.textContent = st.handNumber ? `hand #${st.handNumber}` : '';
      dsSub.textContent = `Speed: ${speedName(set.speed)} · cards ${showCardsOn() ? 'shown' : 'hidden until showdown'}`;
      psLabel.textContent = 'Watching the bots';
    } else if (hero && st.over) {
      tierDot.hidden = true;
      const pl = controller && controller.session ? controller.session.places.find((x) => x.seat === st.heroSeat) : null;
      hlMade.textContent = pl ? (pl.place === 1 ? 'You won the tournament' : `You finished ${ordinal(pl.place)}`) : 'Session over';
      hlDraws.textContent = '';
      psLabel.textContent = hlMade.textContent;
    } else if (hero && st.result && (st.heroInHand || st.result.won[st.heroSeat] || st.result.net[st.heroSeat])) {
      // the hand is over and the hero played it: the result line (the pods show the showdown hands)
      tierDot.hidden = true;
      const r = st.result;
      const net = r.net[st.heroSeat] || 0;
      hlMade.textContent = net > 0 ? `You won ${amt(r.won[st.heroSeat])}` : net < 0 ? `You lost ${amt(-net)}` : r.won[st.heroSeat] ? 'Split pot, break even' : 'Break even';
      hlDraws.textContent = st.handNumber ? `hand #${st.handNumber}` : '';
      psLabel.textContent = hlMade.textContent;
    } else if (hh && set.showHandStrength) {
      tierDot.hidden = false;
      tierDot.dataset.tier = hh.tier || '';
      tierDot.title = hh.tier ? `Strength tier: ${hh.tier}` : '';
      if (hh.preflop) {
        hlMade.textContent = hh.cls || '';
        const pc = Number.isFinite(hh.percentile) ? Math.round(hh.percentile * 100) : null;
        hlDraws.textContent = pc == null ? '' : pc <= 50 ? `top ${Math.max(1, pc)}% of starting hands` : `bottom ${Math.max(1, 100 - pc)}% of starting hands`;
      } else {
        hlMade.textContent = hh.made || '';
        hlDraws.textContent = hh.draws && hh.draws.length ? `· ${hh.draws.join(', ')}` : '';
      }
      psLabel.innerHTML = '';
      psLabel.append(hlMade.textContent, ' ', el('span.muted', {}, hlDraws.textContent.replace(/^· /, '')));
    } else if (hero && st.heroInHand) {
      tierDot.hidden = true;
      hlMade.textContent = 'Your hand';
      hlDraws.textContent = set.showHandStrength ? '' : '(hand-strength label off)';
      psLabel.textContent = '';
    } else if (hero) {
      tierDot.hidden = true;
      if (hero.busted || (hero.stack <= 0 && !hero.inHand)) {
        hlMade.textContent = 'You are out';
        hlDraws.textContent = '';
      } else {
        hlMade.textContent = st.handNumber ? (hero.inHand && hero.folded ? 'You folded' : 'Waiting for the next hand') : 'Ready';
        hlDraws.textContent = '';
      }
      psLabel.textContent = hlMade.textContent;
    } else {
      tierDot.hidden = true;
      hlMade.textContent = '';
      hlDraws.textContent = '';
      psLabel.textContent = '';
    }
    // sub line: effective stack and price
    if (st && hero && !st.spectating) {
      const live = st.seats.filter((s) => s.seat !== st.heroSeat && s.inHand && !s.folded);
      // effective stack = what is still at risk: the hero's stack behind, capped by the most any opponent can still
      // put in beyond the hero's current bet (an all-in opponent's bet counts, so facing an 11 bb jam with 10 bb
      // behind it is 10 bb, not 0)
      const reach = (s) => Math.max(0, s.stack + (s.bet || 0) - (hero.bet || 0));
      const eff = live.length ? Math.min(hero.stack, Math.max(...live.map(reach))) : hero.stack;
      const parts = [`Stack ${amt(hero.stack)}`];
      if (st.heroInHand && live.length && !st.result && hero.stack > 0) parts.push(`effective ${amt(eff)}`);
      if (mode === 'act' && legal && legal.toCall > 0) parts.push(`to call ${amt(legal.callAmount)}`);
      dsSub.textContent = parts.join(' · ');
    } else if (!st || !st.spectating) dsSub.textContent = '';
    // practice buttons
    const allowUndo = S().allowUndo !== false;
    btnHint.disabled = mode !== 'act';
    psHint.disabled = mode !== 'act';
    btnUndo.disabled = !(st && st.canUndo);
    psUndo.disabled = !(st && st.canUndo);
    btnUndo.hidden = !allowUndo;
    psUndo.hidden = !allowUndo;
    btnSkip.disabled = !(mode === 'folded' || (mode === 'between' && st && st.phase === 'handOver'));
    // nothing to hint or skip once the game is over (Undo stays: it can take back the decision that busted you)
    const noPractice = !!(st && st.spectating) || mode === 'replay' || mode === 'over';
    const noHints = hudMod.hintsLocked(set, !!(st && st.spectating)); // Exam: no hints (app.js locks)
    btnHint.hidden = noPractice || noHints;
    btnSkip.hidden = noPractice;
    psHint.hidden = !!(st && st.spectating) || mode === 'over' || noHints;
    if (st && st.spectating) psUndo.hidden = true;
    if (mode === 'replay') btnUndo.hidden = true;
  }

  function paintGlance() {
    clear(glance);
    if (mode === 'replay') return;
    const set = S();
    if (!set.hud || typeof hudMod.glanceLine !== 'function') return;
    if (mode === 'act' && lastAdvice) {
      try {
        const node = hudMod.glanceLine(lastAdvice, state, set);
        if (node) glance.append(node);
      } catch (err) {
        console.error('[controls] glanceLine failed:', err);
      }
    } else if (lastGrade && performance.now() < gradeShowUntil) {
      const g = gradeInfo(lastGrade.grade);
      glance.append(el('span.glance-grade', {}, el('span.grade-chip', { dataset: { tone: g.tone } }, `${g.icon} ${g.label}`), hudMod.lossOf(lastGrade) > 0.05 ? el('span.muted', {}, ` −${fmtNum(lastGrade.evLossBB, 2)} bb${lastGradeExact ? '' : ' est.'}`) : null));
    }
  }

  function paintUnit() {
    const chips = S().units === 'chips';
    unitEl.textContent = chips ? 'chips' : 'bb';
    if (unitEl.parentElement) unitEl.parentElement.classList.toggle('in-chips', chips);
  }

  function paintUpper() {
    const phone = isPhone();
    upper.hidden = mode === 'replay';
    const showSizing = mode === 'act' && legal && legal.canRaise && !jamFold && (!phone || phoneArmed);
    sizing.hidden = !showSizing;
    phoneStrip.hidden = !phone;
    status.hidden = !!showSizing || (phone && !status.textContent);
    clear(status);
    if (showSizing) return;
    // between hands the hero strip (left) already shows the hand's result and the table shows the winner banner
    if (mode === 'pre' && !phone) status.append(el('span.dock-note', {}, 'Pre-select an action for when your turn comes.'));
    else if (mode === 'act' && legal && !legal.canRaise && !phone) status.append(el('span.dock-note', {}, legal.toCall >= (state && state.heroSeat >= 0 ? state.seats[state.heroSeat].stack : Infinity) ? 'Calling puts you all-in.' : 'Raising is not possible here.'));
    status.hidden = !status.firstChild;
  }

  // ------------------------------------------------------------------ action buttons

  /**
   * Push/fold drill against jam-or-fold bots: when every live opponent only jams or folds at
   * this depth (catalogue params.pushFoldBB >= the effective stack in bb, the bots' own test), the hero sees only
   * Fold / All-in, or Call / Fold facing a jam. Against other bots, or deeper, the normal buttons appear.
   */
  function jamFoldSpot(v, L) {
    const st = state;
    if (!st || !v || !L || st.mode !== 'pushfold' || st.street !== 'preflop' || st.heroSeat < 0) return null;
    const bb = st.bigBlind || 1;
    const me = v.stack + v.bet;
    const opps = st.seats.filter((x) => x.seat !== st.heroSeat && x.inHand && !x.folded);
    if (!opps.length) return null;
    for (const o of opps) {
      let def = null;
      try {
        def = o.botId ? getBot(o.botId) : null;
      } catch {
        def = null;
      }
      const limit = def && def.params ? Number(def.params.pushFoldBB) : NaN;
      if (!(limit > 0) || Math.min(me, o.stack + o.bet) / bb > limit + 1e-9) return null;
    }
    return { facingJam: opps.some((o) => o.allIn) };
  }

  /**
   * In a jam/fold spot, a call that is not a call of the jam would be a limp, which the drill does not offer (the jam
   * is). A call that puts the hero all-in is a jam in all but name and stays.
   */
  function jamFoldLimp() {
    if (!jamFold || !legal || jamFold.facingJam || !legal.canRaise || !(legal.toCall > 0)) return false;
    return legal.callAmount < (view ? view.stack : Infinity);
  }

  function paintActButtons() {
    if (mode !== 'act' || !legal) return;
    const L = legal;
    const freeFold = !!S().allowFreeFold;
    setBtn(bFold, { verb: 'Fold', sub: L.canCheck ? (freeFold ? 'check is free' : 'Check is free') : '', disabled: L.canCheck && !freeFold });
    bPassive.hidden = !!jamFold && jamFoldLimp();
    bRaise.hidden = !!jamFold && (!L.canRaise || jamFold.facingJam);
    // two slots when one is dropped; a limp from the bot leaves Fold / Check / All-in on the usual three
    actRow.classList.toggle('jamfold', bPassive.hidden !== bRaise.hidden);
    if (jamFold) {
      // push/fold drill vs a jam-or-fold bot: Fold / All-in first in, Call / Fold facing the jam (no limps, no sizing)
      if (!bPassive.hidden) {
        if (L.canCheck) setBtn(bPassive, { verb: 'Check', kind: 'check' });
        else setBtn(bPassive, { verb: L.callAmount >= (view ? view.stack : Infinity) ? 'Call all-in' : 'Call', amount: amt(L.callAmount), kind: 'call' });
        bPassive.dataset.kind = L.canCheck ? 'check' : 'call';
      }
      if (!bRaise.hidden) {
        setBtn(bRaise, { verb: 'All-in', amount: amt(L.maxRaiseTo) });
        bRaise.classList.remove('armed');
      }
      return;
    }
    if (L.canCheck) setBtn(bPassive, { verb: 'Check', kind: 'check' });
    else {
      const heroStack = view ? view.stack : Infinity;
      const allIn = L.callAmount >= heroStack;
      setBtn(bPassive, { verb: allIn ? 'Call all-in' : 'Call', amount: amt(L.callAmount), kind: 'call' });
    }
    bPassive.dataset.kind = L.canCheck ? 'check' : 'call';
    paintRaiseButton();
  }

  function paintRaiseButton() {
    const L = legal;
    if (mode !== 'act' || !L) return;
    if (jamFold) return; // fixed 'All-in' button (paintActButtons)
    if (!L.canRaise) {
      setBtn(bRaise, { verb: L.isBet ? 'Bet' : 'Raise', disabled: true });
      bRaise.classList.remove('armed');
      return;
    }
    const isAll = size >= L.maxRaiseTo;
    let verb = isAll ? 'All-in' : L.isBet ? 'Bet' : 'Raise to';
    let sub = '';
    if (armed === 'allin') sub = isPhone() ? 'tap again to confirm' : 'press again to confirm';
    else if (armed === 'phone') sub = 'tap to confirm';
    else if (armed === 'confirm') sub = 'Enter to confirm';
    if (S().mode === 'pushfold' || (state && state.mode === 'pushfold')) verb = isAll ? 'All-in' : verb;
    setBtn(bRaise, { verb, amount: amt(isAll ? L.maxRaiseTo : size), sub });
    bRaise.classList.toggle('armed', !!armed);
  }

  function doAct(kind, source = 'key') {
    if (mode !== 'act' || !legal) return false;
    if (performance.now() < guardUntil) return false;
    const L = legal;
    switch (kind) {
      case 'fold':
        if (L.canCheck && !S().allowFreeFold) {
          call('toast', 'Check is free: folding is disabled (Settings can allow it).', 'info');
          return true;
        }
        return act({ type: 'fold' });
      case 'passive':
        if (jamFold && jamFoldLimp()) {
          call('toast', 'Push/fold drill: jam (J) or fold (F).', 'info');
          return true;
        }
        return act(L.canCheck ? { type: 'check' } : { type: 'call' });
      case 'check':
        if (!L.canCheck) {
          call('toast', 'X only checks: there is a bet to call (C calls).', 'info');
          return true;
        }
        return act({ type: 'check' });
      case 'raise': {
        if (!L.canRaise) return false;
        // push/fold drill: the only raise is the jam, one press (the drill is about speed; the guard still applies)
        if (jamFold) return jamFold.facingJam ? false : act({ type: L.isBet ? 'bet' : 'raise', amount: L.maxRaiseTo });
        const to = Math.min(L.maxRaiseTo, Math.max(L.minRaiseTo, size));
        const isAll = to >= L.maxRaiseTo;
        const phone = isPhone() && source === 'click';
        if (phone && !armed) {
          if (!phoneArmed) {
            phoneArmed = true;
            paintUpper();
          }
          arm(isAll && !allinSelected ? 'allin' : 'phone');
          return true;
        }
        if (isAll && !allinSelected && armed !== 'allin') {
          arm('allin');
          return true;
        }
        if (S().confirmBets && !armed && !phone) {
          arm('confirm');
          return true;
        }
        if (armed === 'confirm' && source === 'key-r') return true; // Enter confirms
        return act({ type: L.isBet ? 'bet' : 'raise', amount: to });
      }
      default:
        return false;
    }
  }

  function arm(kind) {
    armed = kind;
    clearTimeout(armTimer);
    if (kind === 'allin' || kind === 'confirm') armTimer = setTimeout(() => disarm(), 4000);
    paintRaiseButton();
  }

  function disarm() {
    const was = !!armed || phoneArmed;
    armed = null;
    clearTimeout(armTimer);
    if (phoneArmed) {
      phoneArmed = false;
      paintUpper();
    }
    bRaise.classList.remove('armed');
    if (mode === 'act') paintRaiseButton();
    return was;
  }

  function act(action) {
    const seq = decisionSeq;
    disarm();
    const d = controller.act(action);
    if (!d && seq === decisionSeq) {
      // not applied (e.g. the turn moved on): refresh
      render(controller.tableState());
    }
    return true;
  }

  // ------------------------------------------------------------------ sizing

  function setupSizing() {
    clear(presetsRow);
    clear(ticks);
    presets = [];
    if (!legal || !legal.canRaise || !view) {
      sizing.hidden = true;
      return;
    }
    ctx = sizingContext(view, legal);
    const mine = S().betPresets && S().betPresets[ctx.kind];
    const chosen = Array.isArray(mine) && mine.length ? mine : DEFAULT_PRESETS[ctx.kind];
    const seen = new Set([legal.minRaiseTo, legal.maxRaiseTo]);
    const list = [];
    for (const p of chosen.slice(0, 6)) {
      let to = presetTo(ctx, p);
      if (!Number.isFinite(to)) continue;
      if (to >= legal.maxRaiseTo || to <= legal.minRaiseTo) continue;
      if (seen.has(to)) continue;
      seen.add(to);
      list.push({ id: String(p), label: presetLabel(ctx.kind, p), to, p });
    }
    list.sort((a, b) => a.to - b.to);
    const minChip = el('button.size-chip', { type: 'button', dataset: { to: String(legal.minRaiseTo) }, 'aria-pressed': 'false', title: `Minimum raise: ${amt(legal.minRaiseTo)} (0)` }, 'Min', el('span.k', {}, '0'));
    minChip.addEventListener('click', () => setSize(legal.minRaiseTo, 'preset'));
    presetsRow.append(minChip);
    list.forEach((p, i) => {
      p.key = i + 1;
      const b = el('button.size-chip', { type: 'button', dataset: { to: String(p.to) }, 'aria-pressed': 'false', title: `${p.label}: ${amt(p.to)} (${i + 1})` }, p.label, el('span.k', {}, String(i + 1)));
      b.addEventListener('click', () => setSize(p.to, 'preset'));
      p.btn = b;
      presetsRow.append(b);
    });
    presets = list;
    allinChip.dataset.to = String(legal.maxRaiseTo);
    allinChip.title = `All-in ${amt(legal.maxRaiseTo)}: select, then confirm with R or Enter (A)`;
    presetsRow.append(allinChip);
    // ticks
    for (const p of list) ticks.append(el('i', { style: { left: `${toSlider(p.to) / 10}%` } }));
    paintUnit();
    // default size
    const pick = DEFAULT_PICK[ctx.kind];
    let def = presetTo(ctx, pick);
    if (!Number.isFinite(def)) def = legal.minRaiseTo;
    allinSelected = false;
    setSize(def, 'default');
  }

  function toSlider(to) {
    const L = legal;
    if (!L || L.maxRaiseTo <= L.minRaiseTo) return 1000;
    const v = (1000 * Math.log(to / L.minRaiseTo)) / Math.log(L.maxRaiseTo / L.minRaiseTo);
    return Math.max(0, Math.min(1000, v));
  }

  function fromSlider(v) {
    const L = legal;
    if (!L || L.maxRaiseTo <= L.minRaiseTo) return L ? L.maxRaiseTo : 0;
    if (v >= 1000) return L.maxRaiseTo;
    if (v <= 0) return L.minRaiseTo;
    return Math.round(L.minRaiseTo * Math.pow(L.maxRaiseTo / L.minRaiseTo, v / 1000));
  }

  function clampSize(to) {
    const L = legal;
    return Math.max(L.minRaiseTo, Math.min(L.maxRaiseTo, Math.round(to)));
  }

  function setSize(to, source = 'user') {
    if (!legal || !legal.canRaise) return;
    const L = legal;
    const prev = size;
    size = clampSize(to);
    if (source !== 'default') allinSelected = size >= L.maxRaiseTo;
    if (armed && source !== 'default' && armed !== 'phone') disarm();
    const v = toSlider(size);
    if (source !== 'slider') slider.value = String(Math.round(v));
    slider.style.setProperty('--fill', `${v / 10}%`);
    slider.setAttribute('aria-valuetext', `${L.isBet ? 'Bet' : 'Raise to'} ${amt(size)}`);
    if (document.activeElement !== sizeInput || source !== 'input') sizeInput.value = inputText(size);
    for (const b of presetsRow.querySelectorAll('.size-chip')) b.setAttribute('aria-pressed', String(Number(b.dataset.to) === size));
    paintReadout();
    paintRaiseButton();
    if (prev !== size || source === 'default') {
      try {
        document.dispatchEvent(new CustomEvent('sizechange', { detail: { to: size, legal: { ...L } } }));
      } catch {
        /* ignore */
      }
    }
  }

  function inputText(to) {
    if (S().units === 'chips') return String(to);
    return fmtNum(to / bbOf(), 2).replace(/,/g, '');
  }

  /**
   * The typed size in chips, or null. In chips a '.' or ',' followed by exactly three digits is a thousands separator
   * ('1,200' and '1.200' are 1200, not 1.2); in big blinds ',' is a decimal comma ('2,5' is 2.5bb) (ROB-5).
   */
  function parseInput() {
    let raw = String(sizeInput.value || '').replace(/[^0-9.,]/g, '');
    if (S().units === 'chips') raw = raw.replace(/[.,](?=\d{3}(?!\d))/g, '');
    raw = raw.replace(',', '.');
    const x = parseFloat(raw);
    if (!Number.isFinite(x)) return null;
    const chips = S().units === 'chips' ? x : x * bbOf();
    return Math.round(chips);
  }

  function paintReadout(hint = '') {
    if (!legal || !ctx) return;
    const L = legal;
    const adds = size - ctx.heroBet;
    const frac = ctx.currentBet === 0 ? size / Math.max(1, ctx.pot) : (size - ctx.currentBet) / Math.max(1, ctx.pot + ctx.toCall);
    const ofStack = adds / Math.max(1, ctx.stack);
    const parts = [`to ${amt(size)}`, `adds ${amt(adds)}`, `${Math.round(frac * 100)}% pot`, `${Math.round(ofStack * 100)}% of stack`];
    clear(readout);
    readout.title = ctx.currentBet === 0 ? 'Bet as a share of the pot.' : 'Raise size beyond the call, as a share of the pot after calling (a pot-size raise = call + pot after the call).';
    if (hint) readout.append(el('span.hint', {}, hint), ' · ');
    readout.append(parts.join(' · '));
    const commits = !!S().hud && ctx.stack - adds < ctx.pot + adds && size < L.maxRaiseTo;
    readout.classList.toggle('commits', commits);
    if (commits) readout.append(' · commits you');
  }

  function stepSize(dir, e = {}) {
    if (!legal || !legal.canRaise) return;
    const bb = bbOf();
    let delta = bb;
    if (e.shiftKey) delta = 10 * bb;
    if (e.altKey && ctx) delta = Math.max(1, Math.round(0.1 * ctx.pot));
    setSize(size + dir * delta, 'key');
  }

  function selectAllIn() {
    if (!legal || !legal.canRaise) return;
    setSize(legal.maxRaiseTo, 'allin');
    allinSelected = true;
    paintRaiseButton();
  }

  slider.addEventListener('input', () => {
    if (!legal) return;
    let v = Number(slider.value);
    // magnetic ticks
    for (const p of presets) {
      const pv = toSlider(p.to);
      if (Math.abs(pv - v) < 16) {
        v = pv;
        setSize(p.to, 'slider');
        slider.value = String(Math.round(v));
        return;
      }
    }
    setSize(fromSlider(v), 'slider');
  });
  slider.addEventListener('keydown', (e) => {
    const k = e.key;
    if (k === 'ArrowUp' || k === 'ArrowRight') {
      e.preventDefault();
      stepSize(1, e);
    } else if (k === 'ArrowDown' || k === 'ArrowLeft') {
      e.preventDefault();
      stepSize(-1, e);
    } else if (k === 'PageUp' || k === 'PageDown') {
      e.preventDefault();
      if (ctx) setSize(size + (k === 'PageUp' ? 1 : -1) * Math.max(1, Math.round(0.1 * ctx.pot)), 'key');
    } else if (k === 'Home') {
      e.preventDefault();
      setSize(legal ? legal.minRaiseTo : size, 'key');
    } else if (k === 'End') {
      e.preventDefault();
      selectAllIn();
    } else if (k === 'Enter') {
      e.preventDefault();
      doAct('raise', 'enter');
    }
  });
  minus.addEventListener('click', (e) => stepSize(-1, e));
  plus.addEventListener('click', (e) => stepSize(1, e));
  let clampedTo = null; // a typed size outside min..max is shown clamped with a hint: the next Enter confirms it
  sizeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const x = parseInput();
      const to = commitInput();
      if (to == null || !legal) return;
      if ((x >= legal.minRaiseTo && x <= legal.maxRaiseTo) || to === clampedTo) {
        clampedTo = null;
        doAct('raise', 'enter');
      } else clampedTo = to;
    } else if (e.key === 'Escape') {
      sizeInput.value = inputText(size);
      sizeInput.blur();
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      stepSize(e.key === 'ArrowUp' ? 1 : -1, e);
      sizeInput.value = inputText(size);
    }
  });
  sizeInput.addEventListener('change', () => commitInput());
  sizeInput.addEventListener('focus', () => sizeInput.select());

  function commitInput() {
    if (!legal) return null;
    const x = parseInput();
    if (x == null) {
      sizeInput.value = inputText(size);
      paintReadout('enter a number');
      return null;
    }
    const c = clampSize(x);
    setSize(c, 'input');
    sizeInput.value = inputText(c);
    if (x < legal.minRaiseTo) paintReadout(`min ${amt(legal.minRaiseTo)}`);
    else if (x > legal.maxRaiseTo) paintReadout(`max ${amt(legal.maxRaiseTo)} (all-in)`);
    return c;
  }

  // wheel over the sizing panel: +/- 1 bb
  sizing.addEventListener(
    'wheel',
    (e) => {
      if (!legal || !legal.canRaise) return;
      e.preventDefault();
      stepSize(e.deltaY < 0 ? 1 : -1, e);
    },
    { passive: false },
  );

  // ------------------------------------------------------------------ pre-actions

  function heroToCall(st) {
    if (!st || st.heroSeat < 0) return 0;
    const h = st.seats[st.heroSeat];
    const max = Math.max(0, ...st.seats.filter((s) => s.inHand && !s.folded).map((s) => s.bet || 0));
    return Math.max(0, Math.min(max - (h.bet || 0), h.stack));
  }

  function paintPre() {
    if (mode !== 'pre' || !state) return;
    const toCall = heroToCall(state);
    const pre = state.preAction;
    if (preCall && preCall.amount !== toCall) {
      preCall = null;
      call('toast', 'Pre-selected call cleared: the price changed.', 'info');
    }
    pCheckFold.textContent = toCall > 0 ? 'Fold' : 'Check / Fold';
    if (toCall > 0) {
      pMid.dataset.pre = 'call';
      pMid.textContent = `Call ${amt(toCall)}`;
      pMid.setAttribute('aria-pressed', String(!!preCall));
    } else {
      pMid.dataset.pre = 'check';
      pMid.textContent = 'Check';
      pMid.setAttribute('aria-pressed', String(pre === 'check'));
    }
    pCheckFold.setAttribute('aria-pressed', String(pre === 'checkFold'));
    pCallAny.setAttribute('aria-pressed', String(pre === 'callAny'));
    pCallAny.textContent = toCall > 0 ? 'Call any' : 'Check / Call any';
  }

  function togglePre(kind) {
    if (mode !== 'pre') return;
    const cur = state ? state.preAction : null;
    if (kind === 'call') {
      const toCall = heroToCall(state);
      preCall = preCall ? null : { amount: toCall };
      if (cur) controller.setPreAction(null);
      else paintPre();
      return;
    }
    preCall = null;
    controller.setPreAction(cur === kind ? null : kind);
  }

  // ------------------------------------------------------------------ render

  function render(st) {
    st = shownState(st); // no result, run-out card or award before the table has shown it
    state = st;
    const m = modeFor(st);
    if (m !== 'act') {
      view = view && m === 'act' ? view : null;
      if (mode === 'act' && m !== 'act') {
        legal = null;
        jamFold = null;
        sizing.hidden = true;
      }
    }
    setMode(m);
    if (m === 'act' && st.legal && !legal) {
      // a hero turn we did not see the 'heroTurn' event for (restore): build from the state
      const ctl = controller;
      const s = ctl && ctl.session;
      if (s && s.isHumanTurn()) api.heroTurn(s.game.viewFor(s.hero), st.legal);
    }
    if (m === 'pre') paintPre();
    else preCall = m === 'pre' ? preCall : null;
    if (m === 'folded') {
      clear(foldedEl).append(el('span', {}, foldedNote(st, { shared })));
      bSkipHand.disabled = false;
    }
    if (m === 'away') awayEl.textContent = awayNote(st);
    if (m === 'spectator') paintSpectator();
    if (m === 'between') {
      dealNext.disabled = !(st.phase === 'handOver');
      const idx = retryIndex(st);
      bRetry.disabled = idx < 0;
      bRetry.hidden = S().allowUndo === false;
    }
    if (shared) paintNext();
    paintStrip();
    paintUpper();
    paintGlance();
  }

  /** The countdown ring on the Next hand button (a shared table: beside its line): run for `ms`, or stop. */
  function runRing(ms) {
    if (ms > 0) {
      cd.hidden = false;
      cd.style.setProperty('--cd', `${ms}ms`);
      cd.classList.remove('run');
      void cd.offsetWidth;
      cd.classList.add('run');
    } else {
      cd.hidden = true;
      cd.classList.remove('run');
    }
  }

  /**
   * A shared table: the line between two hands, from what the room says now (nextDealNote). Painted with every
   * render, so it follows the room when a deal fails for lack of players, the host pauses or the page comes back.
   * Nothing before the table has shown the end of the hand (this row is already up while a showdown plays), and
   * nothing once the table has closed for this player.
   */
  function paintNext() {
    const on = mode === 'between' && !!state && handShown(state) && !(controller.net && controller.net.status === 'closed');
    const at = on && controller.nextDealAt ? controller.nextDealAt : null;
    const info = controller.info || {};
    const n = on ? nextDealNote({ paused: !!controller.serverPaused, waiting: !!info.waiting, host: !!features.host, left: at ? at - performance.now() : null }) : { text: '', ms: 0 };
    if (n.ms > 0 && ringFor === at) return; // this countdown is running: its line stays as it was written
    ringFor = n.ms > 0 ? at : null;
    const line = mpNext.querySelector('.mp-next-text');
    if (line.textContent !== n.text) line.textContent = n.text;
    runRing(n.ms);
  }

  function retryIndex(st) {
    const c = controller;
    if (!c || !st) return -1;
    const ds = c.decisions || [];
    const first = ds.findIndex((d) => d.handNumber === st.handNumber);
    return first >= 0 && c.canRetry(first) ? first : -1;
  }

  function showCardsOn() {
    const v = controller && controller.settings ? controller.settings.showBotCards : null;
    return v === true || (v == null && state && state.spectating);
  }

  function speedName(s) {
    return { realistic: 'Realistic', normal: 'Normal', fast: 'Fast', instant: 'Instant' }[s] || 'Normal';
  }

  function paintSpectator() {
    if (shared) {
      const info = controller && controller.info;
      const open = !!(info && !info.over && (info.mode === 'cash' || !info.started) && info.seats.some((x) => x.kind === 'open'));
      spTake.hidden = !open;
      spNote.textContent = open ? 'A seat is open: take it to play.' : info && info.over ? 'The game is over.' : 'You are watching this table.';
      return;
    }
    const paused = !!(state && state.paused);
    clear(spPause).append(el('span', { html: paused ? ICON.play : ICON.pause }), paused ? 'Resume' : 'Pause', el('kbd.hint', {}, 'P'));
    const on = showCardsOn();
    clear(spCards).append(el('span', { html: ICON.eye }), on ? 'Cards shown' : 'Cards hidden');
    spCards.classList.toggle('on', on);
    spCards.setAttribute('aria-pressed', String(on));
  }

  // ------------------------------------------------------------------ public API

  const api = {
    render(st) {
      try {
        render(st);
      } catch (err) {
        console.error('[controls] render failed:', err);
      }
    },

    heroTurn(v, L) {
      try {
        decisionSeq++;
        view = v;
        legal = L;
        lastAdvice = null;
        lastGrade = null;
        state = controller.tableState();
        jamFold = jamFoldSpot(v, L);
        disarm();
        setMode('act');
        guard();
        paintActButtons();
        setupSizing();
        paintStrip();
        paintUpper();
        paintGlance();
        // UI-level pre-action 'Call X' (exact price)
        if (preCall) {
          const pc = preCall;
          preCall = null;
          if (L.toCall > 0 && L.toCall === pc.amount) {
            pMid.classList.add('fired');
            const seq = decisionSeq;
            setTimeout(() => {
              pMid.classList.remove('fired');
              if (seq === decisionSeq && mode === 'act') controller.act({ type: 'call' }, { pre: true });
            }, 150);
          } else call('toast', 'Pre-selected call cleared: the price changed.', 'info');
        }
      } catch (err) {
        console.error('[controls] heroTurn failed:', err);
      }
    },

    advice(advice, seat) {
      if (!state || seat !== state.heroSeat) return;
      lastAdvice = advice;
      paintGlance();
    },

    graded(decision) {
      if (decision && decision.grade) {
        lastGrade = decision.grade;
        lastGradeExact = hudMod.lossIsExact(decision);
        gradeShowUntil = performance.now() + 2000;
        setTimeout(paintGlance, 2050);
      }
      if (decision && decision.pre) {
        const b = decision.chosen && decision.chosen.type === 'fold' ? pCheckFold : decision.chosen && decision.chosen.type === 'call' ? pCallAny : pMid;
        b.classList.add('fired');
        setTimeout(() => b.classList.remove('fired'), 160);
      }
      paintGlance();
    },

    handEnd(st) {
      render(st);
    },

    /**
     * Auto-deal countdown on the Next hand button (ms), or null to stop. A shared table has no countdown of its own:
     * the room deals, and the line between two hands says what the room is doing (paintNext).
     */
    setCountdown(ms, note = '') {
      if (shared) return paintNext();
      runRing(ms);
      dealNext.title = note || 'Deal the next hand (Space)';
    },

    /** Keyboard actions routed from app.js. Returns true when handled. */
    key(id, e = {}) {
      if (mode === 'act') {
        switch (id) {
          case 'fold':
            return doAct('fold');
          case 'passive':
            return doAct('passive');
          case 'check':
            return doAct('check');
          case 'raise':
            return doAct('raise', 'key-r');
          case 'confirm':
            if (armed === 'confirm' || armed === 'allin' || allinSelected) return doAct('raise', 'enter');
            if (legal && legal.canRaise && S().confirmBets) return doAct('raise', 'enter');
            return false;
          case 'allin':
            if (jamFold) return doAct('raise', 'key-r');
            selectAllIn();
            return true;
          case 'min':
            if (legal && legal.canRaise) setSize(legal.minRaiseTo, 'preset');
            return true;
          case 'preset': {
            const p = presets[e.index - 1];
            if (p) setSize(p.to, 'preset');
            return true;
          }
          case 'sizeUp':
            stepSize(1, e);
            return true;
          case 'sizeDown':
            stepSize(-1, e);
            return true;
          case 'jam':
            if (performance.now() < guardUntil) return false; // the same misclick guard as every dock action
            if (jamFold && jamFold.facingJam) return doAct('passive'); // J calls the jam
            if (legal && legal.canRaise) {
              allinSelected = true;
              setSize(legal.maxRaiseTo, 'allin');
              return act({ type: 'raise', amount: legal.maxRaiseTo });
            }
            return doAct('passive');
          default:
            return false;
        }
      }
      if (mode === 'pre') {
        // a second F / C pressed right after acting is not a pre-selection for the next turn
        if ((id === 'fold' || id === 'passive' || id === 'check') && performance.now() < swapGuardUntil) return true;
        if (id === 'fold') {
          togglePre('checkFold');
          return true;
        }
        if (id === 'passive') {
          togglePre(heroToCall(state) > 0 ? 'call' : 'check');
          return true;
        }
        if (id === 'check' && heroToCall(state) === 0) {
          togglePre('check');
          return true;
        }
      }
      return false;
    },

    /** Replay mode: show the replay controls in the dock (node) or restore the normal dock (null). */
    setReplay(node) {
      replayNode = node || null;
      clear(replayRow);
      if (node) replayRow.append(node);
      render(node && state ? state : controller.tableState());
    },

    applySettings() {
      document.body.classList.toggle('no-key-hints', S().showKeyHints === false);
      if (state) {
        render(state);
        if (mode === 'act') {
          paintActButtons();
          if (legal && legal.canRaise) {
            paintUnit();
            sizeInput.value = inputText(size);
            paintReadout();
          }
        }
      }
    },

    disarm() {
      return disarm();
    },

    get mode() {
      return mode;
    },

    get size() {
      return size;
    },
  };

  try {
    matchMedia(PHONE).addEventListener('change', () => {
      disarm();
      paintUpper();
    });
  } catch {
    /* ignore */
  }
  setMode('idle');
  api.applySettings();
  return api;
}

function ordinal(n) {
  const sfx = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (sfx[(v - 20) % 10] || sfx[v] || sfx[0]);
}
