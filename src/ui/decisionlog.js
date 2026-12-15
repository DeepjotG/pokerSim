// Graded decisions are kept for the whole session: the Session tab and the results count every one of them. The coach
// advice attached to each is large (range grids and a chart: about 19 KB), so it is kept only while something can
// still show it:
//   the last FULL_HANDS hands        everything (Spot and Ranges tabs)
//   hands still in the hand history  the source and the action mix (Review tab, replay)
//   hands the history dropped        the source only (the "exact" mark on the grade chip)
// An old decision then weighs about 0.3 KB instead of 10 to 19 KB.

export const FULL_HANDS = 30;

const slim = (a) => ({ source: a.source, actions: a.actions, trimmed: true });
const bare = (a) => ({ source: a.source, trimmed: true });

/** Where trimAdvice stopped in one decisions list. */
export function trimCursor() {
  return { list: null, slim: 0, bare: 0 };
}

/**
 * Trim the advice of the decisions that left a window. Decisions are in playing order, so a call only visits the ones
 * that changed window since the last call. The cursor starts again by itself on a new list and after a take-back.
 *   newestHand  number of the hand being played
 *   oldestKept  number of the oldest hand still in the hand history (null: nothing was dropped)
 */
export function trimAdvice(decisions, cur, newestHand, oldestKept = null) {
  if (cur.list !== decisions) {
    cur.list = decisions;
    cur.slim = 0;
    cur.bare = 0;
  }
  const n = decisions.length;
  if (cur.slim > n) cur.slim = n;
  if (cur.bare > cur.slim) cur.bare = cur.slim;
  for (; cur.slim < n && decisions[cur.slim].handNumber < newestHand - FULL_HANDS; cur.slim++) {
    const d = decisions[cur.slim];
    if (d.advice) d.advice = slim(d.advice);
  }
  if (oldestKept === null || !Number.isFinite(oldestKept)) return;
  for (; cur.bare < cur.slim && decisions[cur.bare].handNumber < oldestKept; cur.bare++) {
    const d = decisions[cur.bare];
    if (d.advice) d.advice = bare(d.advice);
  }
}
