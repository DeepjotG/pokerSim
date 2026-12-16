// Dialogs: the Settings drawer (every option, grouped, saved through store.js by app.js), the shortcut cheat sheet,
// a confirm dialog, the game-over / Sit & Go results modal and About. Modals stack; Esc (routed by app.js) and the
// backdrop close the top-most one; Tab is trapped inside; focus returns to where it was.
//
//   mountDialogs(root, { getSettings, setSettings, controller, features, locks, actions }) -> {
//     openSettings(), openShortcuts(), confirm({ title, text, ok, cancel, danger, extra }) -> Promise<boolean | extra.value>,
//     gameOver(detail, { label, mystery }), whoWasWho({ lobby }), about(), closeTop() -> bool, isOpen(), closeAll() }
//   locks() -> { settingKey: 'why it cannot change now' } (e.g. take-backs in a non-practice Sit & Go)
//   actions = { rematch, lobby, review, watchToEnd, replayHand(handNumber), resetSettings, toast(text, kind) }
//   features = { mp, host, coach }: at a shared table the options the table decides are left out, and players
//   without the coach get no coach settings, no shortcuts for them and plain results (no practice numbers).

import { el } from './dom.js';
import { fmtNum, fmtSigned, fmtSignedAmt, gradeInfo, TIER_LABELS } from './format.js';
import { lossOf, lossIsExact } from './hud.js';
import { cheatSheet } from './keys.js';
import { PRESET_OPTIONS, DEFAULT_PRESETS, PRESET_CONTEXTS, presetLabel } from './controls.js';
import { payoutsFor } from '../game/session.js';
import { icmEquity } from '../strategy/icm.js';

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function mountDialogs(root, { getSettings, setSettings, controller = null, features = {}, locks = () => ({}), actions = {} } = {}) {
  const S = () => getSettings() || {};
  const shared = !!features.mp;
  const coachOn = features.coach !== false;
  const only = (cond, node) => (cond ? node : null);
  const stack = [];
  const call = (name, ...args) => {
    try {
      return actions[name] && actions[name](...args);
    } catch (err) {
      console.error(`[dialogs] action ${name} failed:`, err);
      return undefined;
    }
  };

  // ------------------------------------------------------------------ layer stack

  function openLayer(node, { kind = 'modal', label = '', onClose = null } = {}) {
    const prevFocus = document.activeElement;
    const backdrop = el(`div.backdrop${kind === 'drawer' ? '.drawer-backdrop' : ''}`);
    node.setAttribute('role', 'dialog');
    node.setAttribute('aria-modal', 'true');
    if (label) node.setAttribute('aria-label', label);
    backdrop.append(node);
    const layer = { node, backdrop, kind, closed: false };
    layer.close = (result) => {
      if (layer.closed) return;
      layer.closed = true;
      const i = stack.indexOf(layer);
      if (i >= 0) stack.splice(i, 1);
      backdrop.remove();
      if (onClose) {
        try {
          onClose(result);
        } catch (err) {
          console.error('[dialogs] onClose failed:', err);
        }
      }
      if (prevFocus && prevFocus.isConnected && typeof prevFocus.focus === 'function') prevFocus.focus({ preventScroll: true });
    };
    backdrop.addEventListener('pointerdown', (e) => {
      if (e.target === backdrop) layer.close(false);
    });
    node.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const f = [...node.querySelectorAll(FOCUSABLE)].filter((x) => x.offsetParent !== null || x === document.activeElement);
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });
    root.append(backdrop);
    stack.push(layer);
    const auto = node.querySelector('[data-autofocus]') || node.querySelector(FOCUSABLE);
    setTimeout(() => (auto || node).focus({ preventScroll: true }), 0);
    if (!auto) node.tabIndex = -1;
    return layer;
  }

  function head(title, layerRef, sub = null) {
    return el(
      'div.modal-head',
      {},
      el('div', {}, el('h2', {}, title), sub ? el('p.muted.modal-sub', {}, sub) : null),
      el('button.modal-close', { type: 'button', 'aria-label': 'Close', onclick: () => layerRef.layer && layerRef.layer.close(false) }, '×'),
    );
  }

  // ------------------------------------------------------------------ confirm

  function confirm({ title = 'Are you sure?', text = '', ok = 'OK', cancel = 'Cancel', danger = false, extra = null } = {}) {
    return new Promise((resolve) => {
      const ref = {};
      const okBtn = el(`button.btn${danger ? '.danger' : '.primary'}`, { type: 'button', 'data-autofocus': '', onclick: () => ref.layer.close(true) }, ok);
      // extra = { label, value }: a third choice; the promise then resolves to its value
      const extraBtn = extra && extra.label ? el('button.btn', { type: 'button', onclick: () => ref.layer.close(extra.value) }, extra.label) : null;
      const node = el('div.modal.confirm', {}, head(title, ref), text ? el('p.confirm-text', {}, text) : null, el('div.modal-actions', {}, el('button.btn', { type: 'button', onclick: () => ref.layer.close(false) }, cancel), extraBtn, okBtn));
      ref.layer = openLayer(node, { label: title, onClose: (r) => resolve(r === true || (extraBtn && r === extra.value) ? r : false) });
    });
  }

  // ------------------------------------------------------------------ Mystery reveal

  /** Table of who was who (Mystery mode), or null when there is no bot to show. */
  function whoTable(s) {
    const rows = whoWasWho(s);
    if (!rows.length) return null;
    const tb = el('tbody');
    for (const r of rows) tb.append(el('tr', {}, el('td', {}, r.name), el('td', {}, r.bot), el('td', {}, [r.tier, r.style].filter(Boolean).join(' · '))));
    return el('table.standings.who-was-who', {}, el('thead', {}, el('tr', {}, el('th', {}, 'Player'), el('th', {}, 'Bot'), el('th', {}, 'Type'))), tb);
  }

  /** The Mystery reveal on its own (a cash table never ends by itself). */
  function whoWasWhoDialog({ lobby = false } = {}) {
    const c = controller;
    const s = c && c.session;
    if (!s) return;
    const ref = {};
    const title = 'Who was who';
    const btns = [];
    if (lobby) btns.push(el('button.btn', { type: 'button', onclick: () => (ref.layer.close(), call('lobby')) }, 'Open the lobby'));
    btns.push(el('button.btn.primary', { type: 'button', 'data-autofocus': '', onclick: () => ref.layer.close() }, lobby ? 'Stay at this table' : 'Keep playing'));
    const node = el('div.modal.wide.results', {}, head(title, ref, 'Mystery table: the bots behind the names. Their types now show at the table, in the HUD and in the overlay.'), whoTable(s) || el('p.muted', {}, 'No bots at this table.'), el('div.modal-actions', {}, ...btns));
    ref.layer = openLayer(node, { label: title });
  }

  // ------------------------------------------------------------------ shortcuts / about

  function openShortcuts() {
    const ref = {};
    const drill = !!(controller && controller.session && controller.session.mode === 'pushfold');
    const omit = shared ? ['skip', 'undo', 'slower', 'newGame', 'rpPrev', 'rpPrevStreet', 'rpStart', 'rpPlay', 'rpExit', ...(features.host ? [] : ['pause']), ...(coachOn ? [] : ['overlay', 'hud', 'hint', 'tab'])] : [];
    const node = el('div.modal.wide.keys-modal', {}, head('Keyboard shortcuts', ref), cheatSheet({ drill, omit }));
    ref.layer = openLayer(node, { label: 'Keyboard shortcuts' });
  }

  function about() {
    const ref = {};
    const node = el(
      'div.modal.about',
      {},
      head('About PokerSim', ref),
      el('p', {}, 'A No-Limit Hold’em practice table: play against bots with very different styles, then switch on the Coach & Stats overlay (O) to see the numbers behind each spot and the coach’s view of your decisions.'),
      el('p', {}, 'The coach and most bots use approximations (range estimates, Monte Carlo equity, simplified game trees); only push/fold spots are solved exactly, and they say so. Treat every “est.” as an estimate.'),
      shared
        ? el('p', {}, 'At a shared table the host’s computer deals and checks every action; each player only ever receives their own cards. The coach runs in your own browser and nothing about it is sent to anyone.')
        : el('p', {}, 'Everything runs in this browser: no account, no network calls. Settings, custom bots and starred hands are saved locally.'),
      el('div.modal-actions', {}, el('button.btn', { type: 'button', onclick: () => (ref.layer.close(), openShortcuts()) }, 'Keyboard shortcuts'), el('button.btn.primary', { type: 'button', 'data-autofocus': '', onclick: () => ref.layer.close() }, 'Close')),
    );
    ref.layer = openLayer(node, { label: 'About PokerSim' });
  }

  // ------------------------------------------------------------------ settings drawer

  let settingsLayer = null;
  const refreshers = [];

  function openSettings() {
    if (settingsLayer && !settingsLayer.closed) {
      settingsLayer.node.focus();
      return;
    }
    refreshers.length = 0;
    const ref = {};
    const body = el('div.drawer-body');
    const node = el('div.drawer.settings', {}, el('div.drawer-head', {}, el('h2', {}, 'Settings'), el('button.modal-close', { type: 'button', 'aria-label': 'Close settings', onclick: () => ref.layer.close() }, '×')), body);
    buildSettings(body);
    ref.layer = openLayer(node, { kind: 'drawer', label: 'Settings', onClose: () => (settingsLayer = null) });
    settingsLayer = ref.layer;
  }

  function refreshSettings() {
    for (const f of refreshers) {
      try {
        f();
      } catch (err) {
        console.error('[dialogs] settings refresh failed:', err);
      }
    }
  }

  function set(patch) {
    try {
      setSettings(patch);
    } catch (err) {
      console.error('[dialogs] setSettings failed:', err);
    }
    refreshSettings();
  }

  function row(label, sub, control, { stackRow = false, id = null } = {}) {
    const lab = el('span.set-label', id ? { id } : {}, label, sub ? el('small', {}, sub) : null);
    return el(`div.set-row${stackRow ? '.stack' : ''}`, {}, lab, control);
  }

  let uid = 0;
  function seg(key, options, { label = '', lockKey = key } = {}) {
    const wrap = el('div.seg', { role: 'radiogroup', 'aria-label': label });
    const btns = options.map((o) => {
      const b = el('button', { type: 'button', role: 'radio', title: o.title || null }, o.label);
      b.addEventListener('click', () => set({ [key]: o.value }));
      wrap.append(b);
      return [o.value, b];
    });
    refreshers.push(() => {
      const v = S()[key];
      const why = (locks() || {})[lockKey];
      for (const [val, b] of btns) {
        const on = val === v;
        b.setAttribute('aria-pressed', String(on));
        b.setAttribute('aria-checked', String(on));
        b.disabled = !!why;
      }
      wrap.title = why || '';
    });
    return wrap;
  }

  function sw(key, label, { get = null, put = null, lockKey = key } = {}) {
    const b = el('button.switch', { type: 'button', role: 'switch', 'aria-label': label });
    b.addEventListener('click', () => {
      const cur = get ? get(S()) : !!S()[key];
      set(put ? put(!cur) : { [key]: !cur });
    });
    refreshers.push(() => {
      const cur = get ? get(S()) : !!S()[key];
      b.setAttribute('aria-checked', String(!!cur));
      const why = (locks() || {})[lockKey];
      b.disabled = !!why;
      b.title = why || '';
    });
    return b;
  }

  function group(title, ...rows) {
    return el('section.set-group', { 'aria-label': title }, el('h3', {}, title), ...rows);
  }

  function lockNote(key) {
    const n = el('p.set-lock');
    refreshers.push(() => {
      const why = (locks() || {})[key];
      n.textContent = why || '';
      n.hidden = !why;
    });
    return n;
  }

  function buildSettings(body) {
    // ---- gameplay
    body.append(
      group(
        'Gameplay',
        only(shared, el('p.set-note', {}, 'Speed and dealing are set by the table.')),
        only(!shared, row('Bot speed', 'Realistic varies the think time. Only bots with timing tells take longer or shorter with their cards.', seg('speed', [
          { value: 'realistic', label: 'Realistic' },
          { value: 'normal', label: 'Normal' },
          { value: 'fast', label: 'Fast' },
          { value: 'instant', label: 'Instant' },
        ], { label: 'Bot speed' }), { stackRow: true })),
        only(!shared, row('Deal the next hand automatically', null, sw('autoDeal', 'Auto-deal'))),
        only(!shared, row('Auto-deal delay', null, seg('autoDealDelay', [
          { value: 1000, label: '1 s' },
          { value: 1500, label: '1.5 s' },
          { value: 2500, label: '2.5 s' },
          { value: 4000, label: '4 s' },
        ], { label: 'Auto-deal delay' }))),
        only(!shared, row('Pause after a mistake', 'Hold the next deal after a hand with a mistake or blunder.', sw('pauseOnMistake', 'Pause after a mistake'))),
        only(!shared, row('Fast-fold', 'Folding finishes the hand instantly and deals the next one.', sw('fastFold', 'Fast-fold'))),
        row('Confirm bets with Enter', 'R or a click arms the bet; Enter (or a second click) sends it.', sw('confirmBets', 'Confirm bets with Enter')),
        row('Allow folding when checking is free', 'Off: F does nothing when you can check.', sw('allowFreeFold', 'Allow folding when checking is free')),
      ),
    );
    // ---- table
    const felt = el('div.swatches', { role: 'radiogroup', 'aria-label': 'Felt colour' });
    const feltOpts = [
      ['green', 'Green', '#1f6b45'],
      ['navy', 'Navy', '#1f3f6b'],
      ['burgundy', 'Burgundy', '#6b1f33'],
      ['charcoal', 'Charcoal', '#33383d'],
    ];
    const feltBtns = feltOpts.map(([v, label, c]) => {
      const b = el('button.swatch', { type: 'button', role: 'radio', 'aria-label': label, title: label, style: { background: c } });
      b.addEventListener('click', () => set({ feltColor: v }));
      felt.append(b);
      return [v, b];
    });
    refreshers.push(() => feltBtns.forEach(([v, b]) => b.setAttribute('aria-pressed', String(S().feltColor === v))));
    const back = el('div.swatches', { role: 'radiogroup', 'aria-label': 'Card back' });
    const backOpts = [
      ['classic', 'Classic', 'linear-gradient(135deg,#7a1f2b,#3d1016)'],
      ['blue', 'Blue', 'linear-gradient(135deg,#1f4f8f,#0f2547)'],
      ['red', 'Red', 'linear-gradient(135deg,#b3262e,#5e1015)'],
    ];
    const backBtns = backOpts.map(([v, label, c]) => {
      const b = el('button.swatch.back', { type: 'button', role: 'radio', 'aria-label': label, title: label, style: { background: c } });
      b.addEventListener('click', () => set({ cardBack: v }));
      back.append(b);
      return [v, b];
    });
    refreshers.push(() => backBtns.forEach(([v, b]) => b.setAttribute('aria-pressed', String(S().cardBack === v))));
    body.append(
      group(
        'Table',
        row('Theme', null, seg('theme', [
          { value: 'auto', label: 'Auto' },
          { value: 'dark', label: 'Dark' },
          { value: 'light', label: 'Light' },
        ], { label: 'Theme' })),
        row('Felt colour', null, felt),
        row('Card back', null, back),
        row('Four-colour deck', 'Diamonds blue, clubs green.', sw('fourColor', 'Four-colour deck')),
        row('Large cards', null, sw('largeCards', 'Large cards')),
        row('Amounts in', null, seg('units', [
          { value: 'bb', label: 'Big blinds' },
          { value: 'chips', label: 'Chips' },
        ], { label: 'Amounts in' })),
        row('Animations', 'Your system’s reduced-motion setting caps this at Reduced.', seg('animations', [
          { value: 'full', label: 'Full' },
          { value: 'reduced', label: 'Reduced' },
          { value: 'off', label: 'Off' },
        ], { label: 'Animations' }), { stackRow: true }),
        only(coachOn, row('Hand-strength label', '“Top pair, good kicker” under your cards.', sw('showHandStrength', 'Hand-strength label'))),
        row('Position chips', 'BTN / SB / BB / UTG… on every seat.', sw('positionChips', 'Position chips')),
        row('Key hints on buttons', null, sw('showKeyHints', 'Key hints on buttons')),
      ),
    );
    // ---- coach & HUD (players without the coach: none of it)
    if (coachOn) body.append(
      group(
        'Coach & HUD',
        row('Coach timing', 'When the overlay shows the coach’s recommendation.', seg('coachTiming', [
          { value: 'live', label: 'Live' },
          { value: 'afterAct', label: 'After I act' },
          { value: 'afterHand', label: 'After the hand' },
          { value: 'off', label: 'Off' },
        ], { label: 'Coach timing' }), { stackRow: true }),
        lockNote('coachTiming'),
        row('Coach lens', 'Exploit adjusts to what the bots have shown.', seg('coachMode', [
          { value: 'balanced', label: 'Balanced' },
          { value: 'exploit', label: 'Exploit' },
        ], { label: 'Coach lens' })),
        row('HUD layer (H)', 'Seat stats, glance line, grade toasts.', sw('hud', 'HUD layer')),
        row('All-in equity badges', 'Each player’s chance to win during an all-in run-out.', sw('allinEquity', 'All-in equity badges')),
        row('Mistake alerts', null, seg('mistakeAlerts', [
          { value: 'off', label: 'Off' },
          { value: 'blunder', label: 'Blunders' },
          { value: 'mistake', label: 'Mistakes' },
          { value: 'inaccuracy', label: 'All' },
        ], { label: 'Mistake alerts' })),
        only(!shared, row('Take-backs (Z)', 'Undo your last decision; counted separately.', sw('allowUndo', 'Take-backs'))),
        only(!shared, lockNote('allowUndo')),
        only(!shared, row('New run-out after a take-back', 'The undealt cards are reshuffled, so a retry cannot peek.', sw('retryNewRunout', 'New run-out after a take-back'))),
        only(!shared, row('Show folded hands in Review', 'Off in Exam and Mystery tables.', sw('revealFoldedInReview', 'Show folded hands in Review'))),
        only(!shared, row('Show every card when watching bots', null, sw('showBotCards', 'Show every card when watching bots', { get: (s) => s.showBotCards !== false, put: (on) => ({ showBotCards: on ? null : false }) }))),
        row('Open Review after a mistake', null, sw('autoReviewOnMistake', 'Open Review after a mistake')),
      ),
    );
    // ---- sound
    const vol = el('input.vol', { type: 'range', min: '0', max: '100', step: '5', 'aria-label': 'Volume' });
    vol.addEventListener('input', () => set({ volume: Number(vol.value) / 100 }));
    refreshers.push(() => {
      if (document.activeElement !== vol) vol.value = String(Math.round((S().volume ?? 0.6) * 100));
      vol.disabled = !S().sound;
    });
    body.append(group('Sound', row('Sounds (M)', null, sw('sound', 'Sounds')), row('Volume', null, vol), row('Chime when it is your turn', null, sw('turnChime', 'Turn chime'))));
    // ---- bet presets
    const presetRows = Object.keys(PRESET_OPTIONS).map((ctx) => {
      const picks = el('div.preset-picks', { role: 'group', 'aria-label': PRESET_CONTEXTS[ctx] });
      const btns = PRESET_OPTIONS[ctx].map((p) => {
        const b = el('button', { type: 'button' }, presetLabel(ctx, p));
        b.addEventListener('click', () => {
          const cur = currentPresets(ctx);
          const has = cur.some((x) => x === p);
          let next = has ? cur.filter((x) => x !== p) : [...cur, p];
          if (!next.length) return;
          if (next.length > 6) {
            call('toast', 'At most 6 presets per spot.', 'info');
            return;
          }
          next = PRESET_OPTIONS[ctx].filter((x) => next.includes(x));
          set({ betPresets: { ...(S().betPresets || {}), [ctx]: next } });
        });
        picks.append(b);
        return [p, b];
      });
      refreshers.push(() => {
        const cur = currentPresets(ctx);
        for (const [p, b] of btns) b.setAttribute('aria-pressed', String(cur.includes(p)));
      });
      return row(PRESET_CONTEXTS[ctx], null, picks, { stackRow: true });
    });
    body.append(
      group(
        'Bet size presets',
        el('p.set-note', {}, 'Up to 6 chips per spot (keys 1–6), plus Min and All-in.'),
        ...presetRows,
        el('div.set-row', {}, el('span'), el('button.btn.small', { type: 'button', onclick: () => set({ betPresets: null }) }, 'Reset presets')),
      ),
    );
    // ---- keys + data
    body.append(
      group('Keyboard', row('Every action has a key.', 'Press ? at any time.', el('button.btn.small', { type: 'button', onclick: () => openShortcuts() }, 'Show shortcuts'))),
      group(
        'Reset',
        row('Restore every setting to its default', 'Custom bots, starred hands and notes are kept.', el('button.btn.small.danger', {
          type: 'button',
          onclick: async () => {
            if (await confirm({ title: 'Reset all settings?', text: 'Every option in this panel goes back to its default.', ok: 'Reset', danger: true })) {
              call('resetSettings');
              refreshSettings();
            }
          },
        }, 'Reset')),
      ),
    );
    refreshSettings();
  }

  function currentPresets(ctx) {
    const bp = S().betPresets;
    return (bp && Array.isArray(bp[ctx]) && bp[ctx].length ? bp[ctx] : DEFAULT_PRESETS[ctx]).slice();
  }

  // ------------------------------------------------------------------ game over / results

  function gameOver(detail = {}, { label = '', mystery = false } = {}) {
    const c = controller;
    const s = c && c.session;
    if (!s) return;
    const ref = {};
    const hero = s.hero;
    const n = s.game.players.length;
    const standings = detail.standings || (s.mode === 'tournament' ? s.standings() : []);
    const heroPlace = detail.heroPlace ?? (standings.find((x) => x.seat === hero) || {}).place ?? null;
    const tourney = s.mode === 'tournament';
    const finished = tourney ? standings.some((x) => x.place === 1) : true;
    const pays = payoutsFor(n);
    const stats = practiceSummary(c);
    const rows = [];
    let title;
    let sub = label || '';
    const placeEl = (p) => el(`div.results-place${p === 1 ? '.gold' : p === 2 ? '.silver' : p === 3 ? '.bronze' : ''}`, { 'aria-hidden': 'true' }, p ? ordinal(p) : '–');

    if (tourney && hero >= 0) {
      const prize = heroPlace ? pays[heroPlace - 1] || 0 : 0;
      title = heroPlace === 1 ? 'You won the Sit & Go' : heroPlace ? `You finished ${ordinal(heroPlace)}` : 'Sit & Go over';
      const start = startIcm(s);
      const line = prize > 0 ? `Prize: ${Math.round(prize * 100)}% of the pool.` : `No prize: ${pays.length === 1 ? 'only 1st is paid' : `the top ${pays.length} are paid`}.`;
      rows.push(
        el(
          'div.results-hero',
          {},
          placeEl(heroPlace),
          el(
            'div',
            {},
            el('p.results-line', {}, line),
            start != null ? el('p.muted', {}, `ICM: you started with ${Math.round(start * 100)}% of the prize pool in equity and finished with ${Math.round(prize * 100)}%.`) : null,
            !finished ? el('p.muted', {}, `${n - s.places.length} player${n - s.places.length === 1 ? '' : 's'} still in.`) : null,
          ),
        ),
      );
    } else if (tourney) {
      const w = standings.find((x) => x.place === 1);
      title = w ? `${w.name} wins the Sit & Go` : 'Sit & Go over';
    } else if (shared) {
      title = 'Game over';
    } else {
      title = hero >= 0 && s.game.players[hero].stack <= 0 ? 'You are out of chips' : 'Session over';
    }
    if (shared && detail.ended) sub = `${sub ? `${sub} · ` : ''}Ended by the host${tourney ? '. Players still in are placed by chips.' : ''}`;
    const meRow = standings.find((x) => x.seat === hero);

    // stats tiles
    const tiles = [];
    tiles.push(...handTiles(s));
    if (hero >= 0 && s.tracker && typeof s.tracker.winrate === 'function') {
      try {
        const wr = s.tracker.winrate(hero);
        if (tourney) tiles.push(tile('Chip result', fmtSignedAmt(s.game.players[hero].stack - (s.initialStacks ? s.initialStacks[hero] : 0), { bb: s.game.bigBlind, units: 'chips' })));
        else if (shared && meRow && Number.isFinite(meRow.net)) tiles.push(tile('Result', fmtSignedAmt(meRow.net, { bb: s.game.bigBlind, units: S().units }), meRow.net > 0 ? 'pos' : meRow.net < 0 ? 'neg' : null));
        else for (const t of winrateTiles(wr)) tiles.push(tile(t.label, t.value, t.tone));
      } catch {
        /* ignore */
      }
    }
    if (stats.graded) {
      tiles.push(tile('Accuracy', `${Math.round(stats.accuracy * 100)}%`, null, `${stats.good} of ${stats.graded} graded decisions were Best, Good or Fine.`));
      tiles.push(tile('EV lost', `${fmtNum(stats.evLost, 1)} bb`, null, 'Estimated, summed over your decisions outside the coach\'s mix.'));
    }
    if (stats.takebacks || stats.hints) tiles.push(tile('Practice', `${stats.takebacks} take-back${stats.takebacks === 1 ? '' : 's'} · ${stats.hints} hint${stats.hints === 1 ? '' : 's'}`));
    rows.push(el('div.results-stats', {}, ...tiles));

    // standings
    if (tourney && standings.length) {
      const all = [...standings];
      // players still in (watching to the end not done yet)
      for (const p of s.game.players) if (!all.some((x) => x.seat === p.id)) all.push({ seat: p.id, place: null, name: p.name, prize: null, hand: null });
      all.sort((a, b) => (a.place ?? 0) - (b.place ?? 0));
      const tb = el('tbody');
      for (const x of all) {
        tb.append(
          el(
            `tr${x.seat === hero ? '.me' : ''}`,
            {},
            el('td', {}, x.place ? ordinal(x.place) : 'in'),
            el('td', {}, x.name || `Seat ${x.seat + 1}`),
            el('td.num', {}, x.prize ? `${Math.round(x.prize * 100)}%` : x.place ? '—' : ''),
            el('td.num', {}, x.place === 1 ? 'winner' : x.hand ? `#${x.hand}` : ''),
          ),
        );
      }
      rows.push(el('table.standings', {}, el('thead', {}, el('tr', {}, el('th', {}, 'Place'), el('th', {}, 'Player'), el('th.num', {}, 'Prize'), el('th.num', {}, 'Out on hand'))), tb));
    } else if (shared && standings.length) {
      // a shared cash table: everyone's buy-ins and chips, best result first
      const U = { bb: s.game.bigBlind, units: S().units };
      const tb = el('tbody');
      for (const x of standings) tb.append(el(`tr${x.seat === hero ? '.me' : ''}`, {}, el('td', {}, x.name || `Seat ${x.seat + 1}`), el('td.num', {}, fmtNum(x.boughtIn, 0)), el('td.num', {}, fmtNum(x.chips, 0)), el(`td.num${x.net > 0 ? '.pos' : x.net < 0 ? '.neg' : ''}`, {}, fmtSignedAmt(x.net, U))));
      rows.push(el('table.standings', {}, el('thead', {}, el('tr', {}, el('th', {}, 'Player'), el('th.num', {}, 'Bought in (chips)'), el('th.num', {}, 'Chips'), el('th.num', {}, 'Net'))), tb));
    }

    // Mystery: who was who
    const who = mystery ? whoTable(s) : null;
    if (who) rows.push(el('h3.results-h', {}, 'Who was who'), who);

    // key hands
    const keys = keyHands(c);
    if (keys.length) {
      const ul = el('ul.key-hands');
      for (const k of keys) {
        const canReplay = !!actions.replayHand && s.history.some((r) => r.number === k.hand);
        ul.append(el('li', {}, el('span', {}, k.text), canReplay ? el('button.chip-btn', { type: 'button', onclick: () => (ref.layer.close(), call('replayHand', k.hand)) }, 'Replay') : null));
      }
      rows.push(el('h3.results-h', {}, 'Key hands'), ul);
    }

    const btns = [];
    if (shared) {
      if (coachOn) btns.push(el('button.btn', { type: 'button', onclick: () => (ref.layer.close(), call('review')) }, 'Review hands'));
      btns.push(el('button.btn', { type: 'button', onclick: () => ref.layer.close() }, 'Close'));
      btns.push(el('button.btn.primary', { type: 'button', 'data-autofocus': '', onclick: () => (ref.layer.close(), call('lobby')) }, 'Back to the lobby'));
    } else {
      const heroOut = tourney && hero >= 0 && heroPlace && heroPlace > 1 && !finished;
      if (heroOut) btns.push(el('button.btn', { type: 'button', onclick: () => (ref.layer.close(), call('watchToEnd')) }, 'Watch to the end'));
      btns.push(el('button.btn', { type: 'button', onclick: () => (ref.layer.close(), call('review')) }, 'Review hands'));
      btns.push(el('button.btn', { type: 'button', onclick: () => (ref.layer.close(), call('lobby')) }, 'Change settings'));
      btns.push(el('button.btn.primary', { type: 'button', 'data-autofocus': '', onclick: () => (ref.layer.close(), call('rematch')) }, 'Rematch'));
    }
    const node = el('div.modal.wide.results', {}, head(title, ref, sub), ...rows, el('div.modal-actions', {}, ...btns));
    ref.layer = openLayer(node, { label: title });
  }

  function tile(label, value, tone = null, title = null) {
    return el('div.tile', { title }, el('div.tile-label', {}, label), el(`div.tile-value${tone ? '.' + tone : ''}`, {}, value));
  }

  /** 'Your hands' (the sample behind the accuracy and EV tiles) and, when it differs, the hands dealt at the table. */
  function handTiles(s) {
    return handCounts(s).map((x) => tile(x.label, fmtNum(x.value, 0), null, x.title));
  }

  // ------------------------------------------------------------------ API

  return {
    openSettings,
    refreshSettings,
    openShortcuts,
    confirm,
    gameOver,
    whoWasWho: whoWasWhoDialog,
    about,
    closeTop() {
      const top = stack[stack.length - 1];
      if (!top) return false;
      top.close(false);
      return true;
    },
    closeAll() {
      while (stack.length) stack[stack.length - 1].close(false);
    },
    isOpen() {
      return stack.length > 0;
    },
    isSettingsOpen() {
      return !!(settingsLayer && !settingsLayer.closed);
    },
  };
}

