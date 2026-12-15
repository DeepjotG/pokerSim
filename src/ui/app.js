// App shell: bootstrap, settings plumbing, the lobby <-> table router, the top bar and its menu, the keyboard map,
// and the wiring between the controller (game loop) and the views: table.js (felt), controls.js (action dock),
// overlay.js (Coach & Stats), lobby.js (setup), drill.js (push/fold verdicts), replay.js, toast.js and dialogs.js.
//
// - Settings: store.js settings + a second key 'tableSettings' for table-only options store.js does not know
//   (all-in equity badges, position chips, folding when checking is free, bet presets, replay show-all).
// - Auto-deal is run here, not by the controller, so it can wait for the Review tab, a replay, a dialog, a hidden
//   tab or a mistake ('Pause after a mistake'), and show its countdown on the Next hand button.
// - A polite aria-live announcer (#sr-live) reads one short line per event; the document title says 'Your turn'
//   while the tab is hidden.
// - window.pokerApp = { controller, startGame(game), getSettings, setSettings, overlay, lobby, showLobby(), table,
//   controls, replay, dialogs } (test hook; game = { session, settings, label } as from the lobby).

import { Controller, SPEED_ORDER, SPEEDS } from './controller.js';
import { loadSettings, saveSettings, load, save, DEFAULT_SETTINGS } from './store.js';
import { el, $, clear } from './dom.js';
import { fmtNum, fmtSignedAmt, cardName, adviceActionText, gradeInfo } from './format.js';
import { mountTable } from './table.js';
import { mountControls } from './controls.js';
import { resolveKey, isTypingTarget } from './keys.js';
import { mountToasts } from './toast.js';
import { mountDialogs } from './dialogs.js';
import { gradesShowNow, heldFeedback, lossIsExact, lossOf } from './hud.js';
import { mountReplay } from './replay.js';
import { shownState, isSettled } from './shown.js';
import { toastSpot } from './toastspot.js';
import { BOTS, warmUp } from './bridge.js';
import { randomSeed } from '../core/rng.js';
import * as fx from './fx.js';
import * as sound from './sound.js';

// ------------------------------------------------------------------ settings

/** Table options that store.js does not know (kept in their own key, merged into getSettings()). */
const EXTRA_DEFAULTS = {
  allinEquity: true,
  positionChips: true,
  allowFreeFold: false,
  betPresets: null,
  replayShowAll: false,
};
const EXTRA_KEY = 'tableSettings';
const TAB_ORDER = ['spot', 'ranges', 'players', 'review', 'session', 'tournament'];
const SHEET_QUERY = '(max-width: 640px), (max-width: 1023px) and (orientation: portrait)';
const BASE_TITLE = document.title || 'PokerSim';

function loadExtras() {
  const saved = load(EXTRA_KEY, {}) || {};
  const out = { ...EXTRA_DEFAULTS };
  for (const k of Object.keys(EXTRA_DEFAULTS)) if (k in saved && (saved[k] === null || EXTRA_DEFAULTS[k] === null || typeof saved[k] === typeof EXTRA_DEFAULTS[k])) out[k] = saved[k];
  return out;
}

let settings = { ...loadSettings(), ...loadExtras() };

function getSettings() {
  return settings;
}

function persist() {
  saveSettings(settings);
  const extra = {};
  for (const k of Object.keys(EXTRA_DEFAULTS)) extra[k] = settings[k];
  save(EXTRA_KEY, extra);
}

function setSettings(patch = {}) {
  if (!patch || typeof patch !== 'object') return;
  const changed = Object.keys(patch).filter((k) => settings[k] !== patch[k]);
  settings = { ...settings, ...patch };
  persist();
  if (changed.length) applySettings(changed);
}

function resetSettings() {
  settings = { ...DEFAULT_SETTINGS, ...EXTRA_DEFAULTS };
  persist();
  applySettings(Object.keys(settings));
}

/** The controller's share of the settings (auto-deal and pause-on-mistake are handled here). */
function controllerSettings() {
  const s = settings;
  return {
    speed: s.speed,
    autoDeal: false,
    autoDealDelay: s.autoDealDelay,
    coachMode: s.coachMode,
    lambda: s.lambda,
    grading: s.grading !== false,
    mistakeAlerts: s.mistakeAlerts,
    allowUndo: s.allowUndo !== false,
    fastFold: !!s.fastFold,
    pauseOnMistake: false,
    showBotCards: s.showBotCards,
    hideBotTypes: !!s.hideBotTypes,
    retryNewRunout: s.retryNewRunout !== false,
    spectateAdvice: controllerReady ? !!(controller.spectating && overlayIsOpen()) : false,
    units: s.units, // amounts in the controller's toasts (rebuys)
  };
}
let controllerReady = false;

// ------------------------------------------------------------------ DOM

const appEl = $('#app');
const stage = $('#stage');
const tableRoot = $('#table');
const dockRoot = $('#dock');
const drillRoot = $('#drill');
const overlayRoot = $('#overlay');
const lobbyRoot = $('#lobby');
const srLive = $('#sr-live');
const btn = {
  menu: $('#btn-menu'),
  pause: $('#btn-pause'),
  speed: $('#btn-speed'),
  sound: $('#btn-sound'),
  hud: $('#btn-hud'),
  coach: $('#btn-coach'),
};
const modeChip = $('#mode-chip');
const resultChip = $('#result-chip');

// ------------------------------------------------------------------ core objects

const controller = new Controller({ settings: controllerSettings() });
controllerReady = true;
let currentGame = null;
let uiSkipping = false;
let autoTimer = null;
let lastGraded = -1;
let gradeToastFor = -1;
let heldGrades = []; // decisions graded under coach timing 'After the hand' / 'Off': their feedback waits for handEnd
let pausedForLobby = false;
let mysteryGame = false; // this game started with the bot types hidden (the results sheet then says who was who)
let resultsTimer = null;
let drill = null;
let drillMod = null; // drill.js once loaded (false when unavailable); preloaded at boot
let drillLoading = null;
let drillToken = 0;
let overlay = null;
let lobby = null;
let lobbyMod = null;
let menu = null;

const guard = (fn, label = 'app') => (...args) => {
  try {
    return fn(...args);
  } catch (err) {
    console.error(`[${label}]`, err);
    return undefined;
  }
};

const table = mountTable(tableRoot, {
  controller,
  getSettings,
  isFastForward: () => controller.fastForwarding || uiSkipping,
});

const toasts = mountToasts($('#toasts'), {
  onRetry: (i) => retryDecision(typeof i === 'number' ? i : lastGraded),
  onReview: () => openTab('review'),
  canRetry: (i) => controller.canRetry(i),
});

