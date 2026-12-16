// Review tab of the Coach & Stats overlay.
//
//   createReview({ controller, getSettings, actions, isVisible })
//     -> { render(container), onHandEnd(record), reset(), select(handNumber), liveUpdate() }
//
// - While a hand runs: a live action log with public information only (no hidden cards, no bot reasoning).
// - The selected finished hand (default: the latest): summary (hero cards, board, result, all-in EV and luck), who had
//   what, a timeline by street with every hole card revealed (when settings.revealFoldedInReview allows it; otherwise
//   only showdown hands, like session.publicHistory), bot reasons/tags, and at each hero decision the grade, the coach
//   mix, the EV difference and the hindsight equity against the actual cards (computed in idle time, never on the
//   game loop). Buttons: Replay on table / Replay from here, Retry from this decision (controller.canRetry), Copy hand
//   history (formatHand), Star (store 'starred').
// - History: the last 100 hands with filters All / Mistakes (sorted by EV lost) / Big pots / Showdowns / Starred.
// render() is called lazily by the overlay when the tab is visible and dirty; liveUpdate() patches only the live log.
// Pure helpers (exported for tests): heroActionIndexes, liveOppsAt, boardAt, potTotalBB, worstGrade, hindsightVerdict,
// matchAdviceAction, filterHands, startsAtDeal, bestPlayed, evLine, lossWord.

import { el, clear } from './dom.js';
import { fmtNum, fmtAmt, fmtSignedAmt, fmtPct, actionText } from './format.js';
import { avatarEl } from './avatar.js';
import * as store from './store.js';
import { icon, miniCards, mixBar, gradeChip, actionLabel, actionKind, evBBOf, num, sortActions, lossOf, lossIsExact } from './hud.js';
import { decisionForAction } from './decisionlog.js';
import { formatHand } from '../game/handhistory.js';
import { calcEquity } from '../core/equity.js';
import { describeScore } from '../core/evaluator.js';
import { RNG } from '../core/rng.js';

const STREET_LABEL = { preflop: 'Preflop', flop: 'Flop', turn: 'Turn', river: 'River' };
const GOOD = new Set(['best', 'in-mix', 'fine']);
const BAD = new Set(['inaccuracy', 'mistake', 'blunder']);
const GRADE_RANK = { best: 0, 'in-mix': 1, fine: 2, inaccuracy: 3, mistake: 4, blunder: 5 };
const FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'mistakes', label: 'Mistakes' },
  { id: 'big', label: 'Big pots' },
  { id: 'showdowns', label: 'Showdowns' },
  { id: 'starred', label: 'Starred' },
];
const BIG_POT_BB = 20;
const HISTORY_ROWS = 100;

const guard = (fn) => {
  try {
    return fn();
  } catch (err) {
    console.error('[review]', err);
    return undefined;
  }
};
const idle = (fn) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(fn, { timeout: 900 }) : setTimeout(fn, 50));
const ordinalStreet = (s) => (s === 'preflop' ? 'preflop' : `on the ${s}`);

// ------------------------------------------------------------------ pure helpers

/** Indexes (into rec.events) of the hero's action events, in order. */
export function heroActionIndexes(rec, hero) {
  const out = [];
  if (!rec || !Array.isArray(rec.events)) return out;
  rec.events.forEach((e, i) => {
    if (e && e.type === 'action' && e.player === hero) out.push(i);
  });
  return out;
}

/** Opponents of `hero` still in the hand just before event #idx (had cards, not folded yet). */
export function liveOppsAt(rec, idx, hero) {
  if (!rec || !Array.isArray(rec.holes)) return [];
  const folded = new Set();
  for (let i = 0; i < Math.min(idx, rec.events.length); i++) {
    const e = rec.events[i];
    if (e && e.type === 'action' && e.action === 'fold') folded.add(e.player);
  }
  const out = [];
  rec.holes.forEach((h, seat) => {
    if (seat !== hero && Array.isArray(h) && h.length === 2 && !folded.has(seat)) out.push(seat);
  });
  return out;
}

/** Seats dealt into the hand (any record: in a public record hidden hands are [] but still took part). */
function dealtSeats(rec) {
  const set = new Set();
  for (const e of rec.events || []) if (e && (e.type === 'action' || e.type === 'post') && e.kind !== 'ante') set.add(e.player);
  (rec.holes || []).forEach((h, i) => {
    if (Array.isArray(h) && h.length === 2) set.add(i);
  });
  return [...set].sort((a, b) => a - b);
}

/** Opponents not folded before event #idx, by the actions (works without knowing their cards). */
function contestingAt(rec, idx, hero) {
  const folded = new Set();
  for (let i = 0; i < Math.min(idx, rec.events.length); i++) {
    const e = rec.events[i];
    if (e && e.type === 'action' && e.action === 'fold') folded.add(e.player);
  }
  return dealtSeats(rec).filter((s) => s !== hero && !folded.has(s));
}

/** Board just before event #idx. */
export function boardAt(rec, idx) {
  let board = [];
  if (!rec || !Array.isArray(rec.events)) return board;
  for (let i = 0; i < Math.min(idx, rec.events.length); i++) {
    const e = rec.events[i];
    if (e && e.type === 'street' && Array.isArray(e.board)) board = e.board;
  }
  return board.slice();
}

/** Total pot of a finished hand in big blinds. */
export function potTotalBB(rec) {
  const r = rec && rec.result;
  const bb = rec && rec.bigBlind;
  if (!r || !bb) return 0;
  const sum = Array.isArray(r.pots) ? r.pots.reduce((s, p) => s + (num(p && p.amount) ?? 0), 0) : 0;
  return sum / bb;
}

