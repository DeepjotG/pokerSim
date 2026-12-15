// Dev harness for the Coach & Stats overlay (dev/overlay.html): a real Controller game with the real bots behind
// the bridge, a minimal text table with the HUD seat badges, hero action buttons with a size slider (dispatching the
// dock's 'sizechange' event), the overlay, the glance line and the push/fold drill panel. Development tool only.
//
// URL params: theme=dark|light, mode=cash|hu|tournament|pushfold|watch, seats=2..9, speed=normal|fast|instant,
//   seed=N, coach=live|afterAct|afterHand|off, hud=1, open=1, tab=<id>, mystery=1, units=bb|chips, autodeal=0
// window.harness = { controller, overlay, settings, setSettings, newGame(mode, opts), act(type, amount), log }

import { Controller } from '../src/ui/controller.js';
import { mountOverlay } from '../src/ui/overlay.js';
import { seatHud, glanceLine } from '../src/ui/hud.js';
import { mountDrill } from '../src/ui/drill.js';
import { DEFAULT_SETTINGS } from '../src/ui/store.js';
import { fmtAmt, fmtSignedAmt, actionText, cardShort } from '../src/ui/format.js';
import { el, clear } from '../src/ui/dom.js';
import { DEFAULT_SCHEDULE } from '../src/game/session.js';

const q = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const CONTROLLER_KEYS = ['coachMode', 'lambda', 'grading', 'mistakeAlerts', 'allowUndo', 'speed', 'autoDeal', 'autoDealDelay', 'hideBotTypes', 'spectateAdvice', 'retryNewRunout', 'pauseOnMistake', 'showBotCards', 'fastFold'];

const settings = {
  ...DEFAULT_SETTINGS,
  theme: q.get('theme') === 'light' ? 'light' : 'dark',
  coachTiming: q.get('coach') || 'live',
  hud: q.get('hud') === '1',
  overlayOpen: q.get('open') === '1',
  overlayTab: q.get('tab') || 'spot',
  units: q.get('units') === 'chips' ? 'chips' : 'bb',
  hideBotTypes: q.get('mystery') === '1',
  revealFoldedInReview: q.get('mystery') !== '1',
  speed: q.get('speed') || 'fast',
  autoDeal: q.get('autodeal') !== '0',
  autoDealDelay: 700,
  mistakeAlerts: 'off',
};
document.documentElement.dataset.theme = settings.theme;

const controller = new Controller({ settings: Object.fromEntries(CONTROLLER_KEYS.filter((k) => k in settings).map((k) => [k, settings[k]])) });
const log = [];
const msg = (text) => {
  log.push(text);
  const m = $('h-msg');
  m.textContent = text;
  m.hidden = false;
  clearTimeout(msg.t);
  msg.t = setTimeout(() => (m.hidden = true), 1800);
};

function setSettings(patch) {
  Object.assign(settings, patch);
  const cp = {};
  for (const k of CONTROLLER_KEYS) if (k in patch) cp[k] = patch[k];
  if (Object.keys(cp).length) controller.updateSettings(cp);
  if ('theme' in patch) document.documentElement.dataset.theme = settings.theme;
  if ('hud' in patch) $('btn-hud').setAttribute('aria-pressed', settings.hud ? 'true' : 'false');
  renderTable();
  renderDock();
}

// ------------------------------------------------------------------ games

const BOT_ORDER = ['tag', 'fish', 'lag', 'station', 'abc', 'maniac', 'nit', 'gto', 'shark'];
const NAMES = { tag: 'Tess', fish: 'Finn', lag: 'Leo', station: 'Stan', abc: 'Abe', maniac: 'Max', nit: 'Nina', gto: 'Gus', shark: 'Shay' };

function cfgFor(mode, { seats, seed } = {}) {
  const n = Math.max(2, Math.min(9, seats || (mode === 'hu' || mode === 'pushfold' ? 2 : 6)));
  const bots = BOT_ORDER.slice(0, mode === 'watch' ? n : n - 1).map((id) => ({ name: NAMES[id], botId: id }));
  const list = mode === 'watch' ? bots : [{ name: 'You', human: true }, ...bots];
  const base = { seats: list, seed: seed || 12345 };
  if (mode === 'tournament') {
    const [sb, bb, ante] = DEFAULT_SCHEDULE[0];
    return { ...base, mode: 'tournament', smallBlind: sb, bigBlind: bb, ante, schedule: DEFAULT_SCHEDULE.map((l) => [...l]), handsPerLevel: 4, startingStack: 1500, autoRebuy: false, stopWhenHeroBusts: true };
  }
  if (mode === 'pushfold') return { ...base, mode: 'pushfold', smallBlind: 1, bigBlind: 2, ante: 0, startingStack: 30, autoRebuy: true, drillStacks: [3, 5, 6, 8, 10, 12, 15], stopWhenHeroBusts: false };
  return { ...base, mode: 'cash', smallBlind: 1, bigBlind: 2, ante: 0, startingStack: 200, autoRebuy: true };
}

