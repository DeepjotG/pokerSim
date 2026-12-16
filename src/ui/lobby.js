// Lobby: the full-screen game setup shown before play (and from the menu's New game).
//
// Desktop: two columns, the form on the left (mode tiles, table size, stakes & stacks, opponents, assists, seed and
// units) and a live table preview on the right (seat avatars, one-line summary, 'Sit down'). Phone: one column with a
// sticky 'Sit down' bar. Clicking a seat of the preview opens the bot picker (botpicker.js); 'Create bot' and 'Edit a
// copy' open the custom bot builder (botbuilder.js).
//
// Interface used by app.js:
//   mountLobby(root, { onStart, getSettings, canResume?, onResume?, onOpenSettings?, notify?(text, kind) })
//     -> { show(prefill?), hide(), isOpen() }
//   onStart({ session: <Session cfg>, settings: <settings patch>, label, setup })
//   quickGame() -> the same game object for the last setup (store 'lastSetup'; first run: 6-max cash, 100 bb, Mixed
//   table, Clean assists). Pure (no DOM): Node tests use it and buildGame(setup).
//   onHost(game, { room, token }) -> called after 'Play with friends › Create table' made a room on the server;
//   hostRequest(game, opts) builds that request (pure).
// The pure part (normalizeSetup, buildGame, presets, labels) has no DOM access at import time.

import { BOTS, TABLE_PRESETS, getBot } from './bridge.js';
import { DEFAULT_SCHEDULE, payoutsFor } from '../game/session.js';
import { RNG, randomSeed } from '../core/rng.js';
import { load, save } from './store.js';
import { el, clear } from './dom.js';
import { avatarEl } from './avatar.js';
import { fmtNum, SOURCE_TEXT } from './format.js';
import { openBotPicker } from './botpicker.js';
import { openBotBuilder, loadCustomBots, saveCustomBots, customSeatCfg, customDef, botAvatar, pipsEl, tierLabel, CUSTOM_PREFIX } from './botbuilder.js';
import { normalizeRoomCode, sanitizeName, TIMER_OPTIONS, DEFAULT_TIMER, ROOM_CODE_ALPHABET } from '../net/protocol.js';

// ------------------------------------------------------------------ options

export const MODES = [
  { id: 'cash', title: 'Cash game', blurb: 'Fixed blinds, endless hands, auto-rebuy.' },
  { id: 'sng', title: 'Sit & Go', blurb: 'Rising blinds, eliminations, payouts.' },
  { id: 'hu', title: 'Heads-up', blurb: 'One opponent: cash or a heads-up SNG.' },
  { id: 'drill', title: 'Push/fold drill', blurb: 'Jam or fold at 3–15 bb, checked against Nash.' },
  { id: 'watch', title: 'Watch bots', blurb: 'Bots only, every card face up.' },
];

export const CASH_DEPTHS = [10, 20, 40, 60, 100, 150, 200];
export const HU_DEPTHS = [5, 10, 15, 20, 40, 100, 200];
export const ANTES = [
  { id: 'none', label: 'None' },
  { id: 'bb', label: 'Big-blind ante', sub: '1 bb, paid by the BB' },
  { id: 'classic', label: 'Classic', sub: '0.1 bb from everyone' },
];
export const STACK_MODES = [
  { id: 'rebuy', label: 'Auto-rebuy', sub: 'refill when busted' },
  { id: 'reset', label: 'Top up', sub: 'same depth every hand' },
  { id: 'off', label: 'No rebuys', sub: 'play until busted' },
];
export const STRUCTURES = [
  { id: 'hyper', label: 'Hyper', hands: 5 },
  { id: 'turbo', label: 'Turbo', hands: 10 },
  { id: 'regular', label: 'Regular', hands: 15 },
];
export const DRILL_SEATS = [
  { id: 'both', label: 'Both', sub: 'alternate SB and BB' },
  { id: 'sb', label: 'Small blind', sub: 'jam or fold' },
  { id: 'bb', label: 'Big blind', sub: 'call or fold' },
];
export const SNG_STACKS = [1500, 500, 1000, 2000]; // chips; level 1 is 10/20, so 75 / 25 / 50 / 100 bb

export const ASSISTS = {
  clean: {
    label: 'Clean',
    blurb: 'Just the table. Coach & Stats stay one key away (O), and every decision is still graded for Review.',
    values: { coachTiming: 'live', coachMode: 'balanced', overlayOpen: false, hud: false, mistakeAlerts: 'off', showHandStrength: true, allowUndo: true },
  },
  guided: {
    label: 'Guided',
    blurb: 'Coach panel open with live advice, HUD on, alerts on mistakes, take-backs allowed.',
    values: { coachTiming: 'live', coachMode: 'balanced', overlayOpen: true, hud: true, mistakeAlerts: 'mistake', showHandStrength: true, allowUndo: true },
  },
  learning: {
    label: 'Learning',
    blurb: 'Decide first, then see the grade and the coach’s view of each decision. Take-backs allowed.',
    values: { coachTiming: 'afterAct', coachMode: 'balanced', overlayOpen: true, hud: true, mistakeAlerts: 'mistake', showHandStrength: true, allowUndo: true },
  },
  exam: {
    label: 'Exam',
    blurb: 'No hints, no take-backs, no hand label. Feedback only after each hand.',
    values: { coachTiming: 'afterHand', coachMode: 'balanced', overlayOpen: false, hud: false, mistakeAlerts: 'off', showHandStrength: false, allowUndo: false },
  },
  custom: { label: 'Custom', blurb: 'Your own mix of the settings below.', values: null },
};
export const ASSIST_ORDER = ['clean', 'guided', 'learning', 'exam', 'custom'];
const ASSIST_KEYS = ['coachTiming', 'coachMode', 'overlayOpen', 'hud', 'mistakeAlerts', 'showHandStrength', 'allowUndo'];
const COACH_TIMINGS = [
  { value: 'live', label: 'Live, while I decide' },
  { value: 'afterAct', label: 'After I act' },
  { value: 'afterHand', label: 'After the hand' },
  { value: 'off', label: 'Off (Hint key only)' },
];
const ALERTS = [
  { value: 'off', label: 'Off' },
  { value: 'blunder', label: 'Blunders only' },
  { value: 'mistake', label: 'Mistakes and blunders' },
  { value: 'inaccuracy', label: 'Every inaccuracy' },
];

const SPECIAL_PRESETS = [
  { id: 'random', name: 'Random mix', description: 'A random catalogue bot in every open seat, types shown. Click again to reshuffle.' },
  { id: 'mystery', name: 'Mystery', description: 'Random bots with their types hidden and seats shuffled: work out who is who from how they play.' },
];
const NEUTRAL_NAMES = ['Ada', 'Ben', 'Cleo', 'Dex', 'Eva', 'Finn', 'Gus', 'Hana', 'Ivo', 'Juno', 'Kai', 'Lena', 'Milo', 'Nora', 'Otto', 'Pia', 'Rex', 'Sol', 'Tess', 'Vic'];

export const DEFAULT_SETUP = Object.freeze({
  v: 1,
  mode: 'cash',
  size: 6,
  depth: 100,
  ante: 'none',
  stacks: 'rebuy',
  structure: 'turbo',
  sngStack: 1500,
  practiceSng: false,
  huFormat: 'cash',
  huDepth: 100,
  drillLo: 3,
  drillHi: 15,
  drillRef: null,
  drillSeat: 'both',
  watchFormat: 'cash',
  preset: 'mixed',
  seats: [],
  reveal: true,
  assist: 'clean',
  custom: null,
  seed: '',
  units: 'bb',
});

// ------------------------------------------------------------------ pure helpers

const clampInt = (v, lo, hi, d) => {
  const x = Math.round(Number(v));
  return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d;
};

function defaultBotId(prefer = []) {
  for (const id of prefer) if (getBot(id)) return id;
  return BOTS.length ? BOTS[0].id : null;
}

export function presetById(id) {
  return (TABLE_PRESETS || []).find((p) => p && p.id === id) || null;
}

function presetIds(p) {
  return (p && Array.isArray(p.bots) ? p.bots : []).filter((id) => getBot(id));
}

/** Average difficulty (1-5) of a table preset's bots, or null. */
export function presetDifficulty(p) {
  const ds = presetIds(p).map((id) => getBot(id).difficulty).filter(Number.isFinite);
  return ds.length ? ds.reduce((a, b) => a + b, 0) / ds.length : null;
}

function presetName(id) {
  if (id === 'custom') return 'Custom lineup';
  const sp = SPECIAL_PRESETS.find((p) => p.id === id);
  if (sp) return sp.name;
  const p = presetById(id);
  return p ? p.name || p.id : 'Custom lineup';
}

/** Bot reference for open seat i of a preset ('mystery' stays symbolic until the game is built). */
function presetFill(presetId, i, rnd = Math.random) {
  if (presetId === 'mystery') return 'mystery';
  if (presetId === 'random' || presetId === 'custom') return BOTS.length ? BOTS[Math.floor(rnd() * BOTS.length)].id : null;
  const ids = presetIds(presetById(presetId));
  if (ids.length) return ids[i % ids.length];
  return BOTS.length ? BOTS[i % BOTS.length].id : null;
}

/** A seat name the player typed: printable, single-spaced, at most 16 characters ('' = use the bot's name). */
export function cleanSeatName(v) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16) : '';
}

function isRef(ref, customBots) {
  if (ref === 'mystery') return true;
  if (typeof ref !== 'string' || !ref) return false;
  if (ref.startsWith(CUSTOM_PREFIX)) return customBots.some((c) => CUSTOM_PREFIX + c.id === ref);
  return !!getBot(ref);
}

function assistValues(raw) {
  const base = ASSISTS.clean.values;
  const out = {};
  for (const k of ASSIST_KEYS) {
    const v = raw && raw[k];
    out[k] = typeof v === typeof base[k] ? v : base[k];
  }
  if (!COACH_TIMINGS.some((o) => o.value === out.coachTiming)) out.coachTiming = base.coachTiming;
  if (!ALERTS.some((o) => o.value === out.mistakeAlerts)) out.mistakeAlerts = base.mistakeAlerts;
  if (out.coachMode !== 'exploit') out.coachMode = 'balanced';
  return out;
}

/** The assists preset whose values equal `values`, or 'custom'. */
export function matchAssist(values) {
  for (const id of ASSIST_ORDER) {
    const v = ASSISTS[id].values;
    if (v && ASSIST_KEYS.every((k) => v[k] === values[k])) return id;
  }
  return 'custom';
}

