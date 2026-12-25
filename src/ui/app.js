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
import { mountControls, cleanBetPresets } from './controls.js';
import { resolveKey, isTypingTarget } from './keys.js';
import { mountToasts } from './toast.js';
import { mountDialogs } from './dialogs.js';
import { gradesShowNow, heldFeedback, lossIsExact, lossOf } from './hud.js';
import { mountReplay } from './replay.js';
import { mountMusic } from './music.js';
import { mountWaiting } from './waiting.js';
import { shownState, isSettled } from './shown.js';
import { toastSpot } from './toastspot.js';
import { BOTS, warmUp } from './bridge.js';
import { randomSeed } from '../core/rng.js';
import * as fx from './fx.js';
import * as sound from './sound.js';
import { load as loadStored } from './store.js';
import { takeHandover, handOver, hostArrival } from './seattoken.js';

// ------------------------------------------------------------------ multiplayer switch

/** `/?room=CODE` opens a shared table (multiplayer); `/` is single-player practice. Decided once, at load. */
const ROOM_PARAM = new URLSearchParams(location.search).get('room');
/** A seat token handed to this page when nothing could be saved (seattoken.js): taken out of window.name at once. */
const HANDED_TOKEN = takeHandover(ROOM_PARAM);
/** mp: a shared table; host: this client hosts it; coach: the Coach & Stats overlay, hints and grading exist here. */
let features = { mp: false, host: true, coach: true };
let mp = null; // { controller, room, conn, seat, you, info } at a shared table
let mpBooted = false; // the room UI is mounted (a close before that is kept for later)
let mpEarlyClose = null;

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
  // anything but a plain object in storage (a string, a number, true: hand-edited or from another version) is ignored
  const raw = load(EXTRA_KEY, null);
  const saved = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { ...EXTRA_DEFAULTS };
  for (const k of Object.keys(EXTRA_DEFAULTS)) {
    if (!Object.prototype.hasOwnProperty.call(saved, k)) continue;
    if (k === 'betPresets') out[k] = cleanBetPresets(saved[k]);
    else if (typeof saved[k] === typeof EXTRA_DEFAULTS[k]) out[k] = saved[k]; // switches: only true or false
  }
  return out;
}

// `saved` is what the player chose (persisted); `settings` is what applies now. They differ at a shared table,
// where the room's rules and the training lock for players without the coach apply on top, and while a setting is
// changed for the running game only (`temp`: Watch to the end runs at Instant). Neither is ever saved.
let saved = { ...loadSettings(), ...loadExtras() };
let temp = null;
let settings = saved;

function getSettings() {
  return settings;
}

/** What a shared table imposes on top of the saved settings (nothing in single-player). */
function mpLocks() {
  const info = mp ? mp.controller.info : null;
  const opt = (info && info.options) || {};
  const locks = {
    autoDeal: false,
    pauseOnMistake: false,
    fastFold: false,
    allowUndo: false,
    showBotCards: false,
    revealFoldedInReview: false,
    replayShowAll: false,
    speed: opt.botSpeed === 'fast' ? 'fast' : 'normal',
    hideBotTypes: !!(opt.hideBotTypes && !(info && info.over)),
  };
  // players without the coach get a plain poker table: no training layer of any kind
  if (!features.coach) Object.assign(locks, { hud: false, allinEquity: false, showHandStrength: false, overlayOpen: false, coachTiming: 'off', mistakeAlerts: 'off', autoReviewOnMistake: false, grading: false });
  return locks;
}

function effectiveSettings() {
  const base = features.mp ? { ...saved, ...mpLocks() } : saved;
  return temp ? { ...base, ...temp } : base;
}

/** Change settings for the running game only: applied now, not saved, gone with the next game or the lobby. */
function setTempSettings(patch) {
  temp = patch && Object.keys(patch).length ? { ...(temp || {}), ...patch } : null;
  refreshEffectiveSettings();
}

function clearTempSettings() {
  if (!temp) return;
  temp = null;
  refreshEffectiveSettings();
}

function persist() {
  saveSettings(saved);
  const extra = {};
  for (const k of Object.keys(EXTRA_DEFAULTS)) extra[k] = saved[k];
  save(EXTRA_KEY, extra);
}