const toast = (text, kind = 'info') => toasts.show({ kind, text });

// Toasts never cover the hero's cards or stack, the bet-sizing panel or the action buttons (toastspot.js decides).
const toastBox = $('#toasts');
function placeToasts() {
  if (!toastBox) return;
  const onTable = appEl.dataset.screen === 'table';
  toastBox.classList.toggle('placed', onTable);
  toastBox.style.top = '';
  toastBox.style.bottom = '';
  if (!onTable) return;
  const sizing = dockRoot.querySelector('.sizing');
  const zr = sizing && !sizing.hidden ? sizing.getBoundingClientRect() : null;
  const or = document.body.dataset.ovSheet && overlayIsOpen() ? overlayRoot.getBoundingClientRect() : null;
  const spot = toastSpot({
    stage: stage.getBoundingClientRect(),
    viewport: { width: innerWidth, height: innerHeight },
    sizingTop: zr && zr.height > 0 ? zr.top : null,
    sheetTop: or && or.height > 0 ? or.top : null,
    hero: table.heroRect(),
    stackHeight: toastBox.offsetHeight,
    stackWidth: toastBox.offsetWidth,
  });
  toastBox.classList.toggle('side', spot.side);
  if (spot.anchor === 'top') {
    toastBox.style.top = `${spot.top}px`;
    toastBox.style.bottom = 'auto';
  } else toastBox.style.setProperty('--toast-bottom', `${spot.bottom}px`);
  toastBox.style.setProperty('--toast-left', `${spot.left}px`);
}
const placeToastsSoon = () => requestAnimationFrame(guard(placeToasts, 'toasts'));
tableRoot.addEventListener('tablelayout', placeToastsSoon);
addEventListener('resize', placeToastsSoon);
// a toast more or less changes the stack's height (desktop: under the hero or beside)
if (toastBox && typeof MutationObserver === 'function') new MutationObserver(placeToastsSoon).observe(toastBox, { childList: true });

const controls = mountControls(dockRoot, {
  controller,
  getSettings,
  setSettings,
  actions: {
    hint: () => hint(),
    undo: () => doUndo(),
    skip: () => skipHand(),
    nextHand: () => dealNext(),
    review: () => openTab('review'),
    retryHand: () => retryHand(),
    newGame: () => newGameFlow(),
    results: () => showResults(),
    togglePause: () => togglePause(),
    toggleShowCards: () => toggleShowCards(),
    toast,
  },
});

// the phone's sizing panel opening or closing moves the toasts' floor
if (typeof MutationObserver === 'function') {
  const sizingEl = dockRoot.querySelector('.sizing');
  if (sizingEl) new MutationObserver(placeToastsSoon).observe(sizingEl, { attributes: true, attributeFilter: ['hidden', 'class'] });
}

const dialogs = mountDialogs($('#modal-root'), {
  getSettings,
  setSettings,
  controller,
  locks: () => locks(),
  actions: {
    rematch: () => rematch(),
    lobby: () => showLobby(),
    review: () => openTab('review'),
    watchToEnd: () => watchToEnd(),
    replayHand: (n) => replay.open(n),
    resetSettings: () => resetSettings(),
    toast,
  },
});

const replay = mountReplay({
  stage,
  table,
  controls,
  controller,
  getSettings,
  toast,
  onEnter: () => {
    cancelAutoDeal();
    table.setPaused(false);
    if (overlay && overlayIsOpen() && matchQuery(SHEET_QUERY)) overlay.open(false);
  },
  onExit: () => {
    refreshTopbar();
    scheduleAutoDeal();
  },
});

// ------------------------------------------------------------------ settings -> UI

function matchQuery(q) {
  try {
    return matchMedia(q).matches;
  } catch {
    return false;
  }
}

function resolvedTheme() {
  if (settings.theme === 'light' || settings.theme === 'dark') return settings.theme;
  return matchQuery('(prefers-color-scheme: light)') ? 'light' : 'dark';
}

function applySettings(changed = []) {
  const html = document.documentElement;
  html.dataset.theme = resolvedTheme();
  if (settings.feltColor && settings.feltColor !== 'green') html.dataset.felt = settings.feltColor;
  else delete html.dataset.felt;
  if (settings.cardBack && settings.cardBack !== 'classic') html.dataset.back = settings.cardBack;
  else delete html.dataset.back;
  const b = document.body.classList;
  b.toggle('four-color', !!settings.fourColor);
  b.toggle('large-cards', !!settings.largeCards);
  b.toggle('no-key-hints', settings.showKeyHints === false);
  b.toggle('no-pos-chips', settings.positionChips === false);
  b.toggle('motion-off', settings.animations === 'off');
  b.toggle('motion-reduced', settings.animations === 'reduced');
  fx.configure({ animations: settings.animations, speed: settings.speed });
  sound.setEnabled(!!settings.sound);
  sound.setVolume(Number.isFinite(settings.volume) ? settings.volume : 0.6);
  controller.updateSettings(controllerSettings());
  const touchesTable = changed.some((k) => ['units', 'hideBotTypes', 'showHandStrength', 'hud', 'largeCards', 'fourColor', 'positionChips', 'showBotCards', 'allinEquity'].includes(k));
  if (touchesTable && !replay.isOpen()) guard(() => table.applySettings(), 'table')();
  if (changed.includes('largeCards')) guard(() => table.layout(), 'table')();
  guard(() => controls.applySettings(), 'controls')();
  if (changed.includes('allowUndo') || changed.includes('hud') || changed.includes('showHandStrength')) guard(() => controls.render(controller.tableState()), 'controls')();
  if (changed.includes('showBotCards') && controller.session && !replay.isOpen()) guard(() => table.reset(controller.tableState()), 'table')();
  if (changed.includes('autoDeal') || changed.includes('autoDealDelay') || changed.includes('overlayTab') || changed.includes('overlayOpen')) scheduleAutoDeal();
  refreshTopbar();
  guard(() => dialogs.refreshSettings(), 'dialogs')();
}

try {
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => settings.theme === 'auto' && applySettings([]));
} catch {
  /* old browsers */
}

function locks() {
  const out = {};
  const g = currentGame;
  if (controller.spectating) out.allowUndo = 'No take-backs while watching bots.';
  else if (settings.assistPreset === 'exam') {
    // the Exam promise: no hints, no take-backs, feedback only after each hand
    out.allowUndo = 'Exam mode: no take-backs (pick another assist preset in the lobby).';
    out.hints = 'Exam mode: no hints (pick another assist preset in the lobby).';
    out.coachTiming = 'Exam mode: the coach shows after each hand (pick another assist preset in the lobby).';
  } else if (g && g.session && g.session.mode === 'tournament' && g.settings && g.settings.allowUndo === false) out.allowUndo = 'Take-backs are off in this Sit & Go. Start a Practice SNG in the lobby to allow them.';
  return out;
}

