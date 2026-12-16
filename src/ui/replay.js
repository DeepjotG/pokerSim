// On-table hand replayer. The pure part, replayStates(record, opts), turns a Session history record into a list of
// tableState-shaped frames (one per meaningful event: hand start, blinds, every action, every street, the all-in
// table-up, the result), so table.renderFrame() can draw any moment of a past hand. Node-safe (no DOM imports).
//
// The UI part, mountReplay(...), puts the table in replay mode: banner 'Replaying hand #42', the dock shows the
// replay controls (prev/next action, street jumps, play/pause, scrubber, show-all-cards toggle, Exit), the coach's
// grade at each of the hero's decisions, and each player's equity when every live hand is known. The live game is
// paused meanwhile and resumes on exit (Esc).
//
//   replayStates(record, { heroSeat, showAll, mode, identity }) -> frames[]
//   mountReplay({ stage, table, controls, controller, getSettings, onEnter, onExit, toast }) ->
//     { open(handNumber, eventIndex?), close(), isOpen(), key(id) -> handled?, frames() }

import { el, clear } from './dom.js';
import { cardName } from './format.js';
import { classifyHand } from '../strategy/handinfo.js';
import { lossOf, lossIsExact } from './hud.js';
import { decisionForAction } from './decisionlog.js';

const STREET_NAMES = { preflop: 'Preflop', flop: 'Flop', turn: 'Turn', river: 'River' };
const VERB = { fold: 'folds', check: 'checks', call: 'calls', bet: 'bets', raise: 'raises to' };
const VERB_YOU = { fold: 'fold', check: 'check', call: 'call', bet: 'bet', raise: 'raise to' };

/**
 * Frames of a hand record. Frame 0 = cards dealt (stacks = startStacks), then one frame per posting group, action,
 * street, all-in table-up and the final result (refunds merge into the next frame; rebuys into the first).
 * identity: optional per-seat { name, botId, avatar, short, style, tier } (e.g. the live tableState seats).
 */
