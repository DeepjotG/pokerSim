// Coach & Stats overlay: the toggleable panel (key O) with the coach, the numbers behind the spot, ranges,
// opponent stats, the hand review, session results and tournament (ICM) figures.
//
// Interface (app.js):
//   mountOverlay({ root, controller, getSettings, setSettings, actions, onUnseenChange })
//     -> { open(on), toggle(), isOpen(), setTab(id, opts?), hint(), refresh(), setSnap(snap), destroy() }
//   root: the <aside id="overlay">. Closed = root.hidden + no body class; open = body.overlay-open.
//   actions: { replayHand(handNumber, eventIndex?), undo(), retryFrom(index), newGame() } (all optional).
//   onUnseenChange(bool): unseen feedback (graded decisions / finished hands not looked at yet) -> dot on #btn-coach.
//   setTab(id, { open = true, seat, hand, persist = true }): id in TAB_IDS; seat focuses a Players card, hand selects
//     a hand in Review. hint(): reveals the coach for the current decision (Spot tab, or a popover above the dock
//     when the overlay is closed) and calls controller.markHint().
//
// Layout contract (css/overlay.css + the app grid in css/styles.css):
//   desktop (not SHEET_QUERY): root is a drawer in the app grid's overlay column; the overlay styles only its content.
//   phone / tablet portrait (SHEET_QUERY): root gets class .ov-sheet and becomes a fixed bottom sheet sitting on top
//     of #drill / #dock, with snap points Peek (56 px) / Half (55% of the stage, less if the table would lose its
//     usable felt; a short phone opens at Peek) / Full (whole stage, with a mini-bar
//     of board, hero cards, pot and price). While open it publishes --ov-sheet-h on <html> and
//     body[data-ov-sheet="peek|half|full"], so the table can shrink the felt into the space left.
// Behaviour: lazy (only the visible tab renders, coalesced in requestAnimationFrame; equities computed in idle time),
//   coach timing (settings.coachTiming live | afterAct | afterHand | off: hidden advice is blurred with 'Show hint
//   (G)'), follow-my-turn pin (settings.followTurn), Esc closes while focus is inside, grade/advice rendered
//   defensively (any Advice field may be missing). Also listens on document for 'sizechange' (dock bet size ->
//   EV(bet) tile), 'hud-open-player' and 'hud-open-spot' (HUD badge / glance line clicks).

import { el, clear } from './dom.js';
import { fmtNum, fmtSigned, fmtAmt, fmtSignedAmt, fmtPct, actionText, TIER_LABELS, SOURCE_TEXT } from './format.js';
import { avatarEl } from './avatar.js';
import { lineChart } from './charts.js';
import * as store from './store.js';
import { icon, miniCards, mixBar, gradeChip, ciBar, tierChip, actionLabel, actionKind, evText, evBBOf, num, sortActions, styleRead, exploitTips, heroTargets, hintsLocked as hintsLockedFor, lossOf, shownDecisions } from './hud.js';
import { rangeGrid, rangeStats, rangeSummary, classOf } from './heatmap.js';
import { createReview } from './review.js';
import { shownState } from './shown.js';
import { minStripHeight } from './table.js';
import { payoutsFor } from '../game/session.js';
import { icmEquity, bubbleFactor } from '../strategy/icm.js';
import { findOuts, ruleOf2And4 } from '../core/odds.js';
import { calcEquity, quickEquity } from '../core/equity.js';
import { rangeCombos, ALL_CLASSES } from '../core/ranges.js';
import { RNG } from '../core/rng.js';
import { HAND_NAMES } from '../core/evaluator.js';

const TABS = [
  { id: 'spot', label: 'Spot', title: 'The current decision' },
  { id: 'ranges', label: 'Ranges', title: 'Estimated ranges' },
  { id: 'players', label: 'Players', title: 'Opponent stats' },
  { id: 'review', label: 'Review', title: 'Hand review and history' },
  { id: 'session', label: 'Session', title: 'Session results' },
  { id: 'tournament', label: 'SNG', title: 'Tournament: levels, payouts, ICM' },
];
export const TAB_IDS = TABS.map((t) => t.id);

/**
 * avatarEl() options for a player (pure). While bot types are hidden (Mystery) a bot gets the grey '?' avatar: no tier
 * ring and no disc colour keyed by its catalogue id (two bots of one type would share it).
 */
export function seatAvatar(name, def, reveal, size) {
  return { name, key: reveal && def ? def.id : name, tier: reveal && def ? def.tier : null, hidden: !reveal && !!def, size };
}
export const SHEET_QUERY = '(max-width: 640px), (max-width: 1023px) and (orientation: portrait)';
const SNAPS = ['peek', 'half', 'full'];
const SNAP_LABEL = { peek: 'Peek', half: 'Half', full: 'Full' };
const PEEK_H = 56;

/**
 * Height of the phone sheet at Half: 55% of the room between the top bar and the dock, but no taller than what leaves
 * the table a usable felt (table.js minStripHeight: on a phone, its portrait layout; in a shorter strip the felt turns
 * into a landscape oval about half as tall, where the hero's cards cover the board). Never below PEEK_H + 140. Pure.
 */
export function halfSheetHeight(avail, stageWidth) {
  return Math.floor(Math.max(PEEK_H + 140, Math.min(avail * 0.55, avail - minStripHeight(stageWidth))));
}

/** Whether the table keeps a usable felt above a Half sheet (not on short phones such as 375x667). Pure. */
export function halfFits(avail, stageWidth) {
  return avail - halfSheetHeight(avail, stageWidth) >= minStripHeight(stageWidth);
}

const GOOD = new Set(['best', 'in-mix', 'fine']);
const BAD = new Set(['inaccuracy', 'mistake', 'blunder']);
const GRADE_ORDER = ['best', 'in-mix', 'fine', 'inaccuracy', 'mistake', 'blunder'];
const LEAK_MIN = 10; // graded decisions before the Session tab shows the leak finder
const PLAYER_TAGS = [
  { id: 'red', label: 'Red' },
  { id: 'orange', label: 'Orange' },
  { id: 'yellow', label: 'Yellow' },
  { id: 'green', label: 'Green' },
  { id: 'blue', label: 'Blue' },
  { id: 'purple', label: 'Purple' },
];

const STAT_LABELS = {
  vpip: 'VPIP',
  pfr: 'PFR',
  rfi: 'Raise first in',
  limp: 'Limp',
  threeBet: '3-bet',
  foldTo3Bet: 'Fold to 3-bet',
  fourBet: '4-bet',
  steal: 'Steal',
  foldToSteal: 'Fold to steal',
  cbet: 'C-bet',
  foldToCbet: 'Fold to c-bet',
  donk: 'Donk bet',
  checkRaise: 'Check-raise',
  wtsd: 'WTSD',
  wsd: 'W$SD',
  wwsf: 'WWSF',
  ftb: 'Fold to bet',
  af: 'AF',
  afq: 'AFq',
  riverBluffShare: 'River bets shown as bluffs',
};
const STAT_HELP = {
  vpip: 'Voluntarily put money in preflop (calls and raises, not blinds)',
  pfr: 'Raised preflop',
  rfi: 'Raised when the pot was unopened',
  limp: 'Just called when the pot was unopened',
  threeBet: 'Re-raised facing one raise preflop',
  foldTo3Bet: 'Folded to a 3-bet after opening',
  fourBet: 'Re-raised facing a 3-bet',
  steal: 'Raised first in from CO, BTN or SB',
  foldToSteal: 'Folded the blinds to a steal attempt',
  cbet: 'Bet the flop as the preflop raiser',
  foldToCbet: 'Folded to a flop continuation bet',
  donk: 'Bet into the preflop raiser on the flop',
  checkRaise: 'Check-raised when given the chance',
  wtsd: 'Went to showdown after seeing the flop',
  wsd: 'Won money at showdown',
  wwsf: 'Won money after seeing the flop',
  ftb: 'Folded to a postflop bet or raise',
  af: 'Aggression factor: postflop (bets + raises) / calls',
  afq: 'Aggression frequency: postflop (bets + raises) / all actions',
  riverBluffShare: 'Of the river bets this player showed down, the share that were bluffs',
};
const KEY_STATS = ['vpip', 'pfr', 'threeBet', 'foldToCbet', 'wtsd', 'af'];
const MORE_STATS = ['rfi', 'limp', 'foldTo3Bet', 'fourBet', 'steal', 'foldToSteal', 'cbet', 'donk', 'checkRaise', 'afq', 'wsd', 'wwsf', 'ftb'];
const TARGET_HINT = {
  vpip: ['play more hands', 'play fewer hands'],
  pfr: ['raise more often preflop', 'raise less often preflop'],
  threeBet: ['3-bet more', '3-bet less'],
  foldToCbet: ['fold less to c-bets', 'defend less vs c-bets'],
  wtsd: ['call down more often', 'call down less often'],
  af: ['bet and raise more after the flop', 'call a bit more, bluff less'],
};
const SOURCE_SHORT = { NASH_HU: 'Nash', JAMFOLD_APPROX: 'Jam/fold approx.', CHART: 'Charts', HEURISTIC: 'Approx.', RIVER_SOLVER: 'River solver', EXPLOIT: 'Exploit' };
const SOURCE_MORE = {
  NASH_HU: 'Exact for the heads-up game where the small blind may only jam or fold and the big blind only call or fold (chip EV, no ICM). Real hands allow other actions.',
  JAMFOLD_APPROX: 'Several players: jam/fold ranges are estimated, not solved.',
  CHART: 'Preflop ranges come from position charts. Frequencies and EVs are approximations, not solver output.',
  HEURISTIC: 'A model: equity against estimated ranges, board texture, position and pot odds. EVs are estimates (est.).',
  RIVER_SOLVER: 'A small river game solved on estimated ranges; it is only as good as those ranges.',
  EXPLOIT: 'Adjusted to the observed stats of the opponents; the evidence (stat, interval, sample size) is listed.',
};
const REASON_KIND = { chart: 'Chart', range: 'Range', board: 'Board', hand: 'Hand', math: 'Math', blockers: 'Blockers', exploit: 'Exploit', jam: 'Jam' };

const guard = (fn) => {
  try {
    return fn();
  } catch (err) {
    console.error('[overlay]', err);
    return undefined;
  }
};
const idle = (fn) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(fn, { timeout: 700 }) : setTimeout(fn, 40));
const P = (s) => (s && s.n > 0 && Number.isFinite(s.p) ? s.p : null);
/** Number with a real minus sign ('−0.4'). */
const sNum = (x, d = 1) => fmtNum(x, d).replace(/^-/, '−');

function emptyState(title, text, ...extra) {
  return el('div.ov-empty', {}, el('p.ov-empty-t', {}, title), text ? el('p.ov-empty-s', {}, text) : null, ...extra);
}

function section(title, cls, ...children) {
  return el(`section.ov-sec${cls ? '.' + cls : ''}`, {}, title ? el('h3.ov-h', {}, title) : null, ...children);
}

function btn(label, onclick, { cls = '', ic = null, title = '', kbd = '' } = {}) {
  return el(`button.ov-btn${cls ? '.' + cls : ''}`, { type: 'button', title: title || null, onclick }, ic ? icon(ic, { size: 14 }) : null, el('span', {}, label), kbd ? el('kbd', {}, kbd) : null);
}

const EV_CONFLICT = /^The one-step EV estimate prefers /; // advisor.js: its own explanation of a Best / Highest EV gap
const evFamily = (a) => (!a ? '' : a.type === 'fold' ? 'fold' : a.type === 'check' || a.type === 'call' ? 'passive' : 'aggressive');

/**
 * Why the coach's most frequent play is not the action with the highest estimated EV: one sentence shown right under
 * the 'Highest EV' line, so the two never stand side by side unexplained (pure). The advisor's own explanation when it
 * gave one; else what the two numbers are (a strategy for the whole range against a one-step estimate for this hand).
 */
export function evGapNote(adv, top, bestEv) {
  const own = (adv && Array.isArray(adv.warnings) ? adv.warnings : []).find((w) => typeof w === 'string' && EV_CONFLICT.test(w));
  if (own) return own;
  const lo = num(bestEv && bestEv.evLow);
  const hi = num(top && top.evHigh);
  if (lo !== null && hi !== null && lo <= hi) return 'Within the estimate’s uncertainty: the EV ranges of the two actions overlap, so the gap is no reason to deviate.';
  const src = (adv && (adv.baseSource || adv.source)) || '';
  const preflop = !!adv && (adv.street || (adv.spot && adv.spot.street)) === 'preflop';
  if (src === 'NASH_HU' || src === 'JAMFOLD_APPROX') return 'The jam-or-fold solution is the guide here: an action outside that game only gets a rough EV estimate.';
  if (src === 'CHART') return 'The chart comes from solver outputs, while the EV column is a one-step estimate that ignores later streets and simplifies the replies, so the chart is the better guide.';
  if (evFamily(top) === evFamily(bestEv) && evFamily(top) === 'aggressive') return 'Both are bets: the strategy uses one size for its whole range, while the estimate prices each size for this hand alone.';
  return preflop
    ? 'The strategy plays a range, and the estimate prices this hand alone with simplified replies.'
    : 'The range strategy mixes some hands into each action to stay balanced (bluffs, traps), while the estimate prices this hand alone against simplified replies.';
}

/**
 * The stack behind the coach's SPR, in big blinds (pure). The coach divides the effective stack still behind by the
 * pot with this street's bets in it (postflop.js streetContext), so the effective stack, which still counts chips bet
 * this street, does not divide out to the SPR when there is a bet (COACH-15). Uses the coach's own figure when it gives
 * one (keyNumbers.effBehindBB), else SPR × pot, which is that figure by construction.
 */
export function sprBehindBB({ spr = null, potBB = null, behindBB = null } = {}) {
  if (Number.isFinite(behindBB)) return Math.max(0, behindBB);
  if (!Number.isFinite(spr) || !Number.isFinite(potBB) || potBB <= 0) return null;
  return Math.max(0, spr * potBB);
}

/**
 * The 'How computed' line for the SPR: the stack and pot it shows divide out to the SPR it shows (pure). With chips
 * already bet this street (the stack behind is less than the effective stack) it says where they went.
 */