// ------------------------------------------------------------------ helpers

/** Practice numbers for the results modal (take-backs are excluded from accuracy by construction). */
export function practiceSummary(c) {
  const ds = (c && c.decisions) || [];
  const graded = ds.filter((d) => d.grade && d.grade.grade);
  const good = graded.filter((d) => ['best', 'in-mix', 'fine'].includes(d.grade.grade)).length;
  const evLost = graded.reduce((a, d) => a + (lossOf(d.grade) || 0), 0); // plays inside the coach's mix lose nothing
  return {
    graded: graded.length,
    good,
    accuracy: graded.length ? good / graded.length : 0,
    evLost,
    takebacks: (c && c.practice && c.practice.takebacks) || 0,
    hints: (c && c.practice && c.practice.hints) || 0,
  };
}

/** Mystery reveal rows: every bot seat with the bot behind the name (pure). */
export function whoWasWho(s) {
  if (!s || !s.game || !Array.isArray(s.game.players)) return [];
  const out = [];
  for (const p of s.game.players) {
    const b = s.bots ? s.bots[p.id] : null;
    const def = b && b.def;
    if (!def || p.id === s.hero) continue;
    out.push({ seat: p.id, name: p.name || `Seat ${p.id + 1}`, bot: def.name || def.short || def.id, tier: TIER_LABELS[def.tier] || '', style: def.style || '' });
  }
  return out;
}

