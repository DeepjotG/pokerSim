// Multiplayer waiting room: the card over the felt before the game starts. It shows the table code and invite link
// (to pass on), who is seated, and Start for the host. It hides itself once the game has started.
//
// mountWaiting(root, { features, actions }) -> { render(info, you), setLink({ url, note, local }), el }
// actions = { start(info), kick(seat, name), leave(), takeSeat(), copy(text, what) }

import { el, clear } from './dom.js';

const KIND_TEXT = { host: 'host', human: 'friend', bot: 'bot' };

function stakesLine(info) {
  const s = info.stakes || {};
  const mode = info.mode === 'tournament' ? 'Sit & Go' : 'Cash game';
  const n = info.seats.length;
  return `${n === 2 ? 'Heads-up' : `${n}-max`} ${mode.toLowerCase()} · blinds ${s.smallBlind}/${s.bigBlind}${s.ante ? ` ante ${s.ante}` : ''} · ${s.startingStack} chips${info.options && info.options.timer ? ` · ${info.options.timer} s to act` : ''}`;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export function mountWaiting(root, { features = {}, actions = {} } = {}) {
  const call = (name, ...a) => {
    try {
      return actions[name] && actions[name](...a);
    } catch (err) {
      console.error(`[waiting] ${name} failed:`, err);
      return undefined;
    }
  };
  const title = el('h2#mp-wait-title.mp-wait-title', {}, 'Waiting for players');
  const stakes = el('p.mp-wait-stakes');
  const code = el('span.mp-code');
  const copyCode = el('button.btn.small#mp-copy-code', { type: 'button' }, 'Copy code');
  const link = el('input.mp-link#mp-link', { type: 'text', readonly: true, 'aria-label': 'Invite link', spellcheck: 'false' });
  link.addEventListener('focus', () => link.select());
  const copyLink = el('button.btn.primary#mp-copy-link', { type: 'button' }, 'Copy link');
  const share = typeof navigator !== 'undefined' && typeof navigator.share === 'function' ? el('button.btn#mp-share', { type: 'button' }, 'Share…') : null;
  const linkNote = el('p.mp-link-note');
  const count = el('span.mp-count');
  const list = el('ul.mp-seats', { 'aria-label': 'Seats' });
  const why = el('p.mp-start-why#mp-start-why', { role: 'status' });
  const leave = el('button.btn.ghost#mp-leave', { type: 'button' }, features.host ? 'Close table' : 'Leave');
  const take = el('button.btn.primary#mp-take', { type: 'button', hidden: true }, 'Take a seat');
  const start = features.host ? el('button.btn.primary.mp-start#mp-start', { type: 'button', 'aria-describedby': 'mp-start-why' }, 'Start game') : null;
  const node = el(
    'section#mp-wait.mp-wait',
    { hidden: true, 'aria-labelledby': 'mp-wait-title' },
    el('div.mp-wait-head', {}, title, stakes),
    el('div.mp-invite', {}, el('div.mp-code-row', {}, el('span.mp-label', {}, 'Table code'), code, copyCode), el('div.mp-link-row', {}, link, copyLink, share), linkNote),
    el('div.mp-players', {}, el('div.mp-players-head', {}, el('span.mp-label', {}, 'Players'), count), list),
    el('div.mp-wait-foot', {}, why, el('div.mp-wait-actions', {}, leave, take, start)),
  );
  root.append(node);

  let info = null;
  let starting = false;
  copyCode.addEventListener('click', () => info && call('copy', info.room, 'Table code'));
  copyLink.addEventListener('click', () => link.value && call('copy', link.value, 'Invite link'));
  if (share)
    share.addEventListener('click', () => {
      try {
        navigator.share({ title: 'PokerSim', text: 'Join my PokerSim table', url: link.value }).catch(() => {});
      } catch {
        /* not allowed here */
      }
    });
  leave.addEventListener('click', () => call('leave'));
  take.addEventListener('click', () => call('takeSeat'));
  if (start)
    start.addEventListener('click', async () => {
      if (!info || start.getAttribute('aria-disabled') === 'true' || starting) return;
      starting = true;
      start.textContent = 'Starting…';
      const went = await call('start', info);
      if (went === false) {
        starting = false;
        start.textContent = 'Start game';
      }
    });

  function row(s, you) {
    const person = s.kind === 'host' || s.kind === 'human';
    const tags = [];
    if (s.seat === you.seat) tags.push('you');
    if (s.kind === 'host') tags.push('host');
    else if (s.kind === 'bot') tags.push(s.short || 'bot');
    const status = s.kind === 'open' ? 'waiting for a friend' : person && !s.connected ? 'offline' : s.away ? 'away' : s.sittingOut ? 'sitting out' : '';
    const kick = features.host && s.kind === 'human' ? el('button.btn.ghost.small.mp-kick', { type: 'button', 'aria-label': `Remove ${s.name} from the table`, onclick: () => call('kick', s.seat, s.name) }, 'Remove') : null;
    return el(
      `li.mp-seat`,
      { dataset: { kind: s.kind, seat: String(s.seat) } },
      el(`span.mp-dot${person ? (s.connected ? '.on' : '.off') : ''}`, { 'aria-hidden': 'true' }),
      el('span.mp-seat-name', {}, s.kind === 'open' ? 'Open seat' : s.name),
      ...tags.map((t) => el('span.mp-tag', {}, t)),
      status ? el('span.mp-status', {}, status) : null,
      kick,
    );
  }

  return {
    el: node,

    /** Show the room (before the start) or hide (started, over, no info). */
    render(next, you = { seat: -1 }) {
      info = next;
      const show = !!(info && !info.started && !info.over);
      node.hidden = !show;
      if (!show) {
        starting = false;
        return;
      }
      const seats = info.seats;
      const filled = seats.filter((s) => s.kind !== 'open').length;
      const open = seats.length - filled;
      const people = seats.filter((s) => s.kind === 'host' || s.kind === 'human');
      const host = seats.find((s) => s.kind === 'host');
      const offline = people.filter((s) => !s.connected && s.seat !== you.seat);
      code.textContent = info.room;
      code.setAttribute('aria-label', `Table code ${[...info.room].join(' ')}`);
      stakes.textContent = stakesLine(info);
      count.textContent = `${filled} of ${seats.length} seats`;
      clear(list).append(...seats.map((s) => row(s, you)));
      const watching = you.seat < 0;
      take.hidden = !(watching && open > 0);
      leave.textContent = features.host ? 'Close table' : watching ? 'Back to the lobby' : 'Leave';
      if (features.host) {
        title.textContent = 'Waiting for players';
        const canStart = filled >= 2;
        start.setAttribute('aria-disabled', String(!canStart));
        start.classList.toggle('is-disabled', !canStart);
        if (!starting) start.textContent = 'Start game';
        const notes = [];
        if (!canStart) notes.push('Waiting for a friend to join. You need at least 2 players.');
        else if (open) notes.push(info.mode === 'cash' ? `${plural(open, 'seat is', 'seats are')} still open. Friends can join after the start.` : `${plural(open, 'seat is', 'seats are')} still open. Open seats are removed when the Sit & Go starts.`);
        if (offline.length) notes.push(`${offline.map((s) => s.name).join(' and ')} ${offline.length === 1 ? 'is' : 'are'} offline: their hands are folded if they do not come back.`);
        why.textContent = notes.join(' ');
      } else {
        title.textContent = watching ? 'Watching this table' : `Waiting for ${host ? host.name : 'the host'} to start`;
        why.textContent = host && !host.connected ? `${host.name} is offline. The game starts when they are back.` : `${plural(people.length, 'player', 'players')} so far.`;
      }
    },

    /** The invite link (computed by the app: on localhost it uses the server's network address when there is one). */
    setLink({ url, note = '', local = false } = {}) {
      link.value = url || '';
      linkNote.textContent = note;
      linkNote.classList.toggle('warn', !!local);
    },
  };
}