export function replayStates(record, { heroSeat = -1, showAll = false, mode = 'cash', identity = null, level = undefined } = {}) {
  const r = record;
  const n = r.startStacks.length;
  const bb = r.bigBlind || 2;
  const result = r.result || null;
  const showdownSeats = new Set(result && result.showdown ? Object.keys(result.scores || {}).map(Number) : []);
  const P = [];
  for (let i = 0; i < n; i++) {
    const hole = r.holes && r.holes[i] && r.holes[i].length === 2 ? r.holes[i] : null;
    P.push({
      stack: r.startStacks[i],
      bet: 0,
      contributed: 0,
      inHand: !!hole,
      folded: false,
      allIn: false,
      hole,
      lastAction: null,
    });
  }
  const known = (i) => !!P[i].hole && (i === heroSeat || showAll || showdownSeats.has(i));
  let street = 'preflop';
  let board = [];
  let tabled = false;
  const frames = [];
  const name = (i) => (identity && identity[i] && identity[i].name) || (r.names && r.names[i]) || `Seat ${i + 1}`;
  const fmt = (chips) => `${trim(chips / bb)} bb`;

  function frame(index, label, { actor = -1, event = null, final = false, heroAct = -1 } = {}) {
    const live = P.filter((p) => p.inHand && !p.folded).length;
    const seats = P.map((p, i) => {
      const id = (identity && identity[i]) || {};
      const visible = known(i) || (tabled && p.inHand && !p.folded && live > 1 && !!p.hole);
      return {
        seat: i,
        name: name(i),
        isHero: i === heroSeat,
        botId: id.botId || null,
        avatar: id.avatar || null,
        short: id.short || '',
        style: id.style || '',
        tier: id.tier || null,
        stack: p.stack,
        bet: final ? 0 : p.bet,
        contributed: p.contributed,
        inHand: p.inHand,
        folded: p.folded,
        allIn: p.allIn,
        busted: false,
        position: (r.positions && r.positions[i]) || '',
        isDealer: r.dealer === i,
        isSB: r.sb === i,
        isBB: r.bb === i,
        toAct: false,
        cards: p.inHand ? (visible ? p.hole.slice() : [-1, -1]) : null,
        won: final && result ? result.won[i] : 0,
        net: final && result ? result.net[i] : 0,
        winner: !!(final && result && result.won[i] > 0),
        lastAction: final ? null : p.lastAction ? { ...p.lastAction } : null,
        botState: null,
      };
    });
    const pot = P.reduce((a, p) => a + p.contributed, 0);
    const heroP = heroSeat >= 0 ? P[heroSeat] : null;
    frames.push({
      replay: true,
      mode,
      phase: 'replay',
      paused: false,
      spectating: heroSeat < 0,
      handNumber: r.number,
      street,
      board: board.slice(),
      pot,
      potBeforeStreet: pot - P.reduce((a, p) => a + p.bet, 0),
      pots: final && result ? result.pots.map((x) => ({ ...x })) : [],
      dealer: r.dealer,
      sbSeat: r.sb,
      bbSeat: r.bb,
      toAct: -1,
      heroSeat,
      heroInHand: !!(heroP && heroP.inHand && !heroP.folded),
      heroHand: heroP && heroP.inHand && !heroP.folded && heroP.hole ? safeClassify(heroP.hole, board) : null,
      smallBlind: r.smallBlind,
      bigBlind: r.bigBlind,
      ante: r.ante || 0,
      level: level !== undefined ? level : r.level || null,
      legal: null,
      preAction: null,
      canUndo: false,
      result: final ? result : null,
      over: false,
      seats,
      // replay extras
      index,
      label,
      actor,
      event,
      heroAct,
      tabled,
    });
  }

  frame(-1, `Hand #${r.number} · cards dealt`);
  const ev = r.events || [];
  let heroActs = 0;
  let pendingRefund = [];
  for (let i = 0; i < ev.length; i++) {
    const e = ev[i];
    switch (e.type) {
      case 'rebuy':
      case 'restack':
        break; // startStacks already include the rebuy (or the short re-seat)
      case 'post': {
        // all consecutive posts make one frame
        let j = i;
        const parts = [];
        for (; j < ev.length && ev[j].type === 'post'; j++) {
          const x = ev[j];
          const p = P[x.player];
          p.stack -= x.amount;
          if (x.kind !== 'ante') p.bet += x.amount;
          p.contributed += x.amount;
          if (p.stack === 0) p.allIn = true;
          if (x.kind !== 'ante') parts.push(`${name(x.player)} posts ${x.kind === 'sb' ? 'the small blind' : 'the big blind'} (${fmt(x.amount)})`);
        }
        const antes = ev.slice(i, j).filter((x) => x.kind === 'ante');
        if (antes.length) parts.push(antes.length === 1 ? `${name(antes[0].player)} posts the ante (${fmt(antes[0].amount)})` : `antes ${fmt(antes.reduce((a, x) => a + x.amount, 0))}`);
        i = j - 1;
        frame(i, parts.join(' · ') || 'Blinds posted');
        break;
      }
      case 'action': {
        const p = P[e.player];
        if (e.action === 'fold') p.folded = true;
        else if (e.amount > 0) {
          p.stack -= e.amount;
          p.contributed += e.amount;
          p.bet = e.to;
        }
        if (e.allIn) p.allIn = true;
        p.lastAction = { action: e.action, to: e.to, amount: e.amount, allIn: !!e.allIn, street: e.street };
        const isHero = e.player === heroSeat;
        const verb = (name(e.player) === 'You' ? VERB_YOU : VERB)[e.action] || e.action;
        const amount = e.action === 'call' ? ` ${fmt(e.amount)}` : e.action === 'bet' || e.action === 'raise' ? ` ${fmt(e.to)}` : '';
        frame(i, `${name(e.player)} ${verb}${amount}${e.allIn ? ' (all-in)' : ''}`, { actor: e.player, event: e, heroAct: isHero ? heroActs : -1 });
        if (isHero) heroActs++;
        break;
      }
      case 'allin-runout':
        tabled = true;
        frame(i, 'All-in: the hands are turned up');
        break;
      case 'street': {
        for (const p of P) p.bet = 0;
        for (const p of P) if (p.lastAction && p.lastAction.action !== 'fold') p.lastAction = null;
        street = e.street;
        board = e.board.slice();
        const cards = e.street === 'flop' ? board.slice(0, 3) : board.slice(-1);
        frame(i, `${STREET_NAMES[e.street] || e.street}: ${cards.map(cardName).join(', ')} · pot ${fmt(P.reduce((a, p) => a + p.contributed, 0))}`);
        break;
      }
      case 'refund': {
        const p = P[e.player];
        p.contributed -= e.amount;
        p.bet = Math.max(0, p.bet - e.amount);
        p.stack += e.amount;
        if (p.stack > 0) p.allIn = false;
        pendingRefund.push(`${fmt(e.amount)} uncalled returned to ${name(e.player)}`);
        break;
      }
      case 'end': {
        if (result) for (let k = 0; k < n; k++) P[k].stack += result.won[k] || 0;
        for (const p of P) p.bet = 0;
        if (result && result.showdown) tabled = true;
        const label = [...pendingRefund, resultLabel(result, name, fmt)].filter(Boolean).join(' · ');
        pendingRefund = [];
        frame(i, label, { final: true });
        break;
      }
      default:
        break;
    }
  }
  return frames;
}

