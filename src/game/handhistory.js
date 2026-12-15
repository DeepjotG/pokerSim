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
  const bbAnte = rec.anteType === 'bb';
  out.push(`Hand #${rec.number}  No-Limit Hold'em  ${rec.smallBlind}/${rec.bigBlind}${rec.ante ? ` ${bbAnte ? 'BB ante' : 'ante'} ${rec.ante}` : ''}`);
  // dead button: the button sits on the seat of a player who busted
  const deadButton = !(rec.startStacks[rec.dealer] > 0 || (rec.holes[rec.dealer] || []).length);
  out.push(`Button: ${deadButton ? `seat ${rec.dealer + 1} (dead button)` : name(rec.dealer)}`);
  rec.names.forEach((n, i) => {
    if (rec.startStacks[i] > 0 || rec.holes[i].length) out.push(`Seat ${i + 1}: ${n} (${amt(rec.startStacks[i])})${rec.positions[i] ? ` [${rec.positions[i]}]` : ''}`);
  });
  let street = 'preflop';
  out.push('*** HOLE CARDS ***');
  if (heroSeat >= 0 && rec.holes[heroSeat].length) out.push(`Dealt to ${name(heroSeat)} [${cardsToString(rec.holes[heroSeat])}]`);
  for (const e of rec.events) {
    if (e.type === 'post') {
      // a player left all-in by an earlier post has nothing more to post (the ante line already says all-in)
      if (!(e.amount > 0)) continue;
      const what = e.kind === 'ante' ? (e.dead || bbAnte ? 'the big blind ante' : 'the ante') : e.kind === 'sb' ? 'small blind' : 'big blind';
      out.push(`${name(e.player)} posts ${what} ${amt(e.amount)}${e.allIn ? ' and is all-in' : ''}`);
    } else if (e.type === 'street') {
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
    const ws = p.winners || [];
    if (ws.length > 1) {
      const shares = Array.isArray(p.shares) && p.shares.length === ws.length ? p.shares : splitShares(p.amount, ws, rec);
      out.push(`${label} ${amt(p.amount)} split: ${ws.map((w, j) => `${name(w)} ${amt(shares[j])}`).join(', ')}`);
    } else out.push(`${label} ${amt(p.amount)} won by ${ws.map(name).join(', ')}`);
  });
  if (rec.board.length) out.push(`Board [${cardsToString(rec.board)}]`);
  if (revealAll) {
    rec.holes.forEach((h, i) => {
      if (h.length && !(r.showdown && r.scores[i] !== undefined)) out.push(`${name(i)} had [${cardsToString(h)}] (not shown)`);
    });
  }
  return out.join('\n');
}

/**
 * Each winner's share of a split pot, as the engine pays it (records made before the engine stored pot.shares):
 * equal shares, the odd chips to the winners closest to the left of the button.
 */
function splitShares(amount, winners, rec) {
  const n = rec.names.length;
  const share = Math.floor(amount / winners.length);
  let odd = amount - share * winners.length;
  const dist = (i) => (i - rec.dealer + n - 1) % n;
  const got = {};
  for (const w of [...winners].sort((a, b) => dist(a) - dist(b))) {
    const extra = odd > 0 ? 1 : 0;
    odd -= extra;
    got[w] = share + extra;
  }
  return winners.map((w) => got[w]);
}
