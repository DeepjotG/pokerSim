// What the UI outside the felt may show while the table is still animating the end of a hand.
//
// The controller finishes a hand in the engine at once (an all-in is run out to the river, the pots are awarded)
// and the table then animates it: the run-out cards, the showdown and the award take a few seconds. Until the
// controller emits 'handEnd' (tableState().settled === false), the dock, the top bar, the Coach overlay and the
// Review must keep showing the hand as it stood when the betting ended: the board dealt so far, no result, the
// stacks before the award and nobody busted by this hand. shownState() masks a tableState() that way; a settled
// state is returned unchanged. The table itself animates towards the full state.

import { classifyHand } from '../strategy/handinfo.js';

const STREET_OF = { 0: 'preflop', 3: 'flop', 4: 'turn', 5: 'river' };

/** True unless the state belongs to a finished hand the table is still animating. */
export function isSettled(state) {
  return !state || state.settled !== false;
}

/** The tableState() the UI may show right now (see the header). */
export function shownState(state) {
  if (isSettled(state)) return state;
  const board = Array.isArray(state.shownBoard) ? state.shownBoard.slice() : (state.board || []).slice();
  const seats = (state.seats || []).map((s) => ({
    ...s,
    stack: s.stack - (s.won || 0), // before the award (an uncalled bet is back already: it was never at risk)
    won: 0,
    net: 0,
    winner: false,
    busted: !!s.busted && !s.inHand, // only players who were not dealt in were out before this hand
  }));
  const hero = state.heroSeat >= 0 ? seats[state.heroSeat] : null;
  let heroHand = state.heroHand;
  if (heroHand && board.length !== (state.board || []).length) {
    try {
      heroHand = hero && hero.cards ? classifyHand(hero.cards, board) : null;
    } catch {
      heroHand = null;
    }
  }
  return {
    ...state,
    board,
    street: board.length === (state.board || []).length ? state.street : STREET_OF[board.length] || state.street,
    pots: (state.pots || []).map((p) => ({ amount: p.amount, eligible: Array.isArray(p.eligible) ? p.eligible.slice() : [] })),
    heroHand,
    result: null,
    over: false,
    handsPlayed: Math.max(0, (state.handsPlayed || 0) - 1),
    seats,
  };
}