function resultLabel(result, name, fmt) {
  if (!result) return 'Hand over';
  const parts = [];
  for (const [k, pot] of (result.pots || []).entries()) {
    if (!pot.winners || !pot.winners.length || !pot.amount) continue;
    const who = pot.winners.map(name).join(' & ');
    const what = k === 0 ? 'the pot' : `side pot ${k}`;
    const verb = pot.winners.length > 1 ? 'split' : who === 'You' ? 'win' : 'wins';
    parts.push(`${who} ${verb} ${what} (${fmt(pot.amount)})`);
  }
  return parts.join(' · ') || 'Hand over';
}

function safeClassify(hole, board) {
  try {
    return classifyHand(hole, board);
  } catch {
    return null;
  }
}

function trim(x) {
  if (!Number.isFinite(x)) return '0';
  const r = Math.round(x * 10) / 10;
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/** Index of the frame showing the moment just before engine event #eventIndex (e.g. a hero decision). */
export function frameBefore(frames, eventIndex) {
  let k = 0;
  for (let i = 0; i < frames.length; i++) if (frames[i].index < eventIndex) k = i;
  return k;
}

// ------------------------------------------------------------------ the replay mode UI

/**
 * Replay mode. `controls.setReplay(node)` swaps the dock's rows for the replay controls; the table draws frames with
 * table.renderFrame(frame, { equity }). The caller must not route live 'update' events to the table while open.
 */
export function mountReplay({ stage, table, controls, controller, getSettings = () => ({}), onEnter = () => {}, onExit = () => {}, toast = () => {} }) {
  let frames = [];
  let pos = 0;
  let open = false;
  let wasPaused = false;
  let playTimer = null;
  let record = null;
  let showAll = false;
  let banner = null;
  let ui = null;
  let heroDecisions = [];

  const S = () => getSettings() || {};

  function build() {
    const btn = (label, title, onclick, cls = '') => el(`button.rp-btn${cls}`, { type: 'button', title, 'aria-label': title, onclick }, label);
    const scrub = el('input.replay-scrub', { type: 'range', min: '0', max: '0', step: '1', value: '0', 'aria-label': 'Replay position' });
    scrub.addEventListener('input', () => go(Number(scrub.value)));
    const play = btn('▶', 'Play / pause (Space)', () => togglePlay(), '.play');
    const label = el('div.replay-label', { 'aria-live': 'polite' });
    const grade = el('span.replay-grade');
    const showBtn = el('button.wide-btn.rp-extra.rp-show', { type: 'button', 'aria-pressed': 'false', onclick: () => toggleShowAll(), title: 'Show every player\'s cards' }, el('span.lg', {}, 'Show all cards'), el('span.sm', {}, 'All cards'));
    const exit = el('button.wide-btn.primary.rp-exit', { type: 'button', onclick: () => api.close() }, 'Exit replay', el('kbd.hint', {}, 'Esc'));
    const node = el(
      'div.replay-ctl',
      {},
      el('div.replay-top', {}, label, grade),
      el(
        'div.replay-btns',
        {},
        btn('⏮', 'Start (Home)', () => go(0), '.rp-extra'),
        btn('«', 'Previous street (Shift+Left)', () => jumpStreet(-1)),
        btn('‹', 'Previous action (Left)', () => go(pos - 1)),
        play,
        btn('›', 'Next action (Right)', () => go(pos + 1)),
        btn('»', 'Next street (Shift+Right)', () => jumpStreet(1)),
        btn('⏭', 'End (End)', () => go(frames.length - 1), '.rp-extra'),
        scrub,
        showBtn,
        exit,
      ),
    );
    const title = el('span.rb-title');
    const sub = el('span.rb-sub');
    banner = el('div.replay-banner', { role: 'status' }, el('span.rb-dot', { 'aria-hidden': 'true' }), title, sub, el('button.rb-exit', { type: 'button', 'aria-label': 'Exit replay', onclick: () => api.close() }, '×'));
    ui = { node, scrub, play, label, grade, showBtn, title, sub };
  }

  function frameEquity(f) {
    if (f.result) return false;
    const live = f.seats.filter((s) => s.inHand && !s.folded);
    return live.length > 1 && live.every((s) => s.cards && s.cards[0] >= 0) && (S().allinEquity !== false);
  }

  function paint() {
    const f = frames[pos];
    if (!f) return;
    try {
      table.renderFrame(f, { equity: frameEquity(f) });
    } catch (err) {
      console.error('[replay] renderFrame failed:', err);
    }
    if (controls && typeof controls.render === 'function') {
      try {
        controls.render(f);
      } catch (err) {
        console.error('[replay] dock render failed:', err);
      }
    }
    ui.scrub.max = String(Math.max(0, frames.length - 1));
    ui.scrub.value = String(pos);
    ui.scrub.style.setProperty('--fill', `${frames.length > 1 ? (pos / (frames.length - 1)) * 100 : 100}%`);
    ui.label.textContent = f.label;
    ui.title.textContent = `Replaying hand #${f.handNumber}`;
    ui.sub.textContent = `${STREET_NAMES[f.street] || ''} · ${pos + 1}/${frames.length}`;
    // the coach's grade at the hero's decisions (an own action may have none: decisionlog.js)
    clear(ui.grade);
    if (f.heroAct >= 0) {
      const d = decisionForAction(heroDecisions, f.heroAct);
      if (d && d.grade) {
        const g = d.grade;
        const tone = ['mistake', 'blunder'].includes(g.grade) ? 'bad' : g.grade === 'inaccuracy' ? 'warn' : 'good';
        const lbl = { best: 'Best', 'in-mix': 'Good', fine: 'Fine', inaccuracy: 'Inaccuracy', mistake: 'Mistake', blunder: 'Blunder' }[g.grade] || g.grade;
        const loss = lossOf(g); // none for a play inside the coach's mix
        ui.grade.append(el('span.grade-chip', { dataset: { tone } }, `${lbl}${loss !== null && loss >= 0.05 ? ` · −${trim(loss)} bb${lossIsExact(d) ? '' : ' est.'}` : ''}`));
        const top = d.advice && Array.isArray(d.advice.actions) ? [...d.advice.actions].sort((a, b) => (b.freq || 0) - (a.freq || 0))[0] : null;
        if (top) ui.grade.append(el('span.muted', {}, ` coach: ${top.label || top.type}${top.freq != null ? ` ${Math.round(top.freq * 100)}%` : ''}`));
      }
    }
    ui.play.textContent = playTimer ? '❚❚' : '▶';
    ui.showBtn.setAttribute('aria-pressed', String(showAll));
    ui.showBtn.classList.toggle('on', showAll);
  }

  function go(i) {
    const k = Math.max(0, Math.min(frames.length - 1, i));
    if (k === pos && frames.length) {
      paint();
      return;
    }
    pos = k;
    paint();
    if (pos >= frames.length - 1) stopPlay();
  }

  function jumpStreet(dir) {
    if (dir > 0) {
      for (let i = pos + 1; i < frames.length; i++) {
        if (frames[i].street !== frames[pos].street || frames[i].result) return go(i);
      }
      return go(frames.length - 1);
    }
    // back: start of this street, or of the previous one when already there
    const cur = frames[pos].street;
    let i = pos;
    while (i > 0 && frames[i - 1].street === cur) i--;
    if (i === pos && i > 0) {
      const prev = frames[i - 1].street;
      i--;
      while (i > 0 && frames[i - 1].street === prev) i--;
    }
    return go(i);
  }

  function stopPlay() {
    clearInterval(playTimer);
    playTimer = null;
    if (ui) ui.play.textContent = '▶';
  }

  function togglePlay() {
    if (playTimer) return stopPlay();
    if (pos >= frames.length - 1) pos = 0;
    const speed = { realistic: 1300, normal: 950, fast: 500, instant: 250 }[S().speed] || 950;
    playTimer = setInterval(() => {
      if (pos >= frames.length - 1) return stopPlay();
      go(pos + 1);
    }, speed);
    paint();
  }

  function toggleShowAll() {
    showAll = !showAll;
    rebuild();
    paint();
  }

  function rebuild() {
    const s = controller.session;
    const live = controller.tableState();
    frames = replayStates(record, {
      heroSeat: s.hero,
      showAll: showAll || s.hero < 0,
      mode: s.mode,
      identity: live ? live.seats : null,
    });
    heroDecisions = (controller.decisions || []).filter((d) => d.handNumber === record.number);
    if (pos > frames.length - 1) pos = frames.length - 1;
  }

  const api = {
    open(handNumber, eventIndex = null) {
      const s = controller && controller.session;
      if (!s) return false;
      const rec = s.history.find((h) => h.number === handNumber);
      if (!rec) {
        toast(`Hand #${handNumber} is no longer in the history.`, 'info');
        return false;
      }
      if (!ui) build();
      if (open) {
        stopPlay();
      } else {
        open = true;
        onEnter();
        wasPaused = controller.paused;
        if (!wasPaused) controller.setPaused(true);
      }
      record = rec;
      showAll = S().revealFoldedInReview !== false && !!S().replayShowAll;
      pos = 0;
      rebuild();
      pos = eventIndex != null ? frameBefore(frames, eventIndex) : 0;
      stage.append(banner);
      controls.setReplay(ui.node);
      ui.showBtn.hidden = S().revealFoldedInReview === false || s.hero < 0;
      paint();
      return true;
    },

    close() {
      if (!open) return;
      open = false;
      stopPlay();
      if (banner) banner.remove();
      controls.setReplay(null);
      try {
        table.reset(controller.tableState());
      } catch (err) {
        console.error('[replay] table reset failed:', err);
      }
      if (!wasPaused && controller.session) controller.setPaused(false);
      onExit();
    },

    isOpen() {
      return open;
    },

    frames() {
      return frames;
    },

    get position() {
      return pos;
    },

    /** Keyboard (ids from keys.js). */
    key(id) {
      if (!open) return false;
      switch (id) {
        case 'rpPrev':
          go(pos - 1);
          return true;
        case 'rpNext':
          go(pos + 1);
          return true;
        case 'rpPrevStreet':
          jumpStreet(-1);
          return true;
        case 'rpNextStreet':
          jumpStreet(1);
          return true;
        case 'rpStart':
          go(0);
          return true;
        case 'rpEnd':
          go(frames.length - 1);
          return true;
        case 'rpPlay':
          togglePlay();
          return true;
        case 'escape':
          api.close();
          return true;
        default:
          return false;
      }
    },
  };
  return api;
}