/**
 * The 'Result' and 'bb / 100' tiles of a practice cash session (pure). wr = tracker.winrate(hero). Both numbers are
 * signed by the same helper: a real minus or a plus, and no sign on a zero.
 */
export function winrateTiles(wr) {
  const net = fmtSigned(wr.netBB, 1);
  const out = [{ label: 'Result', value: `${net} bb`, tone: net[0] === '+' ? 'pos' : net[0] === '−' ? 'neg' : null }];
  if (wr.hands > 0) out.push({ label: 'bb / 100', value: fmtSigned(wr.bb100, 1), tone: null });
  return out;
}

/** The hand counts of a results sheet (pure): the hero's own hands first; the table's count when it differs. */
export function handCounts(s) {
  const dealt = (s && s.handsPlayed) || 0;
  let mine = null;
  try {
    if (s && s.hero >= 0 && s.tracker && typeof s.tracker.winrate === 'function') mine = s.tracker.winrate(s.hero).hands;
  } catch {
    mine = null;
  }
  if (!Number.isFinite(mine)) return [{ label: 'Hands dealt', value: dealt, title: 'Hands dealt at this table.' }];
  const out = [{ label: 'Your hands', value: mine, title: 'The hands you were dealt into: the sample behind the numbers next to it.' }];
  if (mine !== dealt) out.push({ label: 'Hands dealt', value: dealt, title: 'Every hand dealt at this table, including those played without you.' });
  return out;
}