let drill = null;
function newGame(mode = q.get('mode') || 'cash', opts = {}) {
  const cfg = cfgFor(mode, { seats: opts.seats || Number(q.get('seats')) || 0, seed: opts.seed || Number(q.get('seed')) || 0 });
  $('drill').hidden = cfg.mode !== 'pushfold';
  controller.newGame(cfg);
  $('h-title').textContent = `${mode} · ${cfg.seats.length} seats`;
  return cfg;
}

// ------------------------------------------------------------------ minimal table

function cardsText(cards) {
  if (!cards) return '';
  return cards.map((c) => (c < 0 ? '🂠' : `<span class="h-card${c % 4 === 1 || c % 4 === 2 ? ' h-red' : ''}">${cardShort(c)}</span>`)).join(' ');
}

function renderTable() {
  const st = controller.tableState();
  const root = $('table');
  clear(root);
  if (!st) return;
  const u = { bb: st.bigBlind, units: settings.units };
  const board = el('div.h-board', { html: `${st.board.length ? cardsText(st.board) : 'Preflop'} <span style="font-size:13px;opacity:.85">Pot ${fmtAmt(st.pot, u)}</span>` });
  const seats = el('div.h-seats');
  for (const s of st.seats) {
    const box = el(`div.h-seat${s.isHero ? '.hero' : ''}${s.toAct ? '.is-act' : ''}${s.folded ? '.is-fold' : ''}`, { 'data-seat': String(s.seat) });
    box.append(el('b', {}, `${s.name}${s.position ? ` · ${s.position}` : ''}${s.isDealer ? ' (D)' : ''}`));
    box.append(el('div.h-sub', { html: `${fmtAmt(s.stack, u)}${s.bet ? ` · bet ${fmtAmt(s.bet, u)}` : ''} ${cardsText(s.cards)}` }));
    if (s.lastAction) box.append(el('div.h-sub', {}, actionText(s.lastAction, u)));
    if (st.result) box.append(el('div.h-sub', {}, fmtSignedAmt(s.net, u)));
    if (settings.hud && !s.isHero && controller.session) {
      const def = controller.session.bots[s.seat] && controller.session.bots[s.seat].def;
      const node = seatHud(controller.session.tracker, s.seat, { units: settings.units, bigBlind: st.bigBlind, revealType: !settings.hideBotTypes, def, players: st.seats.length });
      if (node) box.append(node);
    }
    seats.append(box);
  }
  root.append(board, seats);
}

// ------------------------------------------------------------------ dock

let advice = null;
let sizeTo = null;

function renderDock() {
  const st = controller.tableState();
  const L = st && st.legal;
  const heroTurn = !!(st && st.heroSeat >= 0 && st.toAct === st.heroSeat && L);
  const u = st ? { bb: st.bigBlind, units: settings.units } : {};
  const hero = st && st.heroSeat >= 0 ? st.seats[st.heroSeat] : null;
  $('h-hero').innerHTML = hero && hero.cards ? `You ${cardsText(hero.cards)}` : '';
  const g = $('h-glance');
  clear(g);
  if (settings.hud && heroTurn && advice) {
    const node = glanceLine(advice, st, settings);
    if (node) g.append(node);
  }
  $('act-fold').disabled = !heroTurn;
  $('act-passive').disabled = !heroTurn;
  $('act-raise').disabled = !heroTurn || !L.canRaise;
  $('size-slider').disabled = !heroTurn || !L.canRaise;
  if (heroTurn) {
    $('act-passive').textContent = L.toCall > 0 ? `Call ${fmtAmt(L.callAmount, u)}` : 'Check';
    $('act-passive').dataset.kind = L.toCall > 0 ? 'call' : 'check';
    if (L.canRaise) {
      const s = $('size-slider');
      s.min = String(L.minRaiseTo);
      s.max = String(L.maxRaiseTo);
      if (sizeTo === null || sizeTo < L.minRaiseTo || sizeTo > L.maxRaiseTo) sizeTo = L.minRaiseTo;
      s.value = String(sizeTo);
      $('size-out').textContent = fmtAmt(sizeTo, u);
      $('act-raise').textContent = `${L.isBet ? 'Bet' : 'Raise to'} ${fmtAmt(sizeTo, u)}`;
    }
  } else {
    $('size-out').textContent = '';
    $('act-raise').textContent = 'Raise';
  }
  $('btn-undo').disabled = !controller.canUndo;
  $('deal-next').disabled = !(controller.session && controller.session.isHandOver() && !controller.session.over);
}