/** Validated, complete setup (clamps every field, fills open seats from the preset). */
export function normalizeSetup(raw, customBots = loadCustomBots()) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const s = { ...DEFAULT_SETUP, ...src };
  s.v = 1;
  if (!MODES.some((m) => m.id === s.mode)) s.mode = 'cash';
  s.size = clampInt(s.size, 2, 9, 6);
  s.depth = clampInt(s.depth, 10, 500, 100);
  if (!ANTES.some((a) => a.id === s.ante)) s.ante = 'none';
  if (!STACK_MODES.some((a) => a.id === s.stacks)) s.stacks = 'rebuy';
  if (!STRUCTURES.some((a) => a.id === s.structure)) s.structure = 'turbo';
  s.sngStack = SNG_STACKS.includes(Number(s.sngStack)) ? Number(s.sngStack) : 1500;
  s.practiceSng = !!s.practiceSng;
  s.huFormat = s.huFormat === 'sng' ? 'sng' : 'cash';
  s.huDepth = clampInt(s.huDepth, 5, 200, 100);
  s.drillLo = clampInt(s.drillLo, 3, 15, 3);
  s.drillHi = clampInt(s.drillHi, 3, 15, 15);
  if (s.drillLo > s.drillHi) [s.drillLo, s.drillHi] = [s.drillHi, s.drillLo];
  s.drillSeat = DRILL_SEATS.some((x) => x.id === s.drillSeat) ? s.drillSeat : 'both';
  s.watchFormat = s.watchFormat === 'sng' ? 'sng' : 'cash';
  const known = s.preset === 'custom' || SPECIAL_PRESETS.some((p) => p.id === s.preset) || presetById(s.preset);
  if (!known) s.preset = presetById('mixed') ? 'mixed' : TABLE_PRESETS && TABLE_PRESETS[0] ? TABLE_PRESETS[0].id : 'random';
  const seats = Array.isArray(src.seats) ? src.seats : [];
  s.seats = Array.from({ length: 9 }, (_, i) => {
    const r = seats[i] && typeof seats[i] === 'object' ? seats[i] : {};
    const ok = isRef(r.ref, customBots);
    return { ref: ok ? r.ref : null, pinned: ok && r.ref !== 'mystery' && !!r.pinned, name: cleanSeatName(r.name) };
  });
  for (let i = 0; i < 9; i++) {
    const seat = s.seats[i];
    if (seat.pinned) continue;
    if ((s.preset === 'custom' || s.preset === 'random') && seat.ref && seat.ref !== 'mystery') continue;
    seat.ref = presetFill(s.preset, i);
  }
  s.drillRef = isRef(s.drillRef, customBots) && s.drillRef !== 'mystery' ? s.drillRef : defaultBotId(['nash', 'gto', 'tag', 'abc']);
  s.reveal = src.reveal === undefined ? s.preset !== 'mystery' : !!src.reveal;
  if (!ASSIST_ORDER.includes(s.assist)) s.assist = 'clean';
  s.custom = assistValues(s.custom || (ASSISTS[s.assist] && ASSISTS[s.assist].values) || ASSISTS.clean.values);
  s.seed = s.seed == null ? '' : String(s.seed).trim().slice(0, 32);
  s.units = s.units === 'chips' ? 'chips' : 'bb';
  return s;
}

/** Seed text -> 32-bit seed (blank = random; digits = that number; any other text is hashed). */
export function parseSeed(text) {
  const t = text == null ? '' : String(text).trim();
  if (!t) return randomSeed();
  if (/^\d{1,10}$/.test(t)) return Number(t) >>> 0;
  let h = 2166136261;
  for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619);
  return h >>> 0;
}

function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

const formatOf = (s) => (s.mode === 'drill' ? 'drill' : s.mode === 'sng' ? 'sng' : s.mode === 'hu' ? s.huFormat : s.mode === 'watch' ? s.watchFormat : 'cash');
const seatCount = (s) => (s.mode === 'hu' || s.mode === 'drill' ? 2 : s.size);
const botSeatCount = (s) => seatCount(s) - (s.mode === 'watch' ? 0 : 1);
const sizeName = (n) => (n === 2 ? 'Heads-up' : `${n}-max`);
const structureOf = (s) => STRUCTURES.find((x) => x.id === s.structure) || STRUCTURES[1];
const bbOfSng = () => DEFAULT_SCHEDULE[0][1];

/** Short description of a setup, e.g. '6-max cash · 100 bb' (used as the game label and the mode chip). */
export function setupLabel(s) {
  const fmt = formatOf(s);
  if (s.mode === 'drill') return `Push/fold drill · ${s.drillLo === s.drillHi ? s.drillLo : `${s.drillLo}–${s.drillHi}`} bb`;
  if (s.mode === 'hu') return fmt === 'sng' ? `Heads-up SNG · ${structureOf(s).label}` : `Heads-up cash · ${s.huDepth} bb`;
  if (s.mode === 'watch') return fmt === 'sng' ? `Watch bots · ${s.size}-player SNG` : `Watch bots · ${sizeName(s.size)} cash · ${s.depth} bb`;
  if (fmt === 'sng') return `SNG · ${s.size} players · ${structureOf(s).label}`;
  return `${sizeName(s.size)} cash · ${s.depth} bb${s.ante === 'bb' ? ' · BB ante' : s.ante === 'classic' ? ' · ante' : ''}`;
}

function stakesFor(s) {
  if (s.ante === 'classic') return { sb: 10, bb: 20, ante: 2, anteType: 'classic' };
  if (s.ante === 'bb') return { sb: 1, bb: 2, ante: 2, anteType: 'bb' };
  return { sb: 1, bb: 2, ante: 0, anteType: 'classic' };
}

/**
 * Game object for a setup: { session: Session cfg, settings: settings patch, label, setup }.
 * Mystery seats are drawn and, with bot types hidden, seats are shuffled and given neutral names, all from the
 * session seed (so the same seed gives the same table).
 */
export function buildGame(rawSetup, { customBots = loadCustomBots() } = {}) {
  const s = normalizeSetup(rawSetup, customBots);
  const seed = parseSeed(s.seed);
  const rng = new RNG((seed ^ 0x2545f491) >>> 0);
  const fmt = formatOf(s);
  const hero = s.mode !== 'watch';
  const nBots = botSeatCount(s);
  const hidden = !s.reveal;
  const fallback = defaultBotId(['abc', 'tag']);

  const refs = [];
  for (let i = 0; i < nBots; i++) refs.push(s.mode === 'drill' ? s.drillRef : s.seats[i].ref);
  const resolved = refs.map((ref) => (ref === 'mystery' || !ref ? (BOTS.length ? BOTS[rng.int(BOTS.length)].id : fallback) : ref));
  if (hidden) shuffle(resolved, rng);
  const neutral = shuffle([...NEUTRAL_NAMES], rng);
  const used = new Set(hero ? ['You'] : []);
  const unique = (base) => {
    let name = String(base || 'Bot').slice(0, 20);
    for (let k = 2; used.has(name); k++) name = `${String(base).slice(0, 17)} ${k}`;
    used.add(name);
    return name;
  };

  const cashLike = fmt === 'cash';
  const stakes = stakesFor(s.mode === 'hu' ? { ante: 'none' } : s);
  const depth = s.mode === 'hu' ? s.huDepth : s.depth;
  // a name typed for a seat stays with that seat (with types hidden the bots are shuffled, the names are not)
  const own = (i) => (s.mode === 'drill' ? '' : s.seats[i].name);
  const botSeats = resolved.map((ref, i) => {
    let seat = null;
    let def = null;
    if (typeof ref === 'string' && ref.startsWith(CUSTOM_PREFIX)) {
      const cb = customBots.find((c) => CUSTOM_PREFIX + c.id === ref);
      if (cb) {
        seat = customSeatCfg(cb, unique(own(i) || (hidden ? neutral[i % neutral.length] : cb.name)));
        def = getBot(cb.base); // a custom bot buys in like its template (the builder has no buy-in slider)
      } else ref = fallback;
    }
    if (!seat) {
      def = getBot(ref) || getBot(fallback);
      seat = { name: unique(own(i) || (hidden ? neutral[i % neutral.length] : def.short || def.name)), botId: def.id };
    }
    // bots that buy in short (e.g. a short-stack specialist) sit with their own stack in cash games, at most the
    // table's depth ...
    const buyIn = def ? Number(def.buyInBB ?? (def.params && def.params.buyInBB)) : NaN;
    // ... and stay short: past 2.5x what they sat down with they cash out and sit back down short (with auto-rebuy).
    // That holds at any depth: at a table no deeper than the buy-in they sit with the table's stack and keep the cap.
    if (cashLike && Number.isFinite(buyIn) && buyIn > 0) {
      const sit = Math.min(buyIn, depth);
      seat.stack = Math.round(sit * stakes.bb);
      seat.maxStack = Math.round(2.5 * sit * stakes.bb);
    }
    return seat;
  });
  const seats = hero ? [{ name: 'You', human: true }, ...botSeats] : botSeats;

  let session;
  if (fmt === 'cash') {
    session = {
      mode: 'cash',
      seats,
      smallBlind: stakes.sb,
      bigBlind: stakes.bb,
      ante: stakes.ante,
      anteType: stakes.anteType,
      startingStack: depth * stakes.bb,
      autoRebuy: s.stacks !== 'off',
      resetStacks: s.stacks === 'reset',
      stopWhenHeroBusts: true,
      seed,
    };
  } else if (fmt === 'sng') {
    const [sb, bb, ante] = DEFAULT_SCHEDULE[0];
    session = {
      mode: 'tournament',
      seats,
      smallBlind: sb,
      bigBlind: bb,
      ante,
      schedule: DEFAULT_SCHEDULE.map((l) => [...l]),
      handsPerLevel: structureOf(s).hands,
      startingStack: s.sngStack,
      autoRebuy: false,
      stopWhenHeroBusts: true,
      seed,
    };
  } else {
    const drillStacks = [];
    for (let d = s.drillLo; d <= s.drillHi; d++) drillStacks.push(d);
    session = { mode: 'pushfold', seats, smallBlind: 1, bigBlind: 2, ante: 0, startingStack: s.drillHi * 2, autoRebuy: true, drillStacks, drillSeat: s.drillSeat, stopWhenHeroBusts: false, seed };
  }

  const values = s.assist === 'custom' ? assistValues(s.custom) : assistValues(ASSISTS[s.assist].values);
  const settings = { assistPreset: s.assist, ...values, grading: true, hideBotTypes: hidden, units: s.units, revealFoldedInReview: !(hidden || s.assist === 'exam') };
  if (fmt === 'sng' && !s.practiceSng) settings.allowUndo = false;
  if (s.mode === 'watch') Object.assign(settings, { overlayOpen: false, hud: true, mistakeAlerts: 'off', allowUndo: false });
  return { session, settings, label: setupLabel(s), setup: JSON.parse(JSON.stringify(s)) };
}

// The setup of this visit while it could not be saved (storage full or blocked): it wins over an older stored one.
let lastSetupMemo = null;

function lastSetup() {
  return lastSetupMemo || load('lastSetup', null);
}

/**
 * Remember the setup just used (Quick play repeats it): saved, or kept for this visit when it cannot be saved.
 * Returns whether it was saved.
 */
export function rememberLastSetup(setup) {
  const copy = JSON.parse(JSON.stringify(setup));
  const ok = save('lastSetup', copy);
  lastSetupMemo = ok ? null : copy;
  return ok;
}

/** Game for Quick play: the last setup, or 6-max cash 100 bb, Mixed table, Clean assists on first run. */
export function quickGame() {
  return buildGame(lastSetup() || DEFAULT_SETUP);
}

// ------------------------------------------------------------------ play with friends (multiplayer)

/** Seats other than the host's (seat 0), furthest from the host first: friends sit across the table. */
export function friendSeatOrder(n) {
  const idx = [];
  for (let i = 1; i < n; i++) idx.push(i);
  const dist = (i) => Math.min(i, n - i);
  return idx.sort((a, b) => dist(b) - dist(a) || a - b);
}

