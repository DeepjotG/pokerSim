// Push/fold drill panel: a slim score bar above the dock (push/fold drill sessions only) with a verdict after every
// decision and a flash of the 13x13 Nash chart for that spot with the hero's hand outlined.
//
//   mountDrill(root, controller, { getSettings }) -> { destroy() }
//   root: the #drill slot (app.js shows it only when session.mode === 'pushfold'; the panel also stays empty
//   otherwise). Verdicts use the heads-up jam-or-fold equilibrium (src/strategy/pushfold.js: chip EV, exact card
//   removal, solved locally in idle time) for the two canonical spots: small blind when everyone folded to it, big
//   blind facing the small blind's jam. Other spots (e.g. the bot limped) fall back to the coach's grade.
//   EV lost is measured against a Nash opponent (pushGain / callGain), in big blinds. A deviation that costs less than
//   CLOSE_BB is a 'close' call: it keeps the streak and counts as accurate (the EV lost still counts).
// Pure helpers (exported for tests): classifySpot, nashVerdict, drillStats, CLOSE_BB.

import { el, clear } from './dom.js';
import { fmtNum, fmtPct } from './format.js';
import { gradeChip, icon, num, lossOf } from './hud.js';
import { rangeGrid, classOf, rangeStats } from './heatmap.js';
import { pushFoldChart } from '../strategy/pushfold.js';

const GOOD = new Set(['best', 'in-mix', 'fine']);
const FLASH_MS = 2600;
/** A pure-strategy deviation that costs less than this (bb) is a close call, not a mistake. */
export const CLOSE_BB = 0.05;

const guard = (fn) => {
  try {
    return fn();
  } catch (err) {
    console.error('[drill]', err);
    return undefined;
  }
};
const idle = (fn) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(fn, { timeout: 600 }) : setTimeout(fn, 30));

// ------------------------------------------------------------------ pure helpers

/**
 * The jam-or-fold spot of the hero's action at events[idx]: 'sb' (everyone folded to the hero in the small blind),
 * 'bb' (hero in the big blind facing only the small blind's all-in) or null (anything else).
 */
export function classifySpot(events, idx, { hero, sb, bb }) {
  if (!Array.isArray(events) || idx < 0 || idx >= events.length) return null;
  const e = events[idx];
  if (!e || e.type !== 'action' || e.player !== hero || e.street !== 'preflop') return null;
  const prior = events.slice(0, idx).filter((x) => x && x.type === 'action');
  if (prior.some((x) => x.player === hero)) return null;
  const vol = prior.filter((x) => x.action !== 'fold');
  if (hero === sb && vol.length === 0) return 'sb';
  if (hero === bb && vol.length === 1 && vol[0].player === sb && vol[0].allIn && (vol[0].action === 'raise' || vol[0].action === 'bet')) return 'bb';
  return null;
}

/**
 * Verdict of a jam-or-fold decision against the chart. chart: pushFoldChart result; spot 'sb' | 'bb';
 * folded: the hero folded. Returns { ok, mixed, close, freq, gain, evLoss, verb } or null without chart data for cls.
 * close: off the chart but within CLOSE_BB of the best play (counted as ok).
 */
export function nashVerdict(chart, spot, cls, folded) {
  if (!chart || !cls) return null;
  const freq = num(spot === 'sb' ? chart.push && chart.push[cls] : chart.call && chart.call[cls]);
  const gain = num(spot === 'sb' ? chart.pushGain && chart.pushGain[cls] : chart.callGain && chart.callGain[cls]);
  if (freq === null) return null;
  const mixed = freq > 0.1 && freq < 0.9;
  const onChart = mixed ? true : folded ? freq <= 0.1 : freq >= 0.9;
  const evLoss = gain === null ? null : folded ? Math.max(0, gain) : Math.max(0, -gain);
  const close = !onChart && evLoss !== null && evLoss < CLOSE_BB;
  return { ok: onChart || close, mixed, close, freq, gain, evLoss, verb: spot === 'sb' ? 'jam' : 'call' };
}