function emitSize() {
  const st = controller.tableState();
  if (!st || !st.legal) return;
  document.dispatchEvent(new CustomEvent('sizechange', { detail: { to: sizeTo, legal: st.legal } }));
}

$('size-slider').addEventListener('input', (e) => {
  sizeTo = Number(e.target.value);
  renderDock();
  emitSize();
});

function act(type, amount) {
  if (type === 'raise') return controller.act({ type: 'raise', amount: amount ?? sizeTo });
  return controller.act({ type });
}

$('act-fold').addEventListener('click', () => act('fold'));
$('act-passive').addEventListener('click', () => act($('act-passive').dataset.kind === 'call' ? 'call' : 'check'));
$('act-raise').addEventListener('click', () => act('raise'));
$('btn-hint').addEventListener('click', () => overlay.hint());
$('btn-undo').addEventListener('click', () => controller.undo());
$('btn-skip').addEventListener('click', () => controller.fastForward());
$('deal-next').addEventListener('click', () => controller.deal());
$('btn-coach').addEventListener('click', () => overlay.toggle());
$('btn-hud').addEventListener('click', () => setSettings({ hud: !settings.hud }));
$('btn-theme').addEventListener('click', () => setSettings({ theme: settings.theme === 'dark' ? 'light' : 'dark' }));

// ------------------------------------------------------------------ overlay + drill

const overlay = mountOverlay({
  root: $('overlay'),
  controller,
  getSettings: () => settings,
  setSettings,
  actions: {
    replayHand: (n, idx) => msg(`Replay hand #${n}${idx != null ? ` from event ${idx}` : ''} (app.js opens the replayer)`),
    undo: () => controller.undo(),
    retryFrom: (i) => controller.retryFrom(i),
    newGame: () => newGame(),
  },
  onUnseenChange: (v) => $('btn-coach').classList.toggle('has-unseen', !!v),
});
drill = mountDrill($('drill'), controller, { getSettings: () => settings });

controller.on('update', () => {
  renderTable();
  renderDock();
});
controller.on('hand', () => {
  advice = null;
  sizeTo = null;
});
controller.on('advice', (d) => {
  if (d.seat === controller.heroSeat) {
    advice = d.advice;
    renderDock();
  }
});
controller.on('heroTurn', () => {
  advice = null;
  renderDock();
  emitSize();
});
controller.on('handEnd', () => renderDock());

document.addEventListener('hud-open-player', (e) => msg(`HUD badge → Players tab, seat ${e.detail.seat}`));

// keyboard (app.js owns the real keymap)
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (e.shiftKey && /^Digit[1-6]$/.test(e.code)) {
    const tabs = ['spot', 'ranges', 'players', 'review', 'session', 'tournament'];
    overlay.setTab(tabs[Number(e.code.slice(5)) - 1]);
  } else if (k === 'o') overlay.toggle();
  else if (k === 'h') setSettings({ hud: !settings.hud });
  else if (k === 'g') overlay.hint();
  else if (k === 'f') act('fold');
  else if (k === 'c') act($('act-passive').dataset.kind === 'call' ? 'call' : 'check');
  else if (k === 'r') act('raise');
  else if (k === 'z') controller.undo();
  else if (k === 's') controller.fastForward();
  else if (k === 'n') controller.deal();
  else if (e.key === 'Escape' && overlay.isOpen()) overlay.open(false);
  else return;
  e.preventDefault();
});

$('btn-hud').setAttribute('aria-pressed', settings.hud ? 'true' : 'false');
newGame();

window.harness = { controller, overlay, drill, settings, setSettings, newGame, act, log };