/** Worst grade among decisions (or null). */
export function worstGrade(decs) {
  let w = null;
  for (const d of decs || []) {
    const g = d && d.grade && d.grade.grade;
    if (g && GRADE_RANK[g] !== undefined && (w === null || GRADE_RANK[g] > GRADE_RANK[w])) w = g;
  }
  return w;
}

/** EV lost (bb) summed over decisions (plays inside the coach's mix lose nothing: hud.js lossOf). */
function lostOf(decs) {
  let s = 0;
  for (const d of decs || []) s += (d && lossOf(d.grade)) || 0;
  return s;
}

/**
 * One line that separates decision quality from the result.
 * grade: grade id or null; eq: hero equity vs the actual cards at the decision; chosen: action type; won: hero won chips.
 */
export function hindsightVerdict(grade, eq, chosen, won) {
  if (num(eq) === null) return '';
  const p = fmtPct(eq);
  const good = grade ? GOOD.has(grade) : null;
  if (chosen === 'fold') {
    if (good === null) return eq >= 0.5 ? `You folded the best hand at that moment (${p}).` : `You were behind when you folded (${p}).`;
    if (good) return eq >= 0.5 ? `Right fold against their range; this time you were ahead (${p}).` : `Good fold: you were behind (${p}).`;
    return eq >= 0.5 ? `Costly fold: you were ahead (${p}).` : `The coach wanted to continue, but this time you were behind (${p}).`;
  }
  if (good === null) return `You had ${p} against their actual cards.`;
  if (good) {
    if (!won && eq >= 0.5) return `Good decision, unlucky (${p} to win).`;
    if (!won) return `Good decision against their range; they had it this time (${p}).`;
    return `Good decision (${p} against their actual cards).`;
  }
  if (won) return `It worked (${p} at the time), but the coach prefers another line: judge the decision, not the result.`;
  return `Costly: off the coach's mix and ${eq >= 0.5 ? 'ahead' : 'behind'} at the time (${p}).`;
}

/** The coach action that corresponds to what the hero did (nearest size for bets/raises), or null. */
export function matchAdviceAction(actions, chosen) {
  if (!Array.isArray(actions) || !chosen) return null;
  const t = chosen.type;
  if (t === 'fold' || t === 'check' || t === 'call') return actions.find((a) => a && a.type === t) || null;
  const amt = num(chosen.amount);
  const cands = actions.filter((a) => a && (actionKind(a) === 'raise' || a.type === 'allin') && num(a.to) !== null);
  if (!cands.length) return null;
  if (amt === null) return cands[0];
  return cands.reduce((b, a) => (Math.abs(a.to - amt) < Math.abs(b.to - amt) ? a : b), cands[0]);
}

/**
 * The action a decision is graded against, as the advisor picks it (advisor.js pickBestEV): the highest EV among the
 * actions the strategy plays (frequency above 0). A 0% alternative (another size, an all-in the strategy never makes)
 * is priced against a guessed reply, so it is never the bar, even when its estimate is higher; and when a played
 * action has no EV the bar is the most frequent action. Worked out from the actions alone, because the advice of an
 * older decision is trimmed to its source and actions (decisionlog.js). Pure; null without actions.
 */
export function bestPlayed(actions, bb) {
  const acts = (Array.isArray(actions) ? actions : []).filter((a) => a && typeof a === 'object');
  if (!acts.length) return null;
  const freq = (a) => num(a.freq) ?? 0;
  const top = acts.reduce((b, a) => (freq(a) > freq(b) ? a : b), acts[0]);
  if (acts.some((a) => freq(a) > 0 && evBBOf(a, bb) === null)) return top;
  const played = acts.filter((a) => freq(a) > 0);
  const priced = played.length ? played : acts.filter((a) => evBBOf(a, bb) !== null);
  if (!priced.length) return top;
  return priced.reduce((b, a) => {
    const x = evBBOf(a, bb);
    const y = evBBOf(b, bb);
    return x > y + 1e-9 || (Math.abs(x - y) <= 1e-9 && freq(a) > freq(b)) ? a : b;
  }, priced[0]);
}

/**
 * The figures of a decision's EV line in the Review, in big blinds (pure): { mine, best, diff }, null when unknown.
 *   mine  the coach's EV of what the hero did (that action, or the nearest listed size)
 *   best  the EV the grade measured against (bestPlayed), so the line agrees with the grade chip next to it
 *   diff  what the decision gave up, zero or negative: the grade's own EV loss, or mine - best when not graded (an
 *         action outside the mix that is priced above the bar gave up nothing, as in the grading)
 */
export function evLine(d, bb) {
  const adv = d && d.advice;
  const acts = adv && Array.isArray(adv.actions) ? adv.actions.filter((a) => a && typeof a === 'object') : [];
  if (!acts.length) return { mine: null, best: null, diff: null };
  const mineAct = matchAdviceAction(acts, d.chosen);
  const mine = mineAct ? evBBOf(mineAct, bb) : null;
  const best = evBBOf(bestPlayed(acts, bb), bb);
  const loss = d.grade ? num(d.grade.evLossBB) : null;
  const diff = loss !== null ? (loss > 0 ? -loss : 0) : mine !== null && best !== null ? Math.min(0, mine - best) : null;
  return { mine, best, diff };
}

/** 'exact' when every EV loss among these decisions was graded against the heads-up Nash solution, else 'est.'. Pure. */
export function lossWord(decs) {
  const lost = (decs || []).filter((d) => d && (lossOf(d.grade) || 0) > 0);
  return lost.length > 0 && lost.every((d) => lossIsExact(d)) ? 'exact' : 'est.';
}

const OPENING = new Set(['rebuy', 'restack', 'post']); // what the engine puts first in every hand's events (startHand)