// ------------------------------------------------------------------ top bar

function refreshTopbar(state = null) {
  const st = shownState(state || controller.tableState());
  // pause / speed / sound / HUD / coach
  const paused = !!controller.paused;
  btn.pause.setAttribute('aria-pressed', String(paused));
  btn.pause.classList.toggle('on', paused);
  const pl = btn.pause.querySelector('.tb-label');
  if (pl) pl.textContent = paused ? 'Resume' : 'Pause';
  btn.pause.title = paused ? 'Resume (P)' : 'Pause (P)';
  const speedLabel = { realistic: 'Realistic', normal: 'Normal', fast: 'Fast', instant: 'Instant' }[settings.speed] || 'Normal';
  const sl = btn.speed.querySelector('.tb-label');
  if (sl) sl.textContent = speedLabel;
  btn.speed.title = `Speed: ${speedLabel} ([ slower, ] faster)`;
  btn.speed.setAttribute('aria-label', `Speed: ${speedLabel}`);
  btn.sound.setAttribute('aria-pressed', String(!!settings.sound));
  btn.sound.classList.toggle('muted', !settings.sound);
  btn.hud.setAttribute('aria-pressed', String(!!settings.hud));
  btn.hud.classList.toggle('on', !!settings.hud);
  btn.coach.setAttribute('aria-pressed', String(overlayIsOpen()));
  btn.coach.classList.toggle('on', overlayIsOpen());
  // mode chip
  modeChip.textContent = modeText(st);
  // result chip (left as it is while the table still shows the end of a hand: the session already counts it)
  const r = isSettled(st) ? resultText(st) : undefined;
  if (r !== undefined) resultChip.hidden = !r;
  if (r) {
    resultChip.textContent = r.text;
    resultChip.classList.toggle('pos', r.tone === 'pos');
    resultChip.classList.toggle('neg', r.tone === 'neg');
  }
  if (menu) menu.refresh();
}

function modeText(st) {
  const g = currentGame;
  if (!g || !st) return 'Practice table';
  const label = g.label || 'Practice table';
  if (st.mode === 'tournament' && st.level) {
    const L = st.level;
    const alive = st.seats.filter((s) => s.stack > 0 || (s.inHand && !s.folded && !st.result)).length;
    const head = controller.spectating ? 'Watch · SNG' : label.startsWith('Heads-up') ? 'HU SNG' : 'SNG';
    return `${head} · Lv ${L.level} ${fmtNum(L.sb, 0)}/${fmtNum(L.bb, 0)}${L.ante ? ` a${fmtNum(L.ante, 0)}` : ''} · up in ${L.handsLeft} · ${alive} left`;
  }
  if (st.mode === 'pushfold') return `${label}${st.handNumber ? ` · spot ${st.handNumber}` : ''}`;
  return `${label}${st.handNumber ? ` · hand ${st.handNumber}` : ''}`;
}

function resultText(st) {
  const s = controller.session;
  if (!s || !st || s.hero < 0 || !s.handsPlayed) return null;
  const hero = s.hero;
  if (s.mode === 'tournament') {
    const p = s.game.players[hero];
    if (p.stack <= 0) {
      const pl = s.places.find((x) => x.seat === hero);
      return { text: pl ? `Finished ${ordinal(pl.place)}` : 'Out', tone: null };
    }
    const alive = s.game.players.filter((q) => q.stack > 0 || (q.inHand && !q.folded && !st.result));
    const tot = (q) => q.stack + (st.result ? 0 : q.contributed || 0);
    const rank = 1 + alive.filter((q) => tot(q) > tot(p)).length;
    return { text: `${Math.round(tot(p)).toLocaleString('en-US')} chips · ${ordinal(rank)} of ${alive.length}`, tone: null };
  }
  try {
    const wr = s.tracker.winrate(hero);
    const bbChips = s.game.bigBlind || 2;
    const net = wr.netBB * bbChips;
    return { text: fmtSignedAmt(net, { bb: bbChips, units: settings.units }), tone: net > 0 ? 'pos' : net < 0 ? 'neg' : null };
  } catch {
    return null;
  }
}

btn.pause.addEventListener('click', guard(() => togglePause()));
btn.speed.addEventListener('click', guard((e) => changeSpeed(e.shiftKey ? -1 : 1)));
btn.sound.addEventListener('click', guard(() => toggleSound()));
btn.hud.addEventListener('click', guard(() => toggleHud()));
btn.coach.addEventListener('click', guard(() => toggleOverlay()));
resultChip.addEventListener('click', guard(() => openTab('session')));
btn.menu.addEventListener('click', guard((e) => {
  e.stopPropagation();
  if (menu && menu.isOpen()) menu.close();
  else openMenu();
}));

function togglePause() {
  if (!controller.session || replay.isOpen()) return;
  controller.setPaused(!controller.paused);
}

function changeSpeed(dir) {
  const i = Math.max(0, SPEED_ORDER.indexOf(settings.speed));
  const next = SPEED_ORDER[Math.max(0, Math.min(SPEED_ORDER.length - 1, i + dir))];
  if (next === settings.speed) return;
  setSettings({ speed: next });
  announce(`Speed: ${next}`);
}

function toggleSound() {
  setSettings({ sound: !settings.sound });
  if (settings.sound) sound.play('tick');
  announce(settings.sound ? 'Sound on' : 'Sound off');
}

function toggleHud() {
  setSettings({ hud: !settings.hud });
  announce(settings.hud ? 'HUD on' : 'HUD off');
}

function toggleShowCards() {
  const shown = settings.showBotCards !== false;
  setSettings({ showBotCards: shown ? false : null });
}

// ------------------------------------------------------------------ app menu

function openMenu() {
  if (!menu) menu = buildMenu();
  menu.open();
}

