// Toasts: short notifications above the dock (blind levels, eliminations, rebuys, mistakes) and the compact grade
// pill shown after each hero decision when the HUD is on or coach timing is 'After I act'. At most three are
// visible; each one closes on its own (paused while hovered or focused) or with its close button.
//
//   mountToasts(root, { onReview, onRetry, canRetry }) -> { show(opts), grade(decision), clear() }
//   show({ kind: 'info'|'good'|'warn'|'bad', text, retry?, review?, duration?, key? }): a toast with the same key
//   (default: the same text) replaces the older one, e.g. key 'blinds' keeps only the newest blind level
//   grade(decision): 'Mistake · -1.2 bb est.' with Retry (when the controller can still take it back) and Why?

import { el, clear } from './dom.js';
import { gradeInfo, fmtNum } from './format.js';

const MAX = 3;
const ICONS = {
  info: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/></svg>',
  good: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.5 2.5L16 9.5"/></svg>',
  warn: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/></svg>',
  bad: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/></svg>',
};
const LIFETIME = { info: 3200, good: 3000, warn: 5000, bad: 6000 };

export function mountToasts(root, { onReview = () => {}, onRetry = () => {}, canRetry = () => false } = {}) {
  const live = [];

  function remove(t) {
    const i = live.indexOf(t);
    if (i < 0) return;
    live.splice(i, 1);
    clearTimeout(t.timer);
    t.node.classList.add('leaving');
    setTimeout(() => t.node.remove(), 220);
  }

  function arm(t) {
    clearTimeout(t.timer);
    t.timer = setTimeout(() => remove(t), t.left);
    t.started = performance.now();
  }

  function add(node, { duration, key = null }) {
    if (key) {
      const dup = live.find((t) => t.key === key);
      if (dup) remove(dup);
    }
    while (live.length >= MAX) remove(live[0]);
    const t = { node, key, left: duration, timer: null, started: 0 };
    node.addEventListener('pointerenter', () => {
      clearTimeout(t.timer);
      t.left = Math.max(1200, t.left - (performance.now() - t.started));
    });
    node.addEventListener('pointerleave', () => arm(t));
    node.addEventListener('focusin', () => clearTimeout(t.timer));
    node.addEventListener('focusout', () => arm(t));
    live.push(t);
    root.append(node);
    arm(t);
    return t;
  }

  function button(label, onclick, cls = '') {
    return el(`button.btn.small${cls}`, { type: 'button', onclick }, label);
  }

  return {
    show({ kind = 'info', text = '', retry = null, review = false, duration, key = null } = {}) {
      if (!text) return null;
      const k = LIFETIME[kind] ? kind : 'info';
      const node = el(`div.toast.${k}`, { role: k === 'bad' ? 'alert' : 'status' });
      const close = el('button.toast-close', { type: 'button', 'aria-label': 'Dismiss', onclick: () => remove(t) }, '×');
      const actions = el('span.toast-actions');
      if (retry) actions.append(button('Retry', () => (remove(t), onRetry(retry)), '.primary'));
      if (review) actions.append(button('Why?', () => (remove(t), onReview(review))));
      node.append(el('span.toast-icon', { html: ICONS[k] }), el('span.toast-text', {}, text));
      if (actions.firstChild) node.append(actions);
      node.append(close);
      const t = add(node, { duration: duration || (retry ? 7000 : LIFETIME[k]), key: key || text });
      return t;
    },

    /** Post-decision grade pill (HUD layer / 'After I act'). */
    grade(decision) {
      if (!decision || !decision.grade) return null;
      const g = decision.grade;
      const info = gradeInfo(g.grade);
      const bad = ['mistake', 'blunder', 'inaccuracy'].includes(g.grade);
      const loss = g.grade === 'best' || g.grade === 'in-mix' ? NaN : Number(g.evLossBB); // a play in the mix loses nothing
      const exact = g.exact || (decision.advice && decision.advice.source === 'NASH_HU');
      const lossText = Number.isFinite(loss) && loss >= 0.05 ? ` · −${fmtNum(loss, loss < 1 ? 2 : 1)} bb${exact ? '' : ' est.'}` : '';
      const tone = info.tone === 'bad' ? 'bad' : info.tone === 'warn' ? 'warn' : 'good';
      const node = el(`div.toast.grade.${tone}`, { role: 'status' });
      const text = el('span.toast-text', {}, el('b', {}, `${info.icon || ''} ${info.label}`.trim()), lossText);
      const actions = el('span.toast-actions');
      if (bad && canRetry(decision.index)) actions.append(button('Retry', () => (remove(t), onRetry(decision.index)), '.primary'));
      actions.append(button('Why?', () => (remove(t), onReview({ decision }))));
      node.append(text, actions);
      const t = add(node, { duration: bad ? 6000 : 2200, key: 'grade' });
      return t;
    },

    clear() {
      for (const t of [...live]) remove(t);
      clear(root);
    },
  };
}