/**
 * Does this list of a hand's events start at the deal? A finished record's always does. The live list of a shared
 * table does not right after a reconnect: the mirror then holds only what happened since, until the player's next
 * turn brings the whole hand (remote.js). In such a list the hero's actions cannot be numbered, so no stored decision
 * can be placed on them. Pure.
 */
export function startsAtDeal(events) {
  return Array.isArray(events) && events.length > 0 && !!events[0] && OPENING.has(events[0].type);
}

/**
 * Hands for the history list (newest first). items: [{ rec, decs, starred }]; filter: FILTERS id.
 * Mistakes are sorted by EV lost (largest first).
 */
export function filterHands(items, filter) {
  let out = items.slice().reverse();
  if (filter === 'mistakes') out = out.filter((x) => x.decs.some((d) => d.grade && BAD.has(d.grade.grade))).sort((a, b) => lostOf(b.decs) - lostOf(a.decs));
  else if (filter === 'big') out = out.filter((x) => potTotalBB(x.rec) >= BIG_POT_BB);
  else if (filter === 'showdowns') out = out.filter((x) => x.rec.result && x.rec.result.showdown);
  else if (filter === 'starred') out = out.filter((x) => x.starred);
  return out.slice(0, HISTORY_ROWS);
}

// ------------------------------------------------------------------ clipboard

async function copyText(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && window.isSecureContext !== false) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand && document.execCommand('copy');
    ta.remove();
    return !!ok;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ the tab