function buildMenu() {
  const items = [];
  const item = (label, key, onclick, { phone = false, id = null } = {}) => {
    const b = el(`button${phone ? '.menu-phone' : ''}`, { type: 'button', role: 'menuitem', dataset: id ? { id } : {} }, el('span.mi-label', {}, label), key ? el('kbd', {}, key) : null);
    b.addEventListener('click', guard(() => {
      close();
      onclick();
    }));
    items.push(b);
    return b;
  };
  const node = el('div.menu#app-menu', { role: 'menu', hidden: true, 'aria-label': 'Menu' });
  node.append(
    item('New game…', 'Shift+N', () => newGameFlow()),
    item('Restart this table', null, () => restartSameSeed(), { id: 'restart' }),
    item('Rematch (new cards)', null, () => rematch(), { id: 'rematch' }),
    item('Reveal the bots', null, () => revealFlow(), { id: 'reveal' }),
    el('hr'),
    item('Pause / resume', 'P', () => togglePause(), { phone: true, id: 'pause' }),
    item('Speed: Normal', '[ ]', () => changeSpeed(settings.speed === 'instant' ? -3 : 1), { phone: true, id: 'speed' }),
    item('Sound', 'M', () => toggleSound(), { phone: true, id: 'sound' }),
    item('HUD layer', 'H', () => toggleHud(), { phone: true, id: 'hud' }),
    el('hr.menu-phone'),
    item('Settings', null, () => dialogs.openSettings()),
    item('Keyboard shortcuts', '?', () => dialogs.openShortcuts()),
    item('About', null, () => dialogs.about()),
  );
  appEl.append(node);
  let isOpen = false;
  function onDoc(e) {
    if (!node.contains(e.target) && e.target !== btn.menu && !btn.menu.contains(e.target)) close();
  }
  function onKey(e) {
    const list = items.filter((b) => b.offsetParent !== null && !b.disabled);
    const i = list.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      (list[(i + 1) % list.length] || list[0]).focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      (list[(i - 1 + list.length) % list.length] || list[0]).focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      btn.menu.focus();
    } else if (e.key === 'Tab') close();
  }
  node.addEventListener('keydown', onKey);
  function open() {
    refresh();
    const r = btn.menu.getBoundingClientRect();
    node.style.left = `${Math.max(8, r.left)}px`;
    node.style.top = `${r.bottom + 6}px`;
    node.hidden = false;
    isOpen = true;
    btn.menu.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', onDoc, true);
    const first = items.find((b) => b.offsetParent !== null && !b.disabled);
    if (first) first.focus();
  }
  function close() {
    if (!isOpen) return;
    node.hidden = true;
    isOpen = false;
    btn.menu.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onDoc, true);
  }
  function refresh() {
    const has = !!(currentGame && controller.session);
    for (const b of items) {
      const id = b.dataset.id;
      if (id === 'restart' || id === 'rematch') b.disabled = !has;
      if (id === 'reveal') b.hidden = !(has && settings.hideBotTypes);
      if (id === 'pause') {
        b.disabled = !has;
        b.querySelector('.mi-label').textContent = controller.paused ? 'Resume' : 'Pause';
      }
      if (id === 'speed') b.querySelector('.mi-label').textContent = `Speed: ${settings.speed[0].toUpperCase()}${settings.speed.slice(1)}`;
      if (id === 'sound') b.querySelector('.mi-label').textContent = settings.sound ? 'Sound: on' : 'Sound: off';
      if (id === 'hud') b.querySelector('.mi-label').textContent = settings.hud ? 'HUD layer: on' : 'HUD layer: off';
    }
  }
  return { open, close, refresh, isOpen: () => isOpen };
}

// ------------------------------------------------------------------ overlay

function overlayIsOpen() {
  try {
    return !!(overlay && overlay.isOpen());
  } catch {
    return false;
  }
}

function toggleOverlay() {
  if (!overlay) return;
  overlay.toggle();
  afterOverlayChange();
}

function openTab(id, opts = {}) {
  if (!overlay) return;
  try {
    overlay.setTab(id, opts);
  } catch (err) {
    console.error('[overlay] setTab failed:', err);
  }
  afterOverlayChange();
}

function afterOverlayChange() {
  const spectateAdvice = !!(controller.spectating && overlayIsOpen());
  if (controller.settings.spectateAdvice !== spectateAdvice) controller.updateSettings({ spectateAdvice });
  refreshTopbar();
  scheduleAutoDeal();
  requestAnimationFrame(() => table.layout());
}

function hint() {
  const locked = locks().hints;
  if (locked) {
    toast(locked, 'info');
    return;
  }
  const st = controller.tableState();
  if (!st || st.phase !== 'hero') {
    toast('Hints are for your own decisions: wait for your turn.', 'info');
    return;
  }
  if (overlay && typeof overlay.hint === 'function') {
    overlay.hint();
    return;
  }
  // fallback (no overlay module): a small popover above the dock
  controller.markHint();
  const adv = controller.currentAdvice();
  const top = adv && Array.isArray(adv.actions) ? [...adv.actions].sort((a, b) => (b.freq || 0) - (a.freq || 0))[0] : null;
  toast(top ? `Coach: ${adviceActionText(top, { bb: st.bigBlind, units: settings.units })}${top.freq != null ? ` (${Math.round(top.freq * 100)}% of the time)` : ''}` : 'No advice for this spot.', 'info');
}

// ------------------------------------------------------------------ game flow

function startGame(game) {
  if (!game || !game.session) return false;
  replay.close();
  dialogs.closeAll();
  cancelAutoDeal();
  clearTimeout(resultsTimer);
  toasts.clear();
  currentGame = game;
  pausedForLobby = false;
  lastGraded = -1;
  gradeToastFor = -1;
  uiSkipping = false;
  if (game.settings) setSettings(game.settings);
  mysteryGame = !!settings.hideBotTypes;
  controller.updateSettings(controllerSettings());
  showTable();
  // the drill panel listens before the game starts: it keys its prompt off the first 'heroTurn', which the
  // controller can emit while newGame() deals (the hero acts first from the small blind heads-up)
  mountDrillIfNeeded(game.session.mode);
  try {
    controller.newGame(game.session);
  } catch (err) {
    console.error('[app] newGame failed:', err);
    toast(`Could not start this game: ${err.message}`, 'bad');
    mountDrillIfNeeded(controller.session ? controller.session.mode : null);
    showLobby();
    return false;
  }
  controller.updateSettings(controllerSettings());
  if (overlay) {
    try {
      overlay.open(!!settings.overlayOpen);
    } catch (err) {
      console.error('[overlay] open failed:', err);
    }
  }
  refreshTopbar();
  requestAnimationFrame(() => table.layout());
  return true;
}

/** drill.js (the push/fold verdict panel), loaded once; preloaded at boot so a drill can mount it synchronously. */
function loadDrill() {
  if (!drillLoading) {
    drillLoading = import('./drill.js')
      .then((m) => {
        drillMod = m && typeof m.mountDrill === 'function' ? m : false;
      })
      .catch((err) => {
        console.error('[app] drill panel unavailable:', err);
        drillMod = false;
      });
  }
  return drillLoading;
}