/** Display parts of a Nash verdict: { tone ('good' | 'ok' | 'bad'), head ('Correct' | 'Fine' | 'Close' | 'Wrong') }. */
function verdictLook(v) {
  if (v.close) return { tone: 'ok', head: 'Close' };
  if (v.mixed) return { tone: 'ok', head: 'Fine' };
  return v.ok ? { tone: 'good', head: 'Correct' } : { tone: 'bad', head: 'Wrong' };
}

/**
 * What the hero did, in the words of the verdict: 'fold' | 'raise' (a raise smaller than all-in) | 'limp' (completing
 * the small blind; a completion that puts the hero all-in is a jam in all but name) | the spot's verb ('jam' in the SB,
 * 'call' in the BB). Pure.
 */
export function didVerb(v) {
  if (!v) return '';
  if (v.chosen === 'fold') return 'fold';
  if (v.smallRaise) return 'raise';
  if (v.spot === 'sb' && !v.allIn && (v.chosen === 'call' || v.chosen === 'check')) return 'limp';
  return v.verb;
}

/**
 * At a new decision the last verdict's flashing chart gives way unless it is pinned: for the same depth and seat it
 * would show the answer, and on a phone it covers the hero's cards whatever the spot. Pure.
 */
export function flashGivesWay({ pinned = false, visible = false } = {}) {
  return !pinned && !!visible;
}

/** Score of a list of judged decisions [{ ok, evLoss }] (oldest first). */
export function drillStats(list) {
  const judged = (list || []).filter((v) => v && typeof v.ok === 'boolean');
  let streak = 0;
  for (let i = judged.length - 1; i >= 0 && judged[i].ok; i--) streak++;
  let best = 0;
  let run = 0;
  for (const v of judged) {
    run = v.ok ? run + 1 : 0;
    best = Math.max(best, run);
  }
  const ok = judged.filter((v) => v.ok).length;
  const lost = judged.reduce((s, v) => s + (num(v.evLoss) !== null && v.evLoss > 0 ? v.evLoss : 0), 0);
  return { n: judged.length, ok, accuracy: judged.length ? ok / judged.length : null, streak, best, lostBB: lost };
}

// ------------------------------------------------------------------ the panel

