// Bot picker drawer: browse the whole bot catalogue and seat a bot. Search, category tabs (from BOT_GROUPS, plus
// 'My bots'), trait filters (loose / tight, passive / aggressive, difficulty) and one card per bot with its generated
// avatar, tier, difficulty pips, target fingerprint (VPIP / PFR / AF / WTSD ranges) and how to beat it.
// Card actions: 'This seat', 'All open seats', 'Edit a copy' (custom bots: Edit / Delete); toolbar: 'Random from this
// category' and 'Create bot'. Optimal bots carry an honest info popover. Desktop: right drawer; phone: bottom sheet.
// The lobby owns the state: the picker only reports choices through callbacks.

import { BOTS, BOT_GROUPS } from './bridge.js';
import { el, clear } from './dom.js';
import { botTraits, fingerprintEl, pipsEl, botAvatar, tierLabel, customDef, pushLayer, closeIcon, CUSTOM_PREFIX } from './botbuilder.js';

/** Remembered between openings (per page): the tab and filters the user last used. */
const memory = { tab: 'all', looseness: null, aggression: null, difficulty: null };

const OPTIMAL_NOTE =
  'Near-optimal approximation, not a solver: balanced preflop charts and range-based postflop play, and it never ' +
  'adjusts to you. It is exact only in heads-up jam-or-fold spots (Nash equilibrium, chip EV).';

/** Catalogue bots of a BOT_GROUPS entry ({ ids } or { tiers }). */
export function groupBots(group, bots = BOTS) {
  if (!group) return [];
  // { ids?, tiers? }; a 'bots' list (as in TABLE_PRESETS) is accepted too, so a tab is never silently empty
  const ids = Array.isArray(group.ids) ? group.ids : Array.isArray(group.bots) ? group.bots : null;
  const tiers = Array.isArray(group.tiers) ? group.tiers : null;
  return bots.filter((b) => (ids && ids.includes(b.id)) || (tiers && tiers.includes(b.tier)));
}

function searchText(def) {
  return [def.name, def.short, def.style, def.summary, def.howToBeat, tierLabel(def.tier), def.baseName, def.id].filter(Boolean).join(' ').toLowerCase();
}

let uid = 0;

/**
 * Open the picker.
 * opts = { host, seatLabel ('Seat 3'), currentRef ('tag' | 'custom:<id>' | 'mystery' | null), pinned, showPin,
 *          multi (offer 'All open seats'), openCount, customBots, onAssign({ ref, scope: 'seat'|'open', random }),
 *          onPin(bool), onCreate(), onEditCopy(botId), onEditCustom(customId), onDeleteCustom(customId), onClose(),
 *          showName, seatName ('' = the bot's own name), defaultName (placeholder), onRename(text) }
 * Returns { close(), setCustomBots(list, { highlight, tab }), el }.
 */