/** Mount the drill panel for a game of this Session mode (only 'pushfold' has one), or remove it. */
function mountDrillIfNeeded(mode) {
  const want = mode === 'pushfold';
  const token = ++drillToken;
  if (drill) {
    try {
      drill.destroy();
    } catch {
      /* ignore */
    }
    drill = null;
  }
  clear(drillRoot);
  drillRoot.hidden = !want;
  if (!want) {
    requestAnimationFrame(() => table.layout());
    return;
  }
  const mount = () => {
    if (token !== drillToken || drill) return;
    if (!drillMod) drillRoot.hidden = true;
    else {
      try {
        drill = drillMod.mountDrill(drillRoot, controller, { getSettings });
      } catch (err) {
        console.error('[app] drill panel failed:', err);
        drillRoot.hidden = true;
      }
    }
    requestAnimationFrame(() => table.layout());
  };
  if (drillMod !== null) mount();
  else loadDrill().then(mount); // not preloaded yet: the first decision's prompt may be missed
}

function showTable() {
  appEl.dataset.screen = 'table';
  if (lobby) {
    try {
      lobby.hide();
    } catch {
      /* ignore */
    }
  }
  lobbyRoot.hidden = true;
  if (pausedForLobby && controller.session) {
    pausedForLobby = false;
    controller.setPaused(false);
  }
  requestAnimationFrame(() => table.layout());
  refreshTopbar();
}

function showLobby(prefill) {
  replay.close();
  cancelAutoDeal();
  if (controller.session && !controller.session.over && !controller.paused) {
    controller.setPaused(true);
    pausedForLobby = true;
  }
  appEl.dataset.screen = 'lobby';
  guard(placeToasts, 'toasts')(); // the lobby keeps its own toast spot
  lobbyRoot.hidden = false;
  if (lobby) {
    try {
      lobby.show(prefill);
    } catch (err) {
      console.error('[lobby] show failed:', err);
    }
  }
  refreshTopbar();
}

async function newGameFlow() {
  if (dialogs.isOpen()) dialogs.closeAll();
  const s = controller.session;
  if (s && !s.over && s.handsPlayed > 0) {
    const hidden = !!settings.hideBotTypes;
    const ok = await dialogs.confirm({
      title: 'Leave this table?',
      text: `You can come back to it from the lobby until you sit down at a new table.${hidden ? ' Its bots are still a mystery: reveal them before you go?' : ''}`,
      ok: 'Open the lobby',
      extra: hidden ? { label: 'Reveal the bots', value: 'reveal' } : null,
    });
    if (ok === 'reveal') {
      revealBots();
      dialogs.whoWasWho({ lobby: true });
      return;
    }
    if (!ok) return;
  }
  showLobby();
}

/**
 * Mystery mode: show the bots' types from now on (table avatars, HUD, overlay, review). Called when the session ends
 * and when the player asks (a cash table never ends by itself). Returns whether anything was hidden.
 */
function revealBots() {
  if (!settings.hideBotTypes) return false;
  setSettings({ hideBotTypes: false });
  if (overlay && typeof overlay.refresh === 'function') guard(() => overlay.refresh(), 'overlay')();
  return true;
}

/** Menu › Reveal the bots. */
async function revealFlow() {
  if (!settings.hideBotTypes || !controller.session) return;
  const ok = await dialogs.confirm({ title: 'Reveal the bots?', text: 'Their types then show for the rest of this session: at the table, in the HUD and in the overlay.', ok: 'Reveal' });
  if (!ok) return;
  revealBots();
  dialogs.whoWasWho();
}

function restartSameSeed() {
  if (!currentGame) return;
  startGame({ ...currentGame, settings: null });
}

function rematch() {
  if (!currentGame) return showLobby();
  let game = null;
  if (lobbyMod && typeof lobbyMod.buildGame === 'function' && currentGame.setup) {
    try {
      game = lobbyMod.buildGame({ ...currentGame.setup, seed: '' });
    } catch (err) {
      console.error('[app] rematch buildGame failed:', err);
    }
  }
  if (!game) game = { ...currentGame, session: { ...currentGame.session, seed: randomSeed() } };
  startGame(game);
}

/** Sit & Go: the hero busted, keep the tournament running without them at Instant speed. */
function watchToEnd() {
  const s = controller.session;
  if (!s || s.mode !== 'tournament') return;
  const alive = s.game.players.filter((p) => p.stack > 0).length;
  if (alive < 2) return;
  setSettings({ speed: 'instant' });
  try {
    controller.continueWithoutHero();
  } catch (err) {
    console.error('[app] watch to the end failed:', err);
  }
}

function safeDeal() {
  // The controller ends the session itself when a deal is impossible (it emits 'gameOver'); this only guards
  // against unexpected errors so a broken hand never takes the whole page down.
  try {
    return controller.deal();
  } catch (err) {
    console.error('[app] deal failed:', err);
    return false;
  }
}

function dealNext() {
  cancelAutoDeal();
  if (!controller.session || controller.session.over) return;
  if (controller.paused) controller.setPaused(false);
  if (controller.phase === 'handOver') safeDeal();
}

function skipHand() {
  const s = controller.session;
  if (!s) return;
  if (s.isHandOver()) return dealNext();
  if (s.isHumanTurn()) {
    toast('Act first: Skip finishes the hand after you fold.', 'info');
    return;
  }
  uiSkipping = true;
  if (controller.paused) controller.setPaused(false);
  table.skip();
  try {
    controller.fastForward();
  } catch (err) {
    console.error('[app] fastForward failed:', err);
  }
}

function doUndo() {
  if (!controller.session) return;
  if (settings.allowUndo === false) {
    toast(locks().allowUndo || 'Take-backs are off (Settings).', 'info');
    return;
  }
  if (!controller.canUndo) {
    toast('Nothing to take back in this hand.', 'info');
    return;
  }
  cancelAutoDeal();
  replay.close();
  controller.undo();
}

function retryDecision(index) {
  if (index == null || index < 0 || !controller.canRetry(index)) {
    toast('That decision can no longer be retried (only the current or last hand).', 'info');
    return;
  }
  cancelAutoDeal();
  replay.close();
  controller.retryFrom(index);
}

function retryHand() {
  const st = controller.tableState();
  if (!st) return;
  const idx = controller.decisions.findIndex((d) => d.handNumber === st.handNumber);
  retryDecision(idx);
}

function showResults() {
  clearTimeout(resultsTimer);
  const s = controller.session;
  if (!s) return;
  const standings = s.mode === 'tournament' ? s.standings() : [];
  const hp = standings.find((x) => x.seat === s.hero);
  toasts.clear(); // the results sheet repeats the eliminations and levels; stale toasts would cover it
  dialogs.gameOver({ standings, heroPlace: hp ? hp.place : null }, { label: currentGame ? currentGame.label : '', mystery: mysteryGame });
}