export function createReview({ controller, getSettings, actions = {}, isVisible = () => true }) {
  const C = controller;
  const settings = () => {
    try {
      return (getSettings && getSettings()) || {};
    } catch {
      return {};
    }
  };
  const units = () => (settings().units === 'chips' ? 'chips' : 'bb');
  const S = () => C.session;
  // the hand the table is still running out / showing down (its record exists already): reviewed after 'handEnd'
  const pendingHand = () => (C.settled === false && S() && S().hand ? S().hand.number : null);
  const doneHistory = () => {
    const s = S();
    if (!s) return [];
    const p = pendingHand();
    return p === null ? s.history : s.history.filter((r) => r.number !== p);
  };

  const st = {
    sel: null, // selected hand number (null = latest)
    filter: 'all',
    container: null,
    hind: new Map(), // key -> equity | null (n/a) ; missing = not computed
    queue: [],
    running: false,
    copied: null, // hand number whose history was just copied
    copyFallback: null, // { number, text } when the clipboard is unavailable
  };

  // starred hands: store 'starred' (array of `${seed}:${number}`), in-memory when storage fails
  const starred = new Set(Array.isArray(store.load('starred', [])) ? store.load('starred', []) : []);
  const starKey = (n) => `${S() && S().seed != null ? S().seed : 0}:${n}`;
  const isStarred = (n) => starred.has(starKey(n));
  function toggleStar(n) {
    const k = starKey(n);
    if (starred.has(k)) starred.delete(k);
    else starred.add(k);
    const list = [...starred].slice(-500);
    store.save('starred', list);
    rerender();
  }

  const act = (name, ...args) => {
    const fn = actions && actions[name];
    if (typeof fn === 'function') return guard(() => fn(...args));
    if (name === 'retryFrom') return guard(() => C.retryFrom(args[0]));
    return undefined;
  };

  // ---------------------------------------------------------------- records

  /** The record as the Review may show it: all cards (revealFoldedInReview) or public + the hero's own cards. */
  function viewRecord(n) {
    const s = S();
    if (!s) return null;
    const priv = doneHistory().find((r) => r.number === n);
    if (!priv) return null;
    const reveal = settings().revealFoldedInReview !== false;
    if (reveal) return { rec: priv, reveal: true };
    const pub = (s.publicHistory || []).find((r) => r.number === n);
    const base = pub || { ...priv, holes: priv.holes.map(() => []), decisions: (priv.decisions || []).map((d) => ({ seat: d.seat, street: d.street, action: d.action, human: d.human })) };
    const holes = base.holes.map((h, i) => (i === s.hero && priv.holes[i] ? [...priv.holes[i]] : h));
    return { rec: { ...base, holes }, reveal: false };
  }

  // decisions by hand number: indexed once and rebuilt only when the list changed (the history list asks for every
  // kept hand on each render)
  let decIndex = { list: null, len: -1, last: null, map: new Map() };
  const decisionsOf = (n) => {
    const list = C.decisions || [];
    const last = list.length ? list[list.length - 1] : null;
    if (decIndex.list !== list || decIndex.len !== list.length || decIndex.last !== last) {
      const map = new Map();
      for (const d of list) {
        const a = map.get(d.handNumber);
        if (a) a.push(d);
        else map.set(d.handNumber, [d]);
      }
      decIndex = { list, len: list.length, last, map };
    }
    return decIndex.map.get(n) || [];
  };
  const typesVisible = () => !(settings().hideBotTypes || (C.settings && C.settings.hideBotTypes)) || (!!S() && S().over && C.settled !== false);

  function currentSel() {
    const hist = doneHistory();
    if (!hist.length) return null;
    if (st.sel != null && hist.some((r) => r.number === st.sel)) return st.sel;
    return hist[hist.length - 1].number;
  }

  /** The hand that was asked for but is no longer kept (only the latest hands are), else null. */
  function droppedSel() {
    const hist = doneHistory();
    if (st.sel == null || !hist.length || hist.some((r) => r.number === st.sel)) return null;
    return st.sel < hist[0].number ? st.sel : null;
  }

  // ---------------------------------------------------------------- hindsight equity (idle queue)

  const hindKey = (n, idx) => `${S() ? S().seed : 0}:${n}:${idx}`;

  function hindFor(rec, idx, hero) {
    const key = hindKey(rec.number, idx);
    if (st.hind.has(key)) return st.hind.get(key);
    const opps = contestingAt(rec, idx, hero);
    const known = liveOppsAt(rec, idx, hero);
    if (!opps.length || opps.some((o) => !known.includes(o)) || !rec.holes[hero] || rec.holes[hero].length !== 2) {
      st.hind.set(key, null);
      return null;
    }
    if (!st.queue.some((q) => q.key === key)) st.queue.push({ key, hole: rec.holes[hero].slice(), opps: opps.map((o) => rec.holes[o].slice()), board: boardAt(rec, idx), seed: rec.number * 977 + idx });
    pump();
    return undefined;
  }

  function pump() {
    if (st.running || !st.queue.length) return;
    st.running = true;
    idle(() => {
      st.running = false;
      const job = st.queue.shift();
      if (!job) return;
      let eq = null;
      guard(() => {
        const res = calcEquity({ players: [{ cards: job.hole }, ...job.opps.map((cards) => ({ cards }))], board: job.board }, { mode: 'auto', iterations: 5000, rng: new RNG(job.seed), workLimit: 250000 });
        eq = num(res.players[0].equity);
      });
      st.hind.set(job.key, eq);
      guard(() => patchHind(job.key, eq));
      pump();
    });
  }

  function patchHind(key, eq) {
    const box = st.container;
    if (!box || !box.isConnected) return;
    for (const node of box.querySelectorAll(`[data-hind="${key}"]`)) {
      const verdict = node.dataset.grade || '';
      const chosen = node.dataset.chosen || '';
      const won = node.dataset.won === '1';
      node.textContent = eq === null ? '' : hindsightVerdict(verdict || null, eq, chosen, won);
      node.classList.remove('is-pending');
    }
  }

  // ---------------------------------------------------------------- pieces

  function btn(label, onclick, { cls = '', ic = null, title = '' } = {}) {
    return el(`button.ov-btn${cls ? '.' + cls : ''}`, { type: 'button', title: title || null, onclick }, ic ? icon(ic, { size: 14 }) : null, el('span', {}, label));
  }

  function emptyState(title, text) {
    return el('div.ov-empty', {}, el('p.ov-empty-t', {}, title), text ? el('p.ov-empty-s', {}, text) : null);
  }

  function nameOf(rec, seat) {
    return (rec && rec.names && rec.names[seat]) || `Seat ${seat + 1}`;
  }

  function avatarFor(seat, name, size) {
    const s = S();
    const def = s && s.bots[seat] && s.bots[seat].def;
    const reveal = typesVisible();
    if (s && seat === s.hero) return avatarEl({ name, key: 'hero', hero: true, size });
    return avatarEl({ name, key: def ? def.id : name, tier: reveal && def ? def.tier : null, hidden: !reveal, size });
  }

  function eventRow(rec, e, { hero, bb, botDec, heroDec, idx, reveal, won }) {
    const isHero = e.player === hero;
    const pos = rec.positions ? rec.positions[e.player] : '';
    const kind = e.action === 'bet' || e.action === 'raise' ? 'raise' : e.action;
    const row = el(`li.ov-tl-row${isHero ? '.is-hero' : ''}${e.action === 'fold' ? '.is-fold' : ''}`);
    row.append(
      el('div.ov-tl-main', {}, el('span.ov-tl-who', {}, isHero ? 'You' : nameOf(rec, e.player), pos ? el('span.ov-tl-pos', {}, pos) : null), el(`span.ov-tl-act.k-${e.allIn ? 'allin' : kind}`, {}, actionText(e, { bb, units: units() }))),
    );
    if (!isHero && botDec && reveal) {
      const why = typeof botDec.reason === 'string' ? botDec.reason.trim() : '';
      const tag = typesVisible() && typeof botDec.tag === 'string' && botDec.tag ? botDec.tag : '';
      if (why || tag) row.append(el('p.ov-tl-why', {}, tag ? el('span.ov-chip.is-tag', {}, tag) : null, why ? el('span', {}, why) : null));
    }
    if (isHero && heroDec) row.append(heroBlock(rec, heroDec, { idx, bb, hero, won }));
    return row;
  }

  function heroBlock(rec, d, { idx, bb, hero, won }) {
    const adv = d.advice || null;
    const exact = !!(adv && adv.source === 'NASH_HU');
    const u = units();
    const box = el('div.ov-tl-dec');
    const head = el('div.ov-tl-dec-h', {}, gradeChip(d.grade, { exact }));
    if (d.hint) head.append(el('span.ov-tag', {}, 'hint used'));
    if (d.pre) head.append(el('span.ov-tag', {}, 'pre-action'));
    box.append(head);
    const acts = adv && Array.isArray(adv.actions) ? adv.actions.filter((a) => a && typeof a === 'object') : [];
    if (acts.length) {
      const top = sortActions(acts).reduce((b, a) => ((num(a.freq) ?? 0) > (num(b.freq) ?? 0) ? a : b), acts[0]);
      // 'best' is the bar the grade used: the best play in the coach's mix, never a 0% alternative (evLine)
      const { mine: evMine, best, diff } = evLine(d, bb);
      box.append(el('p.ov-tl-coach', {}, el('span.ov-muted', {}, 'Coach: '), el('b', {}, actionLabel(top, { bb, units: u })), num(top.freq) !== null && top.freq < 0.985 ? ` ${fmtPct(top.freq)}` : ''));
      box.append(mixBar(acts, { bb, units: u, compact: true, legend: true }));
      const evBits = [];
      if (evMine !== null) evBits.push(`your action ${evMine >= 0 ? '+' : '−'}${fmtNum(Math.abs(evMine), 2)} bb`);
      if (best !== null) evBits.push(`best in the mix ${best >= 0 ? '+' : '−'}${fmtNum(Math.abs(best), 2)} bb`);
      if (diff !== null && Math.abs(diff) >= 0.005) evBits.push(`difference −${fmtNum(Math.abs(diff), 2)} bb`);
      if (evBits.length) box.append(el('p.ov-tl-ev', {}, `EV ${evBits.join(' · ')} ${exact ? '(exact, chip EV)' : '(est.)'}`));
    } else if (adv && adv.trimmed) box.append(el('p.ov-muted', {}, 'Coach details trimmed for older hands.'));
    else box.append(el('p.ov-muted', {}, 'No coach advice was recorded for this decision.'));
    if (d.grade && typeof d.grade.text === 'string' && d.grade.text) box.append(el('p.ov-tl-gtext', {}, d.grade.text));
    // hindsight equity
    const key = hindKey(rec.number, idx);
    const eq = hindFor(rec, idx, hero);
    if (eq !== null) {
      const g = d.grade && d.grade.grade ? d.grade.grade : '';
      const node = el(`p.ov-tl-hind${eq === undefined ? '.is-pending' : ''}`, { 'data-hind': key, 'data-grade': g, 'data-chosen': d.chosen ? d.chosen.type : '', 'data-won': won ? '1' : '0' }, eq === undefined ? 'Hindsight equity: computing…' : hindsightVerdict(g || null, eq, d.chosen ? d.chosen.type : '', won));
      box.append(node);
    }
    const row = el('div.ov-btnrow');
    if (guard(() => C.canRetry(d.index))) row.append(btn('Retry from this decision', () => act('retryFrom', d.index), { ic: 'retry', cls: 'is-small' }));
    if (typeof actions.replayHand === 'function') row.append(btn('Replay from here', () => act('replayHand', rec.number, idx), { ic: 'play', cls: 'is-small' }));
    if (row.childNodes.length) box.append(row);
    return box;
  }

  function timeline(rec, { reveal }) {
    const s = S();
    const hero = s ? s.hero : -1;
    const bb = rec.bigBlind;
    const u = units();
    const list = el('ol.ov-tl', { 'aria-label': `Hand #${rec.number} actions by street` });
    const posts = rec.events.filter((e) => e.type === 'post');
    if (posts.length) {
      const blinds = posts.filter((e) => e.kind !== 'ante');
      const antes = posts.filter((e) => e.kind === 'ante');
      const anteSum = antes.reduce((x, e) => x + (e.amount || 0), 0);
      list.append(el('li.ov-tl-street', {}, el('span.ov-tl-sname', {}, 'Preflop'), el('span.ov-muted', {}, [blinds.map((e) => `${e.player === hero ? 'You' : nameOf(rec, e.player)} ${e.kind === 'sb' ? 'SB' : 'BB'} ${fmtAmt(e.amount, { bb, units: u })}`).join(', '), anteSum ? `antes ${fmtAmt(anteSum, { bb, units: u })}` : ''].filter(Boolean).join(' · '))));
    }
    const hdecs = decisionsOf(rec.number);
    const botDecs = Array.isArray(rec.decisions) ? rec.decisions : [];
    let k = 0;
    let own = 0; // which of the hero's own actions comes next: a decision says which one it is (decisionlog.js)
    const won = hero >= 0 && rec.result && rec.result.won ? rec.result.won[hero] > 0 : false;
    rec.events.forEach((e, i) => {
      if (e.type === 'street') {
        list.append(el('li.ov-tl-street', {}, el('span.ov-tl-sname', {}, STREET_LABEL[e.street] || e.street), miniCards(e.board, { size: 'xs' }), el('span.ov-muted', {}, `pot ${fmtAmt(e.pot, { bb, units: u })}`)));
      } else if (e.type === 'allin-runout') {
        list.append(el('li.ov-tl-note', {}, 'All-in: the rest of the board runs out.'));
      } else if (e.type === 'refund') {
        list.append(el('li.ov-tl-note', {}, `Uncalled ${fmtAmt(e.amount, { bb, units: u })} returned to ${e.player === hero ? 'you' : nameOf(rec, e.player)}`));
      } else if (e.type === 'action') {
        const bd = botDecs[k] && botDecs[k].seat === e.player ? botDecs[k] : null;
        k++;
        // not every own action has a decision (a shared table: a turn the server played, the turns before a reload)
        const hd = e.player === hero ? decisionForAction(hdecs, own++) : null;
        list.append(eventRow(rec, e, { hero, bb, botDec: bd, heroDec: hd, idx: i, reveal, won }));
      }
    });
    return list;
  }

  function fateOf(rec, seat) {
    const r = rec.result || {};
    const foldE = rec.events.find((e) => e.type === 'action' && e.player === seat && e.action === 'fold');
    if (foldE) return `Folded ${ordinalStreet(foldE.street)}`;
    if (r.showdown && r.scores && r.scores[seat] !== undefined) return `${r.won && r.won[seat] > 0 ? 'Won with' : 'Showed'} ${guard(() => describeScore(r.scores[seat])) || 'a hand'}`;
    if (r.won && r.won[seat] > 0) return 'Won without showdown';
    return '';
  }

  function playersList(rec, { reveal }) {
    const s = S();
    const hero = s ? s.hero : -1;
    const u = units();
    const bb = rec.bigBlind;
    const ul = el('ul.ov-rv-players');
    const r = rec.result;
    for (const seat of dealtSeats(rec)) {
      const holes = rec.holes[seat];
      const known = Array.isArray(holes) && holes.length === 2;
      const net = rec.result && rec.result.net ? rec.result.net[seat] : 0;
      const name = seat === hero ? 'You' : nameOf(rec, seat);
      const fate = fateOf(rec, seat) || (known || reveal ? '' : 'Cards not shown');
      ul.append(
        el(
          `li${seat === hero ? '.is-hero' : ''}${r && r.won && r.won[seat] > 0 ? '.is-win' : ''}`,
          {},
          avatarFor(seat, nameOf(rec, seat), 26),
          el('span.ov-rv-pname', {}, el('span.ov-rv-pline', {}, el('b', {}, name), rec.positions && rec.positions[seat] ? el('span.ov-tl-pos', {}, rec.positions[seat]) : null), fate ? el('span.ov-rv-fate', {}, fate) : null),
          known ? miniCards(holes, { size: 'xs' }) : miniCards(null, { back: true, size: 'xs' }),
          el(`b.ov-rv-net.${net > 0 ? 'pos' : net < 0 ? 'neg' : 'zero'}`, {}, fmtSignedAmt(net, { bb, units: u })),
        ),
      );
    }
    return ul;
  }

  function handSection(n) {
    const s = S();
    const v = viewRecord(n);
    if (!v) return null;
    const { rec, reveal } = v;
    const hero = s.hero;
    const bb = rec.bigBlind;
    const u = units();
    const nums = doneHistory().map((r) => r.number);
    const at = nums.indexOf(n);
    const sec = el('section.ov-sec.ov-rv-hand', { 'data-hand': String(n) });
    const star = isStarred(n);
    const nav = el(
      'div.ov-rv-nav',
      {},
      el('button.ov-iconbtn.ov-rv-prev', { type: 'button', 'aria-label': 'Previous hand', title: 'Previous hand', disabled: at <= 0 || null, onclick: () => selectAndRender(nums[at - 1]) }, icon('chevron', { cls: 'is-left' })),
      el('button.ov-iconbtn.ov-rv-next', { type: 'button', 'aria-label': 'Next hand', title: 'Next hand', disabled: at < 0 || at >= nums.length - 1 || null, onclick: () => selectAndRender(nums[at + 1]) }, icon('chevron')),
      el(`button.ov-iconbtn.ov-star${star ? '.is-on' : ''}`, { type: 'button', 'aria-pressed': star ? 'true' : 'false', 'aria-label': star ? 'Unstar this hand' : 'Star this hand', title: star ? 'Starred' : 'Star', onclick: () => toggleStar(n) }, icon('star')),
    );
    const meta = [rec.positions && hero >= 0 ? rec.positions[hero] : '', `${fmtNum(rec.smallBlind, 0)}/${fmtNum(rec.bigBlind, 0)}${rec.ante ? ` ante ${fmtNum(rec.ante, 0)}` : ''}`, rec.drillDepth ? `${rec.drillDepth} bb drill` : ''].filter(Boolean).join(' · ');
    sec.append(el('div.ov-rv-head', {}, el('h3.ov-h', {}, `Hand #${n}`, el('span.ov-rv-meta', {}, meta)), nav));
    // summary
    const sum = el('div.ov-rv-sum');
    const heroCards = hero >= 0 && rec.holes[hero] && rec.holes[hero].length === 2 ? rec.holes[hero] : null;
    sum.append(el('div.ov-hb-cards', {}, heroCards ? miniCards(heroCards, { size: 'md' }) : null, heroCards ? el('span.ov-hb-sep', { 'aria-hidden': 'true' }) : null, miniCards(rec.board, { slots: 5, size: 'md' })));
    if (hero >= 0 && rec.result) {
      const net = rec.result.net ? rec.result.net[hero] : 0;
      const evn = rec.result.evNet ? rec.result.evNet[hero] : null;
      const res = el('div.ov-rv-res', {}, el(`b.ov-rv-big.${net > 0 ? 'pos' : net < 0 ? 'neg' : 'zero'}`, {}, fmtSignedAmt(net, { bb, units: u })), el('span.ov-muted', {}, fateOf(rec, hero) || (dealtSeats(rec).includes(hero) ? '' : 'Not dealt in')));
      if (num(evn) !== null && Math.abs(evn - net) >= 0.5) res.append(el('span.ov-rv-ev', {}, `All-in EV ${fmtSignedAmt(evn, { bb, units: u })} · luck ${fmtSignedAmt(net - evn, { bb, units: u })}`));
      sum.append(res);
    }
    sec.append(sum);
    // buttons
    const row = el('div.ov-btnrow');
    if (typeof actions.replayHand === 'function') row.append(btn('Replay on table', () => act('replayHand', n), { ic: 'play', cls: 'is-primary' }));
    const copyB = btn(st.copied === n ? 'Copied' : 'Copy hand history', async () => {
      const text = guard(() => formatHand(rec, { heroSeat: hero, revealAll: reveal, unit: u === 'chips' ? 'chips' : 'bb' })) || '';
      const ok = text ? await copyText(text) : false;
      st.copied = ok ? n : null;
      st.copyFallback = ok ? null : { number: n, text };
      rerender();
      if (ok)
        setTimeout(() => {
          if (st.copied === n) {
            st.copied = null;
            rerender();
          }
        }, 1600);
    }, { ic: st.copied === n ? 'check' : 'copy' });
    row.append(copyB);
    const hdecs = decisionsOf(n);
    const first = hdecs.find((d) => guard(() => C.canRetry(d.index)));
    if (first) row.append(btn('Retry hand', () => act('retryFrom', first.index), { ic: 'retry', title: 'Play this hand again from your first decision' }));
    sec.append(row);
    if (st.copyFallback && st.copyFallback.number === n) {
      const ta = el('textarea.ov-rv-copy', { readonly: true, rows: 6, 'aria-label': 'Hand history text' });
      ta.value = st.copyFallback.text;
      sec.append(el('p.ov-muted', {}, 'The clipboard is not available here: select the text and copy it.'), ta);
    }
    // grades summary
    if (hdecs.length) {
      const w = worstGrade(hdecs);
      const lost = lostOf(hdecs);
      sec.append(el('p.ov-rv-grades', {}, el('span.ov-muted', {}, `${hdecs.length} decision${hdecs.length === 1 ? '' : 's'} · `), w ? gradeChip(w, { compact: true }) : null, lost >= 0.01 ? el('span.ov-muted', {}, ` EV lost ${fmtNum(lost, 2)} bb (${lossWord(hdecs)})`) : null));
    }
    sec.append(el('h4.ov-h4', {}, reveal ? 'Who had what' : 'Players (folded hands stay hidden)'), playersList(rec, { reveal }));
    sec.append(el('h4.ov-h4', {}, 'Timeline'), timeline(rec, { reveal }));
    if (!reveal) sec.append(el('p.ov-muted', {}, 'Folded cards and bot reasoning are hidden in this mode (Exam / Mystery).'));
    return sec;
  }

  function liveSection() {
    const s = S();
    const pending = pendingHand() !== null;
    if (!s || !s.hand || (s.isHandOver() && !pending)) return null;
    const h = s.hand;
    // until the table has dealt it, the log stops where the betting ended (an all-in run-out comes later)
    const runout = h.events.findIndex((e) => e.type === 'allin-runout');
    const events = pending ? h.events.slice(0, runout >= 0 ? runout : h.events.length).filter((e) => e.type !== 'end') : h.events;
    const state = guard(() => C.tableState());
    if (!state) return null;
    const hero = s.hero;
    const bb = state.bigBlind;
    const u = units();
    const t = settings().coachTiming;
    const showGrades = !t || t === 'live' || t === 'afterAct';
    const decs = decisionsOf(h.number);
    // a list that does not start at the deal (a shared table right after a reconnect) cannot number the hero's actions
    const numbered = startsAtDeal(events);
    let own = 0; // which of the hero's own actions comes next (as in the timeline of a finished hand)
    const list = el('ol.ov-tl.is-live');
    const blinds = events.filter((e) => e.type === 'post' && e.kind !== 'ante');
    const anteSum = events.filter((e) => e.type === 'post' && e.kind === 'ante').reduce((x, e) => x + (e.amount || 0), 0);
    if (blinds.length) list.append(el('li.ov-tl-street', {}, el('span.ov-tl-sname', {}, 'Preflop'), el('span.ov-muted', {}, [blinds.map((e) => `${e.player === hero ? 'You' : s.game.players[e.player].name} ${e.kind === 'sb' ? 'SB' : 'BB'} ${fmtAmt(e.amount, { bb, units: u })}`).join(', '), anteSum ? `antes ${fmtAmt(anteSum, { bb, units: u })}` : ''].filter(Boolean).join(' · '))));
    events.forEach((e) => {
      if (e.type === 'street') list.append(el('li.ov-tl-street', {}, el('span.ov-tl-sname', {}, STREET_LABEL[e.street] || e.street), miniCards(e.board, { size: 'xs' }), el('span.ov-muted', {}, `pot ${fmtAmt(e.pot, { bb, units: u })}`)));
      else if (e.type === 'action') {
        const isHero = e.player === hero;
        const kind = e.action === 'bet' || e.action === 'raise' ? 'raise' : e.action;
        const pos = h.positions ? h.positions[e.player] : '';
        const row = el(`li.ov-tl-row${isHero ? '.is-hero' : ''}${e.action === 'fold' ? '.is-fold' : ''}`, {}, el('div.ov-tl-main', {}, el('span.ov-tl-who', {}, isHero ? 'You' : s.game.players[e.player].name, pos ? el('span.ov-tl-pos', {}, pos) : null), el(`span.ov-tl-act.k-${e.allIn ? 'allin' : kind}`, {}, actionText(e, { bb, units: u }))));
        const d = isHero && numbered ? decisionForAction(decs, own) : null;
        if (isHero) own++;
        if (d && d.grade && showGrades) row.querySelector('.ov-tl-main').append(gradeChip(d.grade, { compact: true, exact: !!(d.advice && d.advice.source === 'NASH_HU') }));
        list.append(row);
      }
    });
    const toAct = state.toAct >= 0 ? state.seats[state.toAct] : null;
    if (toAct) list.append(el('li.ov-tl-note.is-now', {}, toAct.isHero ? 'Your turn' : `${toAct.name} to act…`));
    else if (pending) list.append(el('li.ov-tl-note.is-now', {}, runout >= 0 ? 'All in: running out the board…' : 'Showdown…'));
    const sec = el('section.ov-sec.ov-rv-live', {}, el('div.ov-rv-head', {}, el('h3.ov-h', {}, `This hand · #${h.number}`, el('span.ov-rv-meta', {}, 'live log, no bot reasoning until the hand is over'))), list);
    return sec;
  }

  function historySection() {
    const s = S();
    const hero = s.hero;
    const items = doneHistory().map((rec) => ({ rec, decs: decisionsOf(rec.number), starred: isStarred(rec.number) }));
    const counts = {
      all: items.length,
      mistakes: items.filter((x) => x.decs.some((d) => d.grade && BAD.has(d.grade.grade))).length,
      big: items.filter((x) => potTotalBB(x.rec) >= BIG_POT_BB).length,
      showdowns: items.filter((x) => x.rec.result && x.rec.result.showdown).length,
      starred: items.filter((x) => x.starred).length,
    };
    const sec = el('section.ov-sec.ov-rv-hist');
    sec.append(el('h3.ov-h', {}, 'History'));
    const bar = el('div.ov-filters', { role: 'group', 'aria-label': 'Filter hands' });
    for (const f of FILTERS) {
      bar.append(
        el(
          `button.ov-filter${st.filter === f.id ? '.is-on' : ''}`,
          {
            type: 'button',
            'aria-pressed': st.filter === f.id ? 'true' : 'false',
            onclick: () => {
              st.filter = f.id;
              rerender();
            },
          },
          f.label,
          el('span.ov-filter-n', {}, String(counts[f.id])),
        ),
      );
    }
    sec.append(bar);
    const rows = filterHands(items, st.filter);
    if (!rows.length) {
      const msg = {
        all: 'Finished hands appear here.',
        mistakes: 'No inaccuracies, mistakes or blunders so far.',
        big: `No pot of ${BIG_POT_BB} bb or more yet.`,
        showdowns: 'No showdowns yet.',
        starred: 'Star a hand (the star button above) to keep it here.',
      }[st.filter];
      sec.append(el('p.ov-muted.ov-hist-empty', {}, msg));
      return sec;
    }
    const sel = currentSel();
    const ul = el('ul.ov-hist');
    const u = units();
    for (const x of rows) {
      const r = x.rec;
      const net = hero >= 0 && r.result && r.result.net ? r.result.net[hero] : 0;
      const w = worstGrade(x.decs);
      const lost = lostOf(x.decs);
      const heroCards = hero >= 0 && r.holes[hero] && r.holes[hero].length === 2 ? r.holes[hero] : null;
      const main = el(
        `button.ov-hist-row${sel === r.number ? '.is-sel' : ''}`,
        { type: 'button', 'aria-current': sel === r.number ? 'true' : null, 'aria-label': `Hand ${r.number}: ${fmtSignedAmt(net, { bb: r.bigBlind, units: u })}${w ? `, ${w}` : ''}`, onclick: () => selectAndRender(r.number, true) },
        el('span.ov-hist-n', {}, `#${r.number}`),
        heroCards ? miniCards(heroCards, { size: 'xs' }) : el('span.ov-hist-nocards', {}, hero >= 0 ? 'out' : ''),
        el('span.ov-hist-pos', {}, (hero >= 0 && r.positions && r.positions[hero]) || ''),
        el('span.ov-hist-g', {}, w ? gradeChip(w, { compact: true }) : null, st.filter === 'mistakes' && lost >= 0.01 ? el('span.ov-muted', {}, ` −${fmtNum(lost, 1)} bb`) : null, r.result && r.result.showdown ? el('span.ov-hist-sd', { title: 'Showdown' }, 'SD') : null, x.starred ? icon('star', { size: 12, cls: 'is-star' }) : null),
        el(`b.ov-hist-net.${net > 0 ? 'pos' : net < 0 ? 'neg' : 'zero'}`, {}, fmtSignedAmt(net, { bb: r.bigBlind, units: u })),
      );
      const li = el('li', {}, main);
      if (typeof actions.replayHand === 'function') li.append(el('button.ov-iconbtn.ov-hist-play', { type: 'button', 'aria-label': `Replay hand ${r.number} on the table`, title: 'Replay on table', onclick: () => act('replayHand', r.number) }, icon('play', { size: 14 })));
      ul.append(li);
    }
    sec.append(ul);
    if (s.history.length > HISTORY_ROWS && st.filter === 'all') sec.append(el('p.ov-muted', {}, `Showing the last ${HISTORY_ROWS} of ${s.history.length} hands.`));
    return sec;
  }

  // ---------------------------------------------------------------- render

  function scroller() {
    return st.container ? st.container.closest('.ov-body') : null;
  }

  function rerender() {
    if (!st.container || !st.container.isConnected) return;
    const sc = scroller();
    const top = sc ? sc.scrollTop : 0;
    render(st.container);
    if (sc) sc.scrollTop = top;
  }

  function selectAndRender(n, scrollUp = false) {
    if (n == null) return;
    st.sel = n;
    rerender();
    if (scrollUp) {
      const sc = scroller();
      const sec = st.container && st.container.querySelector('.ov-rv-hand');
      if (sc && sec) sc.scrollTop = Math.max(0, sec.offsetTop - 8);
    }
  }

  function render(container) {
    st.container = container;
    clear(container);
    const s = S();
    if (!s) {
      container.append(emptyState('No game running', 'Hands you play are reviewed here.'));
      return;
    }
    const live = guard(liveSection);
    if (live) container.append(live);
    const n = currentSel();
    if (n == null) {
      if (!live) container.append(emptyState('No finished hands yet', 'After each hand: every card, the grade of each of your decisions and the coach mix.'));
      return;
    }
    const gone = droppedSel();
    if (gone != null) {
      const kept = s.history.length;
      container.append(el('p.ov-note.ov-rv-gone', { role: 'status' }, `Hand #${gone} is no longer kept (the history holds the last ${kept === 1 ? 'hand' : `${kept} hands`}). Showing hand #${n}, the latest.`));
    }
    const hs = guard(() => handSection(n));
    if (hs) container.append(hs);
    const hist = guard(historySection);
    if (hist) container.append(hist);
  }

  return {
    render(container) {
      guard(() => render(container));
    },
    onHandEnd(record) {
      guard(() => {
        if (!record) return;
        const s = S();
        if (!s || s.hero < 0) return;
        // warm the hindsight equities of the hand that just ended (idle time)
        const v = viewRecord(record.number);
        if (!v) return;
        for (const idx of heroActionIndexes(v.rec, s.hero)) hindFor(v.rec, idx, s.hero);
      });
    },
    reset() {
      st.sel = null;
      st.hind.clear();
      st.queue = [];
      st.copied = null;
      st.copyFallback = null;
    },
    select(n) {
      st.sel = n == null ? null : n;
    },
    liveUpdate() {
      guard(() => {
        if (!isVisible() || !st.container || !st.container.isConnected) return;
        const old = st.container.querySelector('.ov-rv-live');
        const next = liveSection();
        if (old && next) {
          const sc = scroller();
          const top = sc ? sc.scrollTop : 0;
          old.replaceWith(next);
          if (sc) sc.scrollTop = top;
        } else if (!!old !== !!next) rerender();
      });
    },
  };
}
