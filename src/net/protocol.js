import { tracks } from './jukebox.js';
// Multiplayer protocol: constants, client-message validation and room-request sanitising.
//
// Shared by the server (src/net/server.js, src/net/room.js) and the browser client: no Node APIs, no DOM. The bot
// catalogue and the session's default blind schedule are plain data modules that the app already loads.
//
// Transport: JSON text frames over ws(s)://<host>/ws. Every message is an object with a type `t`.
//
// CLIENT -> SERVER (validateClientMessage normalises them; unknown fields are dropped)
//   hello  {v, room, token?}      first message. A valid token resumes that seat; otherwise the server answers
//                                 `needName` (or a spectator `welcome` when no seat can be taken)
//   join   {name}                 take the next open seat (cash: also mid-game, dealt in from the next hand)
//   start  {}                     host: start the game
//   act    {turn, action:{type, amount?}}   the seat to act; `turn` = id from `yourTurn`; amount = raise-to total
//   sitOut {on}                   cash: sit out from the next hand / come back. Sit & Go: away (auto-fold) / back
//   leave  {}                     leave the seat (cash: it opens after the hand; Sit & Go: blinded out)
//   pause  {on}                   host: pause after the current hand / resume
//   kick   {seat}                 host: remove a human player (cash, or before the start); their token is revoked
//   end    {}                     host: end the game now (standings are sent, the room closes 60 s later)
//
// SERVER -> CLIENT
//   welcome  {v, room, you:{seat, token, isHost, name, coach}, info}   to the connecting client only (seat -1 and
//            token null for spectators). Sent again when the seat changes (Sit & Go start compacts the seats, a
//            guest who leaves becomes a spectator).
//   needName {room, info}         no valid token: send `join {name}` to sit down
//   room     {info}               lobby info changed (see Room#info)
//   game     {cfg}                public game config (mode, blinds/schedule, size, names) at the start / on resume
//   hand     {number, state, resume?}   a new hand was dealt (resume: snapshot for a (re)connecting client)
//   update   {events, state}      after every change; events = new engine events (public by construction)
//   action   {rec:{seat, street, action, event}, human, auto?}   one action applied (never any bot reasoning); auto: the
//                                 room played a person's turn itself (clock, away, lost connection)
//   turn     {seat, turn, deadline, timeLeft, now}       who acts now (deadline in server ms, null = no clock)
//   yourTurn {turn, view, legal, deadline, timeLeft, now}   only to the seat to act; view = game.viewFor(seat)
//   handEnd  {record, state}      hand record redacted for the recipient (own hole cards + showdown cards only).
//                                 Sent for every finished hand, also one whose end was still being shown when the
//                                 host ended the game (then right before `gameOver`)
//   gameOver {standings, ended}   final standings (ended: the host ended the game early)
//   toast    {kind, text}         'info' | 'good' | 'warn' | 'bad'
//   pause    {paused}
//   error    {code, text, turn?}  see ERRORS; stale_turn names the turn the rejected action was for
//
// PRIVACY: every `state` is built for the recipient's seat. Other players' hole cards appear only when tabled
// (showdown or all-in run-out with two or more live players). Nothing coach-related is computed for anyone:
// state.heroHand is always null over the network (a client with `you.coach` computes its own hand label locally),
// seats[].botState (bot moods and reads, overlay material) is sent only to clients with `you.coach`, and bot
// reasoning, mixes and tags never leave the room.

import { PARAMS, BOTS, getBot } from '../bots/catalog.js';
import { DEFAULT_SCHEDULE } from '../game/session.js';

export const PROTOCOL_VERSION = 1;

export const CLIENT_TYPES = Object.freeze(['hello', 'join', 'start', 'act', 'sitOut', 'leave', 'pause', 'kick', 'end', 'music']);
export const SERVER_TYPES = Object.freeze(['welcome', 'needName', 'room', 'game', 'hand', 'update', 'action', 'turn', 'yourTurn', 'handEnd', 'gameOver', 'toast', 'pause', 'error']);
export const ACTION_TYPES = Object.freeze(['fold', 'check', 'call', 'bet', 'raise', 'allin']);
export const HOST_COMMANDS = Object.freeze(['start', 'pause', 'kick', 'end', 'music']);