// ------------------------------------------------------------------ auto-deal (UI-managed)

function holdReason() {
  const st = controller.tableState();
  if (!st || controller.phase !== 'handOver' || st.over) return 'idle';
  if (appEl.dataset.screen !== 'table') return 'lobby';
  if (controller.paused) return 'paused';
  if (replay.isOpen()) return 'replay';
  if (dialogs.isOpen()) return 'dialog';
  if (document.hidden) return 'hidden';
  if (overlayIsOpen() && settings.overlayTab === 'review') return 'review';
  if (!settings.autoDeal && !controller.fastForwarding && !uiSkipping) return 'off';
  if (settings.pauseOnMistake && !controller.spectating) {
    const bad = controller.decisions.some((d) => d.handNumber === st.handNumber && d.grade && ['mistake', 'blunder'].includes(d.grade.grade));
    if (bad) return 'mistake';
  }
  return null;
}

const HOLD_NOTES = {
  off: 'Auto-deal is off (Settings): press Space or Next hand.',
  review: 'Auto-deal waits while the Review tab is open.',
  mistake: 'Paused after a mistake: press Space when you are ready.',
};

function scheduleAutoDeal() {
  clearTimeout(autoTimer);
  autoTimer = null;
  const why = holdReason();
  if (why) {
    controls.setCountdown(null, HOLD_NOTES[why] || '');
    return;
  }
  const st = controller.tableState();
  let ms;
  if (controller.fastForwarding || uiSkipping || settings.speed === 'instant') ms = 0;
  else if (st.mode === 'pushfold') ms = 900;
  else ms = (settings.autoDealDelay ?? 1500) + (st.result && st.result.showdown ? 1000 : 0);
  if (ms > 0) controls.setCountdown(ms, `Next hand in ${fmtNum(ms / 1000, 1)} s (Space deals now)`);
  else controls.setCountdown(null);
  autoTimer = setTimeout(guard(() => {
    autoTimer = null;
    if (holdReason()) return scheduleAutoDeal();
    controls.setCountdown(null);
    safeDeal();
  }), ms);
}

function cancelAutoDeal() {
  clearTimeout(autoTimer);
  autoTimer = null;
  controls.setCountdown(null);
}

document.addEventListener('visibilitychange', guard(() => {
  if (document.hidden) {
    if (autoTimer) cancelAutoDeal();
  } else {
    document.title = BASE_TITLE;
    scheduleAutoDeal();
  }
}));

// ------------------------------------------------------------------ announcer (aria-live)

let srQueue = [];
let srTimer = null;
function announce(text) {
  if (!text) return;
  srQueue.push(text);
  if (srQueue.length > 4) srQueue = srQueue.slice(-4);
  if (srTimer) return;
  srTimer = setTimeout(() => {
    srTimer = null;
    srLive.textContent = srQueue.join(' ');
    srQueue = [];
  }, 450);
}

const nameOf = (st, seat) => (st && st.seats[seat] ? (st.seats[seat].isHero ? 'You' : st.seats[seat].name) : `Seat ${seat + 1}`);
const amtWords = (chips, st) => (settings.units === 'chips' ? `${Math.round(chips)} chips` : `${fmtNum(chips / ((st && st.bigBlind) || 2), 1)} big blinds`);

/** 'Ada raises to 6 big blinds.' (bots only: the hero knows what they did). */
function sayAction(st, e) {
  if (!e || e.type !== 'action') return;
  const verb = { fold: 'folds', check: 'checks', call: 'calls', bet: 'bets', raise: 'raises to' }[e.action] || e.action;
  const amount = e.action === 'call' ? ` ${amtWords(e.amount, st)}` : e.action === 'bet' || e.action === 'raise' ? ` ${amtWords(e.to, st)}` : '';
  announce(`${nameOf(st, e.player)} ${verb}${amount}${e.allIn ? ', all-in' : ''}.`);
}

// ------------------------------------------------------------------ controller events

controller.on('game', guard(() => {
  heldGrades = [];
  table.setup(controller.tableState());
  controls.render(controller.tableState());
}, 'game'));

controller.on('hand', guard(({ state }) => {
  uiSkipping = false;
  cancelAutoDeal();
  clearTimeout(resultsTimer);
  if (replay.isOpen()) return;
  table.newHand(state);
  controls.render(state);
  refreshTopbar(state);
  if (state.heroSeat >= 0 && state.seats[state.heroSeat].cards && state.seats[state.heroSeat].cards[0] >= 0) {
    const h = state.seats[state.heroSeat];
    announce(`Hand ${state.handNumber}. ${h.position ? `You are ${h.position}` : 'You'} with ${h.cards.map(cardName).join(' and ')}.`);
  } else announce(`Hand ${state.handNumber}.`);
}, 'hand'));

controller.on('update', guard((u) => {
  if (replay.isOpen()) return;
  table.update(u);
  controls.render(u.state);
  refreshTopbar(u.state);
  // streets are announced when the table deals them (an all-in run-out takes a few seconds)
  const hand = u.state.handNumber;
  for (const { event: e, at } of u.timeline && u.timeline.length ? u.timeline : (u.events || []).map((event) => ({ event, at: 0 }))) {
    if (!e || e.type !== 'street') continue;
    const say = () => {
      const st = controller.tableState();
      if (st && st.handNumber === hand) announce(`${e.street[0].toUpperCase()}${e.street.slice(1)}: ${(e.street === 'flop' ? e.board : e.board.slice(-1)).map(cardName).join(', ')}.`);
    };
    if (at > 0 && settings.speed !== 'instant') setTimeout(guard(say), at);
    else say();
  }
}, 'update'));

controller.on('action', guard(({ rec, human }) => {
  if (!rec || !rec.event || replay.isOpen()) return;
  if (!human) sayAction(controller.tableState(), rec.event);
}, 'action'));

controller.on('botTurn', guard(({ seat }) => {
  if (replay.isOpen()) return;
  const ms = settings.speed === 'realistic' || controller.fastForwarding || uiSkipping ? 0 : SPEEDS[settings.speed] || 0;
  table.botTurn(seat, ms);
}, 'botTurn'));

controller.on('heroTurn', guard(({ view, legal }) => {
  if (replay.isOpen()) return;
  controls.heroTurn(view, legal);
  if (settings.turnChime && settings.speed !== 'instant') sound.play('turn');
  if (document.hidden) document.title = `Your turn · ${BASE_TITLE}`;
  const st = controller.tableState();
  const hh = st && st.heroHand;
  const label = hh ? (hh.preflop ? hh.cls : hh.made) : '';
  announce(`Your turn.${label ? ` ${label}.` : ''} ${legal.toCall > 0 ? `${amtWords(legal.callAmount, st)} to call into ${amtWords(view.pot, st)}.` : 'You can check.'}`);
}, 'heroTurn'));

