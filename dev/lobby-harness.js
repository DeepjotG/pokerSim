// Dev harness for the lobby (dev/lobby.html): mounts it like app.js will, and on Sit down / Quick play shows the
// produced game as JSON in <pre id="started">, after checking it: a Session is built with the bridge's bot factory
// and a few hands are dealt and played to the end (the human seat checks or calls small bets, else folds).
// window.lobbyHarness exposes the pieces to scripts/ui-lobby-check.js.

import { mountLobby, quickGame, buildGame } from '../src/ui/lobby.js';
import { Session } from '../src/game/session.js';
import { createBot, BOTS } from '../src/ui/bridge.js';
import { DEFAULT_SETTINGS } from '../src/ui/store.js';

const $ = (s) => document.querySelector(s);
const panel = $('#harness');
const out = $('#started');
const status = $('#started-status');
let settings = { ...DEFAULT_SETTINGS };
let lastGame = null;

/** Build a Session from the cfg and play `hands` hands to the end; returns a summary or throws. */
export function validateGame(game, hands = 3) {
  const cfg = game.session;
  const s = new Session(cfg, { botFactory: createBot });
  const total0 = s.game.players.reduce((a, p) => a + p.stack, 0);
  let played = 0;
  for (let h = 0; h < hands && !s.over; h++) {
    s.startHand();
    let guard = 0;
    while (!s.isHandOver() && guard++ < 500) {
      if (s.isHumanTurn()) {
        const L = s.game.viewFor(s.hero).legal;
        if (L.canCheck) s.humanAct({ type: 'check' });
        else if (L.toCall > 0 && L.toCall <= 4 * s.bigBlind) s.humanAct({ type: 'call' });
        else s.humanAct({ type: 'fold' });
      } else s.runBots(50);
    }
    if (!s.isHandOver()) throw new Error(`hand ${h + 1} did not finish`);
    played++;
  }
  const total = s.game.players.reduce((a, p) => a + p.stack, 0);
  const rebuys = cfg.mode !== 'tournament';
  if (!rebuys && total !== total0) throw new Error(`chips not conserved: ${total0} -> ${total}`);
  return {
    seats: cfg.seats.length,
    hero: s.hero,
    hands: played,
    mode: s.mode,
    bigBlind: s.bigBlind,
    stacks: s.game.players.map((p) => p.stack),
  };
}

function show(game) {
  lastGame = game;
  let valid = false;
  let report;
  try {
    report = validateGame(game);
    valid = true;
  } catch (err) {
    report = { error: String(err && err.stack ? err.stack : err) };
    console.error('[harness] invalid game:', err);
  }
  out.dataset.valid = String(valid);
  status.dataset.valid = String(valid);
  status.textContent = `${game.label} — ${valid ? `valid: ${report.hands} hands dealt and played` : 'INVALID'}`;
  out.textContent = JSON.stringify({ label: game.label, valid, report, session: game.session, settings: game.settings }, null, 2);
  lobby.hide();
  panel.hidden = false;
  $('#back-to-lobby').focus();
}

const lobby = mountLobby($('#lobby'), {
  onStart: (game) => {
    settings = { ...settings, ...game.settings };
    show(game);
  },
  getSettings: () => settings,
  setSettings: (patch) => (settings = { ...settings, ...patch }),
  canResume: () => !!lastGame,
  onResume: () => show(lastGame),
});

$('#back-to-lobby').addEventListener('click', () => {
  panel.hidden = true;
  lobby.show(lastGame);
});

window.lobbyHarness = { lobby, quickGame, buildGame, validateGame, BOTS, getSettings: () => settings, lastGame: () => lastGame };
document.documentElement.dataset.ready = 'true';
