// Plain-language description of a hand on a board, and of the board itself.
//
//   boardTexture(board)        dry / semi-wet / wet, paired, flush & straight possibilities
//   classifyHand(hole, board)  "Top pair, good kicker", draws (flush draw, open-ender, gutshot,
//                              backdoors, overcards) and a coarse strength tier
//
// Used by the coach overlay ("what do I have?"), by rule-based bots and by the
// postflop strategy as cheap features. Equity calculations stay in core/equity.js.

import { evaluate, describeScore, straightHigh } from '../core/evaluator.js';
import { RANK_NAMES, RANK_PLURALS, rankOf, suitOf, handClass } from '../core/cards.js';
import { CLASS_PERCENTILE } from '../core/ranges.js';

const popcount = (x) => {
  let n = 0;
  while (x) {
    x &= x - 1;
    n++;
  }
  return n;
};

const rankMaskOf = (cards) => cards.reduce((m, c) => m | (1 << rankOf(c)), 0);

/** Highest card rank of `suit` that is not on the board (the "nut" card of that suit). */
function nutRankOfSuit(board, suit) {
  for (let r = 12; r >= 0; r--) if (!board.some((c) => rankOf(c) === r && suitOf(c) === suit)) return r;
  return -1;
}

export function boardTexture(board) {
  if (board.length < 3) return null;
  const rc = new Array(13).fill(0);
  const sc = [0, 0, 0, 0];
  for (const c of board) {
    rc[rankOf(c)]++;
    sc[suitOf(c)]++;
  }
  const maxSuit = Math.max(...sc);
  const pairs = rc.filter((x) => x >= 2).length;
  const mask = rankMaskOf(board);
  const m = (mask << 1) | ((mask >> 12) & 1); // bit 0 = ace playing low
  let maxWindow = 0;
  for (let low = 0; low <= 9; low++) maxWindow = Math.max(maxWindow, popcount((m >> low) & 31));
  const high = Math.max(...board.map(rankOf));
  const broadway = board.filter((c) => rankOf(c) >= 8).length;
  const street = board.length === 3 ? 'flop' : board.length === 4 ? 'turn' : 'river';
  let wet = 0;
  if (maxSuit >= 3) wet += 0.45;
  else if (maxSuit === 2 && street !== 'river') wet += 0.22;
  if (maxWindow >= 4) wet += 0.45;
  else if (maxWindow === 3) wet += 0.33;
  else if (maxWindow === 2) wet += 0.12;
  if (pairs) wet -= 0.12;
  wet = Math.max(0, Math.min(1, wet));
  const label = wet >= 0.55 ? 'wet' : wet >= 0.3 ? 'semi-wet' : 'dry';
  const bits = [];
  if (rc.some((x) => x >= 3)) bits.push('trips on board');
  else if (pairs === 2) bits.push('double-paired');
  else if (pairs === 1) bits.push('paired');
  if (maxSuit >= 4) bits.push('four to a flush');
  else if (maxSuit === 3) bits.push(board.length === 3 ? 'monotone' : 'three to a flush');
  else if (maxSuit === 2 && street !== 'river') bits.push('two-tone');
  else bits.push('rainbow');
  if (maxWindow >= 4) bits.push('four to a straight');
  else if (maxWindow === 3) bits.push('straight possible');
  else if (maxWindow === 2) bits.push('connected');
  return {
    street,
    paired: pairs > 0,
    doublePaired: pairs >= 2,
    trips: rc.some((x) => x >= 3),
    monotone: board.length === 3 && maxSuit === 3,
    flushPossible: maxSuit >= 3,
    flushDrawPossible: maxSuit === 2 && street !== 'river',
    rainbow: maxSuit === 1,
    straightPossible: maxWindow >= 3,
    maxWindow,
    highCard: high,
    highCardName: RANK_NAMES[high],
    broadway,
    wetness: wet,
    label,
    description: `${label} ${RANK_NAMES[high].toLowerCase()}-high board (${bits.join(', ')})`,
  };
}

/** Kicker quality for a one-card pair: how many unseen ranks beat the kicker. */
function kickerQuality(kicker, boardMask, pairRank) {
  let better = 0;
  for (let r = 12; r > kicker; r--) if (!(boardMask & (1 << r)) && r !== pairRank) better++;
  return better === 0 ? 'top kicker' : better <= 2 ? 'good kicker' : 'weak kicker';
}

const TIER_ORDER = ['air', 'weak', 'draw', 'medium', 'strong', 'monster'];
export const tierRank = (t) => TIER_ORDER.indexOf(t);

/**
 * Describe hole cards on a board.
 * Preflop (board empty) returns the hand class and its percentile.
 */