controller.on('advice', guard(({ advice, seat }) => controls.advice(advice, seat), 'advice'));

controller.on('graded', guard(({ decision }) => {
  document.title = BASE_TITLE;
  if (!decision) return;
  lastGraded = decision.index;
  // coach timing 'After the hand' / 'Off': no grade mid-hand (toast, alert or the dock's chip); see releaseHeldGrades
  const now = gradesShowNow(settings);
  controls.graded(now ? decision : { ...decision, grade: null });
  if (!decision.grade) return;
  if (!now) heldGrades.push(decision);
  else if (settings.hud || settings.coachTiming === 'afterAct') {
    toasts.grade(decision);
    gradeToastFor = decision.index;
  }
}, 'graded'));

/**
 * The end of the hand: the feedback held back under 'After the hand' / 'Off', one toast for the worst decision. It
 * names the hand, as it may still be up when the next hand starts.
 */
function releaseHeldGrades(handNumber) {
  const decs = heldGrades.filter((d) => d.handNumber === handNumber);
  heldGrades = [];
  const fb = heldFeedback(decs, settings);
  if (!fb) return;
  const d = fb.decision;
  const g = d.grade;
  const info = gradeInfo(g.grade);
  const bad = ['inaccuracy', 'mistake', 'blunder'].includes(g.grade);
  const loss = lossOf(g); // none for a play inside the coach's mix
  const exact = lossIsExact(d);
  const lossText = loss !== null && loss >= 0.05 ? ` · −${fmtNum(loss, loss < 1 ? 2 : 1)} bb${exact ? '' : ' est.'}` : '';
  const text = fb.kind === 'grade' || !g.text ? `${info.icon ? `${info.icon} ` : ''}${info.label}${lossText}` : g.text;
  gradeToastFor = d.index;
  toasts.show({ kind: !bad ? 'good' : g.grade === 'inaccuracy' ? 'warn' : 'bad', text: `Hand #${handNumber}: ${text}`, retry: bad && controller.canRetry(d.index) ? d.index : null, review: true, key: 'grade' });
}

controller.on('handEnd', guard(({ record, state }) => {
  controls.handEnd(state, record);
  refreshTopbar();
  releaseHeldGrades(state.handNumber);
  const r = state && state.result;
  if (r) {
    const winners = (r.pots || []).flatMap((p) => p.winners || []);
    const uniq = [...new Set(winners)];
    if (uniq.length) announce(`${uniq.map((w) => nameOf(state, w)).join(' and ')} ${uniq.length > 1 ? 'split the pot' : uniq[0] === state.heroSeat ? 'win' : 'wins'} ${amtWords(r.won[uniq[0]] || 0, state)}.`);
  }
  if (controller.fastForwarding && !controller.session.over) {
    // fast-forward (Skip / fast-fold): straight to the next hand
    setTimeout(guard(() => safeDeal()), 0);
    return;
  }
  const mistake = controller.decisions.some((d) => d.handNumber === state.handNumber && d.grade && ['mistake', 'blunder'].includes(d.grade.grade));
  if (mistake && settings.autoReviewOnMistake && overlay) openTab('review', { hand: state.handNumber });
  scheduleAutoDeal();
}, 'handEnd'));

controller.on('gameOver', guard(() => {
  cancelAutoDeal();
  revealBots(); // Mystery: the session is over, so are the secrets
  controls.render(controller.tableState());
  refreshTopbar();
  clearTimeout(resultsTimer);
  resultsTimer = setTimeout(guard(() => {
    if (!replay.isOpen() && !dialogs.isOpen()) showResults();
  }), settings.speed === 'instant' ? 150 : 1400);
}, 'gameOver'));

controller.on('restore', guard(({ state }) => {
  cancelAutoDeal();
  heldGrades = heldGrades.filter((d) => d.index < controller.decisions.length); // taken-back decisions are gone
  if (!replay.isOpen()) table.reset(state);
  controls.render(state);
  refreshTopbar();
  toast('Taken back: decide again.', 'info');
}, 'restore'));

controller.on('toast', guard((d) => {
  if (!d || !d.text) return;
  if (d.retry) {
    // a mistake alert: under 'After the hand' / 'Off' it waits for the end of the hand (releaseHeldGrades); skip it
    // when the grade toast already said so
    if (!gradesShowNow(settings)) return;
    if (gradeToastFor === lastGraded && lastGraded >= 0) return;
    toasts.show({ kind: d.kind, text: d.text, retry: controller.canRetry(lastGraded) ? lastGraded : null, review: true });
    return;
  }
  // one blind-level toast at a time: at fast speeds a newer level replaces the older one
  toasts.show({ kind: d.kind, text: d.text, key: /^Blinds up\b/.test(d.text) ? 'blinds' : null });
}, 'toast'));

controller.on('pause', guard(({ paused }) => {
  table.setPaused(paused && !replay.isOpen() && !pausedForLobby, 'Paused');
  if (paused) cancelAutoDeal();
  else scheduleAutoDeal();
  controls.render(controller.tableState());
  refreshTopbar();
}, 'pause'));

// ------------------------------------------------------------------ keyboard

function onKey(e) {
  if (e.defaultPrevented) return;
  const r = resolveKey(e, { replay: replay.isOpen() });
  if (!r) return;
  if (e.repeat && !r.repeatOk) return;
  if (dialogs.isOpen()) {
    if (r.id === 'escape') {
      e.preventDefault();
      dialogs.closeTop();
    }
    return;
  }
  if (menu && menu.isOpen()) return; // the menu handles its own keys
  if (isTypingTarget(e.target)) return; // the amount box / lobby fields handle their own keys
  const onTable = appEl.dataset.screen === 'table';
  if (!onTable) {
    if (r.id === 'help') {
      e.preventDefault();
      dialogs.openShortcuts();
    }
    return;
  }
  const handled = dispatch(r, e);
  if (handled) e.preventDefault();
}

