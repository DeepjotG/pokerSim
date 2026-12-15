// Plain-text hand histories (close to the format poker sites use), for the review
// panel and for copying a hand out of the app.

import { cardsToString } from '../core/cards.js';
import { describeScore } from '../core/evaluator.js';

const VERB = { fold: 'folds', check: 'checks', call: 'calls', bet: 'bets', raise: 'raises' };

/**
 * @param {object} rec a hand record from Session.history
 * @param {{heroSeat?: number, revealAll?: boolean, unit?: 'chips'|'bb'}} opts
 */
export function formatHand(rec, { heroSeat = -1, revealAll = false, unit = 'chips' } = {}) {
  const bb = rec.bigBlind;
  const amt = (x) => (unit === 'bb' ? `${+(x / bb).toFixed(2)}bb` : `${x}`);
  const name = (i) => rec.names[i];
  const out = [];
  out.push(`Hand #${rec.number}  No-Limit Hold'em  ${rec.smallBlind}/${rec.bigBlind}${rec.ante ? ` ante ${rec.ante}` : ''}`);
  out.push(`Button: ${name(rec.dealer)}`);
  rec.names.forEach((n, i) => {
    if (rec.startStacks[i] > 0 || rec.holes[i].length) out.push(`Seat ${i + 1}: ${n} (${amt(rec.startStacks[i])})${rec.positions[i] ? ` [${rec.positions[i]}]` : ''}`);
  });
  let street = 'preflop';
  out.push('*** HOLE CARDS ***');
  if (heroSeat >= 0 && rec.holes[heroSeat].length) out.push(`Dealt to ${name(heroSeat)} [${cardsToString(rec.holes[heroSeat])}]`);
  for (const e of rec.events) {
    if (e.type === 'post') out.push(`${name(e.player)} posts ${e.kind === 'ante' ? 'the ante' : e.kind === 'sb' ? 'small blind' : 'big blind'} ${amt(e.amount)}`);
    else if (e.type === 'street') {
      street = e.street;
      out.push(`*** ${street.toUpperCase()} *** [${cardsToString(e.board)}]  (pot ${amt(e.pot)})`);
    } else if (e.type === 'action') {
      const v = VERB[e.action] || e.action;
      let line = `${name(e.player)} ${v}`;
      if (e.action === 'call') line += ` ${amt(e.amount)}`;
      if (e.action === 'bet') line += ` ${amt(e.to)}`;
      if (e.action === 'raise') line += ` to ${amt(e.to)}`;
      if (e.allIn) line += ' and is all-in';
      out.push(line);
    } else if (e.type === 'refund') out.push(`Uncalled bet (${amt(e.amount)}) returned to ${name(e.player)}`);
  }
  const r = rec.result;
  if (r.showdown) {
    out.push('*** SHOWDOWN ***');
    for (const [seat, score] of Object.entries(r.scores)) out.push(`${name(+seat)} shows [${cardsToString(rec.holes[seat])}] (${describeScore(score)})`);
  }
  out.push('*** SUMMARY ***');
  r.pots.forEach((p, k) => {
    const label = r.pots.length > 1 ? (k === 0 ? 'Main pot' : `Side pot ${k}`) : 'Pot';
    out.push(`${label} ${amt(p.amount)} won by ${p.winners.map(name).join(', ')}`);
  });
  if (rec.board.length) out.push(`Board [${cardsToString(rec.board)}]`);
  if (revealAll) {
    rec.holes.forEach((h, i) => {
      if (h.length && !(r.showdown && r.scores[i] !== undefined)) out.push(`${name(i)} had [${cardsToString(h)}] (not shown)`);
    });
  }
  return out.join('\n');
}
