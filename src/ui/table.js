// The poker table: a persistent DOM (pods, cards, bets, pots, board, dealer puck) that plays the engine event log.
//
// The controller emits 'update' { events, timeline: [{event, at}], duration, state }. The table keeps its own
// display model (what is drawn right now), applies each engine event at its `at` offset with a short animation
// (chips slide to the bet spot, bets sweep into the pot, board cards flip, showdown, pot award), and reconciles
// with the authoritative `state` at the end of the timeline. Nothing is rebuilt per event: every node is created
// once per game and only its properties change.
//
// Seat maps are hand-tuned per table size (2-9) for a wide (desktop / landscape) and a tall (portrait phone)
// felt. The hero is always drawn bottom-centre: visual slot = (seat - heroSeat) mod n, clockwise on screen.
//
// API: mountTable(root, { controller, getSettings, isFastForward }) -> {
//   setup(state), newHand(state), update(u), botTurn(seat, ms), reset(state), renderFrame(frame), skip(),
//   layout(), applySettings(), refreshHud(), heroRect(), seatEl(seat), setPaused(on, text), puckSpots() }
// After every layout the root dispatches a 'tablelayout' event (app.js places the toasts from it).

import { el, clear } from './dom.js';
import { avatarEl } from './avatar.js';
import { fmtAmt, fmtNum, actionText, cardName, fmtPct } from './format.js';
import { getBot } from './bridge.js';
import * as fx from './fx.js';
import * as sound from './sound.js';
import * as hudMod from './hud.js';
import { RANKS, SUIT_SYMBOLS, rankOf, suitOf } from '../core/cards.js';
import { evaluate, describeScore } from '../core/evaluator.js';
import { calcEquity } from '../core/equity.js';
import { RNG } from '../core/rng.js';

// [x%, y%] of each pod's centre in the table box. Slot 0 = hero (bottom centre), then clockwise on screen.
const WIDE = {
  2: [[50, 88], [50, 12.5]],
  3: [[50, 88], [13, 31], [87, 31]],
  4: [[50, 88], [8.5, 49], [50, 12.5], [91.5, 49]],
  5: [[50, 88], [10, 66], [24, 13.5], [76, 13.5], [90, 66]],
  6: [[50, 88], [10, 67], [14, 24], [50, 12.5], [86, 24], [90, 67]],
  7: [[50, 88], [12.5, 74], [7.5, 38], [31, 12.5], [69, 12.5], [92.5, 38], [87.5, 74]],
  8: [[50, 88], [21, 86], [7, 51], [17, 17], [50, 12], [83, 17], [93, 51], [79, 86]],
  9: [[50, 88], [24, 87], [7, 61], [10.5, 26], [34, 12], [66, 12], [89.5, 26], [93, 61], [76, 87]],
};
const TALL = {
  2: [[50, 88], [50, 9.5]],
  3: [[50, 88], [16, 20], [84, 20]],
  4: [[50, 88], [11, 31], [50, 9.5], [89, 31]],
  5: [[50, 88], [11, 63], [13, 25], [87, 25], [89, 63]],
  6: [[50, 88], [11, 65], [11, 33], [50, 9.5], [89, 33], [89, 65]],
  7: [[50, 88], [11, 68], [11, 33], [27, 10.5], [73, 10.5], [89, 33], [89, 68]],
  8: [[50, 88], [11, 71], [11, 49], [11, 27], [50, 9.5], [89, 27], [89, 49], [89, 71]],
  9: [[50, 88], [11, 72], [11, 51.5], [11, 31], [30, 10], [70, 10], [89, 31], [89, 51.5], [89, 72]],
};
// Portrait bet spots, placed by hand around the board and the pot: on a phone the board is nearly as wide as
// the felt, so a side pod's bet goes above or below it rather than towards the centre. Slot 0 is computed.
const TALL_BETS = {
  2: [null, [50, 27.5]],
  3: [null, [37.3, 24.8], [62.7, 24.8]],
  4: [null, [32, 27.2], [50, 21.6], [68, 27.2]],
  5: [null, [32.7, 56.8], [33.3, 25.2], [66.7, 25.2], [67.3, 56.8]],
  6: [null, [32.7, 58.8], [32.7, 26.8], [50, 21.6], [67.3, 26.8], [67.3, 58.8]],
  7: [null, [32.7, 61.2], [32.7, 27.2], [38.7, 22], [61.3, 22], [67.3, 27.2], [67.3, 61.2]],
  8: [null, [32.7, 62.8], [32.7, 53.6], [32.7, 28.8], [50, 21.6], [67.3, 28.8], [67.3, 53.6], [67.3, 62.8]],
  9: [null, [32.7, 63.2], [32.7, 54.4], [32, 27.2], [38.7, 22], [61.3, 22], [68, 27.2], [67.3, 54.4], [67.3, 63.2]],
};
const ASPECT = { wide: 1.85, tall: 0.6 };
const CENTER = { wide: [50, 47], tall: [50, 45] };

const NS = 'http://www.w3.org/2000/svg';
const MYSTERY_NAMES = ['Alex', 'Blair', 'Casey', 'Devon', 'Emery', 'Finley', 'Gray', 'Harper', 'Indy'];

// ------------------------------------------------------------------ small helpers

function makeCard() {
  const r = el('span.pc-r');
  const s = el('span.pc-s');
  const pip = el('span.pc-pip');
  const face = el('div.pc-face', {}, r, s, pip);
  const card = el('div.pcard.down.empty', { role: 'img', 'aria-label': '' }, el('div.pc-in', {}, face, el('div.pc-back')));
  card._p = { face, r, s, pip, c: undefined };
  return card;
}

/** c >= 0 face-up card, -1 face-down, null/undefined no card. Returns true when something changed. */
function setCard(card, c) {
  const p = card._p;
  const v = c == null ? null : c;
  if (p.c === v) return false;
  p.c = v;
  if (v === null) {
    card.classList.add('empty', 'down');
    card.setAttribute('aria-label', '');
    return true;
  }
  card.classList.remove('empty');
  if (v < 0) {
    card.classList.add('down');
    card.setAttribute('aria-label', 'face-down card');
    return true;
  }
  const rk = RANKS[rankOf(v)];
  const txt = rk === 'T' ? '10' : rk;
  const su = suitOf(v);
  p.face.className = `pc-face suit-${'cdhs'[su]}`;
  p.face.dataset.r = txt;
  p.r.textContent = txt;
  p.s.textContent = SUIT_SYMBOLS[su];
  p.pip.textContent = SUIT_SYMBOLS[su];
  card.classList.remove('down');
  card.setAttribute('aria-label', cardName(v));
  return true;
}

function chipStack(amount, bb) {
  const x = bb > 0 ? amount / bb : amount;
  const n = x < 2 ? 1 : x < 6 ? 2 : x < 20 ? 3 : 4;
  const top = x < 1 ? 'c1' : x < 5 ? 'c2' : x < 25 ? 'c3' : x < 100 ? 'c4' : 'c5';
  const lower = ['c1', 'c2', 'c3', 'c4', 'c5'];
  const kids = [];
  for (let i = 0; i < n; i++) kids.push(el(`i.${i === n - 1 ? top : lower[Math.max(0, lower.indexOf(top) - (n - 1 - i))]}`));
  return el('span.chips', { 'aria-hidden': 'true' }, kids);
}

function ringSvg() {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 's-ring');
  svg.setAttribute('viewBox', '0 0 44 44');
  svg.setAttribute('aria-hidden', 'true');
  const c = document.createElementNS(NS, 'circle');
  c.setAttribute('cx', '22');
  c.setAttribute('cy', '22');
  c.setAttribute('r', '20.5');
  c.setAttribute('pathLength', '100');
  svg.append(c);
  return svg;
}

/** The best 5 of 7 cards (for the showdown highlight). */
function bestFive(cards) {
  if (!cards || cards.length < 5) return cards || [];
  const target = evaluate(cards);
  const n = cards.length;
  for (let a = 0; a < n; a++)
    for (let b = a + 1; b < n; b++) {
      const five = cards.filter((_, i) => i !== a && i !== b);
      if (five.length === 5 && evaluate(five) === target) return five;
    }
  return cards.slice(0, 5);
}

/**
 * Side pots from the chips already in the middle (bets still out are not split yet). Dead money (a big-blind ante,
 * seat.dead) sets no level: it belongs to the main pot, as in the engine.
 */
