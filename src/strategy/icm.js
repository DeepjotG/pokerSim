// Independent Chip Model (Malmuth–Harville): converts tournament chip stacks into
// shares of the prize pool. A player's chance of finishing 1st is their share of the
// chips; given who finished 1st, the chance of finishing 2nd is the share of the
// remaining chips, and so on. Exact recursion over subsets (fine for <= 10 players).

/**
 * @param {number[]} stacks chips per player (0 = already out)
 * @param {number[]} payouts prize for 1st, 2nd, ... (any unit)
 * @returns {number[]} expected prize per player
 */
export function icmEquity(stacks, payouts) {
  const n = stacks.length;
  const alive = stacks.map((s, i) => (s > 0 ? i : -1)).filter((i) => i >= 0);
  const out = new Array(n).fill(0);
  const places = Math.min(payouts.length, alive.length);
  // recursion over finishing orders; prob = P(this exact prefix of the finishing order)
  const rec = (remainingMask, place, prob) => {
    if (place >= places || prob === 0) return;
    let total = 0;
    for (const i of alive) if (remainingMask & (1 << i)) total += stacks[i];
    if (total <= 0) return;
    for (const i of alive) {
      if (!(remainingMask & (1 << i))) continue;
      const p = (prob * stacks[i]) / total;
      out[i] += p * payouts[place];
      rec(remainingMask & ~(1 << i), place + 1, p);
    }
  };
  let mask = 0;
  for (const i of alive) mask |= 1 << i;
  rec(mask, 0, 1);
  return out;
}

/** Bubble factor of player a against player b: ICM cost of losing / ICM gain of winning an all-in of `risk` chips. */
export function bubbleFactor(stacks, payouts, a, b, risk = Math.min(stacks[a], stacks[b])) {
  const base = icmEquity(stacks, payouts)[a];
  const win = stacks.slice();
  win[a] += risk;
  win[b] -= risk;
  const lose = stacks.slice();
  lose[a] -= risk;
  lose[b] += risk;
  const gain = icmEquity(win, payouts)[a] - base;
  const loss = base - icmEquity(lose, payouts)[a];
  return gain > 0 ? loss / gain : Infinity;
}
