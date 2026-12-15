// 13x13 starting-hand grid (heat map) for estimated ranges, the hero's perceived range and push/fold charts.
// Pairs sit on the diagonal, suited hands above it, offsuit hands below (same order as core/ranges ALL_CLASSES).
//
//   rangeGrid(weights, opts) -> HTMLElement
//     weights: { 'AKs': 0..1, ... } (missing = 0). opts: { heroClass ('AKs': outlined), marks ({ label: title }:
//     ringed, e.g. an opponent's actual hand after the hand), size ('mini' | 'full'), tone ('villain' | 'hero' |
//     'jam' | 'call'), labels (class names in the cells; default: full size only), caption }
//     The grid is one role="img" element whose label is the text summary, so it reads well without colour.
//   rangeStats(weights) -> { combos, pct }        weighted combos out of 1326
//   rangeSummary(weights) -> 'TT+, ATs+, KQs, AJo+ (+3 partial)'
//   classOf(hole) -> 'AKs' | null
// Pure DOM building; cheap (169 cells per grid), so a tab may draw several grids at once.

import { el } from './dom.js';
import { fmtPct, fmtNum } from './format.js';
import { GRID_RANKS, gridLabel, comboCount, ALL_CLASSES } from '../core/ranges.js';
import { handClass } from '../core/cards.js';

const w = (weights, l) => {
  const x = weights ? weights[l] : 0;
  return typeof x === 'number' && Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0;
};

/** Hand class of two hole cards ('AKs', 'T9o', '77') or null. */
export function classOf(hole) {
  if (!Array.isArray(hole) || hole.length !== 2 || !hole.every((c) => Number.isInteger(c) && c >= 0 && c < 52)) return null;
  return handClass(hole[0], hole[1]);
}

/** Weighted combos and share of all 1326 starting hands. */
export function rangeStats(weights) {
  let combos = 0;
  for (const l of ALL_CLASSES) combos += comboCount(l) * w(weights, l);
  return { combos, pct: combos / 1326 };
}

/** Compact text summary of the classes played at least half the time. */
export function rangeSummary(weights) {
  if (!weights) return 'no range';
  let full = 0;
  let partial = 0;
  for (const l of ALL_CLASSES) {
    const x = w(weights, l);
    if (x >= 0.5) full++;
    else if (x > 0.02) partial++;
  }
  if (full >= 165) return 'any two cards';
  if (!full && !partial) return 'no hands';
  const parts = [];
  const R = GRID_RANKS; // 'AKQJT98765432'
  // pairs
  const pairOn = (i) => w(weights, R[i] + R[i]) >= 0.5;
  for (let i = 0; i < 13; ) {
    if (!pairOn(i)) {
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < 13 && pairOn(j + 1)) j++;
    const hi = R[i] + R[i];
    const lo = R[j] + R[j];
    parts.push(i === 0 && j > 0 ? `${lo}+` : i === j ? hi : `${hi}-${lo}`);
    i = j + 1;
  }
  // suited / offsuit: for each high card, runs of kickers
  for (const suf of ['s', 'o']) {
    for (let h = 0; h < 12; h++) {
      const on = (k) => w(weights, R[h] + R[k] + suf) >= 0.5;
      for (let k = h + 1; k < 13; ) {
        if (!on(k)) {
          k++;
          continue;
        }
        let j = k;
        while (j + 1 < 13 && on(j + 1)) j++;
        const a = R[h] + R[k] + suf;
        const b = R[h] + R[j] + suf;
        parts.push(k === h + 1 && j > k ? `${b}+` : k === j ? a : `${a}-${b}`);
        k = j + 1;
      }
    }
  }
  let text = parts.join(', ');
  if (partial) text += `${text ? ' ' : ''}(+${partial} partial)`;
  return text || 'no hands';
}

/** Build the 13x13 grid element. */
export function rangeGrid(weights, { heroClass = null, marks = null, size = 'full', tone = 'villain', labels = null, caption = '' } = {}) {
  const showLabels = labels === null ? size !== 'mini' : !!labels;
  const st = rangeStats(weights);
  const summary = rangeSummary(weights);
  const aria = `${caption ? caption + ': ' : ''}${fmtPct(st.pct)} of hands, ${fmtNum(st.combos, 0)} combos: ${summary}${heroClass ? `. Your hand ${heroClass} is outlined` : ''}`;
  const grid = el(`div.hm.hm-${size}.hm-${tone}`, { role: 'img', 'aria-label': aria });
  for (let r = 0; r < 13; r++) {
    for (let c = 0; c < 13; c++) {
      const label = gridLabel(r, c);
      const x = w(weights, label);
      const cls = ['hm-c'];
      if (r === c) cls.push('is-pair');
      if (x >= 0.55) cls.push('is-on');
      if (heroClass && label === heroClass) cls.push('is-hero');
      const mark = marks && marks[label];
      if (mark) cls.push('is-mark');
      const cell = el(`span.${cls.join('.')}`, { 'aria-hidden': 'true', title: `${label}: ${x >= 0.995 ? 'always' : x <= 0.005 ? 'never' : fmtPct(x)}${mark ? ` · ${mark}` : ''}${heroClass && label === heroClass ? ' · your hand' : ''}` });
      cell.style.setProperty('--w', String(Math.round(x * 100) / 100));
      if (showLabels) cell.append(el('span.hm-l', {}, label));
      grid.append(cell);
    }
  }
  return grid;
}