/** Action-clock choices (seconds; 0 = no clock). */
export const TIMER_OPTIONS = Object.freeze([0, 15, 30, 60]);
export const DEFAULT_TIMER = 30;
export const BOT_SPEEDS = Object.freeze(['normal', 'fast']);

export const LIMITS = Object.freeze({
  maxFrame: 16 * 1024, // inbound WebSocket message (bytes): larger -> close 1009
  maxBody: 64 * 1024, // POST /api/rooms body (bytes)
  maxRooms: 100, // rooms per server
  maxSeats: 9,
  maxSpectators: 16, // per room (clients watching without a seat; those still choosing a name are not counted)
  socketsPerIp: 20,
  maxSockets: 400, // WebSockets per server
  createsPerMinute: 10, // room creations per IP
  roomsPerIp: 5, // live (not finished) rooms created from one IP
  messagesPerWindow: 60, // per socket ...
  messageWindowMs: 10_000, // ... per 10 s (excess -> error, then close 1008)
  maxBadMessages: 20, // malformed messages before the socket is closed (1008)
  nameMax: 20, // display names, in characters
});

/** Names for bot seats at a Mystery table (types hidden): a seat must not be called after its bot. */
export const NEUTRAL_NAMES = Object.freeze(['Ada', 'Ben', 'Cleo', 'Dex', 'Eva', 'Finn', 'Gus', 'Hana', 'Ivo', 'Juno', 'Kai', 'Lena', 'Milo', 'Nora', 'Otto', 'Pia', 'Rex', 'Sol', 'Tess', 'Vic']);

/** Room codes: 6 characters without look-alikes (no I, L, O, 0, 1). */
export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;

/** WebSocket close codes used by the server (4xxx = application codes). */
export const CLOSE = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  UNSUPPORTED: 1003,
  INVALID_DATA: 1007,
  POLICY: 1008, // rate limit, too many malformed messages, no hello in time
  TOO_BIG: 1009,
  ROOM_CLOSED: 4000, // the game ended or the room was cleaned up
  KICKED: 4001, // the host removed this player (token revoked)
  REPLACED: 4002, // the same seat connected again from another tab or device
  VERSION: 4003, // protocol version mismatch: reload the page
  NO_ROOM: 4004, // unknown room code
  ROOM_FULL: 4005, // no seat and no spectator place left
});

/** Error codes of `{t:'error', code, text}` with their default texts. */
export const ERRORS = Object.freeze({
  bad_message: 'That message was not understood.',
  version: 'This page is out of date: reload it.',
  no_room: 'There is no table with that code (it may have ended).',
  room_full: 'The table is full.',
  stale_turn: 'It is not your turn (or that turn has passed).',
  illegal_action: 'That action is not allowed now.',
  not_host: 'Only the host can do that.',
  not_seated: 'You do not have a seat.',
  not_allowed: 'That is not possible now.',
  already_started: 'The game has already started.',
  not_started: 'The game has not started yet.',
  not_enough_players: 'At least two players are needed.',
  already_seated: 'You already have a seat.',
  rate_limited: 'Too many messages: slow down.',
  over: 'The game is over.',
  kicked: 'The host removed you from the table.',
  replaced: 'This seat was opened in another tab or device.',
});

// ------------------------------------------------------------------ small helpers

const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const isInt = (x) => Number.isSafeInteger(x);

/**
 * Display name: trimmed, control / format / bidi characters removed (\p{C}), whitespace collapsed, at most 20
 * characters (code points, so emoji are never cut in half). Returns `fallback` when nothing is left.
 */
export function sanitizeName(raw, fallback = '') {
  if (typeof raw !== 'string') return fallback;
  let s = raw.length > 400 ? raw.slice(0, 400) : raw;
  // whitespace (tabs, newlines) first becomes a space, so "a\tb" stays two words; then the invisible characters go
  s = s.normalize('NFC').replace(/\s+/gu, ' ').replace(/\p{C}/gu, '').replace(/\s+/gu, ' ').trim();
  s = Array.from(s).slice(0, LIMITS.nameMax).join('').trim();
  return s || fallback;
}

/** Normalise a room code (case-insensitive) or return null. */
export function normalizeRoomCode(raw) {
  if (typeof raw !== 'string' || raw.length !== ROOM_CODE_LENGTH) return null;
  const s = raw.toUpperCase();
  for (const ch of s) if (!ROOM_CODE_ALPHABET.includes(ch)) return null;
  return s;
}