export function openBotPicker(opts = {}) {
  const {
    host,
    seatLabel = 'this seat',
    currentRef = null,
    pinned = false,
    showPin = true,
    multi = true,
    openCount = 0,
    onAssign = () => {},
    onPin = () => {},
    onCreate = () => {},
    onEditCopy = () => {},
    onEditCustom = () => {},
    onDeleteCustom = () => {},
    onClose = () => {},
    showName = false,
    seatName = '',
    defaultName = '',
    onRename = () => {},
  } = opts;
  const n = ++uid;
  const opener = document.activeElement;
  let customs = (opts.customBots || []).map(customDef);
  let highlight = null;
  let query = '';
  if (memory.tab !== 'all' && memory.tab !== 'mine' && !(BOT_GROUPS || []).some((g) => g.id === memory.tab)) memory.tab = 'all';

  const call = (fn, ...args) => {
    try {
      fn(...args);
    } catch (err) {
      console.error('[botpicker] callback failed:', err);
    }
  };

  // ---- head
  const currentDef = () => (currentRef && currentRef.startsWith(CUSTOM_PREFIX) ? customs.find((c) => c.id === currentRef) : BOTS.find((b) => b.id === currentRef));
  const cur = currentDef();
  const title = el(`h2.bp-title#bp-title-${n}`, {}, `Choose a bot · ${seatLabel}`);
  const nowLine = el(
    'p.bp-now',
    {},
    currentRef === 'mystery'
      ? [botAvatar(null, { size: 24 }), el('span', {}, 'Now: Mystery — a hidden random bot')]
      : cur
        ? [botAvatar(cur, { size: 24 }), el('span', {}, `Now: ${cur.name}`)]
        : [el('span', {}, 'Pick a bot for this seat')],
  );
  const closeBtn = el('button.bp-icon-btn.bp-close', { type: 'button', 'aria-label': 'Close the bot picker', title: 'Close (Esc)' }, closeIcon());

  // ---- tools
  const search = el(`input.bp-search-input#bp-search-${n}`, { type: 'search', placeholder: 'Search name, style or leak…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Search bots' });
  const searchBox = el('label.bp-search', { for: `bp-search-${n}` }, searchIcon(), search);
  const tabs = el('div.bp-tabs', { role: 'tablist', 'aria-label': 'Bot categories' });
  const filterRow = el('div.bp-filters', { role: 'group', 'aria-label': 'Filters' });
  const count = el('p.bp-count', { 'aria-live': 'polite' });
  const randomBtn = el('button.bp-btn.bp-btn-ghost', { type: 'button', 'data-action': 'random' }, diceIcon(), el('span.bp-random-label', {}, 'Random from this category'));
  const createBtn = el('button.bp-btn.bp-btn-ghost', { type: 'button', 'data-action': 'create' }, plusIcon(), el('span', {}, 'Create bot'));
  const pinBox = el('input', { type: 'checkbox', 'aria-describedby': `bp-pin-help-${n}` });
  pinBox.checked = !!pinned;
  const pinLabel = showPin
    ? el(
        'label.bp-pin',
        { title: 'A kept seat is not changed when you pick another table preset' },
        pinBox,
        el('span.bp-pin-box', { 'aria-hidden': 'true' }),
        el('span', {}, 'Keep this seat'),
        el(`span.bp-sr#bp-pin-help-${n}`, {}, 'Kept seats are not changed by table presets.'),
      )
    : null;
  // seat name: typed names replace the bot's name at the table ('' = the bot's own name)
  const nameInput = showName
    ? el(`input.bp-seatname-input#bp-seatname-${n}`, { type: 'text', maxlength: '16', placeholder: defaultName || 'Bot name', autocomplete: 'off', spellcheck: 'false', 'aria-describedby': `bp-seatname-help-${n}` })
    : null;
  if (nameInput) {
    nameInput.value = seatName || '';
    nameInput.addEventListener('input', () => call(onRename, nameInput.value));
  }
  const nameField = nameInput
    ? el(
        'label.bp-seatname',
        { for: `bp-seatname-${n}` },
        el('span.bp-seatname-l', {}, el('span.bp-seatname-long', {}, 'Name at the table'), el('span.bp-seatname-short', {}, 'Name')),
        nameInput,
        el(`span.bp-sr#bp-seatname-help-${n}`, {}, 'Optional. Leave empty to use the bot name.'),
      )
    : null;
  const seatRow = nameField || pinLabel ? el('div.bp-seat-row', {}, nameField, pinLabel) : null;
  const toolbar = el('div.bp-toolbar', {}, count, el('div.bp-toolbar-actions', {}, randomBtn, createBtn));
  const list = el(`div.bp-list#bp-list-${n}`, { role: 'tabpanel', tabindex: '-1' });

  const drawer = el(
    'div.bp-drawer',
    { role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': `bp-title-${n}` },
    el('header.bp-head', {}, el('div.bp-head-text', {}, title, nowLine), closeBtn),
    el('div.bp-tools', {}, seatRow, searchBox, tabs, filterRow, toolbar),
    list,
  );
  const backdrop = el('div.bp-backdrop', {}, drawer);

  // ---- tabs
  const tabDefs = () => [
    { id: 'all', label: 'All', bots: [...BOTS, ...customs] },
    ...(BOT_GROUPS || []).map((g) => ({ id: g.id, label: g.label || g.id, bots: groupBots(g) })),
    { id: 'mine', label: 'My bots', bots: customs },
  ];
  function renderTabs() {
    clear(tabs);
    for (const t of tabDefs()) {
      const sel = t.id === memory.tab;
      const b = el(
        `button.bp-tab#bp-tab-${n}-${t.id}`,
        { type: 'button', role: 'tab', 'aria-selected': sel ? 'true' : 'false', 'aria-controls': `bp-list-${n}`, tabindex: sel ? '0' : '-1', 'data-tab': t.id },
        el('span', {}, t.label),
        el('span.bp-tab-n', {}, String(t.bots.length)),
      );
      b.addEventListener('click', () => {
        memory.tab = t.id;
        renderTabs();
        renderList();
        b.focus();
      });
      tabs.append(b);
    }
    list.setAttribute('aria-labelledby', `bp-tab-${n}-${memory.tab}`);
    const active = tabs.querySelector('[aria-selected="true"]');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  tabs.addEventListener('keydown', (e) => {
    const all = [...tabs.querySelectorAll('[role=tab]')];
    const i = all.indexOf(document.activeElement);
    if (i < 0) return;
    let j = null;
    if (e.key === 'ArrowRight') j = (i + 1) % all.length;
    else if (e.key === 'ArrowLeft') j = (i - 1 + all.length) % all.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = all.length - 1;
    if (j == null) return;
    e.preventDefault();
    all[j].click();
    const next = tabs.querySelectorAll('[role=tab]')[j];
    if (next) next.focus();
  });

  // ---- filters
  function chip(label, pressed, onClick, extra = {}) {
    const b = el('button.bp-chip', { type: 'button', 'aria-pressed': pressed ? 'true' : 'false', ...extra }, label);
    b.addEventListener('click', onClick);
    return b;
  }
  function renderFilters() {
    clear(filterRow);
    const toggle = (field, value) => () => {
      memory[field] = memory[field] === value ? null : value;
      renderFilters();
      renderList();
    };
    filterRow.append(
      el(
        'div.bp-chipset',
        { role: 'group', 'aria-label': 'Looseness' },
        chip('Loose', memory.looseness === 'loose', toggle('looseness', 'loose'), { 'data-filter': 'loose' }),
        chip('Tight', memory.looseness === 'tight', toggle('looseness', 'tight'), { 'data-filter': 'tight' }),
      ),
      el(
        'div.bp-chipset',
        { role: 'group', 'aria-label': 'Aggression' },
        chip('Passive', memory.aggression === 'passive', toggle('aggression', 'passive'), { 'data-filter': 'passive' }),
        chip('Aggressive', memory.aggression === 'aggressive', toggle('aggression', 'aggressive'), { 'data-filter': 'aggressive' }),
      ),
      el(
        'div.bp-chipset.bp-diff',
        { role: 'group', 'aria-label': 'Difficulty' },
        el('span.bp-chipset-label', { 'aria-hidden': 'true' }, 'Difficulty'),
        ...[1, 2, 3, 4, 5].map((d) => chip(String(d), memory.difficulty === d, toggle('difficulty', d), { 'data-filter': `d${d}`, 'aria-label': `Difficulty ${d}` })),
      ),
    );
    if (memory.looseness || memory.aggression || memory.difficulty) {
      const clr = el('button.bp-chip.bp-chip-clear', { type: 'button' }, 'Clear');
      clr.addEventListener('click', () => {
        memory.looseness = memory.aggression = memory.difficulty = null;
        renderFilters();
        renderList();
      });
      filterRow.append(clr);
    }
  }

  // ---- list
  let visible = [];
  function filtered() {
    const tab = tabDefs().find((t) => t.id === memory.tab) || tabDefs()[0];
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return tab.bots.filter((d) => {
      const tr = botTraits(d);
      if (memory.looseness && !tr[memory.looseness]) return false;
      if (memory.aggression && !tr[memory.aggression]) return false;
      if (memory.difficulty && Math.round(d.difficulty) !== memory.difficulty) return false;
      if (words.length) {
        const t = searchText(d);
        if (!words.every((w) => t.includes(w))) return false;
      }
      return true;
    });
  }
  function renderList() {
    const hadFocus = list.contains(document.activeElement);
    visible = filtered();
    const tab = tabDefs().find((t) => t.id === memory.tab) || tabDefs()[0];
    const filteredOut = query || memory.looseness || memory.aggression || memory.difficulty;
    count.textContent = `${visible.length} ${visible.length === 1 ? 'bot' : 'bots'}${filteredOut ? ' match' : ''}`;
    randomBtn.disabled = !visible.length;
    randomBtn.querySelector('.bp-random-label').textContent = filteredOut ? `Random from these ${visible.length}` : tab.id === 'all' ? 'Random bot' : `Random from ${tab.label}`;
    clear(list);
    if (!visible.length) {
      const empty = el('div.bp-empty');
      if (memory.tab === 'mine' && !customs.length && !filteredOut) {
        empty.append(el('p.bp-empty-title', {}, 'No bots of your own yet'), el('p', {}, 'Build one from the same sliders the catalogue bots use, starting from any of them.'));
        const b = el('button.bp-btn.bp-btn-primary', { type: 'button' }, plusIcon(), el('span', {}, 'Create bot'));
        b.addEventListener('click', () => call(onCreate));
        empty.append(b);
      } else {
        empty.append(el('p.bp-empty-title', {}, 'No bots match'), el('p', {}, 'Try another category or fewer filters.'));
        const b = el('button.bp-btn', { type: 'button' }, 'Clear search and filters');
        b.addEventListener('click', () => {
          query = '';
          search.value = '';
          memory.looseness = memory.aggression = memory.difficulty = null;
          renderFilters();
          renderList();
        });
        empty.append(b);
      }
      list.append(empty);
      if (hadFocus) (empty.querySelector('button') || list).focus();
      return;
    }
    const frag = document.createDocumentFragment();
    for (const d of visible) frag.append(card(d));
    list.append(frag);
    if (highlight) {
      const h = list.querySelector(`[data-bot="${CSS.escape(highlight)}"]`);
      if (h) {
        h.classList.add('is-new');
        h.scrollIntoView({ block: 'nearest' });
        const b = h.querySelector('[data-action="seat"]');
        if (b) b.focus({ preventScroll: true });
      }
      highlight = null;
    } else if (hadFocus) list.focus({ preventScroll: true });
  }

  function card(d) {
    const isCurrent = d.id === currentRef;
    const headId = `bp-c-${n}-${d.id.replace(/[^\w-]/g, '_')}`;
    const tierChip = el(`span.bp-tier.bp-tier-${d.tier}`, {}, tierLabel(d.tier));
    const meta = el('p.bp-meta', {}, tierChip, d.style ? el('span.bp-style', {}, d.style) : null);
    const pop = el('p.bp-pop', { hidden: true, role: 'note' });
    if (d.tier === 'optimal') {
      const info = el('button.bp-info', { type: 'button', 'aria-expanded': 'false', 'aria-label': `What “optimal” means for ${d.name}`, title: 'What “optimal” means here' }, 'i');
      info.addEventListener('click', () => {
        const open = info.getAttribute('aria-expanded') !== 'true';
        info.setAttribute('aria-expanded', open ? 'true' : 'false');
        pop.hidden = !open;
      });
      pop.textContent = OPTIMAL_NOTE;
      meta.append(info);
    }
    const head = el(
      'div.bp-card-head',
      {},
      botAvatar(d, { size: 44 }),
      el('div.bp-card-title', {}, el(`h3.bp-name#${headId}`, {}, d.name), meta),
      d.custom ? el('span.bp-custom-badge', {}, 'Yours') : pipsEl(d.difficulty),
    );
    const body = [
      d.summary ? el('p.bp-summary', {}, d.summary) : null,
      pop,
      // a custom bot's stats are estimated from its sliders, unless its template ignores them (customDef: estimated false)
      el('div.bp-fp-wrap', {}, el('p.bp-fp-h', {}, d.estimated ? 'Estimated stats' : 'Target stats'), fingerprintEl(d.fingerprint, { label: `${d.name}: ${d.estimated ? 'estimated' : 'target'} stats` })),
      d.howToBeat ? el('p.bp-beat', {}, el('strong', {}, 'How to beat it: '), d.howToBeat) : null,
    ];
    const seatBtn = el('button.bp-btn.bp-btn-primary.bp-btn-sm', { type: 'button', 'data-action': 'seat', 'aria-describedby': headId }, 'This seat');
    seatBtn.addEventListener('click', () => {
      close('assign');
      call(onAssign, { ref: d.id, scope: 'seat' });
    });
    const actions = el('div.bp-card-actions', {}, seatBtn);
    if (multi) {
      const openBtn = el(
        'button.bp-btn.bp-btn-sm',
        { type: 'button', 'data-action': 'open', 'aria-describedby': headId, title: 'Every seat you have not kept (kept seats stay as they are)' },
        openCount > 1 ? `All open seats (${openCount})` : 'All open seats',
      );
      openBtn.addEventListener('click', () => {
        close('assign');
        call(onAssign, { ref: d.id, scope: 'open' });
      });
      actions.append(openBtn);
    }
    if (d.custom) {
      const edit = el('button.bp-btn.bp-btn-ghost.bp-btn-sm', { type: 'button', 'data-action': 'edit', 'aria-describedby': headId }, 'Edit');
      edit.addEventListener('click', () => call(onEditCustom, d.customId));
      const del = el('button.bp-btn.bp-btn-ghost.bp-btn-sm.bp-btn-danger', { type: 'button', 'data-action': 'delete', 'aria-describedby': headId }, 'Delete');
      let armed = null;
      del.addEventListener('click', () => {
        if (!armed) {
          del.textContent = 'Confirm delete';
          del.classList.add('is-armed');
          armed = setTimeout(() => {
            armed = null;
            del.textContent = 'Delete';
            del.classList.remove('is-armed');
          }, 3500);
          return;
        }
        clearTimeout(armed);
        call(onDeleteCustom, d.customId);
      });
      actions.append(edit, del);
    } else {
      const copy = el('button.bp-btn.bp-btn-ghost.bp-btn-sm', { type: 'button', 'data-action': 'copy', 'aria-describedby': headId, title: 'Open the bot builder with this bot as the template' }, 'Edit a copy');
      copy.addEventListener('click', () => call(onEditCopy, d.id));
      actions.append(copy);
    }
    return el(
      `article.bp-card${isCurrent ? '.is-current' : ''}${d.tier === 'optimal' ? '.is-optimal' : ''}`,
      { 'data-bot': d.id, 'aria-labelledby': headId, 'aria-current': isCurrent ? 'true' : null },
      isCurrent ? el('span.bp-current', {}, 'Current') : null,
      head,
      ...body,
      actions,
    );
  }

  // ---- events
  search.addEventListener('input', () => {
    query = search.value.trim();
    renderList();
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && search.value) {
      e.stopPropagation();
      e.preventDefault();
      search.value = '';
      query = '';
      renderList();
    }
  });
  randomBtn.addEventListener('click', () => {
    if (!visible.length) return;
    const d = visible[Math.floor(Math.random() * visible.length)];
    close('assign');
    call(onAssign, { ref: d.id, scope: 'seat', random: true });
  });
  createBtn.addEventListener('click', () => call(onCreate));
  pinBox.addEventListener('change', () => call(onPin, pinBox.checked));
  closeBtn.addEventListener('click', () => close());
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close();
  });
  const popLayer = pushLayer(drawer, () => close());

  let closed = false;
  function close(reason = 'cancel') {
    if (closed) return;
    closed = true;
    popLayer();
    backdrop.classList.add('is-closing');
    const done = () => backdrop.remove();
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) done();
    else setTimeout(done, 160);
    call(onClose, { reason });
    if (reason !== 'assign' && opener && opener.isConnected && typeof opener.focus === 'function') opener.focus();
  }

  renderTabs();
  renderFilters();
  renderList();
  host.append(backdrop);
  const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  (coarse ? closeBtn : search).focus();

  return {
    el: drawer,
    close: () => close(),
    isOpen: () => !closed,
    /** Refresh the 'My bots' cards after the builder saved or deleted one. */
    setCustomBots(listIn, { highlight: h = null, tab = null } = {}) {
      customs = (listIn || []).map(customDef);
      if (tab) memory.tab = tab;
      highlight = h;
      renderTabs();
      renderList();
    },
  };
}

// ------------------------------------------------------------------ icons (inline SVG, currentColor)

function svg(paths, size = 18) {
  const ns = 'http://www.w3.org/2000/svg';
  const s = document.createElementNS(ns, 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('width', String(size));
  s.setAttribute('height', String(size));
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('fill', 'none');
  s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '2');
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

export function searchIcon() {
  return svg([['circle', { cx: '11', cy: '11', r: '7' }], 'M20 20l-3.5-3.5']);
}

export function diceIcon() {
  return svg([
    ['rect', { x: '4', y: '4', width: '16', height: '16', rx: '3' }],
    ['circle', { cx: '9', cy: '9', r: '1.2', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '15', cy: '15', r: '1.2', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '15', cy: '9', r: '1.2', fill: 'currentColor', stroke: 'none' }],
    ['circle', { cx: '9', cy: '15', r: '1.2', fill: 'currentColor', stroke: 'none' }],
  ]);
}

export function plusIcon() {
  return svg(['M12 5v14', 'M5 12h14']);
}