/** Can friends play this setup? Cash, Sit & Go and heads-up can be hosted; the drill and Watch bots cannot. */
export const canHost = (setup) => !!setup && ['cash', 'sng', 'hu'].includes(setup.mode);

/**
 * The POST /api/rooms body for a lobby game: the host keeps seat 0, the `friends` seats furthest from the host are
 * left open for friends, every other seat keeps its bot. `options` are the room's rules.
 */
export function hostRequest(game, { name = 'Host', friends = 1, timer = DEFAULT_TIMER, botSpeed = 'normal', guestCoach = false } = {}) {
  const s = game.session;
  const n = s.seats.length;
  const k = Math.max(1, Math.min(n - 1, Math.round(Number(friends)) || 1));
  const open = new Set(friendSeatOrder(n).slice(0, k));
  const seats = s.seats.map((seat, i) => {
    if (i === 0) return { human: true };
    if (open.has(i)) return { open: true };
    const out = { name: seat.name, botId: seat.botId };
    if (seat.bot) out.bot = { base: seat.bot.base, params: { ...seat.bot.params }, name: seat.bot.name };
    if (Number.isFinite(seat.stack)) {
      out.stack = seat.stack;
      // a short buy-in bot's cash-out cap goes with its stack: the room cashes it out between hands
      if (Number.isFinite(seat.maxStack)) out.maxStack = seat.maxStack;
    }
    return out;
  });
  const tournament = s.mode === 'tournament';
  const cfg = { mode: tournament ? 'tournament' : 'cash', seats, anteType: s.anteType === 'bb' ? 'bb' : 'classic', startingStack: s.startingStack };
  if (tournament) Object.assign(cfg, { schedule: s.schedule.map((l) => [...l]), handsPerLevel: s.handsPerLevel });
  else Object.assign(cfg, { smallBlind: s.smallBlind, bigBlind: s.bigBlind, ante: s.ante || 0, autoRebuy: s.autoRebuy !== false });
  return {
    name: sanitizeName(name, 'Host') || 'Host',
    cfg,
    options: { timer: TIMER_OPTIONS.includes(timer) ? timer : DEFAULT_TIMER, botSpeed: botSpeed === 'fast' ? 'fast' : 'normal', guestCoach: !!guestCoach, hideBotTypes: !!(game.settings && game.settings.hideBotTypes) },
  };
}

/** The table code in what the player typed or pasted (a code, or a whole invite link), upper-cased. */
export function codeFromInput(text) {
  const raw = String(text || '').trim();
  const m = /[?&]room=([A-Za-z0-9]+)/.exec(raw);
  return (m ? m[1] : raw).replace(/[\s-]/g, '').toUpperCase();
}