function sidePots(seats) {
  const live = (s) => s.collected - (s.dead || 0);
  const ps = seats.filter((s) => live(s) > 0);
  const levels = [...new Set(ps.filter((s) => s.allIn && !s.folded).map(live))].sort((a, b) => a - b);
  const max = Math.max(0, ...ps.map(live));
  if (!levels.length || levels[levels.length - 1] < max) levels.push(max);
  const pots = [];
  let prev = 0;
  for (const L of levels) {
    let amount = 0;
    for (const s of ps) amount += Math.min(live(s), L) - Math.min(live(s), prev);
    const eligible = seats.filter((s) => s.inHand && !s.folded && live(s) >= L).map((s) => s.seat);
    prev = L;
    if (amount <= 0) continue;
    const last = pots[pots.length - 1];
    if (last && (!eligible.length || last.eligible.join() === eligible.join())) last.amount += amount;
    else pots.push({ amount, eligible });
  }
  const dead = seats.reduce((a, s) => a + (s.dead || 0), 0);
  if (dead > 0) {
    if (pots.length) pots[0].amount += dead;
    else pots.push({ amount: dead, eligible: seats.filter((s) => s.inHand && !s.folded).map((s) => s.seat) });
  }
  return pots;
}

const swallow = (fn) => {
  try {
    return fn();
  } catch (err) {
    console.error('[table]', err);
    return undefined;
  }
};

// ------------------------------------------------------------------ mount