export function classifyHand(hole, board) {
  if (board.length < 3) {
    const cls = handClass(hole[0], hole[1]);
    const pct = CLASS_PERCENTILE[cls];
    const tier = pct <= 0.05 ? 'monster' : pct <= 0.15 ? 'strong' : pct <= 0.35 ? 'medium' : pct <= 0.6 ? 'weak' : 'air';
    return { preflop: true, cls, percentile: pct, made: `${cls} (top ${Math.max(1, Math.round(pct * 100))}% of hands)`, tier, draws: [] };
  }
  const all = [...hole, ...board];
  const score = evaluate(all);
  const cat = score >> 20;
  const brc = new Array(13).fill(0);
  for (const c of board) brc[rankOf(c)]++;
  const bRanks = [...new Set(board.map(rankOf))].sort((a, b) => b - a);
  const boardMask = rankMaskOf(board);
  const [h1, h2] = hole.map(rankOf).sort((a, b) => b - a);
  const pocket = h1 === h2;
  const boardOnly = board.length === 5 ? evaluate(board) : -1;
  const playsBoard = boardOnly === score;
  const p1 = (score >> 16) & 15;
  const p2 = (score >> 12) & 15;
  let made;
  let tier;

  switch (cat) {
    case 8:
      made = playsBoard ? 'Straight flush on the board' : 'Straight flush';
      tier = playsBoard ? 'medium' : 'monster';
      break;
    case 7:
      made = brc[p1] === 4 ? 'Quads on the board' : 'Four of a kind';
      tier = brc[p1] === 4 ? (h1 === 12 || (p1 === 12 && h1 === 11) ? 'strong' : 'medium') : 'monster';
      break;
    case 6:
      made = playsBoard ? 'Full house on the board' : 'Full house';
      tier = playsBoard ? 'medium' : 'monster';
      break;
    case 5: {
      // which suit?
      const sc = [0, 0, 0, 0];
      for (const c of all) sc[suitOf(c)]++;
      const suit = sc.findIndex((x) => x >= 5);
      const mine = hole.filter((c) => suitOf(c) === suit).map(rankOf);
      if (!mine.length || playsBoard) {
        made = 'Flush on the board';
        tier = 'medium';
      } else {
        const nut = nutRankOfSuit(board, suit);
        const top = Math.max(...mine);
        made = top === nut ? 'Nut flush' : top >= nut - 2 ? 'High flush' : 'Low flush';
        tier = top >= nut - 2 ? 'monster' : 'strong';
      }
      break;
    }
    case 4:
      made = playsBoard ? 'Straight on the board' : 'Straight';
      tier = playsBoard ? 'medium' : 'monster';
      break;
    case 3:
      if (brc[p1] === 3) {
        made = 'Trips on the board';
        tier = h1 >= 11 ? 'medium' : 'weak';
      } else if (brc[p1] === 2) {
        made = `Trips (${RANK_PLURALS[p1].toLowerCase()})`;
        tier = 'strong';
      } else {
        made = `Set of ${RANK_PLURALS[p1].toLowerCase()}`;
        tier = 'monster';
      }
      break;
    case 2: {
      const holeHits = [h1, h2].filter((r) => brc[r] >= 1);
      if (brc[p1] >= 2 && brc[p2] >= 2) {
        made = 'Two pair on the board';
        tier = h1 >= 11 ? 'weak' : 'air';
      } else if (pocket) {
        made = `Two pair (pocket ${RANK_PLURALS[h1].toLowerCase()} + board pair)`;
        tier = h1 > bRanks[0] ? 'strong' : 'medium';
      } else if (brc[h1] === 1 && brc[h2] === 1 && h1 !== h2) {
        const iA = bRanks.indexOf(h1);
        const iB = bRanks.indexOf(h2);
        made = iA === 0 && iB === 1 ? 'Top two pair' : iA === 0 ? 'Top and bottom pair' : 'Bottom two pair';
        tier = 'monster';
        if (iA !== 0 && board.length >= 4) tier = 'strong';
      } else {
        const r = holeHits.length ? holeHits[0] : p1;
        const idx = bRanks.indexOf(r);
        made = `${idx === 0 ? 'Top pair' : idx === 1 ? 'Second pair' : 'Low pair'} + board pair`;
        tier = idx === 0 ? 'strong' : 'medium';
      }
      break;
    }
    case 1: {
      if (brc[p1] >= 2) {
        made = `Board pair, ${RANK_NAMES[h1].toLowerCase()} high`;
        tier = h1 === 12 ? 'weak' : 'air';
      } else if (pocket) {
        if (p1 > bRanks[0]) {
          made = `Overpair (${RANK_PLURALS[p1].toLowerCase()})`;
          tier = 'strong';
        } else if (p1 < bRanks[bRanks.length - 1]) {
          made = `Underpair (${RANK_PLURALS[p1].toLowerCase()})`;
          tier = 'weak';
        } else {
          made = `Pocket ${RANK_PLURALS[p1].toLowerCase()} under the top card`;
          tier = p1 > bRanks[1] ? 'medium' : 'weak';
        }
      } else {
        const idx = bRanks.indexOf(p1);
        const kicker = h1 === p1 ? h2 : h1;
        const kq = kickerQuality(kicker, boardMask, p1);
        if (idx === 0) {
          made = `Top pair, ${kq}`;
          tier = kq === 'weak kicker' ? 'medium' : 'strong';
        } else if (idx === 1) {
          made = 'Second pair';
          tier = 'medium';
        } else {
          made = 'Bottom pair';
          tier = 'weak';
        }
      }
      break;
    }
    default: {
      made = `${RANK_NAMES[h1]} high`;
      tier = h1 === 12 ? 'weak' : 'air';
    }
  }

  // ---- draws (flop and turn only)
  const draws = [];
  let flushDraw = false;
  let nutFlushDraw = false;
  let backdoorFlush = false;
  let straightDraw = null;
  let backdoorStraight = false;
  let overcards = 0;
  if (board.length <= 4 && cat < 5) {
    for (let s = 0; s < 4; s++) {
      const cnt = all.filter((c) => suitOf(c) === s).length;
      const mine = hole.filter((c) => suitOf(c) === s);
      if (!mine.length) continue;
      if (cnt === 4) {
        flushDraw = true;
        const nut = nutRankOfSuit(board, s);
        if (mine.some((c) => rankOf(c) === nut)) nutFlushDraw = true;
      } else if (cnt === 3 && board.length === 3 && !flushDraw) backdoorFlush = true;
    }
  }
  if (board.length <= 4 && cat < 4) {
    const mask = rankMaskOf(all);
    const outRanks = [];
    for (let r = 0; r < 13; r++) {
      if (mask & (1 << r)) continue;
      const mine = straightHigh(mask | (1 << r));
      if (mine < 0) continue;
      if (straightHigh(boardMask | (1 << r)) >= mine) continue; // the board alone would make it
      outRanks.push(r);
    }
    if (outRanks.length >= 2) {
      const m = (mask << 1) | ((mask >> 12) & 1);
      let four = false;
      for (let low = 0; low <= 10; low++) if (((m >> low) & 15) === 15) four = true;
      straightDraw = four ? 'open-ended' : 'double gutshot';
    } else if (outRanks.length === 1) straightDraw = 'gutshot';
    if (!straightDraw && board.length === 3) {
      const m = (mask << 1) | ((mask >> 12) & 1);
      const hm = rankMaskOf(hole);
      const hmm = (hm << 1) | ((hm >> 12) & 1);
      for (let low = 0; low <= 9; low++) {
        const w = (m >> low) & 31;
        if (popcount(w) >= 3 && ((hmm >> low) & 31)) backdoorStraight = true;
      }
    }
  }
  if (cat === 0) overcards = [h1, h2].filter((r) => r > bRanks[0]).length;
  if (flushDraw) draws.push(nutFlushDraw ? 'nut flush draw' : 'flush draw');
  if (straightDraw) draws.push(straightDraw === 'gutshot' ? 'gutshot straight draw' : `${straightDraw} straight draw`);
  if (backdoorFlush) draws.push('backdoor flush draw');
  if (backdoorStraight) draws.push('backdoor straight draw');
  if (overcards === 2 && board.length <= 4) draws.push('two overcards');

  const strongDraw = flushDraw || straightDraw === 'open-ended' || straightDraw === 'double gutshot';
  if (strongDraw && tierRank(tier) < tierRank('draw')) tier = 'draw';
  // a pair plus a strong draw plays like a strong hand on the flop
  if (strongDraw && (tier === 'medium' || tier === 'weak') && board.length === 3 && cat >= 1) tier = 'strong';
  const comboDraw = flushDraw && !!straightDraw;
  // rough clean-outs estimate for the draw types (the exact count is in core/odds.findOuts)
  let drawOuts = 0;
  if (flushDraw) drawOuts += 9;
  if (straightDraw === 'open-ended' || straightDraw === 'double gutshot') drawOuts += flushDraw ? 6 : 8;
  else if (straightDraw === 'gutshot') drawOuts += flushDraw ? 3 : 4;
  if (overcards === 2 && !flushDraw && !straightDraw) drawOuts += 6;

  return {
    preflop: false,
    score,
    category: cat,
    name: describeScore(score),
    made,
    tier,
    draws,
    flushDraw,
    nutFlushDraw,
    straightDraw,
    comboDraw,
    backdoorFlush,
    backdoorStraight,
    overcards,
    drawOuts,
    playsBoard,
    texture: boardTexture(board),
  };
}