/** fetch() with a timeout; resolves { ok, status, body } and never throws (status 0: the server is not reachable). */
async function apiFetch(path, { method = 'GET', body = null, timeout = 4000 } = {}) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeout) : null;
  try {
    const res = await fetch(path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: ctl ? ctl.signal : undefined, cache: 'no-store' });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, body: data };
  } catch {
    return { ok: false, status: 0, body: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ preview geometry

// Seat centres (percent of the felt box) for n players, evenly spaced along a stadium-shaped rail (width = aspect x
// height), clockwise on screen from the bottom-centre seat, pushed `outset` (fraction of the height) outwards.
export function seatPositions(n, aspect = 2, outset = 0.07) {
  const r = 0.5;
  const w = Math.max(1, aspect);
  const straight = w - 2 * r;
  const arc = Math.PI * r;
  const P = 2 * straight + 2 * arc;
  const out = [];
  for (let k = 0; k < n; k++) {
    let s = (k / n) * P;
    let x;
    let y;
    let nx;
    let ny;
    if (s <= straight / 2) [x, y, nx, ny] = [w / 2 - s, 1, 0, 1];
    else if ((s -= straight / 2) <= arc) {
      const t = s / r;
      [x, y, nx, ny] = [r - r * Math.sin(t), r + r * Math.cos(t), -Math.sin(t), Math.cos(t)];
    } else if ((s -= arc) <= straight) [x, y, nx, ny] = [r + s, 0, 0, -1];
    else if ((s -= straight) <= arc) {
      const t = s / r;
      [x, y, nx, ny] = [w - r + r * Math.sin(t), r - r * Math.cos(t), Math.sin(t), -Math.cos(t)];
    } else [x, y, nx, ny] = [w - r - (s - arc), 1, 0, 1];
    out.push([((x + nx * outset) / w) * 100, (y + ny * outset) * 100]);
  }
  return out;
}

// ------------------------------------------------------------------ icons

function svgIcon(paths, size = 26) {
  const ns = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(ns, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('width', String(size));
  s.setAttribute('height', String(size));
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '1.8');
  s.setAttribute('stroke-linecap', 'round');
  s.setAttribute('stroke-linejoin', 'round');
  for (const d of paths) {
    const [tag, attrs] = typeof d === 'string' ? ['path', { d }] : d;
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    s.append(node);
  }
  return s;
}

const ICONS = {
  cash: () => svgIcon([['ellipse', { cx: '12', cy: '6', rx: '7', ry: '2.6' }], 'M5 6v4c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6V6', 'M5 10v4c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6v-4', 'M5 14v4c0 1.4 3.1 2.6 7 2.6s7-1.2 7-2.6v-4']),
  sng: () => svgIcon(['M8 21h8', 'M12 17v4', 'M7 4h10v5a5 5 0 0 1-10 0z', 'M17 6h3v1.5A3.5 3.5 0 0 1 16.6 11', 'M7 6H4v1.5A3.5 3.5 0 0 0 7.4 11']),
  hu: () => svgIcon([['circle', { cx: '7.5', cy: '8', r: '3' }], ['circle', { cx: '16.5', cy: '8', r: '3' }], 'M2.5 20c.6-3.4 2.6-5 5-5s4.4 1.6 5 5', 'M11.5 20c.6-3.4 2.6-5 5-5s4.4 1.6 5 5']),
  drill: () => svgIcon([['circle', { cx: '12', cy: '12', r: '8.5' }], ['circle', { cx: '12', cy: '12', r: '4.5' }], ['circle', { cx: '12', cy: '12', r: '1', fill: 'currentColor' }]]),
  watch: () => svgIcon(['M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z', ['circle', { cx: '12', cy: '12', r: '3' }]]),
  play: () => svgIcon([['path', { d: 'M8 5.5v13l10.5-6.5z', fill: 'currentColor', stroke: 'none' }]], 18),
  back: () => svgIcon(['M15 5l-7 7 7 7'], 18),
  gear: () => svgIcon([['circle', { cx: '12', cy: '12', r: '3' }], 'M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z'], 18),
  pin: () => svgIcon([['path', { d: 'M9 3h6l-1 6 3 3v2H7v-2l3-3z', fill: 'currentColor', stroke: 'none' }], 'M12 14v7'], 12),
  spade: () => svgIcon([['path', { d: 'M12 2.5c3.4 3.9 8 6.7 8 10.6a4.2 4.2 0 0 1-7 3.2c.2 2.1 1 3.6 2.4 5.2H8.6c1.4-1.6 2.2-3.1 2.4-5.2a4.2 4.2 0 0 1-7-3.2c0-3.9 4.6-6.7 8-10.6z', fill: 'currentColor', stroke: 'none' }]], 22),
  shuffle: () => svgIcon(['M16 3h5v5', 'M4 20L21 3', 'M21 16v5h-5', 'M15 15l6 6', 'M4 4l5 5'], 16),
  chevL: () => svgIcon(['M14.5 6l-6 6 6 6'], 16),
  chevR: () => svgIcon(['M9.5 6l6 6-6 6'], 16),
};

// ------------------------------------------------------------------ stylesheet

function ensureStylesheet() {
  if (typeof document === 'undefined') return;
  if (document.querySelector('link[data-lobby-css], link[href$="lobby.css"]')) return;
  try {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = new URL('../../css/lobby.css', import.meta.url).href;
    link.dataset.lobbyCss = '';
    document.head.append(link);
  } catch {
    /* the host page links the stylesheet itself */
  }
}

// ------------------------------------------------------------------ the lobby view

let instances = 0;
const PREVIEW_ASPECT = 2; // keep in step with .lb-felt's aspect-ratio in css/lobby.css

export function mountLobby(root, opts = {}) {
  const { onStart = () => {}, onHost = null, getSettings = () => ({}), canResume = null, onResume = null, onOpenSettings = null, notify = null } = opts;
  ensureStylesheet();
  const N = ++instances;
  const id = (s) => `lb${N}-${s}`;
  let customBots = loadCustomBots();
  let state = initialState();
  let picker = null;
  let builder = null;
  let storageWarned = false;

  function settingsNow() {
    try {
      return getSettings() || {};
    } catch {
      return {};
    }
  }

  function initialState() {
    const saved = lastSetup();
    const s = normalizeSetup(saved || DEFAULT_SETUP, customBots);
    const cur = settingsNow();
    if (cur.units === 'chips' || cur.units === 'bb') s.units = cur.units;
    return s;
  }

  const safe = (fn) => (...args) => {
    try {
      return fn(...args);
    } catch (err) {
      console.error('[lobby]', err);
      return undefined;
    }
  };

  // ---- small builders
  let k = 0;
  function radios(name, options, onChange, { cls = '', label = null, labelledBy = null } = {}) {
    const wrap = el(`div.lb-seg${cls ? '.' + cls : ''}`, { role: 'radiogroup', 'aria-label': label, 'aria-labelledby': labelledBy });
    const inputs = new Map();
    for (const o of options) {
      const input = el('input.lb-sr-input', { type: 'radio', name: id(name), value: String(o.value) });
      input.addEventListener('change', safe(() => input.checked && onChange(o.value)));
      inputs.set(String(o.value), input);
      wrap.append(
        el(
          'label.lb-seg-opt',
          { title: o.title || null, 'data-value': String(o.value) },
          input,
          el('span.lb-seg-face', {}, el('span.lb-seg-main', {}, o.label), o.sub ? el('small.lb-seg-sub', {}, o.sub) : null),
        ),
      );
    }
    return {
      el: wrap,
      inputs,
      set(v) {
        for (const [val, input] of inputs) input.checked = val === String(v);
      },
    };
  }
  function field(labelText, control, { hint = null, cls = '' } = {}) {
    const lid = id(`f${++k}`);
    if (control.el.setAttribute && !control.el.getAttribute('aria-label')) control.el.setAttribute('aria-labelledby', lid);
    return el(`div.lb-field${cls ? '.' + cls : ''}`, {}, el(`p.lb-label#${lid}`, {}, labelText), control.el, hint);
  }
  function toggle(labelText, sub, onChange) {
    const input = el('input.lb-sr-input', { type: 'checkbox', role: 'switch' });
    input.addEventListener('change', safe(() => onChange(input.checked)));
    const node = el(
      'label.lb-switch',
      {},
      input,
      el('span.lb-switch-track', { 'aria-hidden': 'true' }, el('span.lb-switch-thumb')),
      el('span.lb-switch-text', {}, el('span.lb-switch-label', {}, labelText), sub ? el('small', {}, sub) : null),
    );
    return { el: node, input, set: (v) => (input.checked = !!v) };
  }
  function select(labelText, options, onChange) {
    const sid = id(`s${++k}`);
    const s = el(`select.lb-select#${sid}`, {}, options.map((o) => el('option', { value: o.value }, o.label)));
    s.addEventListener('change', safe(() => onChange(s.value)));
    return { el: el('div.lb-inline', {}, el('label.lb-inline-label', { for: sid }, labelText), s), input: s, set: (v) => (s.value = v) };
  }
  function numberBox(labelText, { min, max, step = 1, suffix = 'bb' }, onChange) {
    const nid = id(`n${++k}`);
    const input = el(`input.lb-num-input#${nid}`, { type: 'number', min: String(min), max: String(max), step: String(step), inputmode: 'numeric' });
    const commit = safe(() => {
      const v = clampInt(input.value, min, max, null);
      if (v == null) return refresh();
      onChange(v);
    });
    input.addEventListener('change', commit);
    input.addEventListener('keydown', (e) => e.key === 'Enter' && commit());
    return { el: el('label.lb-num', { for: nid }, el('span.lb-num-label', {}, labelText), input, el('span.lb-num-suffix', {}, suffix)), input, set: (v) => document.activeElement !== input && (input.value = String(v)) };
  }
  function section(key, title, ...children) {
    return el(`section.lb-card.lb-sec-${key}`, { 'aria-labelledby': id(`h-${key}`), 'data-sec': key }, el(`h2.lb-h2#${id(`h-${key}`)}`, {}, title), ...children);
  }
  const update = (patch) => {
    Object.assign(state, patch);
    refresh();
  };

  // ---- header
  const live = el('div.lb-sr', { role: 'status', 'aria-live': 'polite' });
  const announce = (t) => {
    live.textContent = '';
    setTimeout(() => (live.textContent = t), 30);
  };
  const quickSub = el('small.lb-quick-sub');
  const quickBtn = el('button#quick-play.lb-btn.lb-btn-quick', { type: 'button' }, ICONS.play(), el('span.lb-quick-text', {}, el('span', {}, 'Quick play'), quickSub));
  quickBtn.addEventListener(
    'click',
    safe(() => start(quickGame(), true)),
  );
  const backBtn = el('button.lb-btn.lb-btn-ghost.lb-back', { type: 'button', hidden: true, 'aria-label': 'Back to table', title: 'Back to table' }, ICONS.back(), el('span', {}, 'Back to table'));
  backBtn.addEventListener(
    'click',
    safe(() => (onResume ? onResume() : api.hide())),
  );
  const gearBtn = onOpenSettings ? el('button.lb-btn.lb-btn-ghost.lb-icon-only', { type: 'button', 'aria-label': 'Settings', title: 'Settings' }, ICONS.gear()) : null;
  if (gearBtn) gearBtn.addEventListener('click', safe(() => onOpenSettings()));
  const header = el(
    'header.lb-head',
    {},
    el('div.lb-brand', {}, el('div', {}, el('h1.lb-h1', {}, 'Set up a game'), el('p.lb-tagline', {}, 'Pick a mode, a table and your opponents, then sit down.'))),
    el('div.lb-head-actions', {}, backBtn, gearBtn, quickBtn),
  );

  // ---- 1. mode tiles
  const modeWrap = el('div.lb-modes', { role: 'radiogroup', 'aria-labelledby': id('h-mode') });
  const modeInputs = new Map();
  for (const m of MODES) {
    const input = el('input.lb-sr-input', { type: 'radio', name: id('mode'), value: m.id, 'aria-describedby': id(`mode-${m.id}-d`) });
    input.addEventListener(
      'change',
      safe(() => input.checked && update({ mode: m.id })),
    );
    modeInputs.set(m.id, input);
    modeWrap.append(
      el(
        `label.lb-mode.lb-mode-${m.id}`,
        { 'data-mode': m.id },
        input,
        el('span.lb-mode-face', {}, el('span.lb-mode-icon', {}, ICONS[m.id]()), el('span.lb-mode-title', {}, m.title), el(`span.lb-mode-blurb#${id(`mode-${m.id}-d`)}`, {}, m.blurb)),
      ),
    );
  }
  const secMode = section('mode', 'Game mode', modeWrap);

  // ---- 2. table size
  const sizeRadios = radios(
    'size',
    [2, 3, 4, 5, 6, 7, 8, 9].map((v) => ({ value: v, label: String(v), sub: v === 2 ? 'HU' : v === 6 ? '6-max' : v === 9 ? 'Full' : '' })),
    (v) => update({ size: v }),
    { cls: 'lb-seg-size', label: 'Players at the table' },
  );
  const sizeNote = el('p.lb-hint');
  const secTable = section('table', 'Table', el('div.lb-field', {}, el('p.lb-label', { 'aria-hidden': 'true' }, 'Players'), sizeRadios.el, sizeNote));

  // ---- 3. stakes & stacks
  const depthRadios = radios('depth', CASH_DEPTHS.map((v) => ({ value: v, label: `${v}`, sub: 'bb' })), (v) => update({ depth: v }), { cls: 'lb-seg-chips' });
  const depthNum = numberBox('Custom', { min: 10, max: 500 }, (v) => update({ depth: v }));
  const rowDepth = field('Starting stack', depthRadios, { hint: el('div.lb-field-extra', {}, depthNum.el) });
  const huDepthRadios = radios('hudepth', HU_DEPTHS.map((v) => ({ value: v, label: `${v}`, sub: 'bb' })), (v) => update({ huDepth: v }), { cls: 'lb-seg-chips' });
  const huDepthNum = numberBox('Custom', { min: 5, max: 200 }, (v) => update({ huDepth: v }));
  const huNote = el('p.lb-hint', {}, 'At short stacks the coach and the optimal bots switch to the heads-up jam-or-fold Nash solution (exact within jam-or-fold, chip EV). Deeper, their advice is an approximation.');
  const rowHuDepth = field('Effective stack', huDepthRadios, { hint: el('div.lb-field-extra', {}, huDepthNum.el, huNote) });
  const anteRadios = radios('ante', ANTES.map((a) => ({ value: a.id, label: a.label, sub: a.sub })), (v) => update({ ante: v }), { cls: 'lb-seg-wide' });
  const rowAnte = field('Antes', anteRadios);
  const stackRadios = radios('stacks', STACK_MODES.map((a) => ({ value: a.id, label: a.label, sub: a.sub })), (v) => update({ stacks: v }), { cls: 'lb-seg-wide' });
  const rowStacks = field('When stacks change', stackRadios);
  const huFormatRadios = radios('huformat', [{ value: 'cash', label: 'Cash', sub: 'fixed blinds' }, { value: 'sng', label: 'Sit & Go', sub: 'rising blinds, winner takes all' }], (v) => update({ huFormat: v }), { cls: 'lb-seg-wide' });
  const rowHuFormat = field('Format', huFormatRadios);
  const watchFormatRadios = radios('watchformat', [{ value: 'cash', label: 'Cash', sub: 'endless' }, { value: 'sng', label: 'Sit & Go', sub: 'to the last bot' }], (v) => update({ watchFormat: v }), { cls: 'lb-seg-wide' });
  const rowWatchFormat = field('Format', watchFormatRadios);
  const structRadios = radios('struct', STRUCTURES.map((x) => ({ value: x.id, label: x.label, sub: `${x.hands} hands / level` })), (v) => update({ structure: v }), { cls: 'lb-seg-wide' });
  const rowStruct = field('Structure', structRadios);
  const sngStackRadios = radios(
    'sngstack',
    SNG_STACKS.map((c) => ({ value: c, label: c.toLocaleString('en-US'), sub: `${fmtNum(c / bbOfSng())} bb` })),
    (v) => update({ sngStack: v }),
    { cls: 'lb-seg-chips' },
  );
  const rowSngStack = field('Starting chips', sngStackRadios, { hint: el('p.lb-hint', {}, 'Level 1 blinds are 10/20; antes start at level 5.') });
  const payoutBox = el('div.lb-payouts');
  const scheduleList = el('ol.lb-schedule');
  const rowPayouts = el(
    'div.lb-field',
    {},
    el('p.lb-label', {}, 'Payouts'),
    payoutBox,
    el('details.lb-details', {}, el('summary', {}, 'Blind schedule'), scheduleList),
  );
  const practiceToggle = toggle('Practice SNG', 'Allow take-backs in this tournament (off: tournaments play for real).', (v) => update({ practiceSng: v }));
  const rowPractice = el('div.lb-field', {}, practiceToggle.el);
  // drill
  const drillLo = el('input.lb-dual-lo', { type: 'range', min: '3', max: '15', step: '1', 'aria-label': 'Shallowest stack (bb)' });
  const drillHi = el('input.lb-dual-hi', { type: 'range', min: '3', max: '15', step: '1', 'aria-label': 'Deepest stack (bb)' });
  const drillOut = el('output.lb-dual-out');
  const onDrill = safe((which) => {
    let lo = Number(drillLo.value);
    let hi = Number(drillHi.value);
    if (lo > hi) {
      if (which === 'lo') lo = hi;
      else hi = lo;
    }
    update({ drillLo: lo, drillHi: hi });
  });
  const drillSeatRadios = radios('drillseat', DRILL_SEATS.map((x) => ({ value: x.id, label: x.label, sub: x.sub })), (v) => update({ drillSeat: v }), { cls: 'lb-seg-wide', label: 'Seat to train' });
  drillLo.addEventListener('input', () => onDrill('lo'));
  drillHi.addEventListener('input', () => onDrill('hi'));
  const dualTicks = el('div.lb-dual-ticks', { 'aria-hidden': 'true' }, [3, 5, 7, 9, 11, 13, 15].map((v) => el('span', { style: { left: `${((v - 3) / 12) * 100}%` } }, String(v))));
  const rowDrill = el(
    'div.lb-field',
    {},
    el('div.lb-label-row', {}, el('p.lb-label', {}, 'Stack depth'), drillOut),
    el('div.lb-dual', {}, el('div.lb-dual-track', { 'aria-hidden': 'true' }, el('span.lb-dual-fill')), drillLo, drillHi, dualTicks),
    el('p.lb-hint', {}, 'Each hand both stacks reset to a random depth in this range.'),
    el('p.lb-label', { 'aria-hidden': 'true' }, 'Seat to train'),
    drillSeatRadios.el,
    el('p.lb-hint.lb-source', {}, `Graded against: ${SOURCE_TEXT.NASH_HU || 'Nash, exact within heads-up jam-or-fold (chip EV)'}.`),
  );
  const stakeRows = { huformat: rowHuFormat, watchformat: rowWatchFormat, depth: rowDepth, hudepth: rowHuDepth, ante: rowAnte, stacks: rowStacks, structure: rowStruct, sngstack: rowSngStack, payouts: rowPayouts, practice: rowPractice, drill: rowDrill };
  for (const [key, row] of Object.entries(stakeRows)) row.dataset.row = key; // stable hooks for tests
  const secStakes = section('stakes', 'Stakes & stacks', ...Object.values(stakeRows));

  // ---- 4. opponents
  const presetList = [...(TABLE_PRESETS || []).filter((p) => p && p.id), ...SPECIAL_PRESETS];
  const presetWrap = el('div.lb-presets', { role: 'radiogroup', 'aria-labelledby': id('presets-l') });
  const presetInputs = new Map();
  for (const p of presetList) {
    const input = el('input.lb-sr-input', { type: 'radio', name: id('preset'), value: p.id });
    input.addEventListener('change', safe(() => input.checked && applyPreset(p.id)));
    // clicking the selected 'Random mix' chip again reshuffles it
    input.addEventListener('click', safe(() => p.id === 'random' && state.preset === 'random' && applyPreset('random')));
    presetInputs.set(p.id, input);
    const diff = presetDifficulty(p);
    presetWrap.append(
      el(
        `label.lb-preset${p.id === 'mystery' ? '.is-mystery' : ''}`,
        { 'data-preset': p.id },
        input,
        el(
          'span.lb-preset-face',
          {},
          el('span.lb-preset-name', {}, p.name || p.id),
          diff != null ? pipsEl(diff, { cls: 'lb-preset-pips' }) : el('span.lb-preset-tag', {}, p.id === 'mystery' ? 'hidden' : 'random'),
        ),
      ),
    );
  }
  const customChip = el('span.lb-preset.lb-preset-static', { hidden: true }, el('span.lb-preset-face', {}, el('span.lb-preset-name', {}, 'Custom lineup')));
  presetWrap.append(customChip);
  const presetDesc = el('p.lb-preset-desc');
  const pinnedRow = el('p.lb-pinned', { hidden: true });
  const unpinBtn = el('button.lb-link', { type: 'button' }, 'Release all');
  unpinBtn.addEventListener(
    'click',
    safe(() => {
      state.seats.forEach((st) => (st.pinned = false));
      applyPreset(state.preset === 'custom' ? 'custom' : state.preset, { keepCustom: true });
      announce('All seats follow the preset again.');
    }),
  );
  // Difficulty: one stop per table preset, sorted from the easiest to the hardest lineup (mean bot difficulty).
  const diffPresets = (TABLE_PRESETS || [])
    .filter((p) => p && p.id && presetDifficulty(p) != null)
    .map((p, i) => ({ p, d: presetDifficulty(p), i }))
    .sort((a, b) => a.d - b.d || a.i - b.i)
    .map((x) => x.p);
  const diffRange = el(`input.lb-range#${id('diff')}`, { type: 'range', min: '0', max: String(Math.max(0, diffPresets.length - 1)), step: '1' });
  const diffOut = el('output.lb-diff-out', { for: id('diff') });
  diffRange.addEventListener(
    'input',
    safe(() => {
      const p = diffPresets[Number(diffRange.value)];
      if (p && p.id !== state.preset) applyPreset(p.id);
    }),
  );
  const rowDiff = el(
    'div.lb-field.lb-diff',
    { hidden: diffPresets.length < 2 },
    el('div.lb-label-row', {}, el('label.lb-label', { for: id('diff') }, 'Difficulty'), diffOut),
    diffRange,
    el('div.lb-range-ends', { 'aria-hidden': 'true' }, el('span', {}, 'Easier'), el('span', {}, 'Harder')),
  );
  const revealToggle = toggle('Reveal bot types at the table', 'Off = Mystery: neutral names and avatars, seats shuffled, so you read them from how they play.', (v) => {
    update({ reveal: v });
    announce(v ? 'Bot types will be shown at the table.' : 'Bot types will be hidden at the table.');
  });
  const oneOpp = el('div.lb-oneopp');
  const rowPresets = el('div.lb-field', {}, el(`p.lb-label#${id('presets-l')}`, {}, 'Table preset'), presetWrap, presetDesc, pinnedRow);
  const seatHint = el('p.lb-hint.lb-seat-hint', {}, 'Click a seat on the table preview to choose its bot.');
  const secOpp = section('opp', 'Opponents', oneOpp, rowPresets, rowDiff, el('div.lb-field', {}, revealToggle.el), seatHint);

  // ---- 5. assists
  const assistRadios = radios('assist', ASSIST_ORDER.map((a) => ({ value: a, label: ASSISTS[a].label })), (v) => setAssist(v), { cls: 'lb-seg-assist', label: 'Assists preset' });
  const assistDesc = el('p.lb-hint.lb-assist-desc');
  const ctl = {
    coachTiming: select('Coach advice', COACH_TIMINGS, (v) => setAssistValue('coachTiming', v)),
    coachMode: select('Coach lens', [{ value: 'balanced', label: 'Balanced (the optimal bot’s view)' }, { value: 'exploit', label: 'Exploit (adjusted to observed stats)' }], (v) => setAssistValue('coachMode', v)),
    mistakeAlerts: select('Mistake alerts', ALERTS, (v) => setAssistValue('mistakeAlerts', v)),
    overlayOpen: toggle('Open Coach & Stats at the start', null, (v) => setAssistValue('overlayOpen', v)),
    hud: toggle('HUD layer on the table', 'Seat stat badges, glance line, grade toasts.', (v) => setAssistValue('hud', v)),
    showHandStrength: toggle('Hand-strength label', 'Under your cards, e.g. “Top pair, good kicker”.', (v) => setAssistValue('showHandStrength', v)),
    allowUndo: toggle('Take-backs', 'Undo your last decision (Z). Sit & Gos allow them only as Practice SNG.', (v) => setAssistValue('allowUndo', v)),
  };
  const fine = el(
    'details.lb-details.lb-fine',
    {},
    el('summary', {}, 'Fine-tune'),
    el('div.lb-fine-grid', {}, ctl.coachTiming.el, ctl.coachMode.el, ctl.mistakeAlerts.el, ctl.overlayOpen.el, ctl.hud.el, ctl.showHandStrength.el, ctl.allowUndo.el),
  );
  const watchNote = el('p.lb-hint.lb-watch-note', {}, 'Watching: every hole card is face up and the HUD shows each bot’s stats. Open Coach & Stats (O) for the full player profiles.');
  const assistBody = el('div.lb-assist-body', {}, field('Preset', assistRadios), assistDesc, fine);
  const secAssist = section('assist', 'Assists', assistBody, watchNote);

  // ---- 6. more
  const seedInput = el(`input.lb-text#${id('seed')}`, { type: 'text', maxlength: '32', autocomplete: 'off', spellcheck: 'false', placeholder: 'Random', inputmode: 'text' });
  seedInput.addEventListener(
    'input',
    safe(() => {
      state.seed = seedInput.value.trim().slice(0, 32);
      renderSummary();
    }),
  );
  const unitRadios = radios('units', [{ value: 'bb', label: 'Big blinds' }, { value: 'chips', label: 'Chips' }], (v) => update({ units: v }), { cls: 'lb-seg-wide' });
  const secMore = section(
    'more',
    'More',
    el(
      'div.lb-more-grid',
      {},
      el('div.lb-field', {}, el('label.lb-label', { for: id('seed') }, 'Seed'), seedInput, el('p.lb-hint', {}, 'Same seed, same cards and bots: replay a session exactly. Leave blank for random.')),
      field('Show amounts in', unitRadios),
    ),
  );

  // ---- preview + sit down
  const felt = el('div.lb-felt', { role: 'group', 'aria-label': 'Table preview' });
  const feltCentre = el('div.lb-felt-centre', { 'aria-hidden': 'true' });
  const seatLayer = el('div.lb-seats');
  felt.append(feltCentre, seatLayer);
  const sumTitle = el('p.lb-sum-title');
  const sumList = el('ul.lb-sum-list');
  const sitMain = el('span.lb-sit-main');
  const sitSub = el('span.lb-sit-sub');
  const sitLabel = el('p.lb-sit-label', {}, sitMain, sitSub);
  const sitBtn = el('button#sit-down.lb-btn.lb-btn-primary.lb-btn-xl', { type: 'button' }, 'Sit down');
  sitBtn.addEventListener('click', safe(() => sitDown()));
  const sitBar = el('div.lb-sit', {}, sitLabel, sitBtn);
  const previewHint = el('span.lb-preview-hint', { 'aria-hidden': 'true' });
  // 'Your seat': you are always drawn bottom-centre, so changing seats turns the opponents around you
  const rotHelp = el(`span.lb-sr#${id('rot-help')}`, {}, 'Players on your right act before you: sit to the left of loose players.');
  const rotLeft = el('button.lb-btn.lb-btn-sm.lb-rot', { type: 'button', 'data-rot': 'left', 'aria-describedby': id('rot-help'), title: 'Take the seat on your left' }, ICONS.chevL(), el('span', {}, 'Move left'));
  const rotRight = el('button.lb-btn.lb-btn-sm.lb-rot', { type: 'button', 'data-rot': 'right', 'aria-describedby': id('rot-help'), title: 'Take the seat on your right' }, el('span', {}, 'Move right'), ICONS.chevR());
  rotLeft.addEventListener('click', safe(() => moveHero(-1)));
  rotRight.addEventListener('click', safe(() => moveHero(1)));
  const seatTools = el('div.lb-seat-tools', { role: 'group', 'aria-label': 'Your seat' }, rotLeft, el('span.lb-seat-tools-l', { 'aria-hidden': 'true' }, 'Your seat'), rotRight, rotHelp);
  const seatNote = el('p.lb-seat-note', { hidden: true }, 'Seats are shuffled at the table while bot types are hidden.');
  const previewCard = el(
    'section.lb-card.lb-preview',
    { 'aria-labelledby': id('h-preview') },
    el('div.lb-preview-top', {}, el(`h2.lb-h2.lb-preview-h#${id('h-preview')}`, {}, 'Your table'), previewHint),
    el('div.lb-felt-wrap', {}, felt),
    seatTools,
    seatNote,
    el('div.lb-summary', {}, sumTitle, sumList),
  );
  // ---- 0. play with friends (needs the PokerSim server: npm start, or npm run host for other devices)
  const hostSaved = load('mpHost', null) || {};
  const host = {
    name: typeof hostSaved.name === 'string' ? hostSaved.name : typeof load('mpName', '') === 'string' ? load('mpName', '') : '',
    friends: Number.isFinite(hostSaved.friends) ? hostSaved.friends : 1,
    timer: TIMER_OPTIONS.includes(hostSaved.timer) ? hostSaved.timer : DEFAULT_TIMER,
    botSpeed: hostSaved.botSpeed === 'fast' ? 'fast' : 'normal',
    guestCoach: hostSaved.guestCoach === true,
  };
  const saveHost = () => save('mpHost', { ...host });
  const codeInput = el('input#mp-code.lb-text.lb-mp-code', { type: 'text', maxlength: '64', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', enterkeyhint: 'go', placeholder: 'e.g. K7QM2P', 'aria-describedby': 'mp-code-msg' });
  const joinBtn = el('button#mp-join.lb-btn.lb-btn-primary', { type: 'submit' }, 'Join');
  const joinMsg = el('p#mp-code-msg.lb-mp-msg', { role: 'status' });
  const joinForm = el('form.lb-mp-join', { novalidate: true }, el('label.lb-label', { for: 'mp-code' }, 'Join a friend’s table'), el('div.lb-mp-row', {}, codeInput, joinBtn), el('p.lb-hint', {}, 'Type the 6-character code, or paste the invite link.'), joinMsg);
  codeInput.addEventListener('input', () => {
    const c = codeFromInput(codeInput.value);
    joinMsg.classList.remove('is-error');
    joinMsg.textContent = [...c].some((ch) => !ROOM_CODE_ALPHABET.includes(ch)) ? 'Codes never use I, L, O, 0 or 1.' : '';
  });
  joinForm.addEventListener('submit', safe(async (e) => {
    e.preventDefault();
    const code = normalizeRoomCode(codeFromInput(codeInput.value));
    const say = (t, err = true) => {
      joinMsg.textContent = t;
      joinMsg.classList.toggle('is-error', err);
    };
    if (!code) return say('Codes have 6 letters and digits, like K7QM2P.');
    joinBtn.disabled = true;
    joinBtn.textContent = 'Checking…';
    const r = await apiFetch(`/api/rooms/${code}`);
    joinBtn.disabled = false;
    joinBtn.textContent = 'Join';
    if (r.status === 404) return say(`No table with code ${code}. Check it, or ask the host for a new link.`);
    if (!r.ok) return say(r.status === 0 ? 'Multiplayer needs the PokerSim server: start it with npm start (or npm run host).' : 'The server did not answer: try again.');
    if (r.body && r.body.over) return say('That game has finished.');
    location.assign(`/?room=${code}`);
  }));

  const hostName = el('input#mp-host-name.lb-text', { type: 'text', maxlength: '20', autocomplete: 'nickname', placeholder: 'Your name' });
  hostName.value = host.name;
  hostName.addEventListener('input', () => {
    host.name = hostName.value;
    saveHost();
  });
  const friendRadios = radios('friends', [1, 2, 3, 4, 5, 6, 7, 8].map((v) => ({ value: v, label: String(v) })), (v) => {
    host.friends = v;
    saveHost();
    renderHost();
  }, { cls: 'lb-seg-chips', label: 'Seats for friends' });
  const friendHint = el('p.lb-hint');
  const timerRadios = radios('timer', TIMER_OPTIONS.map((v) => ({ value: v, label: v ? `${v} s` : 'Off' })), (v) => {
    host.timer = v;
    saveHost();
    renderHost();
  }, { label: 'Action timer' });
  const timerHint = el('p.lb-hint');
  const botSpeedRadios = radios('botspeed', [{ value: 'normal', label: 'Normal' }, { value: 'fast', label: 'Fast' }], (v) => {
    host.botSpeed = v;
    saveHost();
  }, { label: 'Bot speed' });
  const guestCoachToggle = toggle('Friends get their own private coach', 'Your coach is always private: nobody else sees it.', (v) => {
    host.guestCoach = v;
    saveHost();
  });
  const createBtn = el('button#mp-create.lb-btn.lb-btn-primary', { type: 'button' }, 'Create table');
  const createMsg = el('p.lb-mp-msg', { role: 'status' });
  const hostNote = el('p.lb-hint.lb-host-note');
  const hostBody = el(
    'div.lb-host',
    {},
    el('div.lb-field', {}, el('label.lb-label', { for: 'mp-host-name' }, 'Your name'), hostName, el('p.lb-hint', {}, 'Shown to everyone at the table.')),
    field('Seats for friends', friendRadios, { hint: friendHint }),
    field('Action timer', timerRadios, { hint: timerHint }),
    field('Bot speed', botSpeedRadios),
    el('div.lb-field', {}, guestCoachToggle.el),
    hostNote,
    createMsg,
    createBtn,
  );
  const hostDetails = el('details.lb-details.lb-host-wrap', {}, el('summary', {}, 'Host a table for friends'), hostBody);
  const serverNote = el('p.lb-hint.lb-mp-server', { hidden: true });
  const secFriends = section('friends', 'Play with friends', el('p.lb-hint', {}, 'Your friends join from their own browser. Only you see your coach.'), joinForm, hostDetails, serverNote);

  function renderHost() {
    const s = state;
    const n = seatCount(s);
    const ok = canHost(s);
    const max = Math.max(1, n - 1);
    host.friends = Math.max(1, Math.min(max, host.friends));
    friendRadios.set(host.friends);
    for (const [v, input] of friendRadios.inputs) {
      input.disabled = Number(v) > max;
      input.closest('label').hidden = Number(v) > max;
    }
    const bots = n - 1 - host.friends;
    friendHint.textContent = bots === 0 ? 'No bots: every other seat is for a friend.' : `The other ${bots === 1 ? 'seat gets a bot' : `${bots} seats get bots`} (from Opponents below).`;
    timerRadios.set(host.timer);
    timerHint.textContent = host.timer ? 'Out of time: check if possible, otherwise fold.' : 'No clock. Best when everyone is in the same room.';
    botSpeedRadios.set(host.botSpeed);
    for (const [, input] of botSpeedRadios.inputs) {
      input.disabled = bots === 0;
      input.closest('label').classList.toggle('is-disabled', bots === 0);
    }
    guestCoachToggle.set(host.guestCoach);
    hostNote.textContent = ok ? `Uses the table set up below: ${setupLabel(s)}. Take-backs and speed changes are off at a shared table.` : 'Pick Cash game, Sit & Go or Heads-up below to host a table for friends.';
    createBtn.disabled = !ok;
  }

  createBtn.addEventListener('click', safe(async () => {
    const say = (t, err = true) => {
      createMsg.textContent = t;
      createMsg.classList.toggle('is-error', err);
    };
    const name = sanitizeName(hostName.value, '');
    if (!name) {
      say('Enter your name first.');
      hostName.focus();
      return;
    }
    if (!canHost(state)) return say('Pick Cash game, Sit & Go or Heads-up to host.');
    const game = buildGame(state, { customBots });
    const body = hostRequest(game, { name, friends: host.friends, timer: host.timer, botSpeed: host.botSpeed, guestCoach: host.guestCoach });
    createBtn.disabled = true;
    createBtn.textContent = 'Creating…';
    say('', false);
    const r = await apiFetch('/api/rooms', { method: 'POST', body, timeout: 6000 });
    createBtn.disabled = false;
    createBtn.textContent = 'Create table';
    if (r.status === 201 && r.body && r.body.room) {
      save('mpName', name);
      rememberSetup();
      if (typeof onHost === 'function') onHost(game, { room: r.body.room, token: r.body.token });
      return;
    }
    if (r.status === 0) return say('Multiplayer needs the PokerSim server: start it with npm start (or npm run host).');
    if (r.status === 429) return say((r.body && r.body.text) || 'Too many tables were created from here. Wait a minute and try again.');
    if (r.status === 503) return say('The server has too many tables open. Try again later.');
    say((r.body && (r.body.text || r.body.error)) || 'The table could not be created.');
  }));

  /** Is the PokerSim server there (static hosting has no /api)? Checked when the lobby opens. */
  let serverChecked = false;
  async function checkServer() {
    const r = await apiFetch('/api/info', { timeout: 2500 });
    const up = r.ok && r.body && typeof r.body.version === 'number';
    serverChecked = true;
    serverNote.hidden = up;
    serverNote.textContent = up ? '' : 'Multiplayer needs the PokerSim server. Start it with npm start (this computer) or npm run host (friends on your network).';
    joinBtn.disabled = !up;
    if (!up) createBtn.disabled = true;
    else renderHost();
  }

  const side = el('aside.lb-side', { 'aria-label': 'Table preview and start' }, previewCard, sitBar);
  const form = el('div.lb-form', {}, secFriends, secMode, secTable, secStakes, secOpp, secAssist, secMore);
  const main = el('div.lb-main', {}, form, side);
  const shell = el('div.lb-shell', {}, header, main, live);

  clear(root);
  root.classList.add('lb-root');
  if (!root.hasAttribute('tabindex')) root.setAttribute('tabindex', '-1');
  root.append(shell);

  // ---- behaviour
  function applyPreset(pid, { keepCustom = false } = {}) {
    const prev = state.preset;
    state.preset = pid;
    for (let i = 0; i < 9; i++) {
      const st = state.seats[i];
      if (st.pinned) continue;
      if (pid === 'custom' && keepCustom) continue;
      st.ref = presetFill(pid, i);
    }
    if (pid === 'mystery') state.reveal = false;
    else if (prev === 'mystery') state.reveal = true;
    refresh();
    announce(`${presetName(pid)}${pid === 'mystery' ? ': bot types hidden' : ''}.`);
  }

  function lineupDifficulty() {
    const ds = [];
    for (const r of currentRefs()) {
      if (r === 'mystery') continue;
      const d = defOf(r);
      if (d && Number.isFinite(d.difficulty)) ds.push(d.difficulty);
    }
    return ds.length ? ds.reduce((a, b) => a + b, 0) / ds.length : null;
  }

  function renderDiffLabel() {
    const avg = lineupDifficulty();
    const idx = diffPresets.findIndex((p) => p.id === state.preset);
    let pos = idx;
    if (pos < 0 && diffPresets.length) {
      // not a preset (custom / random / mystery): sit at the preset closest to this lineup's difficulty
      const target = avg != null ? avg : 3;
      pos = 0;
      diffPresets.forEach((p, i) => {
        if (Math.abs(presetDifficulty(p) - target) < Math.abs(presetDifficulty(diffPresets[pos]) - target)) pos = i;
      });
    }
    const txt = state.preset === 'mystery' ? 'Mystery: unknown' : `${presetName(state.preset)}${avg != null ? ` · avg ${fmtNum(avg)} of 5` : ''}`;
    diffOut.textContent = txt;
    diffRange.setAttribute('aria-valuetext', txt);
    diffRange.value = String(Math.max(0, pos));
    diffRange.style.setProperty('--fill', `${diffPresets.length > 1 ? (Math.max(0, pos) / (diffPresets.length - 1)) * 100 : 0}%`);
  }

  function currentRefs() {
    if (state.mode === 'drill') return [state.drillRef];
    const nb = botSeatCount(state);
    return state.seats.slice(0, nb).map((s) => s.ref);
  }

  function defOf(ref) {
    if (!ref || ref === 'mystery') return null;
    if (ref.startsWith(CUSTOM_PREFIX)) {
      const cb = customBots.find((c) => CUSTOM_PREFIX + c.id === ref);
      return cb ? customDef(cb) : null;
    }
    return getBot(ref);
  }

  /** What a seat is called at the table when no name is typed (the picker's placeholder). */
  function defaultSeatName(ref) {
    if (!state.reveal || ref === 'mystery') return 'A random name';
    const def = defOf(ref);
    return def ? def.short || def.name : 'Bot';
  }

  /** Take the seat on your left (-1) or right (+1): the opponents turn one seat around the table. */
  function moveHero(dir) {
    const nb = botSeatCount(state);
    if (nb < 2) return;
    const ring = state.seats.slice(0, nb);
    const next = dir < 0 ? [...ring.slice(1), ring[0]] : [ring[nb - 1], ...ring.slice(0, nb - 1)];
    state.seats.splice(0, nb, ...next);
    // a table preset would deal its bots back into their places, so the new order becomes your own lineup
    if (presetById(state.preset) && next.some((st, i) => st.ref !== ring[i].ref)) state.preset = 'custom';
    refresh();
    const who = (st) => st.name || (st.ref === 'mystery' ? 'a mystery bot' : (defOf(st.ref) || {}).name || 'an empty seat');
    announce(`You moved one seat ${dir < 0 ? 'left' : 'right'}. On your left: ${who(state.seats[0])}. On your right: ${who(state.seats[nb - 1])}.`);
  }

  function seatLabelOf(target) {
    if (target.kind === 'drill') return 'your opponent';
    return state.mode === 'hu' ? 'your opponent' : `Seat ${target.idx + (state.mode === 'watch' ? 1 : 2)}`;
  }

  function setAssist(a) {
    if (a !== 'custom') state.custom = assistValues(ASSISTS[a].values);
    state.assist = a;
    refresh();
    announce(`Assists: ${ASSISTS[a].label}.`);
  }

  function setAssistValue(key, v) {
    state.custom = { ...state.custom, [key]: v };
    state.assist = matchAssist(state.custom);
    refresh();
  }

  function openPicker(target) {
    if (picker) picker.close();
    const isDrill = target.kind === 'drill';
    const seat = isDrill ? null : state.seats[target.idx];
    const nb = botSeatCount(state);
    const openCount = isDrill ? 0 : state.seats.slice(0, nb).filter((s, i) => !s.pinned || i === target.idx).length;
    picker = openBotPicker({
      host: root,
      seatLabel: seatLabelOf(target),
      currentRef: isDrill ? state.drillRef : seat.ref,
      pinned: seat ? seat.pinned : false,
      showPin: !isDrill,
      multi: !isDrill && nb > 1,
      openCount,
      customBots,
      onAssign: ({ ref, scope, random }) => assign(target, ref, scope, random),
      showName: !isDrill,
      seatName: seat ? seat.name : '',
      defaultName: seat ? defaultSeatName(seat.ref) : '',
      onRename: (text) => {
        if (!seat) return;
        seat.name = cleanSeatName(text);
        refresh();
      },
      onPin: (on) => {
        if (!seat) return;
        seat.pinned = on;
        refresh();
      },
      onCreate: () => openBuilder({ target }),
      onEditCopy: (botId) => openBuilder({ target, template: botId }),
      onEditCustom: (cid) => openBuilder({ target, editing: customBots.find((c) => c.id === cid) || null }),
      onDeleteCustom: (cid) => deleteCustom(cid),
      onClose: () => {
        picker = null;
      },
    });
  }

  function assign(target, ref, scope, random = false) {
    const def = defOf(ref);
    const name = def ? def.name : 'bot';
    if (target.kind === 'drill') {
      state.drillRef = ref;
    } else if (scope === 'open') {
      const nb = botSeatCount(state);
      let count = 0;
      for (let i = 0; i < nb; i++) {
        const st = state.seats[i];
        if (st.pinned && i !== target.idx) continue;
        st.ref = ref;
        count++;
      }
      state.preset = 'custom';
      refresh();
      announce(`${name} in ${count} ${count === 1 ? 'seat' : 'seats'}.`);
      focusSeat(target);
      return;
    } else {
      state.seats[target.idx] = { ...state.seats[target.idx], ref, pinned: true };
      if (state.preset === 'mystery') {
        const nb = botSeatCount(state);
        if (!state.seats.slice(0, nb).some((s) => s.ref === 'mystery')) state.preset = 'custom';
      }
    }
    refresh();
    announce(`${seatLabelOf(target)}: ${name}${random ? ' (random pick)' : ''}.`);
    focusSeat(target);
  }

  function focusSeat(target) {
    const sel = target.kind === 'drill' ? '[data-target="drill"]' : `[data-target="seat-${target.idx}"]`;
    const b = seatLayer.querySelector(sel);
    if (b) b.focus({ preventScroll: true });
  }

  /**
   * What the player built here could not be saved (storage full or blocked): it is kept for this visit, and that is
   * said once per visit, where the player sees it (the app's toast). The screen-reader line alone was replaced at once
   * by the next announcement ('saved to My bots').
   */
  function storageNote() {
    if (storageWarned) return;
    storageWarned = true;
    const text = 'Browser storage is unavailable: your bots and table setup are kept for this visit only.';
    if (typeof notify === 'function') notify(text, 'warn');
    else announce(text);
  }

  function persistCustom() {
    const ok = saveCustomBots(customBots);
    if (!ok) storageNote();
    return ok;
  }

  function deleteCustom(cid) {
    customBots = customBots.filter((c) => c.id !== cid);
    persistCustom();
    const ref = CUSTOM_PREFIX + cid;
    state.seats.forEach((st, i) => {
      if (st.ref === ref) {
        st.pinned = false;
        st.ref = presetFill(state.preset === 'custom' ? 'random' : state.preset, i);
      }
    });
    if (state.drillRef === ref) state.drillRef = defaultBotId(['nash', 'gto', 'tag', 'abc']);
    if (picker) picker.setCustomBots(customBots);
    refresh();
    announce('Bot deleted.');
  }

  function openBuilder({ target = null, template = null, editing = null } = {}) {
    if (builder) builder.close();
    builder = openBotBuilder({
      host: root,
      template: template || (target ? (() => {
        const r = target.kind === 'drill' ? state.drillRef : state.seats[target.idx].ref;
        return r && !r.startsWith(CUSTOM_PREFIX) && r !== 'mystery' ? r : null;
      })() : null),
      editing,
      seatLabel: target ? seatLabelOf(target) : null,
      onSave: (bot, { assign: doAssign }) => {
        const i = customBots.findIndex((c) => c.id === bot.id);
        if (i >= 0) customBots[i] = bot;
        else customBots.push(bot);
        persistCustom();
        if (doAssign && target) {
          if (picker) picker.close();
          assign(target, CUSTOM_PREFIX + bot.id, 'seat');
        } else {
          if (picker) picker.setCustomBots(customBots, { highlight: CUSTOM_PREFIX + bot.id, tab: 'mine' });
          refresh();
          announce(`${bot.name} saved to My bots.`);
        }
      },
      onClose: () => {
        builder = null;
      },
    });
  }

  function rememberSetup() {
    return rememberLastSetup(state);
  }

  function start(game, quick = false) {
    if (!game || !game.session) return;
    const saved = quick || rememberSetup();
    if (picker) picker.close();
    if (builder) builder.close();
    try {
      onStart(game);
    } catch (err) {
      console.error('[lobby] onStart failed:', err);
      announce('Could not start the game.');
    }
    if (!saved) storageNote(); // after onStart: a new game clears the toasts
  }

  function sitDown() {
    start(buildGame(state, { customBots }));
  }

  // ---- rendering
  function renderSeats() {
    const hadFocus = seatLayer.contains(document.activeElement) ? document.activeElement.dataset.target : null;
    clear(seatLayer);
    const m = state.mode;
    const n = seatCount(state);
    const hero = m !== 'watch';
    const map = seatPositions(n, PREVIEW_ASPECT);
    felt.dataset.n = String(n);
    felt.setAttribute('aria-label', `Table preview: ${n} seats${hero ? ', you at the bottom' : ', bots only'}`);
    let posIdx = 0;
    const place = (node) => {
      const [x, y] = map[posIdx++] || [50, 50];
      node.style.setProperty('--x', `${x}%`);
      node.style.setProperty('--y', `${y}%`);
      node.dataset.side = y >= 70 ? 'bottom' : y <= 30 ? 'top' : x < 50 ? 'left' : 'right';
      seatLayer.append(node);
    };
    if (hero) {
      place(
        el(
          'div.lb-seat.is-hero',
          { role: 'img', 'aria-label': 'Seat 1: you' },
          el('span.lb-seat-av', {}, avatarEl({ name: 'You', key: 'hero', hero: true, size: 44 })),
          el('span.lb-seat-name', {}, 'You'),
        ),
      );
    }
    const targets = m === 'drill' ? [{ kind: 'drill' }] : Array.from({ length: botSeatCount(state) }, (_, i) => ({ kind: 'seat', idx: i }));
    for (const t of targets) {
      const ref = t.kind === 'drill' ? state.drillRef : state.seats[t.idx].ref;
      const pinned = t.kind === 'seat' && state.seats[t.idx].pinned;
      const typed = t.kind === 'seat' ? state.seats[t.idx].name : '';
      const mystery = ref === 'mystery';
      const def = defOf(ref);
      const label = seatLabelOf(t);
      const nm = typed || (mystery ? 'Mystery' : def ? def.short || def.name : 'Empty');
      const desc = mystery ? 'hidden random bot' : def ? `${def.name}, ${tierLabel(def.tier)}${Number.isFinite(def.difficulty) ? `, difficulty ${Math.round(def.difficulty)} of 5` : ''}` : 'no bot';
      const btn = el(
        `button.lb-seat${pinned ? '.is-pinned' : ''}${mystery ? '.is-mystery' : ''}`,
        {
          type: 'button',
          'data-target': t.kind === 'drill' ? 'drill' : `seat-${t.idx}`,
          'aria-label': `${label[0].toUpperCase()}${label.slice(1)}: ${typed ? `${typed}, ` : ''}${desc}${pinned ? ', kept' : ''}. Change bot`,
          title: `${def ? def.name : nm} — click to change`,
        },
        el('span.lb-seat-av', {}, mystery ? avatarEl({ name: '?', hidden: true, size: 44 }) : botAvatar(def, { size: 44 }), pinned ? el('span.lb-seat-pin', { 'aria-hidden': 'true' }, ICONS.pin()) : null),
        el('span.lb-seat-name', {}, nm),
        mystery ? null : el('span.lb-seat-sub', { 'aria-hidden': 'true' }, def && def.custom ? 'Custom' : def ? tierLabel(def.tier) : ''),
      );
      btn.addEventListener('click', safe(() => openPicker(t)));
      place(btn);
    }
    if (hadFocus) {
      const b = seatLayer.querySelector(`[data-target="${hadFocus}"]`);
      if (b) b.focus({ preventScroll: true });
    }
    // centre
    const fmt = formatOf(state);
    const top = m === 'drill' ? 'Push/fold drill' : m === 'watch' ? 'Bots only' : fmt === 'sng' ? (m === 'hu' ? 'Heads-up SNG' : 'Sit & Go') : `${sizeName(n)} cash`;
    const sub =
      m === 'drill'
        ? `${state.drillLo}–${state.drillHi} bb`
        : fmt === 'sng'
          ? `${state.sngStack.toLocaleString('en-US')} chips`
          : `${m === 'hu' ? state.huDepth : state.depth} bb${m === 'watch' && fmt === 'cash' ? ` · ${sizeName(n)}` : ''}`;
    clear(feltCentre).append(el('span.lb-felt-logo', {}, ICONS.spade()), el('span.lb-felt-title', {}, top), el('span.lb-felt-sub', {}, sub));
  }

  function renderOneOpp() {
    const m = state.mode;
    clear(oneOpp);
    oneOpp.hidden = !(m === 'hu' || m === 'drill');
    if (oneOpp.hidden) return;
    const target = m === 'drill' ? { kind: 'drill' } : { kind: 'seat', idx: 0 };
    const ref = m === 'drill' ? state.drillRef : state.seats[0].ref;
    const mystery = ref === 'mystery';
    const def = defOf(ref);
    const change = el('button.lb-btn.lb-btn-sm', { type: 'button' }, 'Change bot');
    change.addEventListener('click', safe(() => openPicker(target)));
    oneOpp.append(
      el('div.lb-oneopp-av', {}, mystery ? avatarEl({ name: '?', hidden: true, size: 48 }) : botAvatar(def, { size: 48 })),
      el(
        'div.lb-oneopp-text',
        {},
        el('p.lb-oneopp-name', {}, mystery ? 'Mystery opponent' : def ? def.name : 'No bot'),
        el('p.lb-oneopp-meta', {}, mystery ? 'Type hidden until the session ends' : def ? `${tierLabel(def.tier)}${def.style ? ` · ${def.style}` : ''}` : ''),
        !mystery && def && def.summary ? el('p.lb-oneopp-sum', {}, def.summary) : null,
      ),
      change,
    );
  }

  function renderPayouts() {
    const n = seatCount(state);
    const pay = payoutsFor(n);
    const ord = (i) => ['1st', '2nd', '3rd'][i] || `${i + 1}th`;
    clear(payoutBox).append(
      ...pay.map((f, i) => el('span.lb-pay', {}, el('span.lb-pay-place', {}, ord(i)), el('span.lb-pay-share', {}, `${Math.round(f * 100)}%`))),
      el('span.lb-pay-note', {}, `${n} players · ${pay.length === 1 ? 'winner takes all' : `top ${pay.length} paid`}`),
    );
    const st = structureOf(state);
    clear(scheduleList);
    DEFAULT_SCHEDULE.slice(0, 10).forEach(([sb, bb, ante], i) => {
      scheduleList.append(
        el('li', {}, el('span.lb-sch-l', {}, `Level ${i + 1}`), el('span.lb-sch-b', {}, `${sb}/${bb}${ante ? ` · ante ${ante}` : ''}`), el('span.lb-sch-h', {}, `hands ${i * st.hands + 1}–${(i + 1) * st.hands}`)),
      );
    });
    scheduleList.append(el('li.lb-sch-more', {}, `…then up to ${DEFAULT_SCHEDULE[DEFAULT_SCHEDULE.length - 1].slice(0, 2).join('/')}`));
  }

  function renderSummary() {
    const s = state;
    const fmt = formatOf(s);
    const m = s.mode;
    const label = setupLabel(s);
    sumTitle.textContent = label;
    const lines = [];
    if (fmt === 'cash') {
      const st = stakesFor(m === 'hu' ? { ante: 'none' } : s);
      const ante = st.ante ? (st.anteType === 'bb' ? ` · BB ante ${st.ante}` : ` · ante ${st.ante}`) : ' · no ante';
      const stack = STACK_MODES.find((x) => x.id === s.stacks);
      lines.push(`Blinds ${st.sb}/${st.bb}${ante} · ${stack ? stack.label.toLowerCase() : 'auto-rebuy'}`);
    } else if (fmt === 'sng') {
      const st = structureOf(s);
      const pay = payoutsFor(seatCount(s)).map((f) => `${Math.round(f * 100)}%`).join(' / ');
      lines.push(`${st.label}: blinds up every ${st.hands} hands · ${s.sngStack.toLocaleString('en-US')} chips (${fmtNum(s.sngStack / bbOfSng())} bb)`);
      lines.push(`Payouts ${pay}${m !== 'watch' ? (s.practiceSng ? ' · take-backs allowed' : ' · no take-backs') : ''}`);
    } else {
      const seatLine = { both: 'you alternate SB and BB', sb: 'you are always the SB (jam or fold)', bb: 'you are always the BB (call or fold)' }[s.drillSeat];
      lines.push(`New depth every hand: ${s.drillLo}–${s.drillHi} bb · ${seatLine}`);
    }
    const refs = currentRefs();
    const mysteries = refs.filter((r) => r === 'mystery').length;
    if (m === 'hu' || m === 'drill') {
      const def = defOf(refs[0]);
      lines.push(`Opponent: ${refs[0] === 'mystery' ? 'Mystery (hidden)' : def ? def.name : 'none'}`);
    } else {
      const avg = lineupDifficulty();
      const kept = s.seats.slice(0, botSeatCount(s)).filter((x) => x.pinned).length;
      const who = s.preset === 'mystery' ? `Mystery · ${mysteries} hidden ${mysteries === 1 ? 'bot' : 'bots'}` : `${presetName(s.preset)} · ${refs.length} ${refs.length === 1 ? 'bot' : 'bots'}`;
      lines.push(`${who}${avg != null && s.preset !== 'mystery' ? ` · avg difficulty ${fmtNum(avg)}/5` : ''}${kept && s.preset !== 'custom' ? ` · ${kept} kept` : ''}`);
    }
    if (m === 'watch') lines.push('Spectating: all hole cards visible');
    else lines.push(`Assists: ${ASSISTS[s.assist].label} · bot types ${s.reveal ? 'shown' : 'hidden'}`);
    if (s.seed) lines.push(`Seed: ${s.seed}`);
    clear(sumList).append(...lines.map((t) => el('li', {}, t)));
    // phone sticky bar: the game on line 1, who you play and the assists on line 2
    const opp = refs[0] === 'mystery' ? 'Mystery' : defOf(refs[0]) ? defOf(refs[0]).name : '';
    const who2 = m === 'hu' || m === 'drill' ? (opp ? `vs ${opp}` : '') : s.preset === 'mystery' ? 'Mystery' : presetName(s.preset);
    sitMain.textContent = label;
    sitSub.textContent = [who2, m === 'watch' ? 'spectating' : ASSISTS[s.assist].label].filter(Boolean).join(' · ');
    sitBtn.textContent = m === 'watch' ? 'Start watching' : m === 'drill' ? 'Start the drill' : 'Sit down';
  }

  function renderQuick() {
    const last = lastSetup();
    const s = normalizeSetup(last || DEFAULT_SETUP, customBots);
    const extra = s.mode === 'hu' || s.mode === 'drill' ? '' : ` · ${s.preset === 'mystery' ? 'Mystery' : presetName(s.preset)}`;
    quickSub.textContent = `${setupLabel(s)}${extra}`;
    quickBtn.setAttribute('aria-label', `Quick play: ${setupLabel(s)}${extra}${last ? ' (your last setup)' : ''}`);
  }

  function refresh() {
    const s = state;
    const m = s.mode;
    const fmt = formatOf(s);
    // mode
    for (const [v, input] of modeInputs) input.checked = v === m;
    // table size
    const fixed = m === 'hu' || m === 'drill';
    sizeRadios.set(fixed ? 2 : s.size);
    for (const [v, input] of sizeRadios.inputs) {
      input.disabled = fixed && v !== '2';
      input.closest('label').classList.toggle('is-disabled', input.disabled);
    }
    sizeNote.textContent = fixed ? (m === 'hu' ? 'Heads-up is always two players.' : 'The drill is heads-up: you and one opponent.') : m === 'watch' ? 'Every seat is a bot.' : s.size === 2 ? 'Two players: you and one bot.' : '';
    sizeNote.hidden = !sizeNote.textContent;
    // stakes rows
    rowHuFormat.hidden = m !== 'hu';
    rowWatchFormat.hidden = m !== 'watch';
    rowDepth.hidden = !(fmt === 'cash' && m !== 'hu');
    rowHuDepth.hidden = !(fmt === 'cash' && m === 'hu');
    rowAnte.hidden = !(fmt === 'cash' && m !== 'hu');
    rowStacks.hidden = fmt !== 'cash';
    rowStruct.hidden = fmt !== 'sng';
    rowSngStack.hidden = fmt !== 'sng';
    rowPayouts.hidden = fmt !== 'sng';
    rowPractice.hidden = !(fmt === 'sng' && m !== 'watch');
    rowDrill.hidden = m !== 'drill';
    huFormatRadios.set(s.huFormat);
    watchFormatRadios.set(s.watchFormat);
    depthRadios.set(s.depth);
    depthNum.set(s.depth);
    huDepthRadios.set(s.huDepth);
    huDepthNum.set(s.huDepth);
    anteRadios.set(s.ante);
    stackRadios.set(s.stacks);
    structRadios.set(s.structure);
    sngStackRadios.set(s.sngStack);
    practiceToggle.set(s.practiceSng);
    if (fmt === 'sng') renderPayouts();
    drillSeatRadios.set(s.drillSeat);
    drillLo.value = String(s.drillLo);
    drillHi.value = String(s.drillHi);
    drillOut.textContent = s.drillLo === s.drillHi ? `${s.drillLo} bb` : `${s.drillLo}–${s.drillHi} bb`;
    rowDrill.style.setProperty('--lo', `${((s.drillLo - 3) / 12) * 100}%`);
    rowDrill.style.setProperty('--hi', `${((s.drillHi - 3) / 12) * 100}%`);
    drillLo.setAttribute('aria-valuetext', `${s.drillLo} big blinds`);
    drillHi.setAttribute('aria-valuetext', `${s.drillHi} big blinds`);
    // opponents
    renderOneOpp();
    rowPresets.hidden = m === 'drill';
    rowDiff.hidden = m === 'drill';
    for (const [v, input] of presetInputs) input.checked = v === s.preset;
    customChip.hidden = s.preset !== 'custom';
    const desc = s.preset === 'custom' ? 'Your own lineup. Pick a preset to refill the open seats.' : (SPECIAL_PRESETS.find((p) => p.id === s.preset) || presetById(s.preset) || {}).description || '';
    presetDesc.textContent = desc;
    const nb = botSeatCount(s);
    const kept = m === 'drill' ? 0 : s.seats.slice(0, nb).filter((x) => x.pinned).length;
    pinnedRow.hidden = !kept;
    clear(pinnedRow);
    if (kept) pinnedRow.append(ICONS.pin(), el('span', {}, `${kept} ${kept === 1 ? 'seat is' : 'seats are'} kept when you change presets. `), unpinBtn);
    renderDiffLabel();
    revealToggle.set(s.reveal);
    seatHint.textContent = m === 'drill' ? 'Click the opponent on the table preview to change it.' : 'Click a seat on the table preview to choose its bot.';
    previewHint.textContent = m === 'drill' || m === 'hu' ? 'Select the opponent to change it' : 'Select a seat to change its bot';
    const heroRing = (m === 'cash' || m === 'sng') && nb >= 2;
    seatTools.hidden = !(heroRing && s.reveal);
    seatNote.hidden = !(heroRing && !s.reveal);
    // assists
    assistRadios.set(s.assist);
    assistDesc.textContent = ASSISTS[s.assist].blurb;
    for (const key of ASSIST_KEYS) ctl[key].set(s.custom[key]);
    assistBody.hidden = m === 'watch';
    watchNote.hidden = m !== 'watch';
    // more
    if (document.activeElement !== seedInput) seedInput.value = s.seed;
    unitRadios.set(s.units);
    // preview + summary
    root.dataset.lobbyMode = m;
    renderSeats();
    renderSummary();
    renderQuick();
    renderHost();
    if (serverChecked && serverNote.hidden === false) createBtn.disabled = true;
    backBtn.hidden = !(typeof canResume === 'function' && safeBool(canResume));
  }

  function safeBool(fn) {
    try {
      return !!fn();
    } catch {
      return false;
    }
  }

  const api = {
    show(prefill) {
      try {
        customBots = loadCustomBots(); // the saved list (another tab may have changed it), or this visit's unsaved one
        if (prefill && typeof prefill === 'object') {
          const src = prefill.setup && typeof prefill.setup === 'object' ? prefill.setup : prefill.mode ? prefill : null;
          if (src) state = normalizeSetup(src, customBots);
        }
        const cur = settingsNow();
        if (cur.units === 'chips' || cur.units === 'bb') state.units = cur.units;
        refresh();
      } catch (err) {
        console.error('[lobby] show failed:', err);
      }
      root.hidden = false;
      root.scrollTop = 0;
      checkServer();
    },
    hide() {
      if (picker) picker.close();
      if (builder) builder.close();
      root.hidden = true;
    },
    isOpen: () => !root.hidden,
    /** Current (normalized) setup — for tests and the harness. */
    getSetup: () => JSON.parse(JSON.stringify(state)),
  };

  refresh();
  return api;
}