function setSettings(patch = {}) {
  if (!patch || typeof patch !== 'object') return;
  const before = settings;
  saved = { ...saved, ...patch };
  // a setting the player changes now is their choice: it replaces a for-this-game-only value
  if (temp) {
    temp = Object.fromEntries(Object.entries(temp).filter(([k]) => !(k in patch)));
    if (!Object.keys(temp).length) temp = null;
  }
  settings = effectiveSettings();
  persist();
  const changed = Object.keys(patch).filter((k) => before[k] !== settings[k]);
  if (changed.length) applySettings(changed);
}

/** Re-derive the effective settings (the room's options changed, e.g. bot types revealed at the end). */
function refreshEffectiveSettings() {
  const before = settings;
  settings = effectiveSettings();
  const changed = Object.keys(settings).filter((k) => before[k] !== settings[k]);
  if (changed.length) applySettings(changed);
}

function resetSettings() {
  saved = { ...DEFAULT_SETTINGS, ...EXTRA_DEFAULTS };
  temp = null;
  settings = effectiveSettings();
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

if (ROOM_PARAM !== null) {
  // a shared table: connect (the join form and any error show in the lobby screen) before anything mounts
  appEl.dataset.screen = 'lobby';
  lobbyRoot.hidden = false;
  try {
    const { connectRoom } = await import('./remote.js');
    mp = await connectRoom(ROOM_PARAM, { root: lobbyRoot, isHidden: () => document.hidden, token: HANDED_TOKEN, onClose: (code, text) => (mpBooted ? onRoomClosed(code, text) : (mpEarlyClose = { code, text })) });
  } catch (err) {
    console.error('[app] multiplayer unavailable:', err);
    clear(lobbyRoot).append(el('section.mp-join.mp-fatal', {}, el('h1', {}, 'Multiplayer is not available here.'), el('p', {}, 'Start the game with npm start (or npm run host for friends on your network).'), el('p', {}, el('a.btn.primary', { href: '/' }, 'Back to the lobby'))));
    await new Promise(() => {}); // stay on the message
  }
  features = { mp: true, host: !!mp.you.isHost, coach: !!mp.you.coach };
  settings = effectiveSettings();
  document.body.classList.add('mp');
  document.body.classList.toggle('mp-guest', !features.coach);
}
const controller = mp ? mp.controller : new Controller({ settings: controllerSettings() });
controllerReady = true;
if (features.mp) pruneForMultiplayer();

/** Top-bar controls a shared table does not have (speed is the room's; training for players without the coach). */
function pruneForMultiplayer() {
  btn.speed.remove();
  if (!features.host) btn.pause.remove();
  if (!features.coach) {
    btn.hud.remove();
    btn.coach.remove();
    overlayRoot.remove();
  }
  resultChip.title = features.coach ? 'Session results (opens the Session tab)' : 'Your result at this table';
}
let currentGame = null;
let uiSkipping = false;
let autoTimer = null;
let lastGraded = -1;
let gradeToastFor = -1;
let heldGrades = []; // decisions graded under coach timing 'After the hand' / 'Off': their feedback waits for handEnd
let pausedForLobby = false;
let mysteryGame = false; // this game started with the bot types hidden (the results sheet then says who was who)
let endReveal = false; // ... and they show now only because the game ended (taking that end back hides them again)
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
  features,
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
  features,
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
    takeSeat: () => takeSeat(),
    imBack: () => imBack(),
    leave: () => leaveTable(),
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
  features,
  locks: () => locks(),
  actions: {
    rematch: () => rematch(),
    lobby: () => (features.mp ? leaveTable() : showLobby()),
    review: () => openTab('review'),
    watchToEnd: () => watchToEnd(),
    ...(features.mp ? {} : { replayHand: (n) => replay.open(n) }), // no replay at a shared table (it would pause the game)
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
  if (features.mp) {
    out.allowUndo = 'Shared table: no take-backs.';
    if (settings.assistPreset === 'exam' && features.coach) {
      out.hints = 'Exam mode: no hints (pick another assist preset in the lobby).';
      out.coachTiming = 'Exam mode: the coach shows after each hand (pick another assist preset in the lobby).';
    }
    return out;
  }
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
  const paused = features.mp ? !!controller.serverPaused : !!controller.paused;
  btn.pause.setAttribute('aria-pressed', String(paused));
  btn.pause.classList.toggle('on', paused);
  const pl = btn.pause.querySelector('.tb-label');
  if (pl) pl.textContent = paused ? 'Resume' : features.mp ? 'Pause after hand' : 'Pause';
  btn.pause.title = paused ? 'Resume (P)' : features.mp ? 'Pause the table after this hand (P)' : 'Pause (P)';
  // a shared table that is over has nothing to pause (the host's button said 'Pause after hand' and answered "The game is over.")
  btn.pause.disabled = !!(features.mp && controller.info && controller.info.over);
  const speedLabel = speedName(settings.speed);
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
  if (features.mp) {
    const code = mp.room;
    if (!st) return `Table ${code}`;
    if (st.mode === 'tournament' && st.level) {
      const L = st.level;
      const alive = st.seats.filter((s) => !s.open && (s.stack > 0 || (s.inHand && !s.folded && !st.result))).length;
      return `${code} · SNG · Lv ${L.level} ${fmtNum(L.sb, 0)}/${fmtNum(L.bb, 0)}${L.ante ? ` a${fmtNum(L.ante, 0)}` : ''} · ${alive} left`;
    }
    return `${code} · Cash ${fmtNum(st.smallBlind, 0)}/${fmtNum(st.bigBlind, 0)}${st.handNumber ? ` · hand ${st.handNumber}` : ''}`;
  }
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
resultChip.addEventListener('click', guard(() => (features.coach ? openTab('session') : null)));
btn.menu.addEventListener('click', guard((e) => {
  e.stopPropagation();
  if (menu && menu.isOpen()) menu.close();
  else openMenu();
}));

function togglePause() {
  if (features.mp) {
    // only the host pauses a shared table, and the pause starts after the current hand
    if (features.host && !(controller.info && controller.info.over)) controller.setPaused(!controller.serverPaused, { explicit: true });
    return;
  }
  if (!controller.session || replay.isOpen()) return;
  controller.setPaused(!controller.paused);
}

const SPEED_NAMES = { realistic: 'Realistic', normal: 'Normal', fast: 'Fast', instant: 'Instant' };
function speedName(v) {
  return SPEED_NAMES[v] || 'Normal';
}

function changeSpeed(dir) {
  if (features.mp) return; // the room sets the speed
  const i = Math.max(0, SPEED_ORDER.indexOf(settings.speed));
  const next = SPEED_ORDER[Math.max(0, Math.min(SPEED_ORDER.length - 1, i + dir))];
  if (next === settings.speed) return;
  setSettings({ speed: next });
  announce(`Speed: ${speedName(next)}`);
}

function toggleSound() {
  setSettings({ sound: !settings.sound });
  if (settings.sound) sound.play('tick');
  announce(settings.sound ? 'Sound on' : 'Sound off');
}

function toggleHud() {
  if (!features.coach) return;
  setSettings({ hud: !settings.hud });
  announce(settings.hud ? 'HUD on' : 'HUD off');
}

function toggleShowCards() {
  if (features.mp) return;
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
  if (features.mp) {
    node.append(
      item('Copy invite link', null, () => copyInvite(), { id: 'invite' }),
      item('Sit out', null, () => toggleSitOut(), { id: 'sitout' }),
      ...(features.host ? [item('Pause after this hand', 'P', () => togglePause(), { id: 'mp-pause' }), item('End the game for everyone…', null, () => endGameFlow(), { id: 'end' })] : []),
      item('Leave table…', null, () => leaveTable(), { id: 'leave' }),
      el('hr'),
      item('Sound', 'M', () => toggleSound(), { phone: true, id: 'sound' }),
      ...(features.coach ? [item('HUD layer', 'H', () => toggleHud(), { phone: true, id: 'hud' })] : []),
      el('hr.menu-phone'),
      item('Settings', null, () => dialogs.openSettings()),
      item('Keyboard shortcuts', '?', () => dialogs.openShortcuts()),
      item('About', null, () => dialogs.about()),
    );
  } else node.append(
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
      if (features.mp) {
        const me = controller.info && controller.you.seat >= 0 ? controller.info.seats[controller.you.seat] : null;
        if (id === 'sitout') {
          // cash: sit out and come back. A Sit & Go has no sitting out, but a player the clock marked away comes back here
          const out = !!(me && (me.sittingOut || me.away));
          b.hidden = !me || !controller.info.started || !!controller.info.over || (controller.info.mode !== 'cash' && !out);
          b.querySelector('.mi-label').textContent = out ? 'I’m back' : 'Sit out';
        }
        if (id === 'mp-pause') {
          b.hidden = !!(controller.info && controller.info.over); // nothing to pause once the game is over
          b.querySelector('.mi-label').textContent = controller.serverPaused ? 'Resume' : 'Pause after this hand';
        }
        if (id === 'end') b.hidden = !(controller.info && controller.info.started && !controller.info.over);
      }
      if (id === 'restart' || id === 'rematch') b.disabled = !has;
      if (id === 'reveal') b.hidden = !(has && settings.hideBotTypes);
      if (id === 'pause') {
        b.disabled = !has;
        b.querySelector('.mi-label').textContent = controller.paused ? 'Resume' : 'Pause';
      }
      if (id === 'speed') b.querySelector('.mi-label').textContent = `Speed: ${speedName(settings.speed)}`;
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
  if (!features.coach) return;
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
  clearTempSettings();
  toasts.clear();
  endReveal = false;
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
  if (pausedForLobby && controller.session && !features.mp) {
    pausedForLobby = false;
    controller.setPaused(false);
  }
  requestAnimationFrame(() => table.layout());
  refreshTopbar();
}

function showLobby(prefill) {
  if (features.mp) return leaveTable();
  replay.close();
  cancelAutoDeal();
  clearTimeout(resultsTimer); // a results sheet that was about to open belongs to the table, not the lobby
  clearTempSettings();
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
  // For this tournament only (the player's own choices are back with the next game): Instant speed, and every hand
  // deals by itself, also for a player who has auto-deal off: there is nothing left to decide between hands.
  setTempSettings({ speed: 'instant', autoDeal: true });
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
  if (features.mp) return; // the server deals
  cancelAutoDeal();
  if (!controller.session || controller.session.over) return;
  if (controller.paused) controller.setPaused(false);
  if (controller.phase === 'handOver') safeDeal();
}

function skipHand() {
  if (features.mp) return;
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
  if (features.mp || !controller.session) return;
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
  const standings = s.mode === 'tournament' || features.mp ? s.standings() : [];
  const hp = standings.find((x) => x.seat === s.hero);
  toasts.clear(); // the results sheet repeats the eliminations and levels; stale toasts would cover it
  const label = features.mp ? `Table ${mp.room}` : currentGame ? currentGame.label : '';
  dialogs.gameOver({ standings, heroPlace: hp ? hp.place : null, ended: !!lastGameOverEnded }, { label, mystery: mysteryGame });
}

// ------------------------------------------------------------------ auto-deal (UI-managed)

function holdReason() {
  if (features.mp) return 'mp'; // the server deals by itself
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
  mp: '',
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

controller.on('botTurn', guard(({ seat, ms: clockMs }) => {
  if (replay.isOpen()) return;
  // a shared table sends the seat's real clock (0: a bot, or no timer)
  const ms = Number.isFinite(clockMs) ? (controller.fastForwarding ? 0 : clockMs) : settings.speed === 'realistic' || controller.fastForwarding || uiSkipping ? 0 : SPEEDS[settings.speed] || 0;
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
  if (features.mp) {
    // the room deals: the dock's own line says when (or that the table is paused or waits for players), see controls.js
    if (features.coach) {
      const bad = controller.decisions.some((d) => d.handNumber === state.handNumber && d.grade && ['mistake', 'blunder'].includes(d.grade.grade));
      if (bad && settings.autoReviewOnMistake && overlay) openTab('review', { hand: state.handNumber });
    }
    return;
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

let lastGameOverEnded = false;
controller.on('gameOver', guard((d) => {
  lastGameOverEnded = !!(d && d.ended);
  cancelAutoDeal();
  if (revealBots()) endReveal = true; // Mystery: the session is over, so are the secrets
  controls.render(controller.tableState());
  refreshTopbar();
  clearTimeout(resultsTimer);
  resultsTimer = setTimeout(guard(() => {
    // still the finished game on screen? (a take-back or the lobby may have come in between)
    const st = controller.tableState();
    if (!(st && st.over) || appEl.dataset.screen !== 'table') return;
    if (!replay.isOpen() && !dialogs.isOpen()) showResults();
  }), settings.speed === 'instant' ? 150 : 1400);
}, 'gameOver'));

controller.on('restore', guard(({ state }) => {
  cancelAutoDeal();
  clearTimeout(resultsTimer); // the game is live again: no results sheet for the state that was taken back
  toasts.clear(); // ... and no message about what was taken back (an elimination, the grade of that decision)
  let st = state;
  if (endReveal) {
    // Mystery: the types showed only because the game had ended. It is live again, so they are hidden again.
    endReveal = false;
    setSettings({ hideBotTypes: true });
    if (overlay && typeof overlay.refresh === 'function') guard(() => overlay.refresh(), 'overlay')();
    st = controller.tableState(); // the event's state was built while the types still showed
  }
  heldGrades = heldGrades.filter((d) => d.index < controller.decisions.length); // taken-back decisions are gone
  if (!replay.isOpen()) table.reset(st);
  controls.render(st);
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
  table.setPaused(paused && !replay.isOpen() && !pausedForLobby, features.mp && !features.host ? 'Paused by the host' : 'Paused', features.mp ? (features.host ? 'Press P to resume the table.' : 'The game resumes when the host is back.') : undefined);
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

/** Keys a shared table does not have (speed, skip, take-back, new game; training keys without the coach). */
function mpBlocked(id) {
  if (!features.mp) return false;
  if (['slower', 'faster', 'skip', 'undo', 'newGame', 'rpPrev', 'rpNext', 'rpPrevStreet', 'rpNextStreet', 'rpStart', 'rpEnd', 'rpPlay'].includes(id)) return true;
  if (!features.coach && ['overlay', 'tab', 'hud', 'hint'].includes(id)) return true;
  if (!features.host && id === 'pause') return true;
  return false;
}

function dispatch(r, e) {
  const st = controller.tableState();
  if (mpBlocked(r.id)) return false;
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
      if (features.mp) {
        // a shared table: Space only finishes the current animation, or shows the results at the end
        if (table.busy()) table.skip();
        else if (controller.phase === 'gameOver') showResults();
        return true;
      }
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

/** Players without the coach: no overlay at all, silently (nothing to toggle, no messages about it). */
function silentOverlay() {
  return { open() {}, toggle() {}, isOpen: () => false, setTab() {}, hint: null, refresh() {} };
}

async function mountModules() {
  if (features.mp) {
    overlay = silentOverlay();
    if (features.coach) {
      try {
        const mod = await import('./overlay.js');
        overlay = mod.mountOverlay({
          root: overlayRoot,
          controller,
          getSettings,
          setSettings,
          actions: { retryFrom: () => {}, undo: () => {}, newGame: () => leaveTable() },
          onUnseenChange: (on) => btn.coach.classList.toggle('has-unseen', !!on),
        });
      } catch (err) {
        console.error('[app] overlay unavailable:', err);
        overlay = silentOverlay();
      }
    }
    lobby = { show() {}, hide() {}, isOpen: () => false };
    return;
  }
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
      onHost: (game, { room, token }) => {
        // the lobby's assists set up the host's own coach at the shared table too (the room decides Mystery)
        const patch = { ...game.settings };
        delete patch.hideBotTypes;
        setSettings(patch);
        // the host's seat token goes with them: saved for the table page, or handed over in this tab when nothing can
        // be saved (the table page would otherwise greet its own host with the join form)
        location.assign(hostArrival(room, token));
      },
      getSettings,
      setSettings,
      notify: (text, kind) => toast(text, kind),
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

// ------------------------------------------------------------------ multiplayer: the room

let waiting = null;
let roomClosed = null; // { code, text } once the server closed this table for this client
let closedSaid = false; // the player was told that the table is gone
let inviteCache = null;

const isLoopback = (h) => h === 'localhost' || h === '::1' || h === '[::1]' || /^127\./.test(h);
const isPrivate = (h) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || /\.local$/i.test(h);

/** The link friends open: on localhost, the server's first network address (npm run host), when there is one. */
async function inviteUrl() {
  if (inviteCache) return inviteCache;
  const tail = `/?room=${mp.room}`;
  const host = location.hostname;
  if (!isLoopback(host)) {
    inviteCache = { url: location.origin + tail, note: isPrivate(host) ? 'Works for friends on your network (same Wi-Fi).' : 'Anyone with this link can join.', local: false };
    return inviteCache;
  }
  let urls = [];
  try {
    const r = await fetch('/api/info', { cache: 'no-store' });
    const j = await r.json();
    urls = j && Array.isArray(j.urls) ? j.urls.filter((u) => typeof u === 'string' && /^https?:\/\//.test(u)) : [];
  } catch {
    urls = [];
  }
  inviteCache = urls.length
    ? { url: urls[0].replace(/\/$/, '') + tail, note: 'Works for friends on your network (same Wi-Fi).', local: false }
    : { url: location.origin + tail, note: features.host ? 'This link only works on this computer. To invite friends on your network, start the game with npm run host.' : '', local: features.host };
  return inviteCache;
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall back below */
  }
  try {
    const ta = el('textarea', { readonly: true, style: { position: 'fixed', left: '-9999px', top: '0', opacity: '0' } });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return !!ok;
  } catch {
    return false;
  }
}

async function copyAndSay(text, what = 'Link') {
  const ok = await copyText(text);
  toast(ok ? `${what} copied` : `Copy did not work: select it and copy it (${text}).`, ok ? 'good' : 'warn');
  announce(ok ? `${what} copied` : 'Copy did not work');
}

async function copyInvite() {
  const r = await inviteUrl();
  return copyAndSay(r.url, 'Invite link');
}

function myRoomSeat() {
  const info = controller.info;
  const i = controller.you.seat;
  return info && i >= 0 ? info.seats[i] || null : null;
}

// Sitting out and coming back are announced only when the request went out: while the connection is down
// controller.sitOut() sends nothing, says so in a toast and returns false.
function toggleSitOut() {
  const me = myRoomSeat();
  if (!me || roomClosed || controller.info.over) return;
  if (me.sittingOut || me.away) return imBack();
  if (controller.sitOut(true)) announce('You sit out from the next hand.');
}

/** Back from sitting out (cash) or from away (the clock ran out twice): the player plays their own hands again. */
function imBack() {
  const me = myRoomSeat();
  if (!me || roomClosed || !(me.sittingOut || me.away)) return;
  if (controller.sitOut(false)) announce(me.sittingOut ? 'You will be dealt in again.' : 'You are back: you play your own hands again.');
}

/** Watching: take an open seat (with the name used last time, or one typed now). */
function takeSeat() {
  if (roomClosed) return;
  let name = '';
  try {
    const v = loadStored('mpName', '');
    name = typeof v === 'string' ? v : '';
  } catch {
    name = '';
  }
  if (!name) name = (window.prompt('Your name at the table (up to 20 characters):', '') || '').trim();
  if (!name) return;
  controller.join(name.slice(0, 20));
}

function goToLobby() {
  try {
    if (mp && mp.conn) mp.conn.close();
  } catch {
    /* already closed */
  }
  location.assign('/');
}

/**
 * A browser that cannot save the seat for later visits (storage full or blocked) says once what still keeps it
 * (seattoken.js). Nothing is said while the seat is saved as usual, or while watching.
 */
const SEAT_NOTES = {
  tab: 'Browser storage is unavailable: your seat is kept in this tab only.',
  none: 'Browser storage is unavailable: your seat is lost if you reload or leave this page.',
};
let seatNoteSaid = false;
function seatNote() {
  const note = SEAT_NOTES[mp.seat.kept];
  if (!note || seatNoteSaid) return;
  seatNoteSaid = true;
  toast(note, 'warn');
}

/** Leave the table (confirm first when it costs something), then back to the lobby. */
async function leaveTable() {
  if (roomClosed || !controller.info) return goToLobby();
  const info = controller.info;
  const seated = controller.you.seat >= 0;
  if (!seated || info.over) return goToLobby();
  if (features.host && !info.started) return endGameFlow();
  const sng = info.mode === 'tournament' && info.started;
  // knocked out of a Sit & Go: the place is final, nothing is folded for anyone and there is no seat to come back to
  if (sng && !features.host && (controller.session?.places || []).some((p) => p.seat === controller.you.seat)) {
    if (await dialogs.confirm({ title: 'Leave the Sit & Go?', text: 'You are out of this Sit & Go; your place stays as it is.', ok: 'Leave', cancel: 'Stay' })) goToLobby();
    return;
  }
  // the way back to a seat that stays yours: where this browser saved it (when it could not, there is none)
  const back = { device: 'on this device', tab: 'in this tab' }[mp.seat.kept];
  const noBack = ' This browser could not save your seat: leaving gives it up.';
  const text = features.host
    ? `The game goes on without you${sng ? ': your hands are folded' : ' (you sit out)'}${back ? ` until you open this table again ${back}` : ''}. To stop it for everyone, use End the game.${back ? '' : noBack}`
    : !info.started
      ? 'Your seat opens for someone else.'
      : sng
        ? `You stay in, but your hands are folded${back ? ` until you come back. Open the same link ${back} to return.` : `.${noBack}`}`
        : 'Your chips leave with you when this hand ends. You can sit down again later with a new buy-in.';
  const ok = await dialogs.confirm({ title: features.host ? 'Leave your table?' : sng ? 'Leave the Sit & Go?' : 'Leave the table?', text, ok: 'Leave', cancel: 'Stay' });
  if (!ok) return;
  if (info.started || !features.host) controller.leave();
  if (!features.host && !sng) mp.seat.clear(); // the seat is given up: the link opens a new one
  setTimeout(goToLobby, 150); // let the message go out first
}

/** Host: end the game for everyone (before the start: close the table). */
async function endGameFlow() {
  if (!features.host || roomClosed) return;
  const info = controller.info || {};
  const started = !!info.started;
  const ok = await dialogs.confirm({
    title: started ? 'End the game for everyone?' : 'Close this table?',
    text: started ? 'The hand in play is cancelled and the final results are shown. The table closes a minute later.' : 'Everyone is sent away and the invite link stops working.',
    ok: started ? 'End game' : 'Close table',
    cancel: started ? 'Keep playing' : 'Keep open',
    danger: true,
  });
  if (!ok) return;
  controller.end();
  if (!started) setTimeout(goToLobby, 150);
}

/** Host: Start (a Sit & Go with open seats asks first: they are removed). Returns false when not started. */
async function startRoomGame(info) {
  const open = info.seats.filter((s) => s.kind === 'open').length;
  const filled = info.seats.length - open;
  if (filled < 2) {
    toast('At least two players are needed: wait for a friend to join.', 'info');
    return false;
  }
  if (info.mode === 'tournament' && open) {
    const ok = await dialogs.confirm({
      title: `Start without ${open === 1 ? 'the open seat' : `${open} open seats`}?`,
      text: `The open seats are removed and the Sit & Go starts with ${filled} players. Anyone who comes later can only watch.`,
      ok: 'Start now',
      cancel: 'Wait',
    });
    if (!ok) return false;
  }
  if (!controller.sendStart()) {
    toast('Not connected: try again in a moment.', 'warn');
    return false;
  }
  return true;
}

async function kickFlow(seat, name) {
  const ok = await dialogs.confirm({ title: `Remove ${name}?`, text: 'They leave the table, and their link no longer opens this seat.', ok: 'Remove', cancel: 'Keep', danger: true });
  if (ok) controller.kick(seat);
}

/** Tell the player that the table is gone, with the way back to the lobby. Said once, whatever comes after. */
function sayClosed(title, text = 'You can start or join another table from the lobby.') {
  if (closedSaid) return;
  closedSaid = true;
  try {
    dialogs.confirm({ title, text, ok: 'Back to the lobby', cancel: 'Stay here' }).then((go) => go && goToLobby());
  } catch {
    location.assign('/');
  }
}

/** The server closed the table for this client (kicked, closed, opened elsewhere...): say so, keep the last view. */
function onRoomClosed(code, text) {
  music?.update(null);
  roomClosed = { code, text };
  inviteCache = null;
  try {
    cancelAutoDeal();
  } catch {
    /* not mounted yet */
  }
  const over = controller && controller.phase === 'gameOver';
  // the results are on screen; the table simply closed after the game (a table closed before its first hand has none)
  if (over && code === 4000 && controller.session) return;
  sayClosed(text || 'The table has closed.', over ? '' : undefined);
}

let music;
function mountRoomUi() {
  music = mountMusic(controller, btn.sound, toast);
  waiting = mountWaiting(stage, {
    features,
    actions: {
      start: (info) => startRoomGame(info),
      kick: (seat, name) => kickFlow(seat, name),
      leave: () => (features.host ? endGameFlow() : leaveTable()),
      takeSeat: () => takeSeat(),
      copy: (text, what) => copyAndSay(text, what),
    },
  });
  inviteUrl().then((r) => waiting.setLink(r));
  const onRoom = guard(({ info }) => {
    document.body.classList.toggle('mp-waiting', !info.started && !info.over);
    refreshEffectiveSettings();
    waiting.render(info, controller.you);
    music.update(info.music, info.pick);
    table.presence(info.seats);
    if (info.started && controller.tableState()) controls.render(controller.tableState());
    refreshTopbar();
    // The host closed the table before its first hand: no game, no results sheet, and the waiting room is gone.
    // Everyone else is told at once (the host is on the way to the lobby); the server closes the room a minute later.
    if (info.over && !info.started && !features.host) sayClosed('The host closed the table.');
  }, 'room');
  controller.on('room', onRoom);
  controller.on('welcome', guard(({ you, seatChanged }) => {
    // the coach comes with the seat (host, or guests when allowed): a change of role reloads into the right page
    if (!!you.coach !== features.coach || !!you.isHost !== features.host) {
      // a seat this browser could save nowhere is handed to the reloaded page, as the lobby hands the host's over
      if (mp.seat.kept === 'none') handOver(mp.room, you.token);
      location.reload();
      return;
    }
    if (seatChanged) toast(you.seat >= 0 ? `You sit at seat ${you.seat + 1}${you.name ? ` as ${you.name}` : ''}.` : 'You are watching the table.', 'info');
    seatNote(); // a seat taken while watching
    if (controller.info) onRoom({ info: controller.info });
  }, 'welcome'));
  let lostAt = 0;
  controller.on('net', guard(({ status, attempts }) => {
    if (status === 'reconnecting') music.update(null);
    if (status === 'reconnecting' && attempts === 1) {
      lostAt = Date.now();
      toast('Connection lost: reconnecting…', 'warn');
    } else if (status === 'connected' && lostAt) {
      lostAt = 0;
      toast('Reconnected', 'good');
    }
    document.body.classList.toggle('mp-offline', status === 'reconnecting');
    refreshTopbar();
  }, 'net'));
  if (controller.info) onRoom({ info: controller.info });
  seatNote();
}

// ------------------------------------------------------------------ boot

applySettings([]);
await mountModules();
if (features.mp) {
  showTable();
  mountRoomUi();
  mpBooted = true;
  controller.start(); // play the messages received while the page booted
  if (mpEarlyClose) onRoomClosed(mpEarlyClose.code, mpEarlyClose.text);
} else showLobby();
refreshTopbar();
if (!features.mp) (window.requestIdleCallback || ((f) => setTimeout(f, 200)))(() => loadDrill(), { timeout: 2000 });
try {
  if (features.coach && typeof warmUp === 'function') (window.requestIdleCallback || ((f) => setTimeout(f, 300)))(() => guard(() => warmUp(), 'warmUp')());
} catch {
  /* ignore */
}

window.pokerApp = {
  controller,
  startGame: (game) => (features.mp ? false : startGame(game)),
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
  get mp() {
    return features.mp ? { room: mp.room, features: { ...features }, you: { ...controller.you }, info: controller.info, net: controller.net, seatKept: mp.seat.kept } : null;
  },
  buildGame: (setup) => (lobbyMod && typeof lobbyMod.buildGame === 'function' ? lobbyMod.buildGame(setup) : null),
};

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