export const isRoomCode = (raw) => normalizeRoomCode(raw) !== null;

/** Pick a unique variant of `name` ("Ann", "Ann 2", ...) given the names already taken (case-insensitive). */
export function uniqueName(name, taken) {
  const used = new Set([...taken].map((n) => String(n).toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  for (let k = 2; k < 100; k++) {
    const suffix = ` ${k}`;
    const base = Array.from(name).slice(0, LIMITS.nameMax - suffix.length).join('').trim();
    const cand = `${base}${suffix}`;
    if (!used.has(cand.toLowerCase())) return cand;
  }
  return name;
}

// ------------------------------------------------------------------ client messages

const bad = (text) => ({ ok: false, code: 'bad_message', text });

/**
 * Validate and normalise a parsed client message. Returns { ok: true, msg } with only the known fields (fresh
 * object), or { ok: false, code: 'bad_message', text }.
 */
export function validateClientMessage(msg) {
  if (!isObj(msg)) return bad('A message must be a JSON object.');
  const t = msg.t;
  if (typeof t !== 'string' || !CLIENT_TYPES.includes(t)) return bad('Unknown message type.');
  switch (t) {
    case 'hello': {
      if (!isInt(msg.v)) return bad('hello needs a protocol version v.');
      const room = normalizeRoomCode(msg.room);
      if (!room) return bad('hello needs a valid room code.');
      const out = { t, v: msg.v, room };
      if (msg.token !== undefined && msg.token !== null) {
        if (typeof msg.token !== 'string' || msg.token.length > 64) return bad('Invalid token.');
        out.token = msg.token;
      }
      return { ok: true, msg: out };
    }
    case 'join': {
      if (msg.name !== undefined && (typeof msg.name !== 'string' || msg.name.length > 400)) return bad('Invalid name.');
      return { ok: true, msg: { t, name: typeof msg.name === 'string' ? msg.name : '' } };
    }
    case 'act': {
      if (!isInt(msg.turn) || msg.turn < 0) return bad('act needs the turn id from yourTurn.');
      const a = msg.action;
      if (!isObj(a) || typeof a.type !== 'string' || !ACTION_TYPES.includes(a.type)) return bad('Unknown action.');
      const action = { type: a.type };
      if (a.type === 'bet' || a.type === 'raise') {
        if (!isInt(a.amount) || a.amount <= 0) return bad('A bet or raise needs a whole-chip amount (the raise-to total).');
        action.amount = a.amount;
      }
      return { ok: true, msg: { t, turn: msg.turn, action } };
    }
    case 'music': {
      const action = msg.action ?? 'play';
      if (action === 'share') {
        if (msg.track === null) return { ok: true, msg: { t, action, track: null } };
        const { id, title, artist } = msg.track || {};
        const valid = (v, max) => typeof v === 'string' && v.trim() && v.length <= max && !/[\x00-\x1f]/.test(v);
        if (!isInt(id) || id <= 0 || !valid(title, 120) || !valid(artist, 100)) return bad('Invalid song link.');
        return { ok: true, msg: { t, action, track: { id, title, artist } } };
      }
      if (action === 'next' || action === 'clear') return { ok: true, msg: { t, action } };
      if (action !== 'play' && action !== 'add') return bad('Unknown music action.');
      if (action === 'play' && msg.track === null) return { ok: true, msg: { t, action, track: null } };
      const track = isInt(msg.track) && tracks[msg.track] ? msg.track : null;
      if (track === null) return bad('Unknown music track.');
      return { ok: true, msg: { t, action, track } };
    }
    case 'sitOut':
    case 'pause': {
      if (typeof msg.on !== 'boolean') return bad(`${t} needs on: true or false.`);
      return { ok: true, msg: { t, on: msg.on } };
    }
    case 'kick': {
      if (!isInt(msg.seat) || msg.seat < 0 || msg.seat >= LIMITS.maxSeats) return bad('kick needs a seat number.');
      return { ok: true, msg: { t, seat: msg.seat } };
    }
    default:
      // start, leave, end: no fields
      return { ok: true, msg: { t } };
  }
}

// ------------------------------------------------------------------ room creation (POST /api/rooms)

const CHIP_MAX = 1e9;
const BB_MAX = 1e6;

const toInt = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v) : NaN;
  if (typeof v === 'string' && v.trim() !== '' && v.length < 32) return Math.round(Number(v));
  return NaN;
};
const clampInt = (v, lo, hi, d) => {
  const x = toInt(v);
  return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d;
};

