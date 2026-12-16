// Persistent UI settings and small saved objects (last table setup, custom bots, session summaries).
// localStorage can be missing or throw (private mode, blocked storage, previews): every access is wrapped and the
// app works with defaults when storage is unavailable.

const PREFIX = 'pokersim.v2.';

export const DEFAULT_SETTINGS = {
  theme: 'auto', // 'auto' | 'dark' | 'light'
  fourColor: false, // four-colour deck
  sound: true,
  volume: 0.6,
  speed: 'normal', // 'realistic' | 'normal' | 'fast' | 'instant'
  autoDeal: true,
  autoDealDelay: 1500, // ms (showdowns add a little more)
  units: 'bb', // 'bb' | 'chips': how amounts are shown
  animations: 'full', // 'full' | 'reduced' | 'off' (prefers-reduced-motion forces at most 'reduced')
  showHandStrength: true, // label under the hero's cards ("Top pair, good kicker")
  hud: false, // on-table HUD layer (key H): seat stat badges, glance line, grade toasts, all-in equities
  hideBotTypes: false, // blind practice: hide bot style tags until the session ends
  overlayOpen: false,
  overlayTab: 'spot', // 'spot' | 'ranges' | 'players' | 'review' | 'session' | 'tournament'
  followTurn: true, // overlay jumps to Spot on the hero's turn
  coachTiming: 'live', // 'live' | 'afterAct' | 'afterHand' | 'off': when the coach's recommendation is shown
  assistPreset: 'clean', // 'clean' | 'guided' | 'learning' | 'exam' | 'custom'
  coachMode: 'balanced', // 'balanced' | 'exploit'
  lambda: 0.7, // exploit strength (coach exploit view)
  grading: true,
  mistakeAlerts: 'mistake', // 'off' | 'inaccuracy' | 'mistake' | 'blunder'
  pauseOnMistake: false,
  showBotCards: null, // null = only when spectating, true = always, false = never
  allowUndo: true, // take-backs (off in Exam mode)
  fastFold: false,
  autoReviewOnMistake: false, // open the Review tab after a hand with a mistake/blunder
  feltColor: 'green', // 'green' | 'navy' | 'burgundy' | 'charcoal'
  cardBack: 'classic', // 'classic' | 'blue' | 'red'
  largeCards: false,
  showKeyHints: true, // key letters on buttons
  turnChime: true,
  confirmBets: false, // require Enter to confirm bets/raises
  retryNewRunout: true, // take-backs reshuffle the undealt cards, so a retry cannot peek at the next cards
  revealFoldedInReview: true, // after a hand, Review shows folded hole cards too (off in Exam / Mystery)
};

/**
 * localStorage, or null when the browser has none or blocks it. No write test: a full storage can still be read.
 * `session`: sessionStorage instead (this tab only). It can still be written when localStorage is full.
 */
function storage(session = false) {
  try {
    return (session ? globalThis.sessionStorage : globalThis.localStorage) || null;
  } catch {
    return null;
  }
}

export function load(key, fallback = null, { session = false } = {}) {
  const s = storage(session);
  if (!s) return fallback;
  try {
    const raw = s.getItem(PREFIX + key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** Returns false when the value could not be saved (storage full, blocked or missing): the caller decides what then. */
export function save(key, value, { session = false } = {}) {
  const s = storage(session);
  if (!s) return false;
  try {
    s.setItem(PREFIX + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function remove(key, { session = false } = {}) {
  const s = storage(session);
  if (!s) return;
  try {
    s.removeItem(PREFIX + key);
  } catch {
    /* ignore */
  }
}

/** The values each choice setting may take (anything else found in storage falls back to the default). */
export const SETTING_CHOICES = {
  theme: ['auto', 'dark', 'light'],
  speed: ['realistic', 'normal', 'fast', 'instant'],
  units: ['bb', 'chips'],
  animations: ['full', 'reduced', 'off'],
  overlayTab: ['spot', 'ranges', 'players', 'review', 'session', 'tournament'],
  coachTiming: ['live', 'afterAct', 'afterHand', 'off'],
  assistPreset: ['clean', 'guided', 'learning', 'exam', 'custom'],
  coachMode: ['balanced', 'exploit'],
  mistakeAlerts: ['off', 'inaccuracy', 'mistake', 'blunder'],
  feltColor: ['green', 'navy', 'burgundy', 'charcoal'],
  cardBack: ['classic', 'blue', 'red'],
};
/** Number settings and their limits. */
export const SETTING_LIMITS = { volume: [0, 1], lambda: [0, 1], autoDealDelay: [0, 10000] };

/**
 * One stored setting, checked: the value to use, or undefined to keep the default. Storage is edited by hand, kept
 * from older versions or damaged, so a value counts only when it has the default's type and is one the app knows.
 */
export function validSetting(key, v) {
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) return undefined; // own keys only ('__proto__' is not a setting)
  const d = DEFAULT_SETTINGS[key];
  if (d === null) return v === null || typeof v === 'boolean' ? v : undefined; // showBotCards: null | true | false
  if (typeof v !== typeof d) return undefined;
  if (SETTING_CHOICES[key]) return SETTING_CHOICES[key].includes(v) ? v : undefined;
  if (typeof d === 'number') {
    if (!Number.isFinite(v)) return undefined;
    const lim = SETTING_LIMITS[key];
    return lim ? Math.min(lim[1], Math.max(lim[0], v)) : v;
  }
  return v;
}

/** Settings = defaults merged with what was saved (unknown keys dropped, wrong types and unknown values ignored). */
export function loadSettings() {
  const raw = load('settings', null);
  const saved = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { ...DEFAULT_SETTINGS };
  for (const [k, v] of Object.entries(saved)) {
    const ok = validSetting(k, v);
    if (ok !== undefined) out[k] = ok;
  }
  return out;
}

export function saveSettings(settings) {
  const out = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) out[k] = settings[k];
  return save('settings', out);
}