export function sprHowLine({ spr, potBB, behindBB, effBB = null }) {
  const bets = Number.isFinite(effBB) && effBB - behindBB > 0.05;
  return `SPR: effective stack behind ${fmtNum(behindBB, 1)} bb ÷ pot ${fmtNum(potBB, 1)} bb = ${fmtNum(spr, 1)}${bets ? ` (this street's bets count in the pot, not in the ${fmtNum(effBB, 1)} bb effective stack)` : ''}.`;
}

/**
 * The coach's own equity against one villain's range, when the advice has it (pure): a per-villain figure if the coach
 * gives one (ranges.villains[].equity), else, with a single opponent after the flop, the Spot tab's equity, which is
 * against exactly that range, combo by combo (the same read or baseline range the grid shows). Null otherwise: the
 * Ranges tab then can only recompute it from the 13×13 grid, which averages each hand class (COACH-10).
 */
export function coachRangeEquity(adv, villain) {
  if (!adv || !villain) return null;
  const own = num(villain.equity);
  if (own !== null) return own;
  const vs = adv.ranges && Array.isArray(adv.ranges.villains) ? adv.ranges.villains : [];
  const street = adv.street || (adv.spot && adv.spot.street) || '';
  if (!street || street === 'preflop' || vs.length !== 1 || !vs[0] || vs[0].seat !== villain.seat) return null;
  return num(adv.hand && adv.hand.equity ? adv.hand.equity.vsRange : null);
}

/** The Ranges tab's equity line: the coach's figure as is, a recomputation from the grid marked as approximate (pure). */
export function rangeEquityText(eq, approx) {
  if (eq === undefined) return 'Your equity vs this range: …';
  if (eq === null || !Number.isFinite(eq)) return '';
  return approx ? `Your equity vs this range: ~${fmtPct(eq)} (approx., hand-class averages)` : `Your equity vs this range: ${fmtPct(eq)}`;
}

/** Practice numbers for the Session tab (pure). EV lost counts only plays outside the coach's mix (hud.js lossOf). */
export function practiceStats(decisions, hands) {
  const graded = (decisions || []).filter((d) => d && d.grade && d.grade.grade);
  const counts = {};
  let lost = 0;
  let good = 0;
  for (const d of graded) {
    counts[d.grade.grade] = (counts[d.grade.grade] || 0) + 1;
    if (GOOD.has(d.grade.grade)) good++;
    lost += lossOf(d.grade) || 0; // plays inside the coach's mix lose nothing
  }
  return { graded: graded.length, good, accuracy: graded.length ? good / graded.length : null, lostBB: lost, lostPer100: hands > 0 ? (lost / hands) * 100 : null, counts };
}

/**
 * Where the hand of a decision stands for the Session tab's links to the Review (pure):
 *   'kept'     in the hand history: the Review shows it
 *   'live'     the hand being played, not in the history yet (it enters when it ends): the Review shows its live log
 *   'dropped'  older than the oldest kept hand: only the latest hands are kept
 *   'missing'  neither: a hole in the history (a shared table: the connection was lost and the end of the hand never
 *              came). The Review cannot show such a hand, so it gets no link.
 * history: the session's kept records, oldest first; liveNumber: the hand on the table while the Review shows its live
 * log (until it is over and the table has shown it), else null.
 */
export function handPlace(handNumber, history, liveNumber = null) {
  const hist = Array.isArray(history) ? history : [];
  if (hist.some((r) => r && r.number === handNumber)) return 'kept';
  if (liveNumber !== null && handNumber === liveNumber) return 'live';
  return hist.length > 0 && hist[0] && handNumber < hist[0].number ? 'dropped' : 'missing';
}

/**
 * One row of the Watch bots leaderboard (pure): the result and the rate, signed the same way, and the colour of the
 * result as shown (a result that rounds to zero is neither). wr = tracker.winrate(i). The rate shows from hand 2 on.
 */
export function leaderboardResult(wr) {
  const w = wr || {};
  const net = fmtSigned(w.netBB || 0, 1);
  return { net: `${net} bb`, tone: net[0] === '+' ? 'pos' : net[0] === '−' ? 'neg' : 'zero', rate: w.hands > 1 ? `${fmtSigned(w.bb100, 0)} bb/100` : '' };
}

/**
 * Paced repaints: run(key, ms, fn) runs fn at most once every `ms` per key, and once more after a burst of calls (a
 * trailing timer), so the last update of a burst is never left unpainted until the next one comes. stop() cancels the
 * pending trailing runs. The clock and the timers are parameters for the tests.
 */
export function makePacer(now = () => performance.now(), setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (t) => clearTimeout(t)) {
  const last = {};
  const timer = {};
  return {
    run(key, ms, fn) {
      const wait = ms - (now() - (last[key] ?? -Infinity));
      if (wait <= 0) {
        last[key] = now();
        fn();
      } else if (!timer[key]) {
        timer[key] = setTimer(() => {
          timer[key] = null;
          last[key] = now();
          fn();
        }, wait);
      }
    },
    stop() {
      for (const k of Object.keys(timer)) {
        if (timer[k]) clearTimer(timer[k]);
        timer[k] = null;
      }
    },
  };
}

/** Approximate profit of `hero` from each opponent: each pot's result split by who paid / who collected (pure). */
export function profitByOpponent(history, hero) {
  const out = new Map();
  if (!Array.isArray(history) || hero == null || hero < 0) return out;
  for (const r of history) {
    const net = r && r.result && r.result.net;
    const bb = r && r.bigBlind;
    if (!net || !bb) continue;
    const h = net[hero];
    if (!h) continue;
    const others = net.map((x, i) => ({ i, x })).filter((o) => o.i !== hero && (h > 0 ? o.x < 0 : o.x > 0));
    const tot = others.reduce((s, o) => s + Math.abs(o.x), 0);
    if (!tot) continue;
    for (const o of others) out.set(o.i, (out.get(o.i) || 0) + (h * (Math.abs(o.x) / tot)) / bb);
  }
  return out;
}

const LEAK_STREET = { preflop: 'Preflop', flop: 'Flop', turn: 'Turn', river: 'River' };

/**
 * Spot family of a graded decision: 'preflop|unopened', 'preflop|raised', '<street>|facing', '<street>|first'.
 * Preflop, the price tells a raise apart from blinds and limps: the BB faces a raise whenever it has anything to call,
 * the SB when the price is above the rest of a big blind, anyone else when it is above a big blind.
 */
export function spotFamily(d) {
  const street = d && LEAK_STREET[d.street] ? d.street : 'preflop';
  const toCall = num(d && d.toCall) ?? 0;
  if (street !== 'preflop') return `${street}|${toCall > 0 ? 'facing' : 'first'}`;
  const bb = num(d && d.bigBlind) || 0;
  const pos = d && d.position;
  const limit = pos === 'BB' ? 0 : pos === 'SB' ? bb / 2 : bb;
  return `preflop|${toCall > limit + 1e-9 ? 'raised' : 'unopened'}`;
}

/** Readable label of a spotFamily() key. */
export function spotFamilyLabel(key) {
  const [street, kind] = String(key).split('|');
  const st = LEAK_STREET[street] || 'Preflop';
  const what = { unopened: 'unopened or limped', raised: 'facing a raise', facing: 'facing a bet', first: 'no bet yet' }[kind] || '';
  return what ? `${st}, ${what}` : st;
}

/**
 * Leak finder (pure): graded decisions grouped by spot family (by = 'spot') or position (by = 'position'), with the
 * EV lost (bb, est.), decisions and errors (inaccuracy or worse) per group, largest EV lost first.
 */
export function leakTable(decisions, by = 'spot') {
  const groups = new Map();
  for (const d of decisions || []) {
    if (!d || !d.grade || !d.grade.grade) continue;
    const key = by === 'position' ? (typeof d.position === 'string' && d.position ? d.position : '?') : spotFamily(d);
    const g = groups.get(key) || { key, label: by === 'position' ? key : spotFamilyLabel(key), lostBB: 0, n: 0, bad: 0 };
    g.n++;
    g.lostBB += lossOf(d.grade) || 0; // plays inside the coach's mix lose nothing
    if (BAD.has(d.grade.grade)) g.bad++;
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.lostBB - a.lostBB || b.bad - a.bad || b.n - a.n);
}

export function mountOverlay({ root, controller, getSettings, setSettings, actions = {}, onUnseenChange = () => {} }) {
  const C = controller;
  const settings = () => {
    try {
      return getSettings() || {};
    } catch {
      return {};
    }
  };
  const save = (patch) => {
    try {
      if (setSettings) setSettings(patch);
    } catch (err) {
      console.error('[overlay] setSettings failed', err);
    }
  };
  const act = (name, ...args) => {
    const fn = actions && actions[name];
    if (typeof fn === 'function') return guard(() => fn(...args));
    return undefined;
  };

  const init = settings();
  const st = {
    open: false,
    tab: TAB_IDS.includes(init.overlayTab) ? init.overlayTab : 'spot',
    sheet: false,
    snap: SNAPS.includes(store.load('overlaySheet', 'half')) ? store.load('overlaySheet', 'half') : 'half',
    advice: null,
    adviceKey: '',
    adviceSeat: -1,
    revealed: new Set(),
    sizeTo: null,
    sizeKey: '',
    unseen: false,
    focusSeat: null,
    howOpen: false,
    dirty: new Set(TAB_IDS),
    scroll: {},
    liveEq: null,
    rangeEq: new WeakMap(),
    charts: [],
    notesTimer: 0,
  };

  // ------------------------------------------------------------------ DOM shell

  clear(root);
  root.classList.add('ov-root');
  root.setAttribute('aria-label', 'Coach and stats');
  if (!root.hasAttribute('tabindex')) root.tabIndex = -1;

  const pinBtns = [];
  const mkPin = (withText) => {
    const b = el('button.ov-iconbtn.ov-pin', { type: 'button', title: 'Follow my turn: jump to the Spot tab when it is your turn', 'aria-label': 'Follow my turn' }, icon('pin'), withText ? el('span.ov-pin-tx', {}, 'Follow turn') : null);
    b.addEventListener('click', () => {
      const v = !(settings().followTurn !== false);
      save({ followTurn: v });
      syncPins(v);
    });
    pinBtns.push(b);
    return b;
  };
  const syncPins = (v = settings().followTurn !== false) => pinBtns.forEach((b) => b.setAttribute('aria-pressed', v ? 'true' : 'false'));
  const mkClose = () => el('button.ov-iconbtn.ov-close', { type: 'button', 'aria-label': 'Close Coach & Stats (Esc)', title: 'Close (Esc)', onclick: () => api.open(false) }, icon('close'));

  const grip = el('button.ov-grip', { type: 'button', 'aria-label': 'Panel size' }, el('span.ov-grip-bar'));
  const handle = el('div.ov-handle', {}, mkPin(false), grip, mkClose());
  const peek = el('div.ov-peek');
  const mini = el('div.ov-mini', { 'aria-label': 'Table summary' });
  const tabsEl = el('div.ov-tabs', { role: 'tablist', 'aria-label': 'Coach and stats sections' });
  const tabBtns = {};
  const panels = {};
  for (const t of TABS) {
    const b = el(
      'button.ov-tab',
      { type: 'button', role: 'tab', id: `ov-tab-${t.id}`, 'data-tab': t.id, 'aria-controls': `ov-panel-${t.id}`, 'aria-selected': 'false', tabindex: '-1', title: t.title },
      el('span', {}, t.label),
      el('span.ov-tab-dot', { 'aria-hidden': 'true' }),
    );
    b.addEventListener('click', () => api.setTab(t.id));
    tabBtns[t.id] = b;
    tabsEl.append(b);
    panels[t.id] = el('section.ov-panel', { role: 'tabpanel', id: `ov-panel-${t.id}`, 'aria-labelledby': `ov-tab-${t.id}`, tabindex: '0', hidden: true });
  }
  const head = el('header.ov-head', {}, el('div.ov-head-top', {}, el('h2.ov-title', {}, 'Coach & Stats'), el('div.ov-head-actions', {}, mkPin(true), mkClose())), tabsEl);
  const body = el('div.ov-body', {}, ...Object.values(panels));
  const shell = el('div.ov-shell', {}, handle, peek, mini, head, body);
  root.append(shell);
  syncPins();

  tabsEl.addEventListener('keydown', (e) => {
    const vis = TABS.filter((t) => !tabBtns[t.id].hidden).map((t) => t.id);
    const i = vis.indexOf(st.tab);
    let j = -1;
    if (e.key === 'ArrowRight') j = (i + 1) % vis.length;
    else if (e.key === 'ArrowLeft') j = (i - 1 + vis.length) % vis.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = vis.length - 1;
    if (j < 0) return;
    e.preventDefault();
    api.setTab(vis[j]);
    tabBtns[vis[j]].focus();
  });

  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && st.open) {
      e.preventDefault();
      e.stopPropagation();
      api.open(false);
      const b = document.getElementById('btn-coach');
      if (b) b.focus();
    }
  });

  peek.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    setSnap('half');
  });

  // ------------------------------------------------------------------ session helpers

  const S = () => C.session;
  const isSng = () => !!S() && S().mode === 'tournament';
  // while the table still deals a run-out or shows the hand down, the overlay shows the hand as it stood when the
  // betting ended (shown.js): no result, no run-out cards, no stats that already count the hand
  const settledNow = () => C.settled !== false;
  const viewState = () => shownState(C.tableState());
  const handOverNow = () => {
    const s = S();
    return !!s && !!s.hand && s.isHandOver() && settledNow();
  };
  const heroTurnNow = () => {
    const s = S();
    return !!s && s.hero >= 0 && !s.isHandOver() && s.isHumanTurn();
  };
  const curKey = () => {
    const s = S();
    if (!s || !s.hand) return '';
    return `${s.hand.number}|${s.hand.events.length}|${s.toAct}`;
  };
  const currentAdvice = () => (st.adviceKey && st.adviceKey === curKey() ? st.advice : null);
  const handDecisions = (n) => C.decisions.filter((d) => d.handNumber === n);
  const coachTiming = () => {
    const t = settings().coachTiming;
    return ['live', 'afterAct', 'afterHand', 'off'].includes(t) ? t : 'live';
  };
  // the coach's answer (mix, best action, EVs) shows live only; the numbers behind it (equity vs ranges, ranges) also
  // show under 'After I act' (decide with the facts, then see the coach); After the hand / Off hide both until a hint
  const coachVisibleNow = () => coachTiming() === 'live' || st.revealed.has(curKey());
  const numbersVisibleNow = () => coachTiming() === 'live' || coachTiming() === 'afterAct' || st.revealed.has(curKey());
  const gradeVisible = (handOver) => {
    const t = coachTiming();
    return t === 'live' || t === 'afterAct' || handOver;
  };
  const unitsOf = () => (settings().units === 'chips' ? 'chips' : 'bb');
  const nameOf = (seat) => {
    const s = S();
    return s && s.game.players[seat] ? s.game.players[seat].name : `Seat ${seat + 1}`;
  };
  const revealTypes = () => !(settings().hideBotTypes || (C.settings && C.settings.hideBotTypes)) || (!!S() && S().over && settledNow());
  // Exam preset: no hints and no switching the coach to Live mid-hand (app.js locks the same in Settings)
  const hintsLocked = () => hintsLockedFor(settings(), C.spectating);

  function ensureAdvice() {
    if (!heroTurnNow() || currentAdvice()) return;
    requestAnimationFrame(() =>
      guard(() => {
        if (!heroTurnNow() || currentAdvice()) return;
        const a = C.currentAdvice();
        if (a) {
          st.advice = a;
          st.adviceKey = curKey();
          st.adviceSeat = S().hero;
          invalidate('spot', 'ranges');
        }
      }),
    );
  }

  function recomputeAdvice() {
    C.invalidateAdvice();
    st.advice = null;
    st.adviceKey = '';
    if (heroTurnNow()) {
      const a = C.currentAdvice();
      if (a) {
        st.advice = a;
        st.adviceKey = curKey();
      }
    }
  }

  // ------------------------------------------------------------------ open / tabs / sheet

  const mq = typeof matchMedia === 'function' ? matchMedia(SHEET_QUERY) : null;

  function applyMode() {
    st.sheet = !!(mq && mq.matches);
    root.classList.toggle('ov-sheet', st.sheet);
    root.classList.toggle('ov-drawer', !st.sheet);
    root.setAttribute('role', st.sheet ? 'dialog' : 'complementary');
    if (st.sheet) root.setAttribute('aria-modal', 'false');
    else root.removeAttribute('aria-modal');
    applyGeometry();
    invalidate(st.tab);
  }

  function anchorTop() {
    let top = window.innerHeight;
    for (const id of ['drill', 'dock']) {
      const n = document.getElementById(id);
      if (!n || n.hidden) continue;
      const r = n.getBoundingClientRect();
      if (r.height > 0 && r.top < top) top = r.top;
    }
    return Math.max(0, top);
  }

  function stageTop() {
    const t = document.getElementById('topbar');
    if (!t || t.hidden) return 0;
    const r = t.getBoundingClientRect();
    return r.height > 0 ? Math.max(0, r.bottom) : 0;
  }

  const sheetAvail = () => Math.max(PEEK_H + 60, anchorTop() - stageTop());
  const stageWidth = () => {
    const stage = document.getElementById('stage');
    const w = stage ? stage.getBoundingClientRect().width : 0;
    return w > 0 ? w : window.innerWidth;
  };

  function sheetHeight(snap) {
    const avail = sheetAvail();
    if (snap === 'peek') return PEEK_H;
    if (snap === 'full') return Math.round(avail);
    return halfSheetHeight(avail, stageWidth());
  }

  /** Opening on a short phone, where Half would squeeze the table into a landscape oval: start at Peek (not saved). */
  function tableFirst() {
    if (st.sheet && st.snap === 'half' && !halfFits(sheetAvail(), stageWidth())) st.snap = 'peek';
  }

  function applyGeometry() {
    const de = document.documentElement;
    if (!st.open || !st.sheet) {
      de.style.setProperty('--ov-sheet-h', '0px');
      delete document.body.dataset.ovSheet;
      root.style.removeProperty('--ov-h');
      root.style.removeProperty('--ov-bottom');
      delete root.dataset.snap;
      return;
    }
    const h = sheetHeight(st.snap);
    root.style.setProperty('--ov-h', `${h}px`);
    root.style.setProperty('--ov-bottom', `${Math.max(0, window.innerHeight - anchorTop())}px`);
    de.style.setProperty('--ov-sheet-h', `${h}px`);
    document.body.dataset.ovSheet = st.snap;
    root.dataset.snap = st.snap;
    grip.setAttribute('aria-label', `Panel size: ${SNAP_LABEL[st.snap]}. Activate to change`);
  }

  function setSnap(snap, { persist = true } = {}) {
    if (!SNAPS.includes(snap)) return;
    const was = st.snap;
    st.snap = snap;
    if (persist) store.save('overlaySheet', snap);
    applyGeometry();
    if (was !== snap) {
      renderPeek();
      renderMini();
      if (snap !== 'peek') invalidate(st.tab);
    }
  }

  let geoRaf = 0;
  const onResize = () => {
    if (geoRaf) return;
    geoRaf = requestAnimationFrame(() => {
      geoRaf = 0;
      guard(applyGeometry);
    });
  };
  window.addEventListener('resize', onResize);
  if (mq) {
    const onMq = () => guard(applyMode);
    if (mq.addEventListener) mq.addEventListener('change', onMq);
    else if (mq.addListener) mq.addListener(onMq);
  }
  let ro = null;
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(onResize);
    for (const id of ['dock', 'drill', 'topbar']) {
      const n = document.getElementById(id);
      if (n) ro.observe(n);
    }
  }

  // drag the handle between snaps (tap = next snap)
  handle.addEventListener('pointerdown', (e) => {
    if (!st.sheet || e.button > 0) return;
    if (e.target.closest('button') && e.target.closest('button') !== grip) return;
    const startY = e.clientY;
    const startH = sheetHeight(st.snap);
    const maxH = sheetHeight('full');
    let moved = false;
    let lastY = startY;
    let lastT = performance.now();
    let vel = 0;
    let h = startH;
    try {
      handle.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    root.classList.add('is-dragging');
    const move = (ev) => {
      const dy = ev.clientY - startY;
      if (Math.abs(dy) > 6) moved = true;
      if (!moved) return;
      h = Math.max(PEEK_H, Math.min(maxH, startH - dy));
      root.style.setProperty('--ov-h', `${h}px`);
      document.documentElement.style.setProperty('--ov-sheet-h', `${h}px`);
      const now = performance.now();
      vel = (ev.clientY - lastY) / Math.max(1, now - lastT);
      lastY = ev.clientY;
      lastT = now;
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      root.classList.remove('is-dragging');
      if (!moved) {
        if (e.target.closest('button') === grip || e.target === handle) setSnap(st.snap === 'peek' ? 'half' : st.snap === 'half' ? 'full' : 'peek');
        return;
      }
      const goal = h - vel * 180;
      let best = 'half';
      let bd = Infinity;
      for (const s of SNAPS) {
        const d = Math.abs(sheetHeight(s) - goal);
        if (d < bd) {
          bd = d;
          best = s;
        }
      }
      setSnap(best);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  });
  grip.addEventListener('click', (e) => {
    // keyboard activation (pointer taps are handled on pointerup)
    if (e.detail === 0) setSnap(st.snap === 'peek' ? 'half' : st.snap === 'half' ? 'full' : 'peek');
  });
  grip.addEventListener('keydown', (e) => {
    const i = SNAPS.indexOf(st.snap);
    if (e.key === 'ArrowUp' && i < 2) setSnap(SNAPS[i + 1]);
    else if (e.key === 'ArrowDown' && i > 0) setSnap(SNAPS[i - 1]);
    else return;
    e.preventDefault();
  });

  function setOpen(on, { persist = true } = {}) {
    on = !!on;
    if (on === st.open) {
      if (on) applyGeometry();
      return;
    }
    st.open = on;
    root.hidden = !on;
    root.classList.toggle('is-open', on);
    document.body.classList.toggle('overlay-open', on);
    const cb = document.getElementById('btn-coach');
    if (cb) {
      cb.setAttribute('aria-expanded', on ? 'true' : 'false');
      cb.setAttribute('aria-controls', root.id || 'overlay');
    }
    if (persist) save({ overlayOpen: on });
    applyGeometry();
    if (on) {
      hideHintPop();
      updateTabButtons();
      ensureAdvice();
      invalidate(st.tab);
      markSeen();
      if (st.sheet && root.animate && !reducedMotion()) root.animate([{ transform: 'translateY(24px)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 180, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
  }

  const reducedMotion = () => settings().animations === 'off' || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);

  function updateTabButtons() {
    const sng = isSng();
    if (!sng && st.tab === 'tournament') st.tab = 'session';
    for (const t of TABS) {
      const b = tabBtns[t.id];
      const sel = t.id === st.tab;
      b.hidden = t.id === 'tournament' && !sng;
      b.setAttribute('aria-selected', sel ? 'true' : 'false');
      b.tabIndex = sel ? 0 : -1;
      b.classList.toggle('is-active', sel);
      panels[t.id].hidden = !sel;
    }
    tabBtns.review.classList.toggle('has-dot', st.unseen && st.tab !== 'review');
  }

  function setTab(id, { open = true, seat = null, hand = null, persist = true } = {}) {
    if (!TAB_IDS.includes(id)) return;
    if (id === 'tournament' && !isSng()) id = 'session';
    const prev = st.tab;
    st.scroll[prev] = body.scrollTop;
    if (seat != null) {
      st.focusSeat = seat;
      st.dirty.add('players');
    }
    if (hand != null) {
      review.select(hand);
      st.dirty.add('review');
    }
    st.tab = id;
    updateTabButtons();
    if (persist && prev !== id) save({ overlayTab: id });
    if (open && !st.open) setOpen(true);
    if (open && st.sheet && st.snap === 'peek') setSnap('half');
    if (prev !== id) {
      st.dirty.add(id);
      body.scrollTop = st.scroll[id] || 0;
    }
    schedule();
    markSeen();
  }

  // ------------------------------------------------------------------ unseen feedback

  function setUnseen(v) {
    if (st.unseen === v) return;
    st.unseen = v;
    guard(() => onUnseenChange(v));
    tabBtns.review.classList.toggle('has-dot', v && st.tab !== 'review');
  }

  function markSeen() {
    if (st.open && (st.tab === 'review' || st.tab === 'spot') && !(st.sheet && st.snap === 'peek' && st.tab === 'review')) setUnseen(false);
  }

  // ------------------------------------------------------------------ render loop

  let raf = 0;
  function invalidate(...ids) {
    for (const id of ids) st.dirty.add(id);
    schedule();
  }
  function schedule() {
    if (raf) return;
    raf = requestAnimationFrame(flush);
  }
  const renderers = {
    spot: (p) => renderSpot(p),
    ranges: (p) => renderRanges(p),
    players: (p) => renderPlayers(p),
    review: (p) => review.render(p),
    session: (p) => renderSession(p),
    tournament: (p) => renderTournament(p),
  };
  function flush() {
    raf = 0;
    if (!st.open) return;
    guard(renderPeek);
    guard(renderMini);
    if (st.sheet && st.snap === 'peek') return;
    const id = st.tab;
    if (!st.dirty.has(id)) return;
    const panel = panels[id];
    if (!settledNow() && (id === 'players' || id === 'session' || id === 'tournament')) {
      // their stats already count the hand the table is still showing: keep the last view until 'handEnd'
      if (!panel.childNodes.length) panel.append(emptyState(`Hand #${S().hand.number} is finishing`, 'This tab updates when the table has shown the hand.'));
      return;
    }
    if (id === 'players' && panel.contains(document.activeElement) && document.activeElement.tagName === 'TEXTAREA') return; // keep notes editing stable
    st.dirty.delete(id);
    const top = body.scrollTop;
    if (id === 'session') disconnectCharts();
    guard(() => renderers[id](panel));
    body.scrollTop = top;
  }

  function disconnectCharts() {
    for (const c of st.charts) if (c && c._ro) c._ro.disconnect();
    st.charts = [];
  }

  // ------------------------------------------------------------------ hint popover (overlay closed)

  let pop = null;
  function hideHintPop() {
    if (pop) {
      pop.remove();
      pop = null;
      window.removeEventListener('keydown', popKeys, true);
      document.removeEventListener('pointerdown', popOutside, true);
    }
  }
  function popKeys(e) {
    if (e.key === 'Escape' && pop) {
      e.preventDefault();
      e.stopPropagation();
      hideHintPop();
    }
  }
  function popOutside(e) {
    if (pop && !pop.contains(e.target) && !(e.target.closest && e.target.closest('#btn-hint'))) hideHintPop();
  }
  function showHintPop() {
    hideHintPop();
    let adv = currentAdvice();
    if (!adv && heroTurnNow()) {
      adv = C.currentAdvice();
      if (adv) {
        st.advice = adv;
        st.adviceKey = curKey();
      }
    }
    const state = C.tableState();
    const bb = (adv && num(adv.bigBlind)) || (state && state.bigBlind);
    const units = unitsOf();
    pop = el('div.ov-hint-pop', { role: 'dialog', 'aria-label': 'Coach hint' });
    const head = el('div.ov-hint-head', {}, icon('bulb'), el('b', {}, 'Coach hint'), el('button.ov-iconbtn', { type: 'button', 'aria-label': 'Close hint', onclick: hideHintPop }, icon('close')));
    pop.append(head);
    if (!adv || !Array.isArray(adv.actions) || !adv.actions.length) {
      pop.append(el('p.ov-hint-tx', {}, heroTurnNow() ? 'The coach has no advice for this spot.' : 'No decision right now: hints are for your turn.'));
    } else {
      const acts = lensActions(adv);
      const top = sortActions(acts).reduce((b, a) => ((num(a.freq) ?? 0) > (num(b.freq) ?? 0) ? a : b), acts[0]);
      pop.append(el('p.ov-hint-tx', {}, 'Best: ', el('b', {}, actionLabel(top, { bb, units })), num(top.freq) !== null && top.freq < 0.985 ? ` (${fmtPct(top.freq)} of the time)` : ''));
      pop.append(mixBar(acts, { bb, units, legend: false }));
      const ev = evBBOf(top, bb);
      pop.append(el('p.ov-hint-sub', {}, ev !== null ? `EV ${evText(top, { bb, units })} est. · ` : '', SOURCE_SHORT[adv.source] ? `${SOURCE_SHORT[adv.source]} · ` : '', el('button.ov-link', { type: 'button', onclick: () => (hideHintPop(), setTab('spot')) }, 'Open Spot (O)')));
    }
    document.body.append(pop);
    const dock = document.getElementById('dock');
    const hb = document.getElementById('btn-hint');
    const anchorR = (hb && hb.getBoundingClientRect().width ? hb : dock) ? (hb && hb.getBoundingClientRect().width ? hb : dock).getBoundingClientRect() : null;
    const top = anchorTop();
    const w = pop.offsetWidth;
    const cx = anchorR ? anchorR.left + anchorR.width / 2 : window.innerWidth / 2;
    pop.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, cx - w / 2))}px`;
    pop.style.bottom = `${Math.max(8, window.innerHeight - top + 8)}px`;
    window.addEventListener('keydown', popKeys, true);
    document.addEventListener('pointerdown', popOutside, true);
  }

  function hint() {
    if (!S() || hintsLocked()) return;
    if (!heroTurnNow()) {
      if (!st.open) showHintPop();
      return;
    }
    st.revealed.add(curKey());
    guard(() => C.markHint());
    if (st.open) {
      setTab('spot', { persist: false });
      invalidate('spot', 'ranges');
    } else showHintPop();
  }

  // ------------------------------------------------------------------ phone peek bar + full-snap mini-bar

  function renderPeek() {
    if (!st.sheet) return;
    clear(peek);
    const s = S();
    if (!s) {
      peek.append(el('span.ov-peek-tx', {}, 'No game running'));
      return;
    }
    const state = viewState();
    if (!state) {
      peek.append(el('span.ov-peek-tx', {}, 'Waiting for the table…'));
      return;
    }
    const units = unitsOf();
    if (heroTurnNow()) {
      const adv = currentAdvice();
      if (!adv) peek.append(el('span.ov-peek-tx.is-muted', {}, 'Coach thinking…'));
      else if (!coachVisibleNow()) {
        const eq = numbersVisibleNow() ? num(adv.hand && adv.hand.equity ? adv.hand.equity.vsRange : null) : null;
        const need = state.legal && state.legal.toCall > 0 && adv.keyNumbers ? num(adv.keyNumbers.requiredEquity) : null;
        const facts = [eq !== null ? `Eq ${fmtPct(eq)}` : '', need !== null ? `need ${fmtPct(need)}` : ''].filter(Boolean).join(' / ');
        peek.append(el('span.ov-peek-tx', {}, facts ? `${facts} · ` : '', el('span.ov-muted', {}, coachTiming() === 'afterAct' ? 'coach after you act' : 'coach hidden')), hintsLocked() ? null : btn('Show hint', () => hint(), { cls: 'is-small', kbd: 'G' }));
      } else {
        const acts = lensActions(adv);
        const bb = num(adv.bigBlind) || state.bigBlind;
        const top = acts.length ? acts.reduce((b, a) => ((num(a.freq) ?? 0) > (num(b.freq) ?? 0) ? a : b), acts[0]) : null;
        peek.append(mixBar(acts, { bb, units, compact: true, legend: false }));
        const eq = num(adv.hand && adv.hand.equity ? adv.hand.equity.vsRange : null);
        const need = state.legal && state.legal.toCall > 0 && adv.keyNumbers ? num(adv.keyNumbers.requiredEquity) : null;
        peek.append(el('span.ov-peek-tx', {}, top ? el('b', {}, `${actionLabel(top, { bb, units, short: true })} ${fmtPct(top.freq)}`) : null, eq !== null ? ` · Eq ${fmtPct(eq)}` : '', need !== null ? ` / need ${fmtPct(need)}` : ''));
      }
      return;
    }
    const decs = handDecisions(state.handNumber);
    const last = decs[decs.length - 1];
    if (last && last.grade && gradeVisible(handOverNow())) {
      peek.append(gradeChip(last.grade, { exact: !!(last.advice && last.advice.source === 'NASH_HU') }), el('span.ov-peek-tx', {}, `You: ${chosenText(last, state)}`));
      return;
    }
    const hero = state.heroSeat >= 0 ? state.seats[state.heroSeat] : null;
    const tx = handOverNow() ? `Hand #${state.handNumber} over${hero ? ` · ${fmtSignedAmt(hero.net, { bb: state.bigBlind, units })}` : ''}` : hero && hero.folded ? 'You folded · press S to skip' : `Pot ${fmtAmt(state.pot, { bb: state.bigBlind, units })} · waiting`;
    peek.append(el('span.ov-peek-tx.is-muted', {}, tx));
  }

  function renderMini() {
    if (!st.sheet || st.snap !== 'full') return;
    clear(mini);
    const s = S();
    if (!s) return;
    const state = viewState();
    if (!state) return; // a shared table between a reconnect and its state: nothing to show yet
    const units = unitsOf();
    const hero = state.heroSeat >= 0 ? state.seats[state.heroSeat] : null;
    mini.append(el('span.ov-mini-board', {}, miniCards(state.board, { slots: 5, size: 'xs' })));
    if (hero && hero.cards) mini.append(el('span.ov-mini-hero', {}, miniCards(hero.cards, { size: 'xs' })));
    const bits = [`Pot ${fmtAmt(state.pot, { bb: state.bigBlind, units })}`];
    if (heroTurnNow() && state.legal) bits.push(state.legal.toCall > 0 ? `Call ${fmtAmt(state.legal.callAmount, { bb: state.bigBlind, units })}` : 'Check is free');
    else if (hero && hero.folded) bits.push('Folded');
    mini.append(el('span.ov-mini-tx', {}, bits.join(' · ')));
  }

  // ------------------------------------------------------------------ shared pieces

  function lensActions(adv) {
    if (!adv) return [];
    const ex = settings().coachMode === 'exploit' && adv.exploit && Array.isArray(adv.exploit.actions) && adv.exploit.actions.length ? adv.exploit.actions : null;
    return (ex || adv.actions || []).filter((a) => a && typeof a === 'object');
  }

  function chosenText(d, state) {
    const c = d && d.chosen;
    if (!c) return '–';
    const bb = num(d.bigBlind) || (state && state.bigBlind);
    const units = unitsOf();
    if (c.type === 'fold') return 'Fold';
    if (c.type === 'check') return 'Check';
    if (c.type === 'call') return num(d.toCall) ? `Call ${fmtAmt(d.toCall, { bb, units })}` : 'Call';
    if (c.type === 'raise' || c.type === 'bet' || c.type === 'allin') return num(c.amount) !== null ? `${d.toCall > 0 ? 'Raise to' : 'Bet'} ${fmtAmt(c.amount, { bb, units })}` : 'Raise';
    return String(c.type);
  }

  function sourceTag(adv) {
    const src = adv && adv.source;
    if (!src) return null;
    const wrap = el('span.ov-src-wrap');
    const b = el('button.ov-src', { type: 'button', 'aria-expanded': 'false', title: SOURCE_TEXT[src] || src }, el('span', {}, SOURCE_SHORT[src] || src), icon('info', { size: 12 }));
    const popEl = el('div.ov-pop', { role: 'note', hidden: true }, el('b', {}, SOURCE_TEXT[src] || src), el('p', {}, SOURCE_MORE[src] || ''), el('p.ov-pop-foot', {}, 'Never labelled GTO: only the heads-up jam-or-fold game is solved exactly.'));
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      popEl.hidden = !popEl.hidden;
      b.setAttribute('aria-expanded', popEl.hidden ? 'false' : 'true');
    });
    wrap.append(b, popEl);
    return wrap;
  }

  function confidenceChip(c) {
    if (!c || !['high', 'medium', 'low'].includes(c)) return null;
    return el(`span.ov-conf.c-${c}`, { title: 'How clearly the top action beats the next one (and how much data the coach has)' }, `${c[0].toUpperCase()}${c.slice(1)} confidence`);
  }

  // ------------------------------------------------------------------ SPOT

  function spotHeader(adv, state) {
    const spot = adv && adv.spot ? adv.spot : null;
    const hero = state.heroSeat >= 0 ? state.seats[state.heroSeat] : null;
    let label = spot && typeof spot.label === 'string' && spot.label ? spot.label : '';
    if (!label) label = [hero && hero.position, state.street, state.handNumber ? `hand #${state.handNumber}` : ''].filter(Boolean).join(' · ');
    return el('div.ov-spothead', {}, el('span.ov-spot-label', {}, label || 'No hand yet'), el('span.ov-spothead-tags', {}, sourceTag(adv), confidenceChip(adv && adv.confidence)));
  }

  function lensSwitch() {
    const mode = settings().coachMode === 'exploit' ? 'exploit' : 'balanced';
    const mk = (id, label, title) =>
      el(
        `button.ov-seg-b${mode === id ? '.is-on' : ''}`,
        {
          type: 'button',
          'aria-pressed': mode === id ? 'true' : 'false',
          title,
          onclick: () => {
            if (settings().coachMode === id) return;
            save({ coachMode: id });
            guard(() => C.updateSettings({ coachMode: id }));
            guard(recomputeAdvice);
            invalidate('spot', 'ranges');
          },
        },
        label,
      );
    return el('div.ov-seg', { role: 'group', 'aria-label': 'Coach lens' }, mk('balanced', 'Balanced', 'The Optimal bot\'s own strategy (approximation)'), mk('exploit', 'Exploit', 'Adjusted to what the opponents have shown'));
  }

  function coachCard(adv, state) {
    const set = settings();
    const units = unitsOf();
    const bb = num(adv.bigBlind) || state.bigBlind;
    const card = el('section.ov-sec.ov-coach');
    card.append(el('div.ov-coach-top', {}, el('h3.ov-h', {}, 'Coach'), lensSwitch()));
    if (!coachVisibleNow()) {
      card.classList.add('is-concealed');
      const t = coachTiming();
      const msg = hintsLocked() ? 'Exam: the coach shows after the hand, no hints' : t === 'afterAct' ? 'Hidden until you act' : t === 'afterHand' ? 'Hidden until the hand is over' : 'Coach advice is off';
      const ways = hintsLocked() ? [] : [btn('Show hint', () => hint(), { cls: 'is-primary', ic: 'bulb', kbd: 'G' }), el('button.ov-link', { type: 'button', onclick: () => (save({ coachTiming: 'live' }), invalidate('spot', 'ranges')) }, 'Always show advice (Live)')];
      card.append(
        el('div.ov-veil-wrap', {}, el('div.ov-veil-skel', { 'aria-hidden': 'true' }, el('div.ov-skel-bar'), el('div.ov-skel-line'), el('div.ov-skel-line.short')), el('div.ov-veil', {}, el('p', {}, msg), ...ways)),
      );
      return card;
    }
    const acts = lensActions(adv);
    if (!acts.length) {
      card.append(emptyState('No recommendation', 'The coach has no action mix for this spot.'));
      return card;
    }
    const byFreq = acts.slice().sort((a, b) => (num(b.freq) ?? 0) - (num(a.freq) ?? 0));
    const top = byFreq[0];
    // 'Highest EV' compares the plays the strategy makes, like the grading (advisor bestEV): a 0% alternative is priced
    // against a guessed reply to an off-strategy action (aces 'jam' preflop), so it stays in the EV table only
    const priced = acts.filter((a) => evBBOf(a, bb) !== null);
    const playedEv = priced.filter((a) => (num(a.freq) ?? 0) > 0);
    const withEv = playedEv.length ? playedEv : priced;
    const bestEv = withEv.length ? withEv.reduce((b, a) => (evBBOf(a, bb) > evBBOf(b, bb) ? a : b), withEv[0]) : null;
    const words = el('p.ov-best', {}, el('span.ov-best-k', {}, 'Best: '), el('b', {}, actionLabel(top, { bb, units })));
    if (num(top.freq) !== null && top.freq < 0.985) words.append(` ${fmtPct(top.freq)} of the time`);
    const others = byFreq.slice(1).filter((a) => (num(a.freq) ?? 0) >= 0.15);
    if (others.length) words.append(el('span.ov-best-alt', {}, `, sometimes ${others.map((a) => `${actionLabel(a, { bb, units }).toLowerCase()} (${fmtPct(a.freq)})`).join(', ')}`));
    card.append(words);
    const gap = bestEv && bestEv !== top && evBBOf(bestEv, bb) - (evBBOf(top, bb) ?? -Infinity) > 0.05;
    if (gap) card.append(el('p.ov-best-ev', {}, `Highest EV: ${actionLabel(bestEv, { bb, units })} (${evText(bestEv, { bb, units })} est.)`), el('p.ov-best-ev-why', {}, evGapNote(adv, top, bestEv)));
    card.append(mixBar(acts, { bb, units }));
    // EV table
    const evRows = sortActions(acts);
    if (evRows.some((a) => evBBOf(a, bb) !== null)) {
      const tbl = el('table.ov-evt', {}, el('caption.ov-sr', {}, 'Estimated EV per action'), el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Action'), el('th', { scope: 'col' }, 'Mix'), el('th', { scope: 'col' }, 'EV (est.)'))));
      const tb = el('tbody');
      for (const a of evRows) {
        const lo = num(a.evLow);
        const hi = num(a.evHigh);
        const range = lo !== null && hi !== null && num(bb) ? el('span.ov-evr', {}, ` ${sNum(lo / bb, 1)} to ${sNum(hi / bb, 1)}`) : null;
        tb.append(
          el(
            `tr${a === top ? '.is-top' : ''}${a === bestEv ? '.is-best' : ''}`,
            {},
            el('td', {}, el(`span.ov-sw.k-${actionKind(a)}`), actionLabel(a, { bb, units })),
            el('td.num', {}, fmtPct(a.freq)),
            el('td.num', {}, evText(a, { bb, units }), range),
          ),
        );
      }
      tbl.append(tb);
      card.append(tbl);
    }
    // reasons
    const reasons = Array.isArray(adv.reasons) ? adv.reasons.filter((r) => r && typeof r.text === 'string' && r.text) : [];
    if (reasons.length) {
      card.append(el('h4.ov-h4', {}, 'Why'), el('ul.ov-reasons', {}, reasons.slice(0, 6).map((r) => el('li', {}, REASON_KIND[r.kind] ? el(`span.ov-rk.rk-${r.kind}`, {}, REASON_KIND[r.kind]) : null, el('span', {}, r.text)))));
    }
    // exploit evidence
    if (set.coachMode === 'exploit') {
      const notes = adv.exploit && Array.isArray(adv.exploit.notes) ? adv.exploit.notes.filter(Boolean) : [];
      const box = el('div.ov-exploit', {}, el('h4.ov-h4', {}, 'Exploit evidence'));
      if (!notes.length) box.append(el('p.ov-muted', {}, adv.exploit ? 'No reliable deviations yet: the exploit view stays close to the balanced one.' : 'This advice has no exploit layer; it shows the balanced mix.'));
      else
        box.append(
          el(
            'ul.ov-reasons',
            {},
            notes.slice(0, 5).map((n) => {
              const val = num(n.value);
              const ci = Array.isArray(n.ci) && num(n.ci[0]) !== null && num(n.ci[1]) !== null ? ` (95% CI ${fmtPct(n.ci[0])}–${fmtPct(n.ci[1])}${num(n.n) !== null ? `, n=${n.n}` : ''})` : num(n.n) !== null ? ` (n=${n.n})` : '';
              const base = num(n.baseline) !== null ? ` vs ${fmtPct(n.baseline)} baseline` : '';
              return el('li', {}, el('span.ov-rk.rk-exploit', {}, n.seat != null ? nameOf(n.seat) : 'Read'), el('span', {}, `${STAT_LABELS[n.stat] || n.stat || 'stat'} ${val !== null ? (val <= 1 ? fmtPct(val) : fmtNum(val, 1)) : ''}${ci}${base}${n.effect ? `: ${n.effect}` : ''}`));
            }),
          ),
        );
      card.append(box);
    }
    // the EV-gap explanation already sits under the 'Highest EV' line
    const warns = Array.isArray(adv.warnings) ? adv.warnings.filter((w) => typeof w === 'string' && w && !(gap && EV_CONFLICT.test(w))) : [];
    if (warns.length) card.append(el('ul.ov-warn', {}, warns.slice(0, 3).map((w) => el('li', {}, w))));
    return card;
  }

  function coachSkeleton() {
    return el('section.ov-sec.ov-coach.is-loading', { 'aria-busy': 'true' }, el('div.ov-coach-top', {}, el('h3.ov-h', {}, 'Coach'), lensSwitch()), el('div.ov-veil-skel', {}, el('div.ov-skel-bar'), el('div.ov-skel-line'), el('div.ov-skel-line.short')), el('p.ov-muted', {}, 'Working out the spot…'));
  }

  function tile(k, label, value, sub, how, { conceal = false, muted = false, extra = null } = {}) {
    const t = el(`div.ov-tile${conceal ? '.is-concealed' : ''}${muted ? '.is-muted' : ''}`, { 'data-tile': k });
    const lab = el('div.ov-tile-l', {}, el('span', {}, label));
    if (how) lab.append(el('span.ov-tile-i', { title: how, 'aria-hidden': 'true' }, icon('info', { size: 11 })));
    t.append(lab, el('div.ov-tile-v', {}, conceal ? 'Hidden' : value));
    if (sub) t.append(el('div.ov-tile-s', {}, conceal ? (hintsLocked() ? 'Shown when the hand is over' : 'Show hint (G) to see it') : sub));
    if (extra && !conceal) t.append(extra);
    if (how) {
      t.append(el('div.ov-tile-how', {}, how));
      t.tabIndex = 0;
      t.setAttribute('role', 'button');
      t.setAttribute('aria-label', `${label}: ${conceal ? 'hidden' : value}${sub && !conceal ? `, ${sub}` : ''}. How: ${how}`);
      const toggle = () => t.classList.toggle('show-how');
      t.addEventListener('click', toggle);
      t.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggle();
        }
      });
    }
    return t;
  }

  function evBetTile(adv, state) {
    const units = unitsOf();
    const L = state.legal || {};
    const bb = num(adv && adv.bigBlind) || state.bigBlind;
    const acts = lensActions(adv);
    const cands = acts.filter((a) => (actionKind(a) === 'raise' || a.type === 'allin') && num(a.to) !== null);
    const verb = L.isBet ? 'bet' : 'raise to';
    const how = 'Coach EV at the coach size nearest to the size in your bet box; α = bet ÷ (pot + bet) is how often a pure bluff must work.';
    if (!cands.length) return tile('evbet', `EV(${L.isBet ? 'bet' : 'raise'})`, '–', 'no bet sizes in the coach mix', how, { conceal: !coachVisibleNow() });
    let to = st.sizeKey === curKey() ? num(st.sizeTo) : null;
    if (to === null) {
      const topR = cands.reduce((b, a) => ((num(a.freq) ?? 0) > (num(b.freq) ?? 0) ? a : b), cands[0]);
      to = topR.to;
    }
    const near = cands.reduce((b, a) => (Math.abs(a.to - to) < Math.abs(b.to - to) ? a : b), cands[0]);
    const hero = state.heroSeat >= 0 ? state.seats[state.heroSeat] : null;
    const risk = Math.max(0, to - (hero ? hero.bet : 0));
    const alpha = risk > 0 ? risk / (state.pot + risk) : null;
    const fe = near.parts && num(near.parts.foldEquity);
    const sameSize = Math.abs(near.to - to) <= Math.max(1, 0.05 * to);
    const sub = [sameSize ? null : `nearest coach size ${near.sizeLabel || fmtAmt(near.to, { bb, units })}`, alpha !== null ? `bluff needs ${fmtPct(alpha)} folds` : null, fe !== null ? `est. folds ${fmtPct(fe)}` : null].filter(Boolean).join(' · ');
    return tile('evbet', `EV(${verb} ${fmtAmt(to, { bb, units })})`, `${evText(near, { bb, units })} est.`, sub, how, { conceal: !coachVisibleNow() });
  }

  function keyNumbers(adv, state) {
    const units = unitsOf();
    const kn = (adv && adv.keyNumbers) || {};
    const hand = (adv && adv.hand) || {};
    const L = state.legal || (adv && adv.legal) || {};
    const bb = num(adv && adv.bigBlind) || state.bigBlind;
    const fa = (x) => fmtAmt(x, { bb, units });
    const toCall = num(L.toCall) ?? 0;
    const conceal = !coachVisibleNow();
    const concealEq = !numbersVisibleNow();
    const tiles = el('div.ov-tiles');
    const eqO = hand.equity || {};
    const eq = num(eqO.vsRange) ?? num(kn.equity);
    const se = num(eqO.se);
    const rnd = num(eqO.vsRandom);
    if (eq !== null) tiles.append(tile('eq', 'Equity', `${fmtPct(eq)}${se !== null && se > 0 ? ` ± ${fmtPct(1.96 * se)}` : ''}`, `vs ranges${rnd !== null ? ` · ${fmtPct(rnd)} vs random` : ''}`, 'Your share of the pot on average against their estimated ranges (± 95% margin); vs random = against any two cards.', { conceal: concealEq }));
    if (toCall > 0 && !kn.unopened) {
      const req = num(kn.requiredEquity) ?? toCall / (state.pot + toCall);
      tiles.append(tile('odds', 'Pot odds', typeof kn.potOdds === 'string' && kn.potOdds ? kn.potOdds : `${fmtNum(state.pot / toCall, 1)} : 1`, `need ${fmtPct(req)} equity`, 'Price ÷ (pot + price): the equity a call needs to break even (before implied odds).'));
      const call = lensActions(adv).find((a) => a.type === 'call');
      tiles.append(tile('evcall', 'EV(call)', call ? `${evText(call, { bb, units })}` : '–', 'EV(fold) = 0 · est.', 'Coach model estimate of calling, in big blinds; folding is worth 0 (chips already in the pot are gone).', { conceal }));
    } else {
      tiles.append(tile('odds', 'Pot', fa(state.pot), L.canCheck ? 'checking is free' : kn.unopened ? 'unopened: open or fold' : '', kn.unopened ? 'Only blinds (and limps) are in: nobody has bet, so there are no pot odds or MDF yet. The question is whether to open.' : 'Chips in the middle, including this street\'s bets.'));
    }
    if (L.canRaise) tiles.append(evBetTile(adv, state));
    const spr = num(kn.spr) ?? num(adv && adv.spot ? adv.spot.spr : null);
    const eff = num(kn.effStackBB) ?? num(adv && adv.spot ? adv.spot.effStackBB : null);
    const potBB = num(adv && adv.spot ? adv.spot.potBB : null) ?? state.pot / bb;
    const behind = spr !== null ? sprBehindBB({ spr, potBB, behindBB: num(kn.effBehindBB) }) : null; // what the SPR divides (COACH-15)
    const inBB = (x) => (units === 'chips' ? fa(x * bb) : `${fmtNum(x, 1)} bb`);
    const sprSub = spr !== null && eff !== null ? `eff. stack ${inBB(eff)}${behind !== null && eff - behind > 0.05 ? ` · ${inBB(behind)} behind` : ''}` : '';
    if (spr !== null || eff !== null) tiles.append(tile('spr', spr !== null ? 'SPR' : 'Effective stack', spr !== null ? fmtNum(spr, 1) : inBB(eff), sprSub, 'Stack-to-pot ratio = effective stack still behind ÷ pot (this street\'s bets count in the pot). Below ~3 one pair is often worth stacking off.'));
    const mdf = num(kn.mdf);
    const alpha = num(kn.bluffBreakEven);
    const nDef = num(kn.defenders) ?? 1;
    if (toCall > 0 && mdf !== null) tiles.append(tile('mdf', 'MDF', fmtPct(mdf), nDef > 1 ? `your share: ${nDef} players face this bet` : 'defend at least this often', `Minimum defence frequency = pot before the bet ÷ (pot before the bet + bet): defend less and any two cards can bluff you profitably.${nDef > 1 ? ' Multiway, the n players facing the bet share it: each defends 1 − α^(1/n), α = bet ÷ (pot before + bet).' : ''}`));
    else if (L.canRaise && alpha !== null) tiles.append(tile('alpha', 'Bluff needs (α)', fmtPct(alpha), 'folds to break even at the coach size', 'α = bet ÷ (pot + bet): how often a pure bluff must work to break even.'));
    const outs = hand.outs && num(hand.outs.count) !== null ? hand.outs : null;
    if (outs && state.board.length >= 3 && state.board.length <= 4) {
      const k = state.board.length === 3 ? 2 : 1;
      const rule = `rule of 2/4: ~${fmtPct(ruleOf2And4(outs.count, 1))}${k === 2 ? ` / ~${fmtPct(ruleOf2And4(outs.count, 2))}` : ''}`;
      tiles.append(
        tile(
          'outs',
          'Outs',
          String(outs.count),
          `${fmtPct(outs.next)} next card${num(outs.byRiver) !== null ? ` · ${fmtPct(outs.byRiver)} by the river` : ''}`,
          'Unseen cards that improve you to a better hand than the board gives everyone; exact odds (some outs may also help them).',
          { extra: el('div.ov-tile-x', {}, rule, outsGroups(hand.cards, state.board)) },
        ),
      );
    }
    const io = num(kn.impliedOddsNeeded);
    const call = lensActions(adv).find((a) => a.type === 'call');
    if (toCall > 0 && io !== null && io > 0 && io < 1e7 && call && (evBBOf(call, bb) ?? 0) < 0) tiles.append(tile('implied', 'Implied odds', `+${fa(io)}`, 'more to win later to break even', 'How much more you must win on later streets when you hit for this call to break even.', { conceal }));
    const wrap = section('Key numbers', 'ov-keys', tiles);
    wrap.append(howComputed(adv, state, { toCall, eq, se, spr, eff, behind, potBB, mdf, alpha, outs, bb, unopened: !!kn.unopened, betFaced: kn.betFaced || null, nDef }));
    return wrap;
  }

  function outsGroups(hole, board) {
    if (!Array.isArray(hole) || hole.length !== 2 || !Array.isArray(board)) return null;
    const fo = guard(() => findOuts(hole, board));
    if (!fo || !fo.outs || !fo.outs.length) return null;
    const by = new Map();
    for (const o of fo.outs) by.set(o.category, (by.get(o.category) || 0) + 1);
    const parts = [...by.entries()].sort((a, b) => b[0] - a[0]).map(([cat, n]) => `${n} to ${(HAND_NAMES[cat] || 'better').toLowerCase()}`);
    return el('div.ov-outs-g', {}, parts.join(' · '));
  }

  function howComputed(adv, state, v) {
    const units = unitsOf();
    const fa = (x) => fmtAmt(x, { bb: v.bb, units });
    const lines = [];
    if (v.toCall > 0 && !v.unopened) lines.push(`Pot odds: ${fa(v.toCall)} to call into ${fa(state.pot)} → ${fa(v.toCall)} ÷ (${fa(state.pot)} + ${fa(v.toCall)}) = ${fmtPct(v.toCall / (state.pot + v.toCall))} needed.`);
    if (v.eq !== null && numbersVisibleNow()) lines.push(`Equity: ${fmtPct(v.eq, 1)}${v.se !== null && v.se > 0 ? ` ± ${fmtPct(1.96 * v.se, 1)} (95%, sampling)` : ''} against the estimated ranges.`);
    if (v.spr !== null && v.behind !== null) lines.push(sprHowLine({ spr: v.spr, potBB: v.potBB, behindBB: v.behind, effBB: v.eff }));
    if (v.mdf !== null && v.toCall > 0) {
      const bf = v.betFaced && num(v.betFaced.add) !== null && num(v.betFaced.potBefore) !== null ? v.betFaced : null;
      const nums = bf ? `${fa(bf.potBefore)} ÷ (${fa(bf.potBefore)} + ${fa(bf.add)}) = ` : '';
      lines.push(v.nDef > 1 ? `MDF: α = bet ÷ (pot before + bet)${bf ? ` = ${fa(bf.add)} ÷ (${fa(bf.potBefore)} + ${fa(bf.add)})` : ''}; ${v.nDef} players face it, so each defends 1 − α^(1/${v.nDef}) = ${fmtPct(v.mdf)}.` : `MDF: pot before the bet ÷ (pot before the bet + bet) = ${nums}${fmtPct(v.mdf)}.`);
    }
    if (v.outs) lines.push(`Outs: ${v.outs.count} improving cards; P(next card) = 1 − C(unseen − outs, 1) ÷ C(unseen, 1) = ${fmtPct(v.outs.next, 1)}.`);
    if (coachVisibleNow()) lines.push('EVs: the coach model (equity × how much of it you realise × pot, minus the price; bets add fold equity). Always estimates.');
    if (!lines.length) return null;
    const d = el('details.ov-how', { open: st.howOpen || null }, el('summary', {}, 'How computed'), el('ul', {}, lines.map((t) => el('li', {}, t))));
    d.addEventListener('toggle', () => (st.howOpen = d.open));
    return d;
  }

  function handBoard(adv, state) {
    const hero = state.heroSeat >= 0 ? state.seats[state.heroSeat] : null;
    const hh = state.heroHand || (adv && adv.hand) || null;
    const cards = hero && hero.cards ? hero.cards : adv && adv.hand && adv.hand.cards ? adv.hand.cards : null;
    if (!cards) return null;
    const box = section('Your hand & board', 'ov-handboard');
    box.append(el('div.ov-hb-cards', {}, miniCards(cards, { size: 'md' }), el('span.ov-hb-sep', { 'aria-hidden': 'true' }), miniCards(state.board, { slots: 5, size: 'md' })));
    if (hh) {
      const made = typeof hh.made === 'string' ? hh.made : '';
      box.append(el('p.ov-hb-made', {}, el('b', {}, made || 'Your hand'), tierChip(hh.tier)));
      const draws = Array.isArray(hh.draws) ? hh.draws.filter((x) => typeof x === 'string' && x) : [];
      if (draws.length) box.append(el('div.ov-chips', {}, draws.map((d) => el('span.ov-chip', {}, d))));
      const tex = (hh.texture && hh.texture.description) || (adv && adv.spot && adv.spot.board && adv.spot.board.description) || '';
      if (tex) box.append(el('p.ov-muted', {}, `Board: ${tex}`));
      else if (state.board.length === 0) box.append(el('p.ov-muted', {}, 'Preflop: the label ranks your starting hand among all 169 classes.'));
    }
    const blockers = adv && adv.hand && Array.isArray(adv.hand.blockers) ? adv.hand.blockers.filter((x) => typeof x === 'string' && x) : [];
    if (blockers.length && coachVisibleNow()) box.append(el('ul.ov-reasons', {}, blockers.slice(0, 3).map((b) => el('li', {}, el('span.ov-rk.rk-blockers', {}, 'Blockers'), el('span', {}, b)))));
    return box;
  }

  function gradeCard(d, state, handOver) {
    const units = unitsOf();
    const adv = d.advice || null;
    const bb = num(d.bigBlind) || state.bigBlind;
    const exact = !!(adv && adv.source === 'NASH_HU');
    const card = el('section.ov-sec.ov-gradecard', {}, el('div.ov-coach-top', {}, el('h3.ov-h', {}, 'Your decision'), gradeChip(d.grade, { exact })));
    card.append(el('p.ov-best', {}, el('span.ov-best-k', {}, 'You: '), el('b', {}, chosenText(d, state)), d.hint ? el('span.ov-tag', {}, 'hint used') : null, d.pre ? el('span.ov-tag', {}, 'pre-action') : null));
    if (adv && Array.isArray(adv.actions) && adv.actions.length) {
      const top = sortActions(adv.actions).reduce((b, a) => ((num(a.freq) ?? 0) > (num(b.freq) ?? 0) ? a : b), adv.actions[0]);
      card.append(el('p.ov-best', {}, el('span.ov-best-k', {}, 'Coach: '), `${actionLabel(top, { bb, units })} ${fmtPct(top.freq)}`), mixBar(adv.actions, { bb, units, compact: true }));
    }
    if (d.grade && typeof d.grade.text === 'string' && d.grade.text) card.append(el('p.ov-muted', {}, d.grade.text));
    const row = el('div.ov-btnrow');
    if (guard(() => C.canRetry(d.index))) row.append(btn('Retry this decision', () => act('retryFrom', d.index), { ic: 'retry' }));
    if (handOver) row.append(btn('Review hand', () => setTab('review', { hand: d.handNumber }), { ic: 'eye' }));
    if (row.childNodes.length) card.append(row);
    return card;
  }

  function liveEquity(state) {
    const hero = state.heroSeat >= 0 ? state.seats[state.heroSeat] : null;
    if (!hero || !hero.cards || hero.cards.some((c) => c < 0) || !state.heroInHand) return null;
    const opp = state.seats.filter((x) => !x.isHero && x.inHand && !x.folded).length;
    if (!opp) return null;
    const key = `${state.handNumber}|${state.board.join(',')}|${opp}`;
    if (st.liveEq && st.liveEq.key === key) return st.liveEq.eq;
    if (!st.liveEq || st.liveEq.key !== key) {
      st.liveEq = { key, eq: null };
      idle(() =>
        guard(() => {
          if (!st.liveEq || st.liveEq.key !== key) return;
          const r = quickEquity(hero.cards, state.board, opp, 1500, new RNG(state.handNumber * 131 + state.board.length));
          st.liveEq = { key, eq: r.equity };
          invalidate('spot');
        }),
      );
    }
    return null;
  }

  function waitingTiles(state) {
    const units = unitsOf();
    const tiles = el('div.ov-tiles');
    const eq = liveEquity(state);
    const opp = state.seats.filter((x) => !x.isHero && x.inHand && !x.folded).length;
    tiles.append(tile('pot', 'Pot', fmtAmt(state.pot, { bb: state.bigBlind, units }), state.street ? `${state.street}` : '', 'Chips in the middle, including this street\'s bets.', { muted: true }));
    tiles.append(tile('eqlive', 'Equity now', eq !== null ? fmtPct(eq) : '…', `vs ${opp} random hand${opp === 1 ? '' : 's'}`, 'Quick estimate against random hands while others act; the full analysis runs on your turn.', { muted: true }));
    const actor = state.toAct >= 0 ? state.seats[state.toAct] : null;
    return section('While others act', 'ov-waiting', tiles, actor ? el('p.ov-muted', {}, `${actor.name}${actor.position ? ` (${actor.position})` : ''} to act`) : null);
  }

  function renderSpot(panel) {
    clear(panel);
    const s = S();
    if (!s || !s.hand) {
      panel.append(emptyState('No hand yet', 'Start a game: the coach appears here whenever you have a decision.'));
      return;
    }
    const state = viewState();
    if (!state) {
      // a shared table right after a reconnect: the session mirror has a hand, the table's state has not come yet
      panel.append(emptyState('Waiting for the table', 'The coach appears as soon as the table is back.'));
      return;
    }
    if (C.spectating) {
      renderSpectatorSpot(panel, state);
      return;
    }
    const handOver = handOverNow();
    const heroTurn = heroTurnNow();
    const adv = heroTurn ? currentAdvice() : null;
    const decs = handDecisions(state.handNumber);
    const last = decs[decs.length - 1] || null;
    const hero = state.heroSeat >= 0 ? state.seats[state.heroSeat] : null;
    panel.append(spotHeader(adv || (last && last.advice), state));
    if (heroTurn) {
      if (adv) panel.append(coachCard(adv, state));
      else {
        panel.append(coachSkeleton());
        ensureAdvice();
      }
      if (adv) panel.append(keyNumbers(adv, state));
    } else {
      if (last && gradeVisible(handOver)) panel.append(gradeCard(last, state, handOver));
      if (handOver) {
        const net = hero ? hero.net : 0;
        panel.append(
          section(
            `Hand #${state.handNumber} is over`,
            'ov-over',
            el('p', {}, hero ? el(`b.${net > 0 ? 'pos' : net < 0 ? 'neg' : 'zero'}`, {}, fmtSignedAmt(net, { bb: state.bigBlind, units: unitsOf() })) : null, hero ? ' this hand' : ''),
            el('div.ov-btnrow', {}, btn('Review hand', () => setTab('review', { hand: state.handNumber }), { ic: 'eye' }), btn('Replay on table', () => act('replayHand', state.handNumber), { ic: 'play' })),
          ),
        );
      } else if (hero && hero.folded) panel.append(emptyState('You folded', 'Press S to skip to the next hand.'));
      else if (!settledNow()) panel.append(section('Showdown', 'ov-waiting', el('p.ov-muted', {}, s.hand.board.length > state.board.length ? 'All in: the rest of the board is being dealt.' : 'The hand is being shown down on the table.')));
      else if (state.heroInHand) panel.append(waitingTiles(state));
      else panel.append(emptyState('Waiting for the next hand', 'The coach appears here when you have a decision.'));
    }
    const hb = state.heroInHand || heroTurn ? handBoard(adv, state) : null;
    if (hb) panel.append(hb);
  }

  function renderSpectatorSpot(panel, state) {
    const on = !!(C.settings && C.settings.spectateAdvice);
    panel.append(
      section(
        'Watching bots',
        'ov-watch',
        el('p', {}, 'No seat is yours: every hole card is visible. Turn on the coach to see what it would do for each bot decision.'),
        btn(on ? 'Coach per decision: on' : 'Coach per decision: off', () => {
          guard(() => C.updateSettings({ spectateAdvice: !on }));
          invalidate('spot');
        }, { ic: 'bulb', cls: on ? 'is-primary' : '' }),
      ),
    );
    const adv = st.advice && st.adviceSeat === state.toAct && on ? st.advice : null;
    if (adv) {
      panel.append(el('p.ov-muted', {}, `Coach view for ${nameOf(state.toAct)}`));
      const fake = { ...state, heroSeat: state.toAct, legal: adv.legal || null };
      panel.append(coachCard(adv, fake));
    }
  }

  // ------------------------------------------------------------------ RANGES

  function rangeEquity(adv, v, hole, board, onDone) {
    let m = st.rangeEq.get(adv);
    if (!m) {
      m = new Map();
      st.rangeEq.set(adv, m);
    }
    if (m.has(v.seat)) return m.get(v.seat);
    m.set(v.seat, undefined);
    idle(() =>
      guard(() => {
        let eq = null;
        try {
          const combos = rangeCombos(ALL_CLASSES, [...hole, ...board], v.grid169);
          if (combos.length) {
            const r = calcEquity({ players: [{ cards: hole }, { combos }], board }, { mode: 'mc', iterations: 2500, rng: new RNG(1009 + v.seat * 31 + board.length) });
            eq = r.players[0].equity;
          }
        } catch {
          eq = null;
        }
        m.set(v.seat, eq);
        onDone(v.seat, eq);
      }),
    );
    return undefined;
  }

  function renderRanges(panel) {
    clear(panel);
    const s = S();
    if (!s || !s.hand) {
      panel.append(emptyState('No hand yet', 'Estimated ranges appear at your decisions.'));
      return;
    }
    const state = viewState();
    if (!state) {
      panel.append(emptyState('Waiting for the table', 'Estimated ranges appear as soon as the table is back.'));
      return;
    }
    const handOver = handOverNow();
    let adv = heroTurnNow() ? currentAdvice() : null;
    let when = 'now';
    let veiled = false; // the estimates of an earlier decision of a hand still in play, which coach timing holds back
    if (!adv) {
      const d = [...C.decisions].reverse().find((x) => x.handNumber === state.handNumber && x.advice && x.advice.ranges);
      if (d) {
        adv = d.advice;
        when = d.street;
        // After the hand / Off: what the coach estimated at your last decision stays hidden until the hand is over,
        // unless you asked for a hint there (then you saw it already)
        veiled = !handOver && !(coachTiming() === 'live' || coachTiming() === 'afterAct') && !d.hint;
      }
    }
    if ((heroTurnNow() && !numbersVisibleNow()) || veiled) {
      const until = coachTiming() === 'afterAct' && !veiled ? 'while you decide' : 'until the hand is over';
      panel.append(section('Ranges', 'ov-coach.is-concealed', el('div.ov-veil', {}, el('p', {}, `Range estimates are hidden ${until} (coach timing).`), hintsLocked() || veiled ? null : btn('Show hint', () => hint(), { cls: 'is-primary', ic: 'bulb', kbd: 'G' }))));
      return;
    }
    const R = adv && adv.ranges ? adv.ranges : null;
    const villains = R && Array.isArray(R.villains) ? R.villains.filter((v) => v && v.grid169) : [];
    if (!adv || (!villains.length && !(R && R.hero && R.hero.grid169))) {
      panel.append(emptyState(C.spectating ? 'Ranges are computed for your decisions' : 'No ranges yet this hand', C.spectating ? 'There is no hero seat while you watch bots.' : 'They appear at your first decision of the hand (estimated from position, actions and stats).'));
      return;
    }
    const hero = state.heroSeat >= 0 ? state.seats[state.heroSeat] : null;
    const hole = hero && hero.cards && hero.cards.every((c) => c >= 0) ? hero.cards : adv.hand && adv.hand.cards ? adv.hand.cards : null;
    const heroCls = classOf(hole);
    const record = handOver ? s.history[s.history.length - 1] : null;
    const rec = record && record.number === state.handNumber ? record : null;
    const board = Array.isArray(adv.hand && adv.hand.cards) && state.board ? state.board.slice(0, adv.street === 'preflop' ? 0 : adv.street === 'flop' ? 3 : adv.street === 'turn' ? 4 : 5) : state.board;
    panel.append(el('p.ov-note', {}, `Estimated ranges at your ${when === 'now' ? 'current decision' : `last decision (${when})`}. ${rec ? 'Hand over: their actual hands are ringed.' : 'Your hand is outlined.'}`));
    if (num(R.rangeAdvantage) !== null) {
      const ra = R.rangeAdvantage;
      const na = num(R.nutAdvantage);
      panel.append(el('div.ov-adv', {}, el('span', {}, `Range advantage: you ${fmtPct(ra)} vs ${fmtPct(1 - ra)}`), na !== null && Math.abs(na) >= 0.005 ? el('span.ov-muted', {}, ` · nut advantage ${na > 0 ? '+' : '−'}${fmtPct(Math.abs(na))}`) : null));
    }
    for (const v of villains) {
      const seatSt = state.seats[v.seat];
      const actual = rec && rec.holes[v.seat] && rec.holes[v.seat].length === 2 ? classOf(rec.holes[v.seat]) : null;
      const stats = rangeStats(v.grid169);
      const pct = num(v.pct) ?? stats.pct;
      const combos = num(v.combos) ?? stats.combos;
      const reveal = revealTypes();
      const def = s.bots[v.seat] && s.bots[v.seat].def;
      const card = el('article.ov-range', { 'data-seat': String(v.seat) });
      card.append(
        el(
          'header.ov-range-h',
          {},
          avatarEl({ name: v.name || nameOf(v.seat), key: def ? def.id : nameOf(v.seat), tier: reveal && def ? def.tier : null, hidden: !reveal, size: 28 }),
          el('div.ov-range-name', {}, el('b', {}, v.name || nameOf(v.seat)), el('span.ov-muted', {}, [seatSt && seatSt.position, seatSt && seatSt.folded ? 'folded' : ''].filter(Boolean).join(' · '))),
          el('div.ov-range-pct', {}, el('b', {}, `~${fmtPct(pct)}`), el('span.ov-muted', {}, `${fmtNum(combos, 0)} combos`)),
        ),
      );
      const marks = actual ? { [actual]: `${v.name || nameOf(v.seat)} had ${actual}` } : null;
      card.append(rangeGrid(v.grid169, { heroClass: heroCls, marks, caption: `${v.name || nameOf(v.seat)}'s estimated range` }));
      const sum = el('p.ov-range-sum', {}, typeof v.summary === 'string' && v.summary ? `${v.summary} · ` : '', el('span.ov-mono', {}, rangeSummary(v.grid169)));
      card.append(sum);
      const meta = [];
      if (v.model === 'read') meta.push('shaped by their stats');
      else if (v.model) meta.push('baseline model');
      if (num(v.hands) !== null && v.hands > 0) meta.push(`n=${v.hands}`);
      if (actual) meta.push(`actual: ${actual}`);
      const eqEl = el('span.ov-range-eq', { 'data-eq-seat': String(v.seat) });
      const coachEq = hole && heroCls ? coachRangeEquity(adv, v) : null;
      if (coachEq !== null) {
        eqEl.textContent = rangeEquityText(coachEq, false);
        eqEl.title = 'The coach’s equity against this range, combo by combo (the Spot tab’s figure).';
      } else if (hole && heroCls) {
        const eq = rangeEquity(adv, v, hole, board, (seat, e) => {
          const node = panel.querySelector(`[data-eq-seat="${seat}"]`);
          if (node) node.textContent = rangeEquityText(e, true);
        });
        eqEl.textContent = rangeEquityText(eq, true);
        eqEl.title = 'A quick simulation against the 13×13 grid: each hand class at its average weight, so suits (flush draws, made flushes) and card removal are only approximated.';
      }
      card.append(el('p.ov-range-meta', {}, eqEl, meta.length ? el('span.ov-muted', {}, ` ${meta.join(' · ')}`) : null));
      panel.append(card);
    }
    if (R.hero && R.hero.grid169) {
      const hs = rangeStats(R.hero.grid169);
      const card = el('article.ov-range.is-hero');
      card.append(el('header.ov-range-h', {}, el('div.ov-range-name', {}, el('b', {}, 'Your range'), el('span.ov-muted', {}, 'what your line represents')), el('div.ov-range-pct', {}, el('b', {}, `~${fmtPct(num(R.hero.pct) ?? hs.pct)}`), el('span.ov-muted', {}, `${fmtNum(num(R.hero.combos) ?? hs.combos, 0)} combos`))));
      card.append(rangeGrid(R.hero.grid169, { heroClass: heroCls, tone: 'hero', caption: 'Your perceived range' }));
      card.append(el('p.ov-range-sum', {}, el('span.ov-mono', {}, rangeSummary(R.hero.grid169))));
      panel.append(card);
    }
  }

  // ------------------------------------------------------------------ PLAYERS

  const notes = (() => {
    const o = store.load('notes', {});
    return o && typeof o === 'object' ? o : {};
  })();
  // colour tags per opponent name (store 'playerTags'), for practising reads
  const playerTags = (() => {
    const o = store.load('playerTags', {});
    return o && typeof o === 'object' ? o : {};
  })();
  const tagOf = (name) => (PLAYER_TAGS.some((t) => t.id === playerTags[name]) ? playerTags[name] : '');
  const tagDot = (name) => {
    const id = tagOf(name);
    return el('span.ov-ptag', { 'data-tag-for': name, 'data-color': id || null, title: id ? `Tag: ${PLAYER_TAGS.find((t) => t.id === id).label}` : null, 'aria-hidden': 'true' });
  };

  function tagPicker(name) {
    const row = el('div.ov-tagrow', { role: 'radiogroup', 'aria-label': `Colour tag for ${name}` });
    const paint = () => {
      const cur = tagOf(name);
      row.querySelectorAll('.ov-tagsw').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.color === cur)));
      root.querySelectorAll('.ov-ptag').forEach((d) => {
        if (d.dataset.tagFor !== name) return;
        if (cur) d.dataset.color = cur;
        else delete d.dataset.color;
      });
    };
    for (const t of [{ id: '', label: 'No tag' }, ...PLAYER_TAGS]) {
      row.append(
        el(`button.ov-tagsw`, {
          type: 'button',
          role: 'radio',
          'data-color': t.id,
          'aria-label': t.label,
          title: t.label,
          onclick: () => {
            if (t.id) playerTags[name] = t.id;
            else delete playerTags[name];
            store.save('playerTags', playerTags);
            paint();
          },
        }),
      );
    }
    paint();
    return el('div.ov-tagbox', {}, el('span.ov-h4', {}, 'Colour tag'), row);
  }

  function statRow(key, t, { target = null, players } = {}) {
    if (key === 'af') {
      const v = Number.isFinite(t.af) ? fmtNum(t.af, 1) : t.af === Infinity ? '∞' : '–';
      const n = t.afq ? t.afq.n : 0;
      const tg = target ? ` · target ${fmtNum(target[0], 1)}–${fmtNum(target[1], 1)}` : '';
      return el(`div.ov-stat${n < 15 ? '.is-thin' : ''}`, { title: STAT_HELP.af }, el('span.ov-stat-l', {}, 'AF'), el('span.ov-stat-v', {}, v), el('span.ov-stat-x.ov-muted', {}, `postflop${tg}`), el('span.ov-stat-n', {}, `n=${n}`));
    }
    const s = t[key];
    const p = P(s);
    const n = s ? s.n : 0;
    return el(
      `div.ov-stat${n < 15 ? '.is-thin' : ''}`,
      { title: `${STAT_HELP[key] || ''}${n ? ` · 95% interval ${fmtPct(s.ci[0])}–${fmtPct(s.ci[1])}` : ''}${target ? ` · target ${fmtPct(target[0])}–${fmtPct(target[1])}` : ''}` },
      el('span.ov-stat-l', {}, STAT_LABELS[key] || key),
      el('span.ov-stat-v', {}, fmtPct(p)),
      ciBar(p, s && n ? s.ci : null, { target, thin: n < 15 }),
      el('span.ov-stat-n', {}, `n=${n}`),
    );
  }

  function showdownLine(rec, seat) {
    if (!rec) return '';
    const by = { preflop: [], flop: [], turn: [], river: [] };
    for (const e of rec.events) if (e.type === 'action' && e.player === seat && by[e.street]) by[e.street].push(e.action);
    return Object.entries(by)
      .filter(([, a]) => a.length)
      .map(([k, a]) => `${k[0].toUpperCase()}${k.slice(1)} ${a.join('-')}`)
      .join(' · ');
  }

  function playerCard(seatState, ctx) {
    const s = S();
    const seat = seatState.seat;
    const t = guard(() => s.tracker.tendencies(seat));
    if (!t) return null;
    const wr = guard(() => s.tracker.winrate(seat)) || {};
    const read = styleRead(t, ctx.players);
    const def = s.bots[seat] && s.bots[seat].def;
    const reveal = ctx.reveal;
    const name = seatState.name;
    const card = el(`article.ov-player${st.focusSeat === seat ? '.is-focus' : ''}`, { 'data-seat': String(seat), id: `ov-player-${seat}` });
    const typeLine = reveal && def ? `${def.name}${def.tier ? ` · ${TIER_LABELS[def.tier] || def.tier}` : ''}` : 'Type hidden (Mystery)';
    card.append(
      el(
        'header.ov-player-h',
        {},
        avatarEl({ name, key: def ? def.id : name, tier: reveal && def ? def.tier : null, hidden: !reveal, size: 36 }),
        el('div.ov-player-name', {}, el('b', {}, tagDot(name), name), el('span.ov-muted', {}, typeLine)),
        el('div.ov-player-res', {}, el('b', { class: (wr.netBB || 0) > 0 ? 'pos' : (wr.netBB || 0) < 0 ? 'neg' : 'zero' }, `${(wr.netBB || 0) > 0 ? '+' : (wr.netBB || 0) < 0 ? '−' : ''}${fmtNum(Math.abs(wr.netBB || 0), 1)} bb`), el('span.ov-muted', {}, `${t.hands} hands`)),
      ),
    );
    const readText = read.confidence === 'none' ? `Read: ? (n=${read.n}; about 30 hands needed)` : read.n < 30 ? `Read: ? leaning ${read.descriptor.toLowerCase()} (n=${read.n}; about 30 hands needed)` : `Read: ${read.descriptor}, likely ${read.label.toLowerCase()} (${read.confidence} confidence)`;
    card.append(el('p.ov-read', {}, readText));
    if (reveal && seatState.botState && typeof seatState.botState === 'object') {
      const chips = Object.entries(seatState.botState)
        .filter(([, v]) => (typeof v === 'string' && v.length < 24) || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean')
        .slice(0, 4)
        .map(([k, v]) => el('span.ov-chip', {}, `${k}: ${typeof v === 'number' ? fmtNum(v, 2) : String(v)}`));
      if (chips.length) card.append(el('div.ov-chips', {}, chips));
    }
    card.append(el('div.ov-stats', {}, KEY_STATS.map((k) => statRow(k, t, { players: ctx.players }))));
    let tips = exploitTips(t, ctx.players).map((x) => x.text);
    if (!tips.length && reveal && def && def.howToBeat) tips = [def.howToBeat];
    const notesFromAdvice = st.advice && st.advice.exploit && Array.isArray(st.advice.exploit.notes) ? st.advice.exploit.notes.filter((n) => n && n.seat === seat && n.effect) : [];
    card.append(el('h4.ov-h4', {}, 'How to exploit'), tips.length || notesFromAdvice.length ? el('ul.ov-tips', {}, tips.map((x) => el('li', {}, x)), notesFromAdvice.slice(0, 2).map((n) => el('li', {}, `${STAT_LABELS[n.stat] || n.stat}: ${n.effect}`))) : el('p.ov-muted', {}, 'Not enough hands yet for specific tips: watch fold to c-bet and showdown frequency.'));
    if (reveal && def && def.howToBeat && tips[0] !== def.howToBeat) card.append(el('p.ov-muted.ov-howbeat', {}, `Bot notes: ${def.howToBeat}`));
    // more: all stats, showdowns, notes
    const more = el('details.ov-more', { open: st.focusSeat === seat || null }, el('summary', {}, 'All stats, showdowns, notes'));
    more.append(el('div.ov-stats', {}, MORE_STATS.map((k) => statRow(k, t, { players: ctx.players }))));
    const sds = (s.tracker.showdowns || []).filter((x) => x.player === seat).slice(-6).reverse();
    more.append(el('h4.ov-h4', {}, 'Showdowns seen'));
    if (!sds.length) more.append(el('p.ov-muted', {}, 'None yet.'));
    else
      more.append(
        el(
          'ul.ov-sds',
          {},
          sds.map((x) => {
            const rec = s.history.find((r) => r.number === x.hand);
            const won = rec && rec.result && rec.result.won ? rec.result.won[seat] > 0 : null;
            return el('li', {}, el('span.ov-muted', {}, `#${x.hand}`), miniCards(x.hole, { size: 'xs' }), el('b', {}, x.cls), el('span.ov-sd-line', {}, showdownLine(rec, seat) || x.line || ''), won === null ? null : el(`span.${won ? 'pos' : 'neg'}`, {}, won ? 'won' : 'lost'));
          }),
        ),
      );
    const ta = el('textarea.ov-notes', { rows: 2, placeholder: 'Notes about this player (saved on this device)', 'aria-label': `Notes about ${name}` });
    ta.value = typeof notes[name] === 'string' ? notes[name] : '';
    ta.addEventListener('input', () => {
      notes[name] = ta.value;
      clearTimeout(st.notesTimer);
      st.notesTimer = setTimeout(() => store.save('notes', notes), 400);
    });
    ta.addEventListener('blur', () => {
      store.save('notes', notes);
      if (st.dirty.has('players')) schedule();
    });
    more.append(tagPicker(name), el('label.ov-h4', {}, 'Notes'), ta);
    card.append(more);
    return card;
  }

  function heroCard(ctx) {
    const s = S();
    const hero = s.hero;
    const t = guard(() => s.tracker.tendencies(hero));
    if (!t) return null;
    const tg = heroTargets(ctx.players);
    const card = el('article.ov-player.is-hero', {}, el('header.ov-player-h', {}, avatarEl({ name: nameOf(hero), key: 'hero', hero: true, size: 36 }), el('div.ov-player-name', {}, el('b', {}, 'You'), el('span.ov-muted', {}, `vs approx. targets for ${ctx.players}-handed play`)), el('div.ov-player-res', {}, el('span.ov-muted', {}, `${t.hands} hands`))));
    card.append(el('div.ov-stats', {}, ['vpip', 'pfr', 'threeBet', 'foldToCbet', 'wtsd', 'af'].map((k) => statRow(k, t, { target: tg[k], players: ctx.players }))));
    const verdicts = [];
    for (const k of ['vpip', 'pfr', 'threeBet', 'foldToCbet', 'wtsd']) {
      const s2 = t[k];
      const p = P(s2);
      if (p === null || s2.n < 20 || !tg[k]) continue;
      if (p < tg[k][0]) verdicts.push(`${STAT_LABELS[k]} ${fmtPct(p)} vs ~${fmtPct(tg[k][0])}–${fmtPct(tg[k][1])}: ${TARGET_HINT[k][0]}.`);
      else if (p > tg[k][1]) verdicts.push(`${STAT_LABELS[k]} ${fmtPct(p)} vs ~${fmtPct(tg[k][0])}–${fmtPct(tg[k][1])}: ${TARGET_HINT[k][1]}.`);
    }
    card.append(verdicts.length ? el('ul.ov-tips', {}, verdicts.slice(0, 3).map((v) => el('li', {}, v))) : el('p.ov-muted', {}, t.hands < 20 ? 'Play about 20 hands for a first comparison.' : 'Your main numbers are inside the target bands.'));
    return card;
  }

  function renderPlayers(panel) {
    clear(panel);
    const s = S();
    if (!s) {
      panel.append(emptyState('No game running', 'Opponent stats appear once hands are played.'));
      return;
    }
    const state = C.tableState();
    if (!state) return;
    const ctx = { players: state.seats.length, reveal: revealTypes() };
    const opps = state.seats.filter((x) => !x.isHero);
    if (opps.length > 1) {
      const strip = el('div.ov-strip', { role: 'toolbar', 'aria-label': 'Jump to a player' });
      for (const o of opps) {
        const def = s.bots[o.seat] && s.bots[o.seat].def;
        strip.append(
          el(
            `button.ov-strip-b${st.focusSeat === o.seat ? '.is-on' : ''}`,
            { type: 'button', title: o.name, 'aria-label': `Show ${o.name}`, onclick: () => setTab('players', { seat: o.seat }) },
            avatarEl({ name: o.name, key: def ? def.id : o.name, tier: ctx.reveal && def ? def.tier : null, hidden: !ctx.reveal, size: 28 }),
            el('span', {}, tagDot(o.name), o.name.length > 8 ? `${o.name.slice(0, 7)}…` : o.name),
          ),
        );
      }
      panel.append(strip);
    }
    if (!s.handsPlayed) panel.append(el('p.ov-note', {}, 'Stats fill in as hands finish. Shaded bars show the 95% interval: wide bars mean "not sure yet".'));
    for (const o of opps) {
      const c = guard(() => playerCard(o, ctx));
      if (c) panel.append(c);
    }
    if (s.hero >= 0) {
      const h = guard(() => heroCard(ctx));
      if (h) panel.append(h);
    }
    if (st.focusSeat != null) {
      const target = panel.querySelector(`#ov-player-${st.focusSeat}`);
      st.focusSeat = null;
      if (target)
        requestAnimationFrame(() => {
          const top = target.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop - 8;
          body.scrollTop = Math.max(0, top);
        });
    }
  }

  // ------------------------------------------------------------------ SESSION

  function tileRow(items) {
    return el(
      'div.ov-tiles',
      {},
      items.filter(Boolean).map(([k, label, value, sub, cls, how]) => {
        const t = tile(k, label, value, sub, how);
        if (cls) t.classList.add(cls);
        return t;
      }),
    );
  }

  /** Session: where the EV goes, by spot family and by position (from LEAK_MIN graded decisions on). */
  function leakSection(decisions) {
    const graded = (decisions || []).filter((d) => d && d.grade && d.grade.grade);
    if (graded.length < LEAK_MIN) return null;
    const rows = leakTable(graded, 'spot');
    const total = rows.reduce((t, r) => t + r.lostBB, 0);
    const sec = section('Leak finder', 'ov-leaks');
    if (total < 0.05) {
      sec.append(el('p.ov-muted', {}, `No EV lost yet in ${graded.length} graded decisions.`));
      return sec;
    }
    const max = rows[0].lostBB || 1;
    const list = el('ul.ov-leak-list');
    rows.slice(0, 5).forEach((r, i) => {
      const bar = el('span.ov-leak-bar');
      bar.style.width = `${Math.max(2, Math.round((r.lostBB / max) * 100))}%`;
      list.append(
        el(
          `li${i < 3 && r.lostBB >= 0.05 ? '.is-top' : ''}`,
          {},
          el('span.ov-leak-name', {}, r.label),
          el('span.ov-leak-track', { 'aria-hidden': 'true' }, bar),
          el('b', {}, `${fmtNum(r.lostBB, 1)} bb`),
          el('span.ov-leak-sub', {}, `${r.n} decision${r.n === 1 ? '' : 's'} · ${r.bad} error${r.bad === 1 ? '' : 's'} · ${fmtPct(r.lostBB / total)} of EV lost`),
        ),
      );
    });
    sec.append(list);
    const pos = leakTable(graded, 'position').filter((r) => r.lostBB >= 0.05).slice(0, 4);
    if (pos.length) sec.append(el('p.ov-leak-pos', {}, el('span.ov-muted', {}, 'By position: '), pos.map((r, i) => el('span', {}, `${i ? ' · ' : ''}${r.label} ${fmtNum(r.lostBB, 1)} bb`))));
    sec.append(el('p.ov-note', {}, 'EV lost is the coach estimate (bb). Small samples swing: treat a leak as real once it repeats.'));
    return sec;
  }

  /** 'Hand #N' in the costliest list: a link where the Review can show that hand, else plain text that says why not. */
  function handRef(n, place) {
    const label = `Hand #${n}`;
    if (place === 'kept' || place === 'live') return el('button.ov-link', { type: 'button', onclick: () => setTab('review', { hand: n }) }, label);
    if (place === 'dropped') return el('span.ov-worst-gone', { title: 'Only the most recent hands are kept for review.' }, `${label} (no longer kept)`);
    return el('span.ov-worst-gone', { title: 'The connection was lost before this hand ended, so it was not recorded.' }, `${label} (not recorded)`);
  }

  function renderSession(panel) {
    clear(panel);
    const s = S();
    if (!s) {
      panel.append(emptyState('No game running', 'Session results appear here.'));
      return;
    }
    if (C.spectating) {
      renderLeaderboard(panel);
      return;
    }
    const hero = s.hero;
    const wr = guard(() => s.tracker.winrate(hero)) || {};
    const hands = wr.hands || 0;
    const sgn = (x) => (x > 0.005 ? 'pos' : x < -0.005 ? 'neg' : 'zero');
    const sb = fmtSigned; // one signed format for results and rates, here and in the leaderboard and the results sheet
    if (s.over) panel.append(el('p.ov-note.is-strong', {}, s.mode === 'tournament' ? 'The tournament is over.' : 'The session is over.'));
    const ci = Array.isArray(wr.ci100) && num(wr.ci100[0]) !== null && num(wr.ci100[1]) !== null ? (wr.ci100[1] - wr.ci100[0]) / 2 : null;
    panel.append(
      section(
        [el('span', {}, 'Results'), el('span.ov-h-sub', {}, `${hands} hand${hands === 1 ? '' : 's'}`)],
        'ov-results',
        tileRow([
          ['net', 'Net', `${sb(wr.netBB)} bb`, '', `v-${sgn(wr.netBB || 0)}`, 'Chips won or lost, in big blinds of each hand.'],
          ['bb100', 'bb/100', hands >= 10 ? sb(wr.bb100, 0) : '–', hands >= 10 && ci !== null ? `± ${fmtNum(ci, 0)} (95%)` : 'after 10 hands', hands >= 10 ? `v-${sgn(wr.bb100 || 0)}` : '', 'Win rate per 100 hands with its 95% interval; poker results need thousands of hands to settle.'],
          ['ev100', 'All-in EV bb/100', hands >= 10 ? sb(wr.evBb100, 0) : '–', 'luck removed from all-ins', '', 'Win rate if every all-in paid its equity instead of the actual run-out.'],
          ['luck', 'Luck', `${sb(wr.luckBB)} bb`, 'net minus all-in EV', `v-${sgn(wr.luckBB || 0)}`, 'Positive = you ran above your all-in equity.'],
        ]),
      ),
    );
    // practice: under 'After the hand' / 'Off' the hand being played stays out until it is over (hud.js heldHand), or
    // the totals, the costliest list and the leak finder would give away the grades the Spot tab holds back
    const decisions = shownDecisions(C, settings());
    const ps = practiceStats(decisions, hands);
    const pr = section(
      'Practice',
      'ov-practice',
      tileRow([
        ['graded', 'Decisions graded', String(ps.graded), '', '', 'Every decision is graded in the background, even with the overlay closed.'],
        ['acc', 'Accuracy', ps.accuracy === null ? '–' : fmtPct(ps.accuracy), 'Best, Good or Fine', '', 'Share of graded decisions within the coach mix or close to it. Taken-back decisions are not counted.'],
        hands >= 20 ? ['lost', 'EV lost / 100 hands', ps.lostPer100 === null ? '–' : `${fmtNum(ps.lostPer100, 1)} bb`, `${fmtNum(ps.lostBB, 1)} bb in total (est.)`, '', 'Sum of the estimated EV given up by your decisions outside the coach\'s mix, per 100 hands.'] : ['lost', 'EV lost', `${fmtNum(ps.lostBB, 1)} bb`, 'estimated', '', 'Sum of the estimated EV given up by your decisions outside the coach\'s mix (shown per 100 hands from hand 20).'],
        ['help', 'Hints · take-backs', `${(C.practice && C.practice.hints) || 0} · ${(C.practice && C.practice.takebacks) || 0}`, 'help used', '', 'Hints asked for (G) and decisions taken back (Z). Both are counted, never hidden.'],
      ]),
    );
    if (decisions.length < C.decisions.length) pr.append(el('p.ov-muted.ov-held', {}, 'This hand’s decisions are counted when the hand is over (coach timing).'));
    if (ps.graded) {
      const bar = el('div.ov-gradebar', { role: 'img', 'aria-label': `Grades: ${GRADE_ORDER.filter((g) => ps.counts[g]).map((g) => `${ps.counts[g]} ${g}`).join(', ')}` });
      const lg = el('ul.ov-grade-legend');
      for (const g of GRADE_ORDER) {
        const n = ps.counts[g] || 0;
        if (!n) continue;
        const seg = el(`span.ov-gb.g-${g}`, { title: `${n}` });
        seg.style.flex = `${n} 1 0px`;
        bar.append(seg);
        lg.append(el('li', {}, gradeChip(g, { compact: true }), el('b', {}, String(n))));
      }
      pr.append(bar, lg);
      const worst = decisions.filter((d) => d.grade && BAD.has(d.grade.grade)).sort((a, b) => (num(b.grade.evLossBB) ?? 0) - (num(a.grade.evLossBB) ?? 0)).slice(0, 3);
      if (worst.length) {
        // a link where the Review can show the hand: a kept one, or the one being played (handPlace)
        const hist = s.history || [];
        const liveHand = s.hand && !handOverNow() ? s.hand.number : null;
        pr.append(
          el('h4.ov-h4', {}, 'Costliest decisions'),
          el(
            'ul.ov-worst',
            {},
            worst.map((d) =>
              el(
                'li',
                {},
                handRef(d.handNumber, handPlace(d.handNumber, hist, liveHand)),
                el('span.ov-muted', {}, ` ${d.street} · `),
                el('span', {}, chosenText(d, null)),
                gradeChip(d.grade, { exact: !!(d.advice && d.advice.source === 'NASH_HU') }),
              ),
            ),
          ),
        );
      }
    }
    panel.append(pr);
    const leaks = leakSection(decisions);
    if (leaks) panel.append(leaks);
    // chart
    const chartSec = section('Cumulative result', 'ov-chartsec');
    const series = guard(() => s.tracker.series(hero));
    if (series && series.net && series.net.length > 2) {
      const box = el('div.ov-chart');
      chartSec.append(box);
      panel.append(chartSec);
      requestAnimationFrame(() =>
        guard(() => {
          if (!box.isConnected) return;
          lineChart(box, {
            series: [
              { name: 'Won (bb)', values: series.net, color: 'var(--series-1)' },
              { name: 'All-in EV (bb)', values: series.ev, color: 'var(--series-3)', dash: true },
            ],
            height: 190,
            includeZero: true,
            xName: 'Hand',
            yFmt: (v) => `${fmtNum(v, Math.abs(v) < 10 ? 1 : 0)}`,
            ariaLabel: `Cumulative result over ${hands} hands: ${fmtNum(series.net[series.net.length - 1], 1)} bb won, ${fmtNum(series.ev[series.ev.length - 1], 1)} bb all-in EV`,
          });
          st.charts.push(box);
        }),
      );
    } else {
      chartSec.append(el('p.ov-muted', {}, 'The chart appears after a few hands.'));
      panel.append(chartSec);
    }
    // profit per opponent
    const prof = profitByOpponent(s.history, hero);
    const rows = [...prof.entries()].sort((a, b) => b[1] - a[1]);
    const ps2 = section('Profit per opponent', 'ov-prof');
    if (!rows.length) ps2.append(el('p.ov-muted', {}, 'Nothing won or lost against anyone yet.'));
    else {
      const max = Math.max(...rows.map((r) => Math.abs(r[1])), 1e-9);
      const list = el('ul.ov-prof-list');
      for (const [seat, v] of rows) {
        const bar = el(`span.ov-prof-bar.${v >= 0 ? 'pos' : 'neg'}`);
        bar.style.width = `${Math.max(2, (Math.abs(v) / max) * 50)}%`;
        bar.style[v >= 0 ? 'left' : 'right'] = '50%';
        list.append(el('li', {}, el('span.ov-prof-name', {}, nameOf(seat)), el('span.ov-prof-track', { 'aria-hidden': 'true' }, bar), el(`b.${v >= 0 ? 'pos' : 'neg'}`, {}, `${v >= 0 ? '+' : '−'}${fmtNum(Math.abs(v), 1)} bb`)));
      }
      ps2.append(list, el('p.ov-muted', {}, `Approximate: each pot's result split by who paid in or collected${s.history.length >= 500 ? ' (last 500 hands)' : ''}.`));
    }
    panel.append(ps2);
  }

  function renderLeaderboard(panel) {
    const s = S();
    const rows = s.game.players.map((p, i) => ({ i, name: p.name, wr: guard(() => s.tracker.winrate(i)) || {} })).sort((a, b) => (b.wr.netBB || 0) - (a.wr.netBB || 0));
    const list = el('ol.ov-lb');
    const reveal = revealTypes();
    for (const r of rows) {
      const def = s.bots[r.i] && s.bots[r.i].def;
      const lb = leaderboardResult(r.wr);
      list.append(el('li', {}, avatarEl(seatAvatar(r.name, def, reveal, 24)), el('span.ov-lb-name', {}, r.name, def && reveal ? el('span.ov-muted', {}, ` ${def.short || def.style || ''}`) : null), el(`b.${lb.tone}`, {}, lb.net), el('span.ov-muted', {}, lb.rate)));
    }
    panel.append(section(`Leaderboard · ${s.handsPlayed} hands`, 'ov-lbsec', list, el('p.ov-muted', {}, 'Short samples are mostly luck: a few hundred hands say little about who plays best.')));
  }

  // ------------------------------------------------------------------ TOURNAMENT

  function renderTournament(panel) {
    clear(panel);
    const s = S();
    if (!s || s.mode !== 'tournament') {
      panel.append(emptyState('Sit & Go only', 'Levels, payouts and ICM appear in tournament games.'));
      return;
    }
    const L = s.levelInfo || {};
    const players = s.game.players;
    const n = players.length;
    const pay = payoutsFor(n);
    const running = !!s.hand && !s.isHandOver();
    const stacks = players.map((p) => Math.max(0, p.stack + (running ? p.contributed : 0)));
    const alive = stacks.filter((x) => x > 0).length;
    const bbNow = L.bb || s.game.bigBlind;
    const lvl = section('Blinds', 'ov-level');
    lvl.append(
      tileRow([
        ['lvl', 'Level', String(L.level ?? '–'), `${fmtNum(L.sb, 0)}/${fmtNum(L.bb, 0)}${L.ante ? ` ante ${fmtNum(L.ante, 0)}` : ''}`, '', null],
        ['next', 'Next level', L.next ? `${fmtNum(L.next.sb, 0)}/${fmtNum(L.next.bb, 0)}` : '–', L.next ? `${L.next.ante ? `ante ${fmtNum(L.next.ante, 0)} · ` : ''}in ${L.handsLeft ?? '–'} hand${L.handsLeft === 1 ? '' : 's'}` : '', '', null],
        ['left', 'Players left', `${alive} of ${n}`, `${pay.length} paid`, '', null],
      ]),
    );
    lvl.append(el('p.ov-muted', {}, `Payouts: ${pay.map((p, i) => `${i + 1}${['st', 'nd', 'rd'][i] || 'th'} ${fmtPct(p)}`).join(' · ')} of the prize pool`));
    panel.append(lvl);
    const icm = alive >= 2 ? guard(() => icmEquity(stacks, pay)) : null;
    const hero = s.hero;
    const heroAlive = hero >= 0 && stacks[hero] > 0;
    const tbl = el('table.ov-sng', {}, el('caption.ov-sr', {}, 'Chip counts, M-ratio, ICM equity and bubble factors'), el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Player'), el('th', { scope: 'col' }, 'Chips'), el('th', { scope: 'col', title: 'M = stack ÷ (small blind + big blind + all antes)' }, 'M'), el('th', { scope: 'col', title: 'Share of the prize pool by the Independent Chip Model' }, 'ICM'), heroAlive ? el('th', { scope: 'col', title: 'Bubble factor of your all-in against this player: > 1 means call tighter' }, 'BF') : null)));
    const tb = el('tbody');
    const order = players.map((p, i) => i).sort((a, b) => stacks[b] - stacks[a]);
    const orbit = (L.sb || 0) + (L.bb || 0) + (L.ante || 0) * alive;
    for (const i of order) {
      const out = stacks[i] <= 0;
      const place = s.places.find((x) => x.seat === i);
      const bf = heroAlive && i !== hero && !out && alive >= 3 ? guard(() => bubbleFactor(stacks, pay, hero, i)) : null;
      tb.append(
        el(
          `tr${i === hero ? '.is-hero' : ''}${out ? '.is-out' : ''}`,
          {},
          el('td', {}, i === hero ? 'You' : players[i].name),
          el('td.num', {}, out ? (place ? `Finished ${place.place}${['st', 'nd', 'rd'][place.place - 1] || 'th'}` : 'Out') : `${fmtNum(stacks[i], 0)} · ${fmtNum(stacks[i] / bbNow, 1)} bb`),
          el('td.num', {}, out || !orbit ? '–' : fmtNum(stacks[i] / orbit, 1)),
          el('td.num', {}, icm && !out ? fmtPct(icm[i], 1) : '–'),
          heroAlive ? el('td.num', {}, bf === null || bf === undefined ? '–' : Number.isFinite(bf) ? fmtNum(bf, 2) : '∞') : null,
        ),
      );
    }
    tbl.append(tb);
    panel.append(section('Stacks & ICM', 'ov-icm', el('div.ov-tablewrap', {}, tbl), el('p.ov-muted', {}, 'ICM (Malmuth–Harville) turns chips into prize shares. A bubble factor above 1 means losing an all-in costs more prize equity than winning it gains: call tighter.')));
    if (heroAlive && stacks[hero] / bbNow <= 20) panel.append(el('p.ov-note', {}, `You have ${fmtNum(stacks[hero] / bbNow, 1)} bb: jam-or-fold ranges apply. The coach's push/fold advice is chip EV; ICM tightens calling ranges near the money.`));
  }

  // ------------------------------------------------------------------ review module

  const review = createReview({ controller: C, getSettings: settings, actions, isVisible: () => st.open && st.tab === 'review' });

  // ------------------------------------------------------------------ controller events

  const offs = [];
  const on = (type, fn) => offs.push(C.on(type, (d) => guard(() => fn(d || {}))));
  let adviceOff = null;
  const subscribeAdvice = (yes) => {
    if (yes && !adviceOff) adviceOff = C.on('advice', (d) => guard(() => onAdvice(d || {})));
    else if (!yes && adviceOff) {
      adviceOff();
      adviceOff = null;
    }
  };
  function onAdvice({ advice, seat }) {
    const s = S();
    if (!s || !advice) return;
    if (seat === s.hero || C.spectating) {
      st.advice = advice;
      st.adviceKey = curKey();
      st.adviceSeat = seat;
      invalidate('spot', 'ranges');
    }
  }
  subscribeAdvice(true);

  on('game', () => {
    st.advice = null;
    st.adviceKey = '';
    st.revealed.clear();
    st.liveEq = null;
    st.focusSeat = null;
    review.reset();
    setUnseen(false);
    hideHintPop();
    updateTabButtons();
    invalidate(...TAB_IDS);
  });
  on('hand', () => {
    st.revealed.clear();
    st.advice = null;
    st.adviceKey = '';
    hideHintPop();
    updateTabButtons();
    invalidate('spot', 'ranges', 'tournament');
    if (st.tab === 'review') review.liveUpdate();
  });
  const pacer = makePacer();
  const paced = pacer.run;
  const stopPacing = pacer.stop;
  on('update', () => {
    if (!st.open) return;
    schedule(); // peek + mini-bar
    // each run checks again: the tab or the turn may have changed by the time a trailing run comes
    if (st.tab === 'spot' && !heroTurnNow()) paced('spot', 180, () => st.open && st.tab === 'spot' && !heroTurnNow() && invalidate('spot'));
    if (st.tab === 'review') paced('review', 150, () => st.open && st.tab === 'review' && review.liveUpdate());
    if (st.tab === 'tournament') paced('tournament', 400, () => st.open && st.tab === 'tournament' && invalidate('tournament'));
  });
  on('heroTurn', () => {
    if (st.open && settings().followTurn !== false && st.tab !== 'spot') setTab('spot', { open: false, persist: false });
    invalidate('spot', 'ranges');
    if (st.open) ensureAdvice();
  });
  on('action', ({ human }) => {
    if (human) hideHintPop();
  });
  on('graded', ({ decision }) => {
    invalidate('spot', 'ranges', 'review', 'session');
    if (decision && decision.grade && !(st.open && (st.tab === 'spot' || st.tab === 'review') && !(st.sheet && st.snap === 'peek'))) setUnseen(true);
  });
  on('handEnd', ({ record }) => {
    review.onHandEnd(record);
    invalidate(...TAB_IDS);
    const s = S();
    const decs = record ? handDecisions(record.number) : [];
    if (decs.length && !(st.open && (st.tab === 'review' || st.tab === 'spot'))) setUnseen(true);
    if (settings().autoReviewOnMistake && decs.some((d) => d.grade && (d.grade.grade === 'mistake' || d.grade.grade === 'blunder'))) setTab('review', { hand: record.number, persist: false });
    if (s && s.over && st.open) setTab('session', { persist: false });
  });
  on('restore', () => {
    st.advice = null;
    st.adviceKey = '';
    invalidate(...TAB_IDS);
  });
  on('gameOver', () => {
    invalidate('session', 'tournament', 'players');
    if (st.open) setTab('session', { persist: false });
  });
  on('settings', () => invalidate(st.tab));

  // ------------------------------------------------------------------ document events

  const onSize = (e) =>
    guard(() => {
      const d = e.detail || {};
      st.sizeTo = num(d.to);
      st.sizeKey = curKey();
      if (!st.open || st.tab !== 'spot' || !heroTurnNow()) return;
      const old = panels.spot.querySelector('[data-tile="evbet"]');
      const adv = currentAdvice();
      if (old && adv) old.replaceWith(evBetTile(adv, C.tableState()));
    });
  const onHudPlayer = (e) => guard(() => setTab('players', { seat: e.detail ? e.detail.seat : null }));
  const onHudSpot = () => guard(() => setTab('spot'));
  document.addEventListener('sizechange', onSize);
  document.addEventListener('hud-open-player', onHudPlayer);
  document.addEventListener('hud-open-spot', onHudSpot);

  // ------------------------------------------------------------------ API

  const api = {
    open(on) {
      if (on) tableFirst();
      setOpen(on);
    },
    toggle() {
      if (!st.open) tableFirst();
      setOpen(!st.open);
    },
    isOpen: () => st.open,
    setTab,
    hint() {
      guard(hint);
    },
    refresh() {
      syncPins();
      updateTabButtons();
      applyGeometry();
      invalidate(...TAB_IDS);
    },
    setSnap(snap) {
      setSnap(snap);
    },
    get tab() {
      return st.tab;
    },
    get snap() {
      return st.sheet ? st.snap : null;
    },
    destroy() {
      stopPacing();
      offs.forEach((f) => f());
      subscribeAdvice(false);
      document.removeEventListener('sizechange', onSize);
      document.removeEventListener('hud-open-player', onHudPlayer);
      document.removeEventListener('hud-open-spot', onHudSpot);
      window.removeEventListener('resize', onResize);
      if (ro) ro.disconnect();
      disconnectCharts();
      hideHintPop();
      review.reset();
      clear(root);
    },
  };

  applyMode();
  updateTabButtons();
  setOpen(!!init.overlayOpen, { persist: false });
  if (!st.open) root.hidden = true;
  return api;
}