const PARAM_BY_KEY = new Map(PARAMS.map((p) => [p.key, p]));
const BOT_NAMES = new Set(BOTS.flatMap((b) => [b.id, b.short, b.name].filter((x) => typeof x === 'string').map((x) => x.toLowerCase())));

/** Custom-bot parameters: known keys only, numbers clamped to their slider range, choices checked. */
export function sanitizeBotParams(raw) {
  const out = {};
  if (!isObj(raw)) return out;
  for (const [k, p] of PARAM_BY_KEY) {
    if (!Object.prototype.hasOwnProperty.call(raw, k)) continue;
    const v = raw[k];
    if (Array.isArray(p.options)) {
      const hit = p.options.find((o) => o.value === v);
      if (hit) out[k] = hit.value;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = Math.min(p.max, Math.max(p.min, v));
    }
  }
  return out;
}

function sanitizeSchedule(raw) {
  if (raw === undefined || raw === null) return { schedule: DEFAULT_SCHEDULE.map((l) => [...l]) };
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 30) return { error: 'The blind schedule needs 1 to 30 levels.' };
  const out = [];
  for (const lvl of raw) {
    if (!Array.isArray(lvl) || lvl.length < 2 || lvl.length > 3) return { error: 'Each blind level is [small blind, big blind, ante].' };
    const [sb, bb, ante = 0] = lvl;
    if (![sb, bb, ante].every(isInt)) return { error: 'Blind levels must be whole chips.' };
    if (bb < 2 || bb > BB_MAX || sb < 1 || sb >= bb || ante < 0 || ante > bb) return { error: 'Each level needs 1 <= small blind < big blind <= 1,000,000 and 0 <= ante <= big blind.' };
    const prev = out[out.length - 1];
    if (prev && (sb < prev[0] || bb < prev[1] || ante < prev[2])) return { error: 'Blind levels must not decrease.' };
    out.push([sb, bb, ante]);
  }
  return { schedule: out };
}

const fail = (text) => ({ ok: false, error: 'bad_cfg', text });

/**
 * Sanitise a room-creation request { name, cfg, options } from an untrusted client.
 *   cfg     the lobby's Session cfg: mode 'cash' | 'tournament', seats (2-9) with exactly one host seat
 *           {human:true}, at least one friend seat {open:true}, and bot seats {name, botId, stack?, maxStack?} or
 *           {name, botId, bot:{base, params, name}, stack?, maxStack?} (cash only: stack = the bot's own buy-in,
 *           maxStack = its cash-out cap); blinds / ante / stacks / schedule / handsPerLevel / autoRebuy.
 *   options { timer: 0|15|30|60, guestCoach, hideBotTypes, botSpeed: 'normal'|'fast' }
 * Returns { ok: true, hostName, hostSeat, cfg, options } or { ok: false, error: 'bad_cfg', text }.
 * Nothing the client sends is trusted: unknown fields are dropped, numbers are clamped, the seed is ignored (the
 * server picks its own), resetStacks is off and the deck is shuffled with a cryptographic RNG by the room.
 */