function dispatch(r, e) {
  const st = controller.tableState();
  switch (r.id) {
    case 'escape':
      if (overlayIsOpen()) {
        overlay.open(false);
        afterOverlayChange();
        return true;
      }
      if (controls.disarm()) return true;
      if (replay.isOpen()) {
        replay.close();
        return true;
      }
      return false;
    case 'rpPrev':
    case 'rpNext':
    case 'rpPrevStreet':
    case 'rpNextStreet':
    case 'rpStart':
    case 'rpEnd':
    case 'rpPlay':
      return replay.key(r.id);
    case 'help':
      dialogs.openShortcuts();
      return true;
    case 'overlay':
      toggleOverlay();
      return true;
    case 'tab':
      openTab(TAB_ORDER[r.index - 1] || 'spot');
      return true;
    case 'hud':
      toggleHud();
      return true;
    case 'mute':
      toggleSound();
      return true;
    case 'newGame':
      newGameFlow();
      return true;
    case 'slower':
      changeSpeed(-1);
      return true;
    case 'faster':
      changeSpeed(1);
      return true;
  }
  if (replay.isOpen()) return false;
  switch (r.id) {
    case 'space':
      if (controller.paused) {
        controller.setPaused(false);
        return true;
      }
      if (table.busy()) {
        table.skip();
        return true;
      }
      if (controller.phase === 'handOver') {
        dealNext();
        return true;
      }
      if (controller.phase === 'gameOver') {
        showResults();
        return true;
      }
      return true; // never an action key
    case 'pause':
      togglePause();
      return true;
    case 'skip':
      skipHand();
      return true;
    case 'undo':
      doUndo();
      return true;
    case 'hint':
      hint();
      return true;
    case 'jam':
      if (st && st.mode !== 'pushfold') return false;
      return controls.key('jam', {});
    default:
      return controls.key(r.id, { index: r.index, shiftKey: !!r.shift || e.shiftKey, altKey: !!r.alt || e.altKey });
  }
}

window.addEventListener('keydown', guard(onKey, 'keys'));
// Space is the deal / skip key: never let it activate a focused button (accidental call)
window.addEventListener('keyup', (e) => {
  if ((e.key === ' ' || e.code === 'Space') && e.target && e.target.closest && e.target.closest('#dock button, #table button, #topbar button')) e.preventDefault();
});
// after a mouse click, a dock button must not keep focus (Enter / Space would press it again)
dockRoot.addEventListener('pointerup', (e) => {
  if (e.pointerType !== 'mouse') return;
  const b = e.target.closest && e.target.closest('button');
  if (b) setTimeout(() => b.blur(), 0);
});
// tapping the felt disarms an armed bet (phone two-tap confirm)
stage.addEventListener('pointerdown', () => controls.disarm());

// ------------------------------------------------------------------ overlay / lobby / HUD (other modules)

function fallbackOverlay() {
  return {
    open() {},
    toggle() {
      toast('The Coach & Stats overlay is not available.', 'warn');
    },
    isOpen: () => false,
    setTab() {},
    hint: null,
    refresh() {},
  };
}

async function mountModules() {
  // overlay
  try {
    const mod = await import('./overlay.js');
    overlay = mod.mountOverlay({
      root: overlayRoot,
      controller,
      getSettings,
      setSettings,
      actions: {
        replayHand: (n, idx) => replay.open(n, idx),
        undo: () => doUndo(),
        retryFrom: (i) => retryDecision(i),
        newGame: () => newGameFlow(),
      },
      onUnseenChange: (on) => btn.coach.classList.toggle('has-unseen', !!on),
    });
  } catch (err) {
    console.error('[app] overlay unavailable:', err);
    overlay = fallbackOverlay();
    document.addEventListener('hud-open-player', () => toast('The Players tab is not available.', 'info'));
  }
  // keep the top bar, auto-deal and felt in sync with the overlay however it is opened or closed
  try {
    let last = '';
    new MutationObserver(() => {
      const key = `${overlayIsOpen()}|${document.body.dataset.ovSheet || ''}`;
      if (key === last) return;
      last = key;
      afterOverlayChange();
    }).observe(document.body, { attributes: true, attributeFilter: ['class', 'data-ov-sheet'] });
  } catch {
    /* ignore */
  }
  // lobby
  try {
    lobbyMod = await import('./lobby.js');
    lobby = lobbyMod.mountLobby(lobbyRoot, {
      onStart: (game) => startGame(game),
      getSettings,
      setSettings,
      canResume: () => !!(controller.session && !controller.session.over),
      onResume: () => showTable(),
      onOpenSettings: () => dialogs.openSettings(),
    });
  } catch (err) {
    console.error('[app] lobby unavailable:', err);
    lobbyMod = null;
    lobby = fallbackLobby();
  }
}

/** Minimal lobby if lobby.js cannot load: Quick play = 6-max cash, 100 bb. */
function fallbackLobby() {
  const quick = () => {
    const ids = BOTS.map((b) => b.id);
    const seats = [{ name: 'You', human: true }];
    for (let i = 0; i < 5; i++) {
      const def = BOTS[(i * 3) % BOTS.length];
      seats.push({ name: def.short || def.name, botId: ids[(i * 3) % ids.length] });
    }
    return { session: { mode: 'cash', seats, smallBlind: 1, bigBlind: 2, startingStack: 200, autoRebuy: true, seed: randomSeed() }, settings: {}, label: '6-max cash · 100 bb' };
  };
  const node = el('div.fallback-lobby', {}, el('h1', {}, 'PokerSim'), el('p.muted', {}, 'The game setup could not load. Quick play starts a 6-max cash game.'), el('button.btn.primary#quick-play', { type: 'button', onclick: () => startGame(quick()) }, 'Quick play'), el('button.btn#sit-down', { type: 'button', onclick: () => startGame(quick()) }, 'Sit down'));
  clear(lobbyRoot).append(node);
  return { show() {}, hide() {}, isOpen: () => appEl.dataset.screen === 'lobby', quick };
}

// ------------------------------------------------------------------ boot

applySettings([]);
await mountModules();
showLobby();
refreshTopbar();
(window.requestIdleCallback || ((f) => setTimeout(f, 200)))(() => loadDrill(), { timeout: 2000 });
try {
  if (typeof warmUp === 'function') (window.requestIdleCallback || ((f) => setTimeout(f, 300)))(() => guard(() => warmUp(), 'warmUp')());
} catch {
  /* ignore */
}

window.pokerApp = {
  controller,
  startGame: (game) => startGame(game),
  getSettings,
  setSettings,
  get overlay() {
    return overlay;
  },
  get lobby() {
    return lobby;
  },
  showLobby: () => showLobby(),
  table,
  controls,
  replay,
  dialogs,
  quickGame: () => (lobbyMod && typeof lobbyMod.quickGame === 'function' ? lobbyMod.quickGame() : fallbackLobby().quick()),
  buildGame: (setup) => (lobbyMod && typeof lobbyMod.buildGame === 'function' ? lobbyMod.buildGame(setup) : null),
};

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

