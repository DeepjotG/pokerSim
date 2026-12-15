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

function storage() {
  try {
    const s = globalThis.localStorage;
    if (!s) return null;
    const k = `${PREFIX}probe`;
    s.setItem(k, '1');
    s.removeItem(k);
    return s;
  } catch {
    return null;
  }
}

export function load(key, fallback = null) {
  const s = storage();
  if (!s) return fallback;
  try {
    const raw = s.getItem(PREFIX + key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function save(key, value) {
  const s = storage();
  if (!s) return false;
  try {
    s.setItem(PREFIX + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

export function remove(key) {
  const s = storage();
  if (!s) return;
  try {
    s.removeItem(PREFIX + key);
  } catch {
    /* ignore */
  }
}

/** Settings = defaults merged with what was saved (unknown keys dropped, wrong types ignored). */
export function loadSettings() {
  const raw = load('settings', null);
  const saved = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { ...DEFAULT_SETTINGS };
  for (const [k, v] of Object.entries(saved)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, k)) continue; // own keys only ('__proto__' is not a setting)
    const d = DEFAULT_SETTINGS[k];
    if (d === null || v === null || typeof v === typeof d) out[k] = v;
  }
  return out;
}

export function saveSettings(settings) {
  const out = {};
  for (const k of Object.keys(DEFAULT_SETTINGS)) out[k] = settings[k];
  return save('settings', out);
}