export function sanitizeRoomRequest(body) {
  if (!isObj(body)) return fail('The request must be a JSON object.');
  const raw = body.cfg;
  if (!isObj(raw)) return fail('cfg is missing.');
  const mode = raw.mode === undefined ? 'cash' : raw.mode;
  if (mode !== 'cash' && mode !== 'tournament') return fail('Multiplayer supports cash games and Sit & Go tournaments.');
  if (!Array.isArray(raw.seats) || raw.seats.length < 2 || raw.seats.length > LIMITS.maxSeats) return fail('A table has 2 to 9 seats.');

  const hostName = sanitizeName(body.name, 'Host');
  const o = isObj(body.options) ? body.options : {};
  const hideBotTypes = o.hideBotTypes === true;
  const seats = [];
  let hostSeat = -1;
  let open = 0;
  for (let i = 0; i < raw.seats.length; i++) {
    const s = raw.seats[i];
    if (!isObj(s)) return fail(`Seat ${i + 1} is not valid.`);
    if (s.human === true) {
      if (hostSeat >= 0) return fail('Exactly one seat is yours (the host).');
      hostSeat = i;
      seats.push({ human: true, name: hostName });
      continue;
    }
    if (s.open === true) {
      open++;
      seats.push({ open: true });
      continue;
    }
    const custom = isObj(s.bot) ? s.bot : null;
    const botId = typeof s.botId === 'string' && getBot(s.botId) ? s.botId : null;
    const seat = {};
    if (custom) {
      const base = typeof custom.base === 'string' && getBot(custom.base) ? custom.base : botId || 'abc';
      const def = getBot(base);
      seat.botId = base;
      seat.bot = { base, params: sanitizeBotParams(custom.params), name: sanitizeName(custom.name, `${def.name} (custom)`) };
    } else seat.botId = botId || 'abc';
    const def = getBot(seat.botId);
    seat.name = sanitizeName(s.name, hideBotTypes ? '' : seat.bot ? seat.bot.name : def.short || def.name);
    // Mystery: a seat named after a bot (the lobby's default names) would give the type away
    if (hideBotTypes && (!seat.name || BOT_NAMES.has(seat.name.toLowerCase()) || (seat.bot && seat.name.toLowerCase() === seat.bot.name.toLowerCase()))) seat.name = '';
    if (mode === 'cash' && s.stack !== undefined && s.stack !== null) {
      const st = toInt(s.stack);
      if (Number.isFinite(st) && st > 0) seat.stack = Math.min(CHIP_MAX, st);
      // a short buy-in bot's cash-out cap (with auto-rebuy the room cashes it out above this, back to its stack):
      // a finite number of chips (rounded, at most CHIP_MAX), only with a stack and above it
      const cap = toInt(s.maxStack);
      if (seat.stack && Number.isFinite(cap) && Math.min(CHIP_MAX, cap) > seat.stack) seat.maxStack = Math.min(CHIP_MAX, cap);
    }
    seats.push(seat);
  }
  if (hostSeat < 0) return fail('One seat must be yours (the host).');
  if (open < 1) return fail('Leave at least one seat open for a friend.');

  // neutral names for unnamed Mystery seats, then unique names (the host keeps theirs)
  const taken = [hostName];
  const named = new Set([hostName.toLowerCase(), ...seats.filter((s) => s.name).map((s) => s.name.toLowerCase())]);
  const neutral = NEUTRAL_NAMES.filter((n) => !named.has(n.toLowerCase()));
  let k = 0;
  for (const s of seats) {
    if (s.human || s.open) continue;
    if (!s.name) s.name = neutral[k++ % neutral.length];
    s.name = uniqueName(s.name, taken);
    taken.push(s.name);
  }

  const cfg = { mode, seats };
  if (mode === 'cash') {
    const bb = clampInt(raw.bigBlind, 2, BB_MAX, 2);
    cfg.bigBlind = bb;
    cfg.smallBlind = clampInt(raw.smallBlind, 1, bb - 1, Math.max(1, Math.floor(bb / 2)));
    cfg.ante = clampInt(raw.ante, 0, bb, 0);
    cfg.anteType = raw.anteType === 'bb' ? 'bb' : 'classic';
    cfg.startingStack = clampInt(raw.startingStack, 1, CHIP_MAX, 100 * bb);
  } else {
    const { schedule, error } = sanitizeSchedule(raw.schedule);
    if (error) return fail(error);
    cfg.schedule = schedule;
    [cfg.smallBlind, cfg.bigBlind, cfg.ante] = schedule[0];
    cfg.anteType = raw.anteType === 'bb' ? 'bb' : 'classic';
    cfg.handsPerLevel = clampInt(raw.handsPerLevel, 1, 100, 10);
    cfg.startingStack = clampInt(raw.startingStack, 1, CHIP_MAX, 1500);
  }

  const options = {
    timer: TIMER_OPTIONS.includes(o.timer) ? o.timer : DEFAULT_TIMER,
    guestCoach: o.guestCoach === true,
    hideBotTypes,
    botSpeed: BOT_SPEEDS.includes(o.botSpeed) ? o.botSpeed : 'normal',
    // cash: refill busted stacks between hands (the lobby's "Auto-rebuy"); never in a Sit & Go
    autoRebuy: mode === 'cash' ? (typeof raw.autoRebuy === 'boolean' ? raw.autoRebuy : o.autoRebuy !== false) : false,
  };
  return { ok: true, hostName, hostSeat, cfg, options };
}