/** The biggest EV losses (estimated, or exact against the heads-up Nash solution), then the hero's biggest all-in pots. */
export function keyHands(c, max = 5) {
  const out = [];
  const ds = ((c && c.decisions) || []).filter((d) => d.grade && ['inaccuracy', 'mistake', 'blunder'].includes(d.grade.grade) && Number.isFinite(d.grade.evLossBB));
  ds.sort((a, b) => b.grade.evLossBB - a.grade.evLossBB);
  for (const d of ds.slice(0, 3)) {
    const g = gradeInfo(d.grade.grade);
    out.push({ hand: d.handNumber, text: `Hand #${d.handNumber} · ${d.street}: ${g.label.toLowerCase()} (${d.chosen.type}), −${fmtNum(d.grade.evLossBB, 1)} bb ${lossIsExact(d) ? 'exact' : 'est.'}` });
  }
  const s = c && c.session;
  if (s && s.hero >= 0) {
    const allins = s.history.filter((r) => r.events.some((e) => e.type === 'action' && e.player === s.hero && e.allIn) && !out.some((o) => o.hand === r.number));
    allins.sort((a, b) => totalPot(b) - totalPot(a));
    for (const r of allins.slice(0, Math.max(0, max - out.length))) {
      const net = r.result ? r.result.net[s.hero] : 0;
      out.push({ hand: r.number, text: `Hand #${r.number} · all-in for ${fmtNum(totalPot(r) / r.bigBlind, 0)} bb pot: ${net > 0 ? 'won' : net < 0 ? 'lost' : 'split'} ${fmtNum(Math.abs(net) / r.bigBlind, 1)} bb` });
    }
  }
  return out.slice(0, max);
}

function totalPot(r) {
  return r.result && r.result.pots ? r.result.pots.reduce((a, p) => a + p.amount, 0) : 0;
}

function startIcm(s) {
  try {
    const stacks = s.initialStacks || s.game.players.map(() => 1);
    const eq = icmEquity(stacks, payoutsFor(stacks.length));
    return Array.isArray(eq) ? eq[s.hero] : null;
  } catch {
    return null;
  }
}

function ordinal(n) {
  const sfx = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (sfx[(v - 20) % 10] || sfx[v] || sfx[0]);
}