export function mountTable(root, { controller, getSettings, features = {}, isFastForward = () => false } = {}) {
  const S = () => getSettings() || {};
  const coachOn = features.coach !== false; // the training layer (equity badges, HUD, hand-strength label) exists
  const shared = !!features.mp; // a multiplayer table (people, open seats, presence badges)
  root.classList.add('table');
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Poker table');

  // ---- static layers
  const felt = el('div.t-felt', { 'aria-hidden': 'true' });
  const info = el('div.t-info', { 'aria-hidden': 'true' });
  const banner = el('div.t-banner', { role: 'status' });
  const pausedEl = el('div.t-paused', { hidden: true }, 'Paused', el('small', {}, 'P or Space to resume'));
  const pausedSmall = pausedEl.querySelector('small');
  const potsEl = el('div.t-pots');
  const mainPot = el('div.pot.main.empty', { title: '' }, chipStack(1, 1), el('span.pot-text'));
  potsEl.append(mainPot);
  const slots = [];
  const boardCards = [];
  const boardEl = el('div.t-board', { role: 'list', 'aria-label': 'Board' });
  for (let i = 0; i < 5; i++) {
    const c = makeCard();
    boardCards.push(c);
    const slot = el('div.slot', { role: 'listitem' }, c);
    slots.push(slot);
    boardEl.append(slot);
  }
  const betsLayer = el('div.t-bets');
  const seatsLayer = el('div.t-seats');
  const puck = el('div.puck.hidden', { 'aria-hidden': 'true' }, 'D');
  const fxLayer = el('div.fx-layer', { 'aria-hidden': 'true' });
  clear(root).append(felt, info, potsEl, boardEl, banner, betsLayer, seatsLayer, puck, pausedEl, fxLayer);
  fx.setLayer(fxLayer);

  // ---- per-game state
  let seats = []; // view objects per engine seat
  let n = 0;
  let heroSeat = -1;
  let spectating = false;
  let layoutKind = 'wide';
  let M = null; // display model
  let target = null; // latest authoritative state
  let roomSeats = null; // a shared table: the room's newest word on its seats (presence(list)), see withPresence
  let pend = []; // pending timeline callbacks [{ id, run }]
  let handToken = 0;
  let sidePotEls = [];
  let bannerTimer = null;
  let lastChip = 0;
  let lastDeal = 0;
  let eqRng = new RNG(12345);
  let geom = null;

  const units = () => ({ bb: (M && M.bigBlind) || (target && target.bigBlind) || 2, units: S().units || 'bb' });
  const amt = (x) => fmtAmt(x, units());
  const instant = () => fx.motion() === 'off' || isFastForward();
  const quiet = () => isFastForward() || S().speed === 'instant';

  function playSound(name) {
    if (quiet() && !['win', 'lose'].includes(name)) return;
    const now = performance.now();
    if (name === 'chip' || name === 'allin') {
      if (now - lastChip < 50) return;
      lastChip = now;
    }
    if (name === 'deal') {
      if (now - lastDeal < 60) return;
      lastDeal = now;
    }
    swallow(() => sound.play(name));
  }

  // ------------------------------------------------------------------ build seats

  function displayName(st) {
    if (st.isHero) return st.name || 'You';
    if (st.open) return 'Open seat';
    if (st.human) return st.name || `Seat ${st.seat + 1}`;
    const set = S();
    if (set.hideBotTypes && st.botId) {
      const def = getBot(st.botId);
      if (def && (st.name === def.name || st.name === def.short)) return MYSTERY_NAMES[st.seat % MYSTERY_NAMES.length];
    }
    return st.name || `Seat ${st.seat + 1}`;
  }

  function buildSeats(state) {
    clear(seatsLayer);
    clear(betsLayer);
    n = state.seats.length;
    heroSeat = state.heroSeat;
    spectating = !!state.spectating || heroSeat < 0;
    seats = state.seats.map((st) => {
      const isHero = st.seat === heroSeat;
      const cards = [makeCard(), makeCard()];
      const cardsEl = el('div.s-cards', {}, cards);
      const avatarWrap = el('span.s-avatar');
      const ring = ringSvg();
      const nameEl = el('span.s-name');
      const posEl = el('span.s-pos');
      const stackEl = el('span.s-stack');
      const plate = el('div.s-plate', {}, avatarWrap, el('span.s-line', {}, nameEl, posEl), stackEl);
      avatarWrap.append(ring);
      const bubble = el('div.s-bubble');
      const eq = el('div.s-eq');
      const hand = el('div.s-hand');
      const tag = el('div.s-tag');
      const hud = el('div.s-hud');
      const strength = isHero && coachOn ? el('div.s-strength') : null;
      const badge = el('span.s-badge', { hidden: true });
      plate.append(badge);
      // without the coach the equity badges, HUD and hand-strength label are never part of the page
      const node = el(`div.seat${isHero ? '.hero' : ''}`, { dataset: { seat: String(st.seat) }, role: 'group' }, cardsEl, plate, bubble, coachOn ? eq : null, hand, tag, coachOn ? hud : null, strength);
      if (!isHero && coachOn) {
        node.dataset.clickable = '1';
        plate.addEventListener('click', () => node.dispatchEvent(new CustomEvent('hud-open-player', { bubbles: true, detail: { seat: st.seat } })));
      }
      const betAmt = el('span.amt');
      const betChips = el('span.chips-slot');
      const bet = el('div.bet.empty', { dataset: { seat: String(st.seat) } }, betChips, betAmt);
      seatsLayer.append(node);
      betsLayer.append(bet);
      const v = { seat: st.seat, isHero, node, plate, cardsEl, cards, avatarWrap, ring, nameEl, posEl, stackEl, bubble, eq, hand, tag, hud, strength, badge, bet, betAmt, betChips, slot: 0, last: {}, bubbleTimer: null, tagTimer: null, avatarKey: '' };
      paintAvatar(v, st);
      return v;
    });
    assignSlots();
    layout();
  }

  /** The bot behind a seat, or null while Mystery mode hides it (after a reveal the last state may still be masked). */
  function seatDef(st) {
    if (!st || st.isHero || S().hideBotTypes) return null;
    const b = controller && controller.session && controller.session.bots ? controller.session.bots[st.seat] : null;
    return (st.botId && getBot(st.botId)) || (b && b.def) || null;
  }

  function paintAvatar(v, st) {
    const name = displayName(st);
    const person = !!(st.human || st.open);
    const mystery = !!S().hideBotTypes && !v.isHero && !person;
    const def = person ? null : seatDef(st);
    const key = `${name}|${def ? def.id : st.botId}|${def ? def.tier : st.tier}|${mystery}|${person}`;
    if (v.avatarKey === key) return;
    v.avatarKey = key;
    const old = v.avatarWrap.querySelector('.avatar');
    const a = avatarEl({ name, key: (def && def.id) || st.botId || name, tier: def ? def.tier : st.tier, hero: v.isHero, hidden: mystery, size: 44 });
    if (old) old.replaceWith(a);
    else v.avatarWrap.prepend(a);
    v.nameEl.textContent = name;
    v.node.title = v.isHero ? '' : st.open ? 'Open seat: a friend can join with the invite link' : st.human ? `${name} (player)` : mystery || !def ? name : `${name}: ${def.name}${def.style ? ` (${def.style})` : ''}`;
    v.node.classList.toggle('human', !!st.human && !v.isHero);
  }

  /**
   * Multiplayer: a seat with the room's newest presence over it. Who is there, away or sitting out changes between
   * two table states (room info), and an animation repaints its seats from the state it started with: without this
   * a tag the room has since withdrawn (Away on a seat knocked out, Sitting out after the game) came back.
   */
  function withPresence(seat, st) {
    const x = roomSeats && roomSeats[seat];
    if (!x) return st;
    const o = { ...(st || { seat }), human: x.kind === 'host' || x.kind === 'human', connected: !!x.connected, sittingOut: !!x.sittingOut, away: !!x.away, open: x.kind === 'open', leaving: !!x.leaving, waitingForBB: !!x.waitingForBB };
    if (x.kind !== 'bot') o.name = x.name;
    return o;
  }

  /** Multiplayer presence: open seat, offline, away, sitting out, waiting for the big blind. */
  function paintPresence(v, st) {
    if (!shared || !st) return;
    const text = st.open ? 'Open' : st.leaving ? 'Leaving' : st.human && !st.connected ? 'Offline' : st.waitingForBB ? 'Waits for BB' : st.sittingOut ? 'Sitting out' : st.away ? 'Away' : '';
    const key = `${text}|${!!st.open}|${!!st.human}|${!!st.connected}|${st.name}`;
    if (v.last.presence === key) return;
    v.last.presence = key;
    v.badge.textContent = text;
    v.badge.hidden = !text;
    v.node.classList.toggle('open-seat', !!st.open);
    v.node.classList.toggle('offline', !!(st.human && !st.connected));
    v.node.classList.toggle('away', !!(st.away || st.sittingOut));
    v.node.classList.toggle('human', !!st.human && !v.isHero);
    if (v.avatarKey && st.human !== undefined) paintAvatar(v, st);
  }

  function assignSlots() {
    for (const v of seats) v.slot = spectating ? v.seat : (v.seat - heroSeat + n) % n;
  }

  // ------------------------------------------------------------------ layout

  function occlusion(stageRect) {
    // the phone bottom sheet (or any fixed overlay) may cover part of the stage: lay the felt out in what is left
    const ov = document.getElementById('overlay');
    if (!ov || ov.hidden) return 0;
    const r = ov.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) return 0;
    const overlapX = Math.min(r.right, stageRect.right) - Math.max(r.left, stageRect.left);
    const overlapY = Math.min(r.bottom, stageRect.bottom) - Math.max(r.top, stageRect.top);
    if (overlapX < stageRect.width * 0.6 || overlapY <= 0) return 0;
    return Math.max(0, stageRect.bottom - r.top);
  }

  function layout() {
    const stage = root.parentElement;
    if (!stage) return;
    const sr = stage.getBoundingClientRect();
    const W = sr.width;
    const H = Math.max(80, sr.height - occlusion(sr));
    if (W < 40 || H < 40) return;
    const kind = W / H < 0.95 ? 'tall' : 'wide';
    const aspect = ASPECT[kind];
    const padX = kind === 'tall' ? 4 : 14;
    const padY = kind === 'tall' ? 4 : 8;
    let w = Math.min(W - 2 * padX, (H - 2 * padY) * aspect);
    if (kind === 'wide') w = Math.min(w, 1250);
    else w = Math.min(w, 560);
    const h = w / aspect;
    const left = Math.round((W - w) / 2);
    const top = Math.round(kind === 'tall' ? Math.max(padY, (H - h) / 2) : (H - h) / 2);
    const fs = kind === 'tall' ? Math.max(9, Math.min(15, w / 30)) : Math.max(9.5, Math.min(15.5, w / 81));
    root.style.left = `${left}px`;
    root.style.top = `${top}px`;
    root.style.width = `${Math.round(w)}px`;
    root.style.height = `${Math.round(h)}px`;
    root.style.fontSize = `${fs.toFixed(2)}px`;
    root.dataset.layout = kind;
    root.dataset.n = String(n || 0);
    root.classList.toggle('compact', h < 300 || (kind === 'tall' && w < 300));
    layoutKind = kind;
    geom = { w, h, fs, kind };
    placeSeats();
    root.dispatchEvent(new CustomEvent('tablelayout'));
  }

  function placeSeats() {
    if (!geom || !n) return;
    const tall = layoutKind === 'tall';
    const map = (tall ? TALL : WIDE)[n] || WIDE[Math.min(9, Math.max(2, n))];
    const bets = tall ? TALL_BETS[n] : null;
    const [cx, cy] = CENTER[layoutKind];
    const { w, h } = geom;
    for (const v of seats) {
      const [x, y] = map[v.slot] || [50, 50];
      v.node.style.left = `${x}%`;
      v.node.style.top = `${y}%`;
      v.pos = { x, y };
      const isBottom = v.slot === 0;
      v.node.dataset.side = isBottom ? 'b' : x < 35 ? 'l' : x > 65 ? 'r' : 't';
      // bet spot: part of the way from the pod to the centre (hero: further, above the hero cards)
      let t = isBottom ? (tall ? 0.5 : 0.6) : y < 30 ? 0.44 : 0.38;
      if (tall && !isBottom) t = y < 20 ? 0.52 : 0.4;
      const fixed = bets && bets[v.slot];
      const bx = fixed ? fixed[0] : x + t * (cx - x);
      const by = fixed ? fixed[1] : y + t * (cy - y);
      v.bet.style.left = `${bx}%`;
      v.bet.style.top = `${by}%`;
      v.bet.classList.toggle('flip', x > 60 && !isBottom);
      v.at = { x: (x / 100) * w, y: (y / 100) * h, t };
      v.betAt = { x: (bx / 100) * w, y: (by / 100) * h };
    }
    placePucks();
    placePuck();
  }

  // Dealer-puck spot per seat: the first of a short list of candidates (best first) that keeps clear of
  // every pod with its cards and HUD line (reserved whether or not the HUD is on, so the puck never jumps
  // when it is toggled), every bet spot, the board, the pot and the rail.
  function placePucks() {
    const { w, h, fs } = geom;
    const tall = layoutKind === 'tall';
    const R = 0.85 * fs;
    const rr = root.getBoundingClientRect();
    const rel = (node) => {
      const r = node ? node.getBoundingClientRect() : null;
      return r && r.width ? { l: r.left - rr.left, r: r.right - rr.left, t: r.top - rr.top, b: r.bottom - rr.top } : null;
    };
    const keep = [];
    const board = rel(boardEl);
    if (board) keep.push(board);
    const pots = rel(potsEl);
    if (pots) {
      const c = (pots.l + pots.r) / 2;
      keep.push({ l: Math.min(pots.l, c - 4 * fs), r: Math.max(pots.r, c + 4 * fs), t: pots.t, b: pots.b });
    }
    const half = tall ? { x: 2.95 * fs, y: 1.05 * fs } : { x: 3.3 * fs, y: 0.85 * fs };
    const hudDrop = tall ? 0.76 * fs + 16 : 0.41 * fs + 21;
    for (const v of seats) {
      const pw = v.node.offsetWidth;
      const ph = v.node.offsetHeight;
      const pod = { l: v.at.x - pw / 2, r: v.at.x + pw / 2, t: v.at.y - ph / 2, b: v.at.y + ph / 2 };
      const cards = rel(v.cardsEl);
      if (cards) {
        pod.l = Math.min(pod.l, cards.l);
        pod.r = Math.max(pod.r, cards.r);
        pod.t = Math.min(pod.t, cards.t);
      } else pod.t -= (v.isHero ? 5.2 : 1.6) * fs;
      keep.push(pod, { l: v.betAt.x - half.x, r: v.betAt.x + half.x, t: v.betAt.y - half.y, b: v.betAt.y + half.y });
      if (!v.isHero) {
        // the HUD line under the pod: centred (wide, top pods) or anchored to the outer edge (phone sides)
        const side = v.node.dataset.side;
        const hw = Math.max(pw, tall ? 80 : 130);
        const l = tall && side === 'l' ? v.at.x - pw / 2 : tall && side === 'r' ? v.at.x + pw / 2 - hw : v.at.x - hw / 2;
        keep.push({ l, r: l + hw, t: v.at.y + ph / 2, b: v.at.y + ph / 2 + hudDrop });
      }
    }
    const felt = { cx: w / 2, cy: h / 2, a: w / 2 - 1.7 * fs, b: h / 2 - 1.7 * fs };
    const ok = (p) => {
      const ex = (p.x - felt.cx) / felt.a;
      const ey = (p.y - felt.cy) / felt.b;
      if (ex * ex + ey * ey > 1) return false;
      return !keep.some((q) => p.x + R > q.l && p.x - R < q.r && p.y + R > q.t && p.y - R < q.b);
    };
    for (const v of seats) {
      const cands = puckCandidates(v, tall, fs);
      v.puckAt = cands.find(ok) || cands[0];
    }
  }

  function puckCandidates(v, tall, fs) {
    const { x: sx, y: sy, t } = v.at;
    const pw = v.node.offsetWidth;
    const isBottom = v.slot === 0;
    const out = [];
    if (tall) {
      if (isBottom) {
        // the hero's pod: left of it (the hole cards above are wider with large cards), else right
        for (const dy of [0.1, -1.4, 1.2]) for (const side of [-1, 1]) out.push({ x: sx + side * (pw / 2 + 1.05 * fs), y: sy + dy * fs });
      } else if (v.pos.x < 35 || v.pos.x > 65) {
        // a side pod: beside it, on the side facing the middle, above or below its bet
        const side = v.pos.x < 35 ? 1 : -1;
        for (const ox of [1.25, 2.9]) for (const dy of [-0.3, 1.2, -1.8, 2.7, 4.0, 4.6, -3.0]) out.push({ x: sx + side * (pw / 2 + ox * fs), y: sy + dy * fs });
      } else {
        for (const dy of [0.6, -0.9, 2.0]) for (const side of [1, -1]) out.push({ x: sx + side * (pw / 2 + 1.3 * fs), y: sy + dy * fs });
      }
      return out;
    }
    if (isBottom) {
      // the hero: left of the hole cards
      for (const [dx, dy] of [[-6.9, -2.3], [6.9, -2.3], [-6.9, -0.6], [6.9, -0.6]]) out.push({ x: sx + dx * fs, y: sy + dy * fs });
      return out;
    }
    // between the pod and its bet, a little to the side
    const [ccx, ccy] = CENTER.wide;
    const dx = (ccx / 100) * geom.w - sx;
    const dy = (ccy / 100) * geom.h - sy;
    const len = Math.hypot(dx, dy) || 1;
    for (const off of [2.3, -2.3]) {
      for (let k = 0, tp = Math.max(0.17, t - 0.18); k < 10; k++, tp += 0.025) {
        out.push({ x: sx + tp * dx + (-dy / len) * off * fs, y: sy + tp * dy + (dx / len) * off * fs });
      }
    }
    out.push({ x: sx + Math.sign(dx || 1) * (pw / 2 + 1.1 * fs), y: sy + 0.4 * fs });
    out.push({ x: sx - Math.sign(dx || 1) * (pw / 2 + 1.1 * fs), y: sy + 0.4 * fs });
    return out;
  }

  function placePuck() {
    if (!M || M.dealer < 0 || !seats[M.dealer] || !seats[M.dealer].puckAt) {
      puck.classList.add('hidden');
      return;
    }
    const p = seats[M.dealer].puckAt;
    puck.style.left = `${p.x}px`;
    puck.style.top = `${p.y}px`;
    puck.classList.remove('hidden');
  }

  // ------------------------------------------------------------------ model

  function modelFromState(state, { preDeal = false } = {}) {
    const m = {
      handNumber: state.handNumber,
      street: state.street,
      board: preDeal ? [] : (state.board || []).slice(),
      bigBlind: state.bigBlind,
      smallBlind: state.smallBlind,
      ante: state.ante,
      dealer: state.dealer,
      runout: false,
      awarded: false,
      seats: state.seats.map((s) => {
        const finished = !!state.result;
        const bet = preDeal || finished ? 0 : s.bet || 0;
        const contributed = s.contributed || 0;
        return {
          seat: s.seat,
          name: s.name,
          isHero: s.isHero,
          stack: preDeal ? s.stack + contributed : s.stack,
          bet,
          collected: preDeal || finished ? 0 : Math.max(0, contributed - (s.bet || 0)),
          dead: preDeal || finished ? 0 : s.dead || 0,
          inHand: !!s.inHand,
          folded: !!s.folded,
          allIn: preDeal ? false : !!s.allIn,
          cards: s.cards ? s.cards.slice() : null,
          lastAction: preDeal ? null : s.lastAction,
          position: s.position,
          busted: !!s.busted,
        };
      }),
    };
    if (state.result) m.awarded = true;
    return m;
  }

  // ------------------------------------------------------------------ painting

  function paintSeat(v) {
    const s = M.seats[v.seat];
    const st = target ? target.seats[v.seat] : null;
    const L = v.last;
    const out = !!(st && st.busted && (M.awarded || !st.inHand)) || (s.busted && !s.inHand); // not before the pot is shown
    const place = out ? placeOf(v.seat) : null;
    let stackHtml;
    if (out) stackHtml = `<span class="out-tag">OUT${place ? ` · ${place}` : ''}</span>`;
    else if (s.allIn && s.stack <= 0 && s.inHand && !s.folded) stackHtml = '<span class="allin-tag">ALL-IN</span>';
    else stackHtml = escapeHtml(amt(s.stack));
    if (L.stack !== stackHtml) {
      v.stackEl.innerHTML = stackHtml;
      L.stack = stackHtml;
    }
    const pos = s.inHand ? s.position || '' : '';
    const posKey = `${pos}|${layoutKind}`;
    if (L.pos !== posKey) {
      // compact pods (portrait) get short labels so the chip never covers the avatar
      v.posEl.textContent = layoutKind === 'tall' && !v.isHero ? pos.replace('UTG+', 'U+') : pos;
      v.posEl.title = pos;
      v.posEl.hidden = !pos;
      v.posEl.classList.toggle('btn-pos', pos === 'BTN' || (pos === 'SB' && n === 2));
      L.pos = posKey;
    }
    v.node.classList.toggle('folded', !!(s.inHand && s.folded));
    v.node.classList.toggle('sitout', !s.inHand && !out);
    v.node.classList.toggle('out', out);
    paintPresence(v, target && target.replay ? st : withPresence(v.seat, st)); // a replayed hand keeps its own seats
    // cards
    const cardsShown = s.inHand && (!s.folded || v.isHero) ? s.cards : null;
    for (let k = 0; k < 2; k++) setCard(v.cards[k], cardsShown ? cardsShown[k] : null);
    v.cardsEl.classList.toggle('revealed', !v.isHero && !!cardsShown && cardsShown[0] >= 0);
    // aria summary
    const label = `${displayName(st || s)}${pos ? `, ${pos}` : ''}, ${out ? `out${place ? `, finished ${place}` : ''}` : s.allIn && s.stack <= 0 ? 'all-in' : `stack ${amt(s.stack)}`}${s.folded ? ', folded' : ''}`;
    if (L.label !== label) {
      v.node.setAttribute('aria-label', label);
      L.label = label;
    }
  }

  function placeOf(seat) {
    const s = controller && controller.session;
    if (!s || !s.places) return null;
    const p = s.places.find((x) => x.seat === seat);
    return p ? ordinal(p.place) : null;
  }

  function paintBet(v) {
    const s = M.seats[v.seat];
    const b = s.bet || 0;
    if (v.last.bet === b) return;
    v.last.bet = b;
    if (b <= 0) {
      v.bet.classList.add('empty');
      return;
    }
    v.betAmt.textContent = amt(b);
    clear(v.betChips).append(chipStack(b, M.bigBlind));
    v.bet.classList.remove('empty');
  }

  function paintPots(override = null) {
    const collected = M.seats.reduce((a, s) => a + s.collected, 0);
    const out = M.seats.reduce((a, s) => a + s.bet, 0);
    for (const p of sidePotEls) p.remove();
    sidePotEls = [];
    const text = mainPot.querySelector('.pot-text');
    if (override) {
      // end of hand: the final pots with their winners
      override.forEach((p, k) => {
        if (k === 0) {
          text.innerHTML = `<span class="pot-label">${override.length > 1 ? 'Main pot' : 'Pot'}</span> ${escapeHtml(amt(p.amount))}`;
          mainPot.title = potTitle(p);
          mainPot.classList.remove('empty');
          mainPot.querySelector('.chips').replaceWith(chipStack(p.amount, M.bigBlind));
        } else {
          const e = el('div.pot.side', { title: potTitle(p) }, chipStack(p.amount, M.bigBlind), el('span.pot-text', { html: `<span class="pot-label">Side pot ${k}</span> ${escapeHtml(amt(p.amount))}` }));
          sidePotEls.push(e);
          potsEl.append(e);
        }
      });
      return;
    }
    if (M.awarded || collected + out <= 0) {
      mainPot.classList.add('empty');
      return;
    }
    mainPot.classList.remove('empty');
    const pots = collected > 0 ? sidePots(M.seats) : [];
    if (pots.length > 1) {
      pots.forEach((p, k) => {
        if (k === 0) {
          text.innerHTML = `<span class="pot-label">Main pot</span> ${escapeHtml(amt(p.amount))}`;
          mainPot.title = potTitle(p);
        } else {
          const e = el('div.pot.side', { title: potTitle(p) }, chipStack(p.amount, M.bigBlind), el('span.pot-text', { html: `<span class="pot-label">Side pot ${k}</span> ${escapeHtml(amt(p.amount))}` }));
          sidePotEls.push(e);
          potsEl.append(e);
        }
      });
      if (out > 0) mainPot.querySelector('.pot-text').insertAdjacentHTML('beforeend', ` <span class="pot-total">· total ${escapeHtml(amt(collected + out))}</span>`);
    } else if (collected > 0) {
      text.innerHTML = `<span class="pot-label">Pot</span> ${escapeHtml(amt(collected))}${out > 0 ? ` <span class="pot-total">· total ${escapeHtml(amt(collected + out))}</span>` : ''}`;
      mainPot.title = 'Chips in the middle';
    } else {
      text.innerHTML = `<span class="pot-label">Pot</span> ${escapeHtml(amt(out))}`;
      mainPot.title = 'Total of the bets in front of the players';
    }
    const total = collected + out;
    const ch = mainPot.querySelector('.chips');
    if (ch && ch.dataset.total !== String(total)) {
      const nc = chipStack(Math.max(collected, 1), M.bigBlind);
      nc.dataset.total = String(total);
      ch.replaceWith(nc);
    }
  }

  function potTitle(p) {
    const names = (p.eligible || []).map((i) => displayName((target && target.seats[i]) || M.seats[i]));
    const w = p.winners ? ` · won by ${p.winners.map((i) => displayName((target && target.seats[i]) || M.seats[i])).join(', ')}` : '';
    return names.length ? `Eligible: ${names.join(', ')}${w}` : '';
  }

  function paintBoard({ animateFrom = null } = {}) {
    const b = M.board;
    for (let i = 0; i < 5; i++) {
      const c = i < b.length ? b[i] : null;
      const card = boardCards[i];
      if (animateFrom !== null && i >= animateFrom && c != null && !instant()) {
        setCard(card, -1);
        setCard(card, c);
        const k = i - animateFrom;
        const flop = animateFrom === 0 || b.length === 3;
        fx.flipUp(card, { duration: flop ? 160 : 200, delay: flop ? k * 120 : 0 });
      } else setCard(card, c);
    }
    boardCards.forEach((c) => c.classList.remove('lift', 'dim'));
  }

  // One line under the board. Portrait felts show a shorter detail (and 8-9 handed, the hand number only:
  // the side pods' bets sit beside it there).
  function paintInfo() {
    if (!target) return;
    const st = target;
    let lead = '';
    let long = '';
    let short = '';
    if (st.mode === 'pushfold') {
      const d = controller && controller.session && controller.session.drillDepth;
      lead = st.handNumber ? `Push/fold drill  ·  spot ${st.handNumber}` : 'Push/fold drill';
      long = d ? `${fmtNum(d)} bb deep` : '';
      short = long;
    } else if (st.level) {
      const L = st.level;
      const blinds = `${fmtNum(L.sb, 0)}/${fmtNum(L.bb, 0)}${L.ante ? ` ante ${fmtNum(L.ante, 0)}` : ''}`;
      const alive = st.seats.filter((s) => s.stack > 0 || (s.inHand && !s.folded && !st.result)).length;
      const chips = st.seats.reduce((a, s) => a + s.stack + (st.result ? 0 : s.contributed || 0), 0);
      lead = st.handNumber ? `Hand #${st.handNumber}` : '';
      long = [`Level ${L.level} · ${blinds}`, `next level in ${L.handsLeft} hand${L.handsLeft === 1 ? '' : 's'}`, `${alive} left`, alive > 0 ? `avg ${fmtNum(chips / alive / L.bb, 0)} bb` : ''].filter(Boolean).join('  ·  ');
      short = [`Lv ${L.level} · ${blinds}`, `next in ${L.handsLeft}`, `${alive} left`].join(' · ');
    } else {
      const blinds = `${fmtNum(st.smallBlind, 0)}/${fmtNum(st.bigBlind, 0)}${st.ante ? ` ante ${fmtNum(st.ante, 0)}` : ''}`;
      lead = st.handNumber ? `Hand #${st.handNumber}` : '';
      long = `No-Limit Hold'em ${blinds}${spectating ? '  ·  watching' : ''}`;
      short = `NLHE ${blinds}${spectating ? ' · watching' : ''}`;
    }
    const key = `${lead}|${long}|${short}`;
    if (info.dataset.key === key) return;
    info.dataset.key = key;
    const sep = lead && long ? '  ·  ' : '';
    const sepShort = lead && short ? ' · ' : '';
    clear(info).append(el('span.ti-lead', {}, lead), el('span.ti-long', {}, sep + long), el('span.ti-short', {}, sepShort + short));
  }

  function paintToAct(state) {
    for (const v of seats) {
      const on = !!state && state.toAct === v.seat && !state.result;
      v.node.classList.toggle('to-act', on);
      if (!on) v.node.classList.remove('thinking');
    }
  }

  function paintStrength(state) {
    const v = heroSeat >= 0 ? seats[heroSeat] : null;
    if (!v || !v.strength) return;
    if (state && state.result && M && !M.awarded) return; // keep the label of the board on the felt until the award
    const hh = state && state.heroHand;
    const show = !!hh && !!S().showHandStrength;
    let t = '';
    if (show) t = hh.preflop ? `${hh.cls}` : `${hh.made}${hh.draws && hh.draws.length ? ` · ${hh.draws[0]}` : ''}`;
    v.strength.textContent = t;
    v.strength.hidden = !t;
  }

  function paintAll() {
    for (const v of seats) {
      paintSeat(v);
      paintBet(v);
    }
    paintPots();
    paintBoard();
    paintInfo();
    placePuck();
  }

  // ------------------------------------------------------------------ bubbles / tags / badges

  function bubble(v, text, kind) {
    clearTimeout(v.bubbleTimer);
    if (!text) {
      v.bubble.classList.remove('show', 'faded');
      v.bubble.textContent = '';
      return;
    }
    v.bubble.textContent = text;
    v.bubble.dataset.kind = kind;
    v.bubble.classList.add('show');
    v.bubble.classList.remove('faded');
    if (!instant()) fx.pop(v.bubble, { duration: 120 });
    v.bubbleTimer = setTimeout(() => v.bubble.classList.add('faded'), 1200);
  }

  function bubbleFromAction(v, a) {
    if (!a) return bubble(v, '', '');
    const kind = a.allIn && a.action !== 'fold' && a.action !== 'check' ? 'allin' : a.action;
    bubble(v, actionText(a, units()), kind);
  }

  function clearBubbles({ keepFolds = true } = {}) {
    for (const v of seats) {
      const kind = v.bubble.dataset.kind;
      if (keepFolds && kind === 'fold' && v.bubble.classList.contains('show')) continue;
      bubble(v, '', '');
    }
  }

  function showTag(v, text, ms = 2600) {
    clearTimeout(v.tagTimer);
    v.tag.textContent = text;
    v.tag.classList.add('show');
    v.tagTimer = setTimeout(() => v.tag.classList.remove('show'), ms);
  }

  function clearHandVisuals() {
    clearTimeout(bannerTimer);
    banner.classList.remove('show');
    root.classList.remove('banner-on');
    for (const v of seats) {
      v.node.classList.remove('winner', 'loser', 'thinking', 'to-act', 'flash');
      v.hand.classList.remove('show');
      v.eq.classList.remove('show', 'lead');
      v.cards.forEach((c) => c.classList.remove('lift', 'dim', 'dealing', 'mucked'));
      bubble(v, '', '');
    }
    boardCards.forEach((c) => c.classList.remove('lift', 'dim'));
  }

  function showBanner(text, ms = 1800) {
    clearTimeout(bannerTimer);
    if (!text) return;
    banner.textContent = text;
    banner.classList.add('show');
    root.classList.add('banner-on');
    bannerTimer = setTimeout(() => {
      banner.classList.remove('show');
      root.classList.remove('banner-on');
    }, ms);
  }

  // ------------------------------------------------------------------ flights

  function flyChips(from, to, amount, { delay = 0, duration = 210 } = {}) {
    if (instant() || !from || !to) return Promise.resolve();
    const node = chipStack(amount, M ? M.bigBlind : 2);
    node.style.fontSize = getComputedStyle(root).fontSize;
    return fx.fly(from, to, { node, duration, delay });
  }

  function potAnchor() {
    return mainPot.querySelector('.chips') || mainPot;
  }

  // ------------------------------------------------------------------ equity badges (all-in run-out)

  function updateEquity() {
    const live = M.seats.filter((s) => s.inHand && !s.folded && s.cards && s.cards[0] >= 0);
    for (const v of seats) v.eq.classList.remove('show', 'lead');
    if (live.length < 2 || !S().allinEquity) return;
    if (M.board.length >= 5) return;
    let eqs = null;
    const r = target && target.result;
    if (r && r.pots && r.pots[0] && r.pots[0].allInEquity && M.board.length === (allInBoardLen() ?? -1)) {
      const p0 = r.pots[0];
      if (p0.eligible.length === live.length) eqs = live.map((s) => p0.allInEquity[p0.eligible.indexOf(s.seat)] ?? null);
    }
    if (!eqs || eqs.some((x) => x == null)) {
      eqs = swallow(() => {
        const res = calcEquity({ players: live.map((s) => ({ cards: s.cards })), board: M.board }, { mode: 'auto', iterations: 2500, rng: eqRng, workLimit: 120000 });
        return res.players.map((p) => p.equity);
      });
    }
    if (!eqs) return;
    const best = Math.max(...eqs);
    live.forEach((s, k) => {
      const v = seats[s.seat];
      v.eq.textContent = fmtPct(eqs[k]);
      v.eq.classList.add('show');
      v.eq.classList.toggle('lead', eqs[k] === best && best > 0);
    });
  }

  function allInBoardLen() {
    return M.allInBoardLen ?? null;
  }

  // ------------------------------------------------------------------ events

  function applyEvent(e, anim) {
    const go = anim && !instant();
    switch (e.type) {
      case 'rebuy': {
        const v = seats[e.player];
        if (v) showTag(v, `+${amt(e.amount)} rebuy`);
        break;
      }
      case 'restack': {
        const v = seats[e.player];
        if (v) showTag(v, `cashed out ${amt(e.cashedOut)}`);
        break;
      }
      case 'post': {
        const s = M.seats[e.player];
        const v = seats[e.player];
        if (!s || !v) break;
        s.stack -= e.amount;
        if (e.kind === 'ante') {
          s.collected += e.amount;
          if (e.dead) s.dead = (s.dead || 0) + e.amount;
          if (go) flyChips(v.avatarWrap, potAnchor(), e.amount, { duration: 260 });
        } else {
          s.bet += e.amount;
          if (go) flyChips(v.avatarWrap, v.bet, e.amount);
        }
        if (s.stack <= 0) s.allIn = true;
        paintSeat(v);
        paintBet(v);
        paintPots();
        if (go) playSound('chip');
        break;
      }
      case 'action': {
        const s = M.seats[e.player];
        const v = seats[e.player];
        if (!s || !v) break;
        v.node.classList.remove('thinking', 'to-act');
        const a = { action: e.action, to: e.to, amount: e.amount, allIn: !!e.allIn, street: e.street };
        s.lastAction = a;
        if (e.action === 'fold') {
          s.folded = true;
          if (go && !v.isHero) {
            v.cards.forEach((c) => fx.animate(c, [{ opacity: 1, transform: 'translateY(0) scale(1)' }, { opacity: 0, transform: 'translateY(0.8em) scale(0.85)' }], { duration: fx.dur(220) }));
          }
          if (go) playSound('fold');
        } else if (e.action === 'check') {
          if (go) playSound('check');
        } else {
          s.stack -= e.amount;
          s.bet = e.to;
          if (go) flyChips(v.avatarWrap, v.bet, e.amount);
          if (go) playSound(e.allIn ? 'allin' : 'chip');
        }
        if (e.allIn) {
          s.allIn = true;
          if (go) {
            v.node.classList.remove('flash');
            void v.node.offsetWidth;
            v.node.classList.add('flash');
          }
        }
        // fold animation first, then dim
        if (go && e.action === 'fold' && !v.isHero) {
          const tok = handToken;
          setTimeout(() => tok === handToken && paintSeat(v), fx.dur(200));
        } else paintSeat(v);
        paintBet(v);
        paintPots();
        bubbleFromAction(v, a);
        break;
      }
      case 'street': {
        const bettors = M.seats.filter((s) => s.bet > 0);
        for (const s of bettors) {
          const v = seats[s.seat];
          if (go) flyChips(v.bet, potAnchor(), s.bet, { duration: 250 });
          s.collected += s.bet;
          s.bet = 0;
          paintBet(v);
        }
        clearBubbles({ keepFolds: true });
        const from = M.board.length;
        M.board = (e.board || []).slice();
        M.street = e.street;
        paintPots();
        paintBoard({ animateFrom: go ? from : null });
        if (go) playSound('deal');
        if (M.runout) updateEquity();
        break;
      }
      case 'refund': {
        const s = M.seats[e.player];
        const v = seats[e.player];
        if (!s || !v) break;
        let left = e.amount;
        const fromBet = Math.min(s.bet, left);
        s.bet -= fromBet;
        left -= fromBet;
        if (left > 0) s.collected = Math.max(0, s.collected - left);
        s.stack += e.amount;
        if (s.stack > 0) s.allIn = false;
        if (go) flyChips(fromBet > 0 ? v.bet : potAnchor(), v.avatarWrap, e.amount, { duration: 240 });
        paintSeat(v);
        paintBet(v);
        paintPots();
        break;
      }
      case 'allin-runout': {
        M.runout = true;
        M.allInBoardLen = M.board.length;
        const st = target;
        if (st) {
          st.seats.forEach((ts, i) => {
            const s = M.seats[i];
            if (!s || !s.inHand || s.folded || !ts.cards || ts.cards[0] < 0) return;
            const was = s.cards && s.cards[0] >= 0;
            s.cards = ts.cards.slice();
            const v = seats[i];
            paintSeat(v);
            if (!was && go) v.cards.forEach((c, k) => fx.flipUp(c, { duration: 220, delay: k * 60 }));
          });
        }
        clearBubbles({ keepFolds: true });
        updateEquity();
        break;
      }
      case 'end':
        finishHand(go);
        break;
      default:
        break;
    }
  }
  function finishHand(go) {
    const st = target;
    const r = st && st.result;
    if (!r) return;
    const myToken = handToken;
    // sweep the last bets
    for (const s of M.seats) {
      if (s.bet > 0) {
        if (go) flyChips(seats[s.seat].bet, potAnchor(), s.bet, { duration: 230 });
        s.collected += s.bet;
        s.bet = 0;
        paintBet(seats[s.seat]);
      }
    }
    clearBubbles({ keepFolds: false });
    for (const v of seats) {
      v.eq.classList.remove('show', 'lead');
      v.node.classList.remove('thinking', 'to-act');
    }
    // pots as settled by the engine
    const pots = (r.pots || []).filter((p) => p.amount > 0);
    paintPots(pots);
    const showdown = !!r.showdown;
    const shown = showdown ? Object.keys(r.scores || {}).map(Number) : [];
    // reveal showdown hands
    shown.forEach((seat, k) => {
      const s = M.seats[seat];
      const ts = st.seats[seat];
      if (!s || !ts || !ts.cards) return;
      const was = s.cards && s.cards[0] >= 0;
      s.cards = ts.cards.slice();
      paintSeat(seats[seat]);
      if (!was && go) seats[seat].cards.forEach((c, j) => fx.flipUp(c, { duration: 220, delay: k * Math.min(250, 700 / Math.max(1, shown.length)) + j * 50 }));
    });
    const stagger = Math.min(250, 700 / Math.max(1, shown.length));
    const revealDone = go ? Math.min(700, Math.max(0, shown.length - 1) * stagger) + 250 : 0;
    const present = () => {
      if (myToken !== handToken) return;
      // hand names + best five of the main pot winner
      for (const seat of shown) {
        const v = seats[seat];
        v.hand.textContent = describeScore(r.scores[seat]);
        v.hand.classList.add('show');
      }
      const winners = new Set();
      pots.forEach((p) => (p.winners || []).forEach((w) => winners.add(w)));
      for (const v of seats) {
        v.node.classList.toggle('winner', winners.has(v.seat) && (r.won[v.seat] || 0) > 0);
        v.node.classList.toggle('loser', showdown && shown.includes(v.seat) && !winners.has(v.seat));
      }
      if (showdown && pots[0] && pots[0].winners && pots[0].winners.length) {
        const w = pots[0].winners[0];
        const ts = st.seats[w];
        if (ts && ts.cards && ts.cards[0] >= 0 && M.board.length === 5) {
          const five = new Set(bestFive([...ts.cards, ...M.board]));
          boardCards.forEach((c, i) => {
            c.classList.toggle('lift', five.has(M.board[i]));
            c.classList.toggle('dim', !five.has(M.board[i]));
          });
          seats[w].cards.forEach((c, i) => c.classList.toggle('lift', five.has(ts.cards[i])));
        }
      }
      showBanner(bannerText(st, r, pots), go ? 2200 : 2600);
    };
    const award = (anim) => {
      if (myToken !== handToken) return;
      go = go && anim !== false;
      const flights = [];
      pots.forEach((p, k) => {
        const ws = p.winners || [];
        ws.forEach((w) => {
          const share = p.amount / Math.max(1, ws.length);
          const src = k === 0 ? potAnchor() : sidePotEls[k - 1] || potAnchor();
          if (go) flights.push(flyChips(src, seats[w].avatarWrap, share, { duration: 420, delay: k * 120 }));
        });
      });
      // final stacks
      st.seats.forEach((ts, i) => {
        if (M.seats[i]) {
          M.seats[i].stack = ts.stack;
          M.seats[i].collected = 0;
          M.seats[i].dead = 0;
          M.seats[i].bet = 0;
        }
      });
      M.awarded = true;
      const finishPaint = () => {
        if (myToken !== handToken) return;
        paintPots();
        for (const v of seats) paintSeat(v);
      };
      if (go) {
        Promise.all(flights).then(finishPaint);
        setTimeout(finishPaint, fx.dur(700) + 60);
      } else finishPaint();
      // +X floats and sounds
      st.seats.forEach((ts, i) => {
        const won = r.won[i] || 0;
        if (won > 0 && go) fx.floatText(seats[i].plate, `+${amt(won)}`, { duration: 1300 });
      });
      if (heroSeat >= 0) {
        const won = r.won[heroSeat] || 0;
        const net = r.net[heroSeat] || 0;
        if (won > 0) playSound('win');
        else if (net <= -10 * (M.bigBlind || 2)) playSound('lose');
      }
    };
    if (go) {
      later(present, revealDone);
      later(award, revealDone + fx.dur(380));
    } else {
      present();
      award(false);
    }
  }

  function bannerText(st, r, pots) {
    if (!pots.length) return '';
    const name = (i) => (i === heroSeat ? 'You' : displayName(st.seats[i]));
    const p0 = pots[0];
    const ws = p0.winners || [];
    if (!ws.length) return '';
    const hand = r.showdown && r.scores && r.scores[ws[0]] != null ? describeScore(r.scores[ws[0]]) : '';
    let t;
    if (ws.length > 1) t = `Split pot: ${ws.map(name).join(' & ')} · ${amt(p0.amount / ws.length)} each`;
    else t = `${name(ws[0])} ${ws[0] === heroSeat ? 'win' : 'wins'} ${amt(r.won[ws[0]] || p0.amount)}`;
    if (hand) t += ` — ${hand}`;
    if (!r.showdown && ws.length === 1) return t;
    return t;
  }

  // ------------------------------------------------------------------ pending timeline

  /** Run fn(true) after ms; a flush runs fn(false) at once (no animation). */
  function later(fn, ms) {
    const item = { id: 0, done: false };
    const fire = (anim) => {
      if (item.done) return;
      item.done = true;
      pend = pend.filter((x) => x !== item);
      swallow(() => fn(anim));
    };
    item.flush = () => fire(false);
    item.id = setTimeout(() => fire(true), Math.max(0, ms));
    pend.push(item);
    return item;
  }

  /** Apply everything still scheduled right now (no animation) and finish running animations. */
  function flushPending() {
    const items = pend.slice();
    pend = [];
    for (const it of items) {
      clearTimeout(it.id);
      if (!it.done) swallow(() => it.flush());
    }
  }

  function schedule(event, at) {
    later((anim) => applyEvent(event, anim), at);
  }

  function scheduleSync(state, at) {
    later(() => syncToState(state), at);
  }

  /** Reconcile the display model with the authoritative state (safety net; no animation). */
  function syncToState(state) {
    if (!state || !M) return;
    target = state;
    if (state.handNumber !== M.handNumber) {
      M = modelFromState(state);
      paintAll();
      return;
    }
    const finished = !!state.result;
    state.seats.forEach((ts, i) => {
      const s = M.seats[i];
      if (!s) return;
      s.stack = ts.stack;
      s.folded = !!ts.folded;
      s.inHand = !!ts.inHand;
      s.allIn = !!ts.allIn;
      s.position = ts.position;
      s.busted = !!ts.busted;
      if (!finished) {
        s.bet = ts.bet || 0;
        s.collected = Math.max(0, (ts.contributed || 0) - (ts.bet || 0));
        s.dead = ts.dead || 0;
      } else {
        s.bet = 0;
        s.collected = 0;
        s.dead = 0;
      }
      if (ts.cards) {
        // never hide a card that is already shown (showdown / run-out reveals)
        const shown = s.cards && s.cards[0] >= 0;
        if (!(shown && ts.cards[0] < 0)) s.cards = ts.cards.slice();
      } else s.cards = null;
    });
    if (finished) M.awarded = true;
    if ((state.board || []).length !== M.board.length) M.board = (state.board || []).slice();
    M.street = state.street;
    M.dealer = state.dealer;
    M.bigBlind = state.bigBlind;
    for (const v of seats) {
      paintSeat(v);
      paintBet(v);
    }
    if (!finished) paintPots();
    paintBoardIfChanged();
    paintInfo();
    paintToAct(state);
    paintStrength(state);
  }

  function paintBoardIfChanged() {
    for (let i = 0; i < 5; i++) setCard(boardCards[i], i < M.board.length ? M.board[i] : null);
  }

  // ------------------------------------------------------------------ deal animation

  function dealAnimation() {
    if (instant()) return;
    const order = [];
    for (let k = 1; k <= n; k++) {
      const i = (M.dealer + k + n) % n;
      const s = M.seats[i];
      if (s && s.inHand && s.cards) order.push(i);
    }
    const myToken = handToken;
    const per = order.length;
    for (const i of order) seats[i].cards.forEach((c) => c.classList.add('dealing'));
    let k = 0;
    for (let round = 0; round < 2; round++) {
      for (const i of order) {
        const v = seats[i];
        const card = v.cards[round];
        const node = el('div.fx-card');
        const r = card.getBoundingClientRect();
        node.style.width = `${r.width}px`;
        node.style.height = `${r.height}px`;
        node.style.fontSize = getComputedStyle(root).fontSize;
        const delay = (round * per + order.indexOf(i)) * 35 + 60;
        const heroFace = v.isHero && M.seats[i].cards && M.seats[i].cards[round] >= 0;
        if (heroFace) card.classList.add('down');
        fx.fly(puck.classList.contains('hidden') ? boardEl : puck, card, { node, duration: 180, delay }).then(() => {
          if (myToken !== handToken) return;
          card.classList.remove('dealing');
          if (heroFace) {
            card.classList.remove('down');
            fx.flipUp(card, { duration: 180 });
          }
        });
        setTimeout(() => myToken === handToken && playSound('deal'), fx.dur(delay));
        k++;
      }
    }
    // safety: never leave cards invisible
    setTimeout(() => {
      if (myToken !== handToken) return;
      for (const i of order) seats[i].cards.forEach((c) => c.classList.remove('dealing'));
      if (heroSeat >= 0 && M.seats[heroSeat] && M.seats[heroSeat].cards) M.seats[heroSeat].cards.forEach((c, j) => c >= 0 && seats[heroSeat].cards[j].classList.remove('down'));
    }, fx.dur(per * 70 + 600) + 100);
  }

  // ------------------------------------------------------------------ public API

  const api = {
    /** New game: build the pods for this table size. */
    setup(state) {
      if (!state) return;
      flushPending();
      fx.cancelAll();
      handToken++;
      target = state;
      buildSeats(state);
      M = modelFromState(state);
      clearHandVisuals();
      paintAll();
      paintToAct(state);
      paintStrength(state);
      api.refreshHud();
    },

    /** Cards dealt and blinds posted: animate from the pre-deal state. */
    newHand(state) {
      if (!state) return;
      flushPending();
      fx.finishAll();
      handToken++;
      if (state.seats.length !== n || state.heroSeat !== heroSeat) {
        api.setup(state);
        return;
      }
      target = state;
      clearHandVisuals();
      M = modelFromState(state, { preDeal: true });
      for (const v of seats) paintAvatar(v, state.seats[v.seat]);
      paintAll();
      paintToAct(state);
      paintStrength(state);
      dealAnimation();
    },

    /** One controller 'update'. */
    update(u) {
      if (!u || !u.state) return;
      if (!M || u.state.seats.length !== n) {
        api.setup(u.state);
        return;
      }
      if (u.state.handNumber !== M.handNumber && u.events.length && !u.events.some((e) => e.type === 'post')) {
        // missed the 'hand' event (should not happen): resync
        api.reset(u.state);
        return;
      }
      flushPending();
      if (!u.events.length) {
        syncLight(u.state);
        return;
      }
      target = u.state;
      if (instant() || !u.timeline || !u.timeline.length) {
        for (const e of u.events) swallow(() => applyEvent(e, false));
        syncToState(u.state);
        return;
      }
      for (const { event, at } of u.timeline) schedule(event, at);
      const end = u.timeline.reduce((m, x) => Math.max(m, x.at), 0);
      scheduleSync(u.state, Math.max(u.duration || 0, end) + 30);
    },

    /** A bot is thinking: ring countdown on its avatar. */
    botTurn(seat, ms) {
      const v = seats[seat];
      if (!v) return;
      for (const o of seats) if (o !== v) o.node.classList.remove('thinking', 'to-act');
      v.node.classList.add('to-act');
      v.node.classList.remove('thinking');
      if (instant() || !ms) return;
      v.node.style.setProperty('--think', `${Math.max(150, ms)}ms`);
      void v.node.offsetWidth;
      v.node.classList.add('thinking');
    },

    /** Undo / replay exit: redraw from a state with no animation. */
    reset(state) {
      if (!state) return;
      flushPending();
      fx.cancelAll();
      handToken++;
      target = state;
      if (state.seats.length !== n || state.heroSeat !== heroSeat || !seats.length) buildSeats(state);
      M = modelFromState(state);
      clearHandVisuals();
      paintAll();
      for (const v of seats) {
        const s = M.seats[v.seat];
        if (s.lastAction && (s.lastAction.street === state.street || s.lastAction.action === 'fold')) bubbleFromAction(v, s.lastAction);
      }
      if (state.result) presentStatic(state);
      paintToAct(state);
      paintStrength(state);
      api.refreshHud();
    },

    /** Replay mode: draw one frame (tableState-shaped, from replay.replayStates). */
    renderFrame(frame, { equity = false } = {}) {
      if (!frame) return;
      flushPending();
      fx.cancelAll();
      handToken++;
      target = frame;
      if (frame.seats.length !== n || frame.heroSeat !== heroSeat || !seats.length) buildSeats(frame);
      M = modelFromState(frame);
      M.awarded = !!frame.result;
      clearHandVisuals();
      for (const v of seats) {
        const s = M.seats[v.seat];
        s.collected = frame.result ? 0 : Math.max(0, (frame.seats[v.seat].contributed || 0) - (frame.seats[v.seat].bet || 0));
        paintAvatar(v, frame.seats[v.seat]);
      }
      paintAll();
      for (const v of seats) {
        const s = M.seats[v.seat];
        if (s.lastAction && !frame.result && (s.lastAction.street === frame.street || s.lastAction.action === 'fold')) {
          bubbleFromAction(v, s.lastAction);
          clearTimeout(v.bubbleTimer);
          if (frame.actor !== v.seat) v.bubble.classList.add('faded');
        }
      }
      if (frame.result) presentStatic(frame);
      else if (equity) updateEquity();
      for (const v of seats) v.node.classList.toggle('to-act', frame.actor === v.seat && !frame.result);
      paintStrength(frame);
    },

    /** Space: jump the running animation to its end state. */
    skip() {
      flushPending();
      fx.finishAll();
    },

    busy() {
      return pend.length > 0 || fx.busy();
    },

    layout,

    /** Re-read display settings (units, mystery names, hand-strength label, HUD). */
    applySettings() {
      if (!M || !target) return;
      for (const v of seats) {
        v.last = {};
        paintAvatar(v, target.seats[v.seat]);
      }
      paintAll();
      paintStrength(target);
      api.refreshHud();
    },

    refreshHud() {
      const set = S();
      const tracker = controller && controller.session ? controller.session.tracker : null;
      for (const v of seats) {
        clear(v.hud);
        if (!set.hud || v.isHero || !tracker || typeof hudMod.seatHud !== 'function') continue;
        const st = target && target.seats[v.seat];
        const def = seatDef(st);
        const node = swallow(() => hudMod.seatHud(tracker, v.seat, { units: set.units, bigBlind: target ? target.bigBlind : 2, revealType: !set.hideBotTypes, def }));
        if (node) v.hud.append(node);
      }
    },

    /** Multiplayer: who is connected, away, sitting out or new at a seat (room info), between state updates. */
    presence(list) {
      if (!shared || !Array.isArray(list)) return;
      roomSeats = list;
      for (const v of seats) if (list[v.seat]) paintPresence(v, withPresence(v.seat, target && target.seats[v.seat]));
    },

    setPaused(on, text = 'Paused', small = 'P or Space to resume') {
      pausedEl.hidden = !on;
      if (on) {
        pausedEl.firstChild.textContent = text;
        if (pausedSmall) pausedSmall.textContent = small;
      }
    },

    heroRect() {
      const v = heroSeat >= 0 ? seats[heroSeat] : null;
      return v ? v.node.getBoundingClientRect() : null;
    },

    seatEl(seat) {
      return seats[seat] ? seats[seat].node : null;
    },

    /** Test hook: where the dealer puck would sit for each seat, in client coordinates. */
    puckSpots() {
      const r = root.getBoundingClientRect();
      return seats.filter((v) => v.puckAt).map((v) => ({ seat: v.seat, x: r.left + v.puckAt.x, y: r.top + v.puckAt.y }));
    },

    get layoutKind() {
      return layoutKind;
    },
  };

  /** Light sync for updates without engine events (hero turn, pre-action, pause): whose turn, labels. */
  function syncLight(state) {
    target = state;
    if (M && state.handNumber === M.handNumber && !state.result) {
      // stacks/bets are already right; make sure nothing drifted
      let drift = false;
      state.seats.forEach((ts, i) => {
        const s = M.seats[i];
        if (s && (s.stack !== ts.stack || s.bet !== (ts.bet || 0) || s.folded !== !!ts.folded)) drift = true;
      });
      if (drift) syncToState(state);
    }
    paintToAct(state);
    paintStrength(state);
    paintInfo();
  }

  /** Winner presentation without animation (undo after a hand-ending decision, replay end frame). */
  function presentStatic(state) {
    const r = state.result;
    if (!r) return;
    const pots = (r.pots || []).filter((p) => p.amount > 0);
    const shown = r.showdown ? Object.keys(r.scores || {}).map(Number) : [];
    const winners = new Set();
    pots.forEach((p) => (p.winners || []).forEach((w) => winners.add(w)));
    for (const v of seats) {
      v.node.classList.toggle('winner', winners.has(v.seat) && (r.won[v.seat] || 0) > 0);
      if (shown.includes(v.seat)) {
        v.hand.textContent = describeScore(r.scores[v.seat]);
        v.hand.classList.add('show');
      }
    }
    if (r.showdown && pots[0] && pots[0].winners && pots[0].winners.length && (state.board || []).length === 5) {
      const w = pots[0].winners[0];
      const ts = state.seats[w];
      if (ts && ts.cards && ts.cards[0] >= 0) {
        const five = new Set(bestFive([...ts.cards, ...state.board]));
        boardCards.forEach((c, i) => {
          c.classList.toggle('lift', five.has(state.board[i]));
          c.classList.toggle('dim', !five.has(state.board[i]));
        });
        seats[w].cards.forEach((c, i) => c.classList.toggle('lift', five.has(ts.cards[i])));
      }
    }
    showBanner(bannerText(state, r, pots), 60000);
  }

  // keep the felt fitted to the stage (overlay open/close, window resize, phone sheet)
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => swallow(layout));
    if (root.parentElement) ro.observe(root.parentElement);
    const ov = document.getElementById('overlay');
    if (ov) ro.observe(ov);
  }
  window.addEventListener('resize', () => swallow(layout));
  return api;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

/**
 * The lowest strip (px) in which a stage `width` wide still gets a usable felt (layout() above): the portrait layout
 * (width / height < 0.95), or a landscape felt at least 310 px high; a lower one puts the hero's cards over the board.
 * Phones are too narrow for such a landscape felt. The phone sheet of the overlay keeps this much of the stage free.
 */
export function minStripHeight(width) {
  const tall = Math.floor(width / 0.95) + 1;
  const wide = width - 28 >= 310 * ASPECT.wide ? 310 + 16 : Infinity;
  return Math.min(tall, wide);
}