export function mountDrill(root, controller, { getSettings } = {}) {
  const C = controller;
  const settings = () => {
    try {
      return (getSettings && getSettings()) || {};
    } catch {
      return {};
    }
  };
  const st = {
    eq: null, // 169x169 equity matrix (loaded lazily)
    eqLoading: false,
    verdicts: new Map(), // decision index -> { ok, evLoss, ... }
    last: null, // last verdict shown
    prompt: null,
    flashTimer: 0,
    chartPinned: false,
    chartFor: null, // { depth, spot, cls }
  };

  const S = () => C.session;
  const active = () => !!S() && S().mode === 'pushfold';
  const reduced = () => settings().animations === 'off' || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);

  root.classList.add('drill-root');
  const bar = el('div.drill-bar');
  const titleEl = el('div.drill-title', {}, el('b', {}, 'Push/fold drill'), el('span.drill-depth'));
  const statsEl = el('div.drill-stats', { 'aria-live': 'off' });
  const msgEl = el('div.drill-msg', { role: 'status', 'aria-live': 'polite' });
  const chartBtn = el('button.drill-chart-btn', { type: 'button', 'aria-pressed': 'false', title: 'Show the Nash chart for this depth' }, icon('eye', { size: 14 }), el('span', {}, 'Chart'));
  const chartBox = el('div.drill-chart', { hidden: true });
  bar.append(titleEl, msgEl, statsEl, chartBtn);
  const panel = el('div.drill', {}, bar, chartBox);
  clear(root);
  root.append(panel);

  chartBtn.addEventListener('click', () =>
    guard(() => {
      st.chartPinned = !st.chartPinned;
      chartBtn.setAttribute('aria-pressed', st.chartPinned ? 'true' : 'false');
      if (st.chartPinned) showChart(st.chartFor || defaultChartFor(), { flash: false });
      else hideChart();
    }),
  );

  // ---------------------------------------------------------------- chart data

  function ensureMatrix(then) {
    if (st.eq) return then && then();
    if (st.eqLoading) return undefined;
    st.eqLoading = true;
    import('../core/hu-matrix.js')
      .then((m) => m.loadEquityMatrix())
      .then((eq) => {
        st.eq = eq;
        st.eqLoading = false;
        if (then) idle(() => guard(then));
        idle(() => guard(rejudgeAll));
      })
      .catch((err) => {
        st.eqLoading = false;
        console.error('[drill] equity matrix', err);
      });
    return undefined;
  }

  function stakesOf(rec) {
    const g = S() && S().game;
    const bb = (rec && rec.bigBlind) || (g && g.bigBlind) || 2;
    const sb = (rec && rec.smallBlind) || (g && g.smallBlind) || bb / 2;
    const ante = (rec && rec.ante != null ? rec.ante : g && g.ante) || 0;
    const anteType = g && g.anteType === 'bb' ? 'bb' : 'classic';
    // the solver takes a per-player ante; a big-blind ante is spread over both players (same dead money)
    return { sbBB: sb / bb, anteBB: anteType === 'bb' ? ante / bb / 2 : ante / bb };
  }

  function chartOf(depth, rec) {
    if (!st.eq || !num(depth)) return null;
    const { sbBB, anteBB } = stakesOf(rec);
    return guard(() => pushFoldChart(st.eq, depth, { sb: sbBB, ante: anteBB })) || null;
  }

  function defaultChartFor() {
    const s = S();
    return { depth: s && s.drillDepth, spot: 'sb', cls: null };
  }

  // ---------------------------------------------------------------- judging

  /** Verdict of controller decision d (cached by its index). */
  function judge(d) {
    if (st.verdicts.has(d.index)) return st.verdicts.get(d.index);
    const s = S();
    const hero = s.hero;
    let rec = s.history.find((r) => r.number === d.handNumber) || null;
    let events = rec ? rec.events : null;
    let meta = rec ? { sb: rec.sb, bb: rec.bb, depth: rec.drillDepth } : null;
    if (!rec && s.hand && s.hand.number === d.handNumber) {
      events = s.hand.events;
      meta = { sb: s.hand.sb, bb: s.hand.bb, depth: s.drillDepth };
    }
    let v = null;
    if (events && meta) {
      // the hero's k-th decision of the hand = the hero's k-th action event
      const k = C.decisions.filter((x) => x.handNumber === d.handNumber && x.index < d.index).length;
      const idxs = [];
      events.forEach((e, i) => {
        if (e.type === 'action' && e.player === hero) idxs.push(i);
      });
      const idx = idxs[k];
      const spot = idx === undefined ? null : classifySpot(events, idx, { hero, sb: meta.sb, bb: meta.bb });
      const cls = classOf(d.hole);
      if (spot && cls) {
        const chart = chartOf(meta.depth, rec);
        if (!chart) return { pending: true, spot, cls, depth: meta.depth };
        const nv = nashVerdict(chart, spot, cls, d.chosen && d.chosen.type === 'fold');
        if (nv) v = { ...nv, source: 'nash', spot, cls, depth: meta.depth, chosen: d.chosen ? d.chosen.type : '', allIn: isJam(events[idx]), smallRaise: !!(d.chosen && d.chosen.type === 'raise' && spot === 'sb' && !isJam(events[idx])) };
      }
    }
    if (!v) {
      const g = d.grade && d.grade.grade;
      v = g ? { ok: GOOD.has(g), evLoss: lossOf(d.grade), source: 'coach', grade: d.grade, cls: classOf(d.hole), depth: meta ? meta.depth : null, chosen: d.chosen ? d.chosen.type : '' } : { ok: null, source: 'none' };
    }
    st.verdicts.set(d.index, v);
    return v;
  }

  const isJam = (e) => !!(e && e.allIn);

  function rejudgeAll() {
    for (const [k, v] of st.verdicts) if (v && v.pending) st.verdicts.delete(k);
    if (st.last && st.last.pending && st.last.decision) st.last = { ...judge(st.last.decision), decision: st.last.decision };
    render();
  }

  // ---------------------------------------------------------------- render

  function statsNow() {
    const s = S();
    if (!s) return { ...drillStats([]), allNash: true };
    const list = C.decisions.map((d) => judge(d)).filter((v) => v && !v.pending);
    // decisions outside the two jam-or-fold spots are graded by the coach: their EV loss is the coach's estimate
    return { ...drillStats(list), allNash: list.every((v) => v.source !== 'coach') };
  }

  function render() {
    if (!active()) {
      panel.hidden = true;
      hideChart();
      return;
    }
    panel.hidden = false;
    const s = S();
    titleEl.querySelector('.drill-depth').textContent = num(s.drillDepth) ? `${fmtNum(s.drillDepth, 1)} bb` : '';
    const ps = statsNow();
    clear(statsEl);
    statsEl.append(
      stat('Streak', String(ps.streak), ps.best > ps.streak ? `best ${ps.best}` : '', ps.streak >= 5 ? 'is-hot' : ''),
      stat('Accuracy', ps.accuracy === null ? '–' : fmtPct(ps.accuracy), ps.n ? `${ps.ok}/${ps.n}` : '', '', `Decisions that match the Nash chart; mixed hands and close calls (costing under ${fmtNum(CLOSE_BB, 2)} bb) count as correct`),
      stat('EV lost', ps.n ? `${fmtNum(ps.lostBB, 2)} bb` : '–', ps.allNash ? 'vs Nash' : 'vs Nash + coach', '', ps.allNash ? 'Chip EV given up against a Nash opponent, in big blinds' : 'Chip EV given up: against a Nash opponent in the jam-or-fold spots, the coach estimate elsewhere'),
    );
    renderMsg();
  }

  function stat(label, value, sub, cls = '', title = '') {
    return el(`span.drill-stat${cls ? '.' + cls : ''}`, { title: title || null }, el('span.drill-stat-l', {}, label), el('b.drill-stat-v', {}, value), sub ? el('span.drill-stat-s', {}, sub) : null);
  }

  const didText = didVerb;
  const verdictIcon = (look) => (look.tone === 'bad' ? icon('cross', { size: 12, cls: 'drill-ic' }) : look.head === 'Close' ? el('span.drill-ic', { 'aria-hidden': 'true' }, '≈') : icon('check', { size: 12, cls: 'drill-ic' }));

  function lastChip(v) {
    if (!v || v.pending || v.source === 'none') return null;
    if (v.source === 'coach') return el('span.drill-last', {}, 'Last: ', gradeChip(v.grade, { compact: true }));
    const look = verdictLook(v);
    return el('span.drill-last', {}, 'Last: ', el(`span.drill-verdict.is-small.tone-${look.tone}`, {}, verdictIcon(look), look.head), ` ${didText(v)} ${v.cls || ''}`.trimEnd());
  }

  function renderMsg() {
    clear(msgEl);
    msgEl.className = 'drill-msg';
    if (st.prompt) {
      msgEl.classList.add('is-prompt');
      // lastChip() is null before the first verdict (Element.append(null) would print 'null')
      msgEl.append(...[el('span.drill-q', {}, st.prompt), lastChip(st.last)].filter(Boolean));
      return;
    }
    const v = st.last;
    if (!v) {
      msgEl.append(el('span.drill-muted', {}, 'Jam or fold: the verdict and the Nash chart appear after each decision.'));
      return;
    }
    if (v.pending) {
      msgEl.append(el('span.drill-muted', {}, 'Checking against the Nash chart…'));
      return;
    }
    if (v.source === 'nash') {
      const look = verdictLook(v);
      msgEl.classList.add(look.tone === 'bad' ? 'is-bad' : 'is-good');
      const did = { fold: 'folded', jam: 'jammed', call: 'called', raise: 'raised', limp: 'limped' }[didText(v)] || 'played';
      const at = num(v.depth) ? ` at ${fmtNum(v.depth, 1)} bb` : '';
      const pos = v.spot === 'sb' ? 'in the SB' : 'in the BB vs a jam';
      const nash = v.mixed ? `Nash mixes it (${v.verb}s ${fmtPct(v.freq)})` : `Nash ${v.freq >= 0.9 ? `${v.verb}s` : 'folds'} it`;
      const gain = num(v.gain);
      const loss = num(v.evLoss);
      // correct / mixed: the margin over folding; close: how little it cost; wrong: what it cost
      const ev = gain === null ? '' : ` · ${v.verb} ${gain >= 0 ? '+' : '−'}${fmtNum(Math.abs(gain), 2)} bb vs fold`;
      const tail = v.close ? (loss !== null ? `, but only by ${fmtNum(loss, 2)} bb` : '') : !v.ok ? (loss !== null ? ` · cost ${fmtNum(loss, 2)} bb` : '') : ev;
      msgEl.append(
        el(`span.drill-verdict.tone-${look.tone}`, {}, verdictIcon(look), el('b', {}, look.head)),
        el('span.drill-why', {}, `You ${did} ${v.cls || 'your hand'} ${pos}${at}: ${nash}${tail}${v.smallRaise ? ' · a smaller raise is not part of the jam-or-fold game' : didText(v) === 'limp' ? ' · a limp is not part of the jam-or-fold game' : ''}`),
      );
      return;
    }
    if (v.source === 'coach') {
      msgEl.append(gradeChip(v.grade, { exact: false }), el('span.drill-why', {}, 'Not a jam-or-fold spot: graded by the coach.'));
      return;
    }
    msgEl.append(el('span.drill-muted', {}, 'This decision was not graded.'));
  }

  function showChart(cf, { flash = true } = {}) {
    if (!cf || !num(cf.depth)) return;
    if (!st.eq) {
      ensureMatrix(() => showChart(cf, { flash }));
      return;
    }
    const chart = chartOf(cf.depth, null);
    if (!chart) return;
    const spot = cf.spot === 'bb' ? 'bb' : 'sb';
    const weights = spot === 'sb' ? chart.push : chart.call;
    const pct = num(spot === 'sb' ? chart.pushPct : chart.callPct) ?? rangeStats(weights).pct;
    clear(chartBox);
    chartBox.append(
      el('div.drill-chart-h', {}, el('b', {}, spot === 'sb' ? `SB jams ${fmtPct(pct)}` : `BB calls ${fmtPct(pct)}`), el('span', {}, ` at ${fmtNum(cf.depth, 1)} bb${cf.cls ? ` · you: ${cf.cls}` : ''}`)),
      rangeGrid(weights, { heroClass: cf.cls || null, size: 'mini', tone: spot === 'sb' ? 'jam' : 'call', caption: `Nash ${spot === 'sb' ? 'jam' : 'call'} range at ${fmtNum(cf.depth, 1)} bb` }),
      el('p.drill-chart-f', {}, 'Heads-up jam-or-fold Nash, chip EV (exact for this game).'),
    );
    chartBox.hidden = false;
    chartBox.classList.remove('is-out');
    if (!reduced() && chartBox.animate) chartBox.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 160, easing: 'ease-out' });
    clearTimeout(st.flashTimer);
    if (flash && !st.chartPinned) st.flashTimer = setTimeout(() => hideChart(true), FLASH_MS);
  }

  function hideChart(fade = false) {
    clearTimeout(st.flashTimer);
    if (chartBox.hidden) return;
    if (fade && !reduced() && chartBox.animate) {
      const a = chartBox.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: 'ease-in' });
      a.onfinish = () => {
        if (!st.chartPinned) chartBox.hidden = true;
      };
    } else chartBox.hidden = true;
  }

  // ---------------------------------------------------------------- events

  const offs = [];
  const on = (type, fn) => offs.push(C.on(type, (d) => guard(() => fn(d || {}))));

  function warmChart() {
    if (!active()) return;
    ensureMatrix(() => {
      const s = S();
      if (s && num(s.drillDepth)) chartOf(s.drillDepth, null);
    });
    const s = S();
    if (st.eq && s && num(s.drillDepth)) idle(() => guard(() => chartOf(s.drillDepth, null)));
  }

  on('game', () => {
    st.verdicts.clear();
    st.last = null;
    st.prompt = null;
    st.chartFor = null;
    hideChart();
    warmChart();
    render();
  });
  on('hand', () => {
    // the verdict and the chart flash stay up while the next hand is dealt (fast play); they give way at the next
    // decision when they could give its answer away (see 'heroTurn')
    st.prompt = null;
    warmChart();
    render();
  });
  on('heroTurn', ({ view }) => promptFor(view));
  function promptFor(view) {
    if (!active()) return;
    const s = S();
    const h = s.hand;
    const hero = s.hero;
    const cls = view && view.hole ? classOf(view.hole) : null;
    const depth = num(s.drillDepth);
    const idx = h.events.length; // the hero's action will be the next event
    const spot = classifySpot([...h.events, { type: 'action', player: hero, street: 'preflop', action: 'check' }], idx, { hero, sb: h.sb, bb: h.bb });
    const d = depth ? `${fmtNum(depth, 1)} bb` : '';
    st.prompt = spot === 'sb' ? `Small blind, ${d}${cls ? ` with ${cls}` : ''}: jam or fold?` : spot === 'bb' ? `Big blind facing a jam, ${d}${cls ? ` with ${cls}` : ''}: call or fold?` : `Your decision${cls ? ` with ${cls}` : ''}`;
    const next = { depth, spot: spot || 'sb', cls };
    // the last verdict's flashing chart gives way (same depth and seat: it would show the answer; any spot: on a phone
    // it covers the hero's cards); a pinned chart follows the new spot below
    if (flashGivesWay({ pinned: st.chartPinned, visible: !chartBox.hidden })) hideChart();
    st.chartFor = next;
    if (st.chartPinned) showChart(st.chartFor, { flash: false });
    render();
  }
  on('graded', ({ decision }) => {
    if (!active() || !decision) return;
    st.prompt = null;
    const v = judge(decision);
    st.last = { ...v, decision };
    if (v && (v.source === 'nash' || v.pending)) {
      st.chartFor = { depth: v.depth, spot: v.spot, cls: v.cls };
      showChart(st.chartFor, { flash: true });
    }
    render();
  });
  on('restore', () => {
    // take-backs drop the undone decisions from controller.decisions: forget their verdicts
    const keep = new Set(C.decisions.map((d) => d.index));
    for (const k of [...st.verdicts.keys()]) if (!keep.has(k)) st.verdicts.delete(k);
    st.last = null;
    st.prompt = null;
    hideChart();
    render();
  });
  on('handEnd', () => render());
  on('settings', () => render());

  warmChart();
  // mounted while the hero is already deciding (e.g. the first spot of a drill started right after boot):
  // build the prompt now, the 'heroTurn' event for this decision has already fired
  if (active() && C.phase === 'hero' && S().hero >= 0 && S().isHumanTurn()) guard(() => promptFor(S().game.viewFor(S().hero)));
  else render();

  return {
    destroy() {
      offs.forEach((f) => f());
      clearTimeout(st.flashTimer);
      clear(root);
      root.classList.remove('drill-root');
    },
  };
}
