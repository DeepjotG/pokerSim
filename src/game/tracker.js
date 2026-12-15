// Session tracker: turns finished hands into statistics.
//
// Player-tendency stats (the "HUD" numbers real players use). Each is a proportion
// estimated from a sample, so each carries its count k, its sample size n and a
// Wilson 95% interval. Definitions follow common tracking-software conventions:
//   VPIP   voluntarily put money in preflop (call or raise; posting blinds doesn't count),
//          over the hands dealt minus walks (everyone folded to the big blind: no decision)
//   PFR    raised preflop (same sample as VPIP)
//   RFI    raised first in, given the pot was unopened when it was their turn (not BB)
//   Limp   called first in, given the pot was unopened
//   3Bet   re-raised facing exactly one raise preflop
//   F3B    folded to a 3-bet after opening
//   4Bet   re-raised facing a 3-bet
//   Steal  raised first in from CO / BTN / SB
//   FtS    folded the SB/BB to a steal attempt
//   CBet   bet the flop as the preflop aggressor when checked to / first to act
//   FtCB   folded to a flop continuation bet
//   Donk   bet the flop into the preflop aggressor before they acted
//   XR     check-raised, given they checked and then faced a bet on the same street
//   AF     postflop (bets + raises) / calls
//   AFq    postflop (bets + raises) / (bets + raises + calls + folds)
//   WTSD   went to showdown, given they saw the flop
//   W$SD   won money at showdown, given they went to showdown
//   WWSF   won money, given they saw the flop
//   FtB    folded to a postflop bet or raise, given they faced one
// Win rates are measured in big blinds of the hand being played, so they stay
// meaningful when blinds rise in a tournament.

import { wilsonInterval, RunningStats } from '../core/stats.js';
import { handClass } from '../core/cards.js';

const COUNTERS = [
  'hands',
  'walks',
  'vpip',
  'pfr',
  'rfiOpp',
  'rfi',
  'limp',
  'threeBetOpp',
  'threeBet',
  'f3bOpp',
  'f3b',
  'fourBetOpp',
  'fourBet',
  'stealOpp',
  'steal',
  'ftsOpp',
  'fts',
  'cbetOpp',
  'cbet',
  'ftcbOpp',
  'ftcb',
  'donkOpp',
  'donk',
  'xrOpp',
  'xr',
  'sawFlop',
  'wtsd',
  'wsd',
  'wwsf',
  'aggr',
  'calls',
  'postFolds',
  'facedBet',
  'foldedToBet',
];

function blankPlayer(name) {
  const s = { name, net: 0, results: [], evResults: [] };
  for (const k of COUNTERS) s[k] = 0;
  return s;
}

const STEAL_POSITIONS = new Set(['CO', 'BTN', 'SB']);

export class Tracker {
  constructor(players, bigBlind) {
    this.bb = bigBlind;
    this.players = players.map((p) => blankPlayer(p.name));
    this.hands = [];
    this.showdowns = []; // { hand, player, cls, hole, line } for hands shown at showdown
  }

  /** A new player took seat i (multiplayer cash): that seat's stats start from scratch under the new name. */
  resetSeat(i, name) {
    if (!Number.isInteger(i) || !this.players[i]) return;
    this.players[i] = blankPlayer(name === undefined || name === null ? this.players[i].name : String(name));
    this.showdowns = this.showdowns.filter((x) => x.player !== i);
  }

  /** Undo support: scalar counters plus the lengths of the per-hand arrays (they only grow, so truncating restores them). */
  saveState() {
    return {
      players: this.players.map((p) => {
        const o = {};
        for (const [k, v] of Object.entries(p)) o[k] = Array.isArray(v) ? v.length : v;
        return o;
      }),
      hands: this.hands.length,
      showdowns: this.showdowns.length,
    };
  }

  loadState(s) {
    s.players.forEach((o, i) => {
      const p = this.players[i];
      for (const [k, v] of Object.entries(o)) {
        if (Array.isArray(p[k])) p[k].length = v;
        else p[k] = v;
      }
    });
    this.hands.length = s.hands;
    this.showdowns.length = s.showdowns;
  }

  /** Record a finished hand from Game (call right after the hand ends). */
  record(game) {
    const h = game.hand;
    const r = h.result;
    const n = game.players.length;
    const bbAmt = h.bigBlind || this.bb;
    const pos = h.positions || {};
    const flag = () => new Array(n).fill(false);
    const vp = flag();
    const pf = flag();
    const opp = {}; // once-per-hand opportunity flags
    for (const k of ['rfiOpp', 'threeBetOpp', 'f3bOpp', 'fourBetOpp', 'stealOpp', 'ftsOpp', 'cbetOpp', 'ftcbOpp', 'donkOpp']) opp[k] = flag();
    const did = {};
    for (const k of ['rfi', 'limp', 'threeBet', 'f3b', 'fourBet', 'steal', 'fts', 'cbet', 'ftcb', 'donk']) did[k] = flag();
    const foldedPre = flag();
    let reachedFlop = false;

    // ---- preflop walk
    let raises = 0;
    let voluntary = 0; // players who called or raised so far
    let opener = -1;
    let threeBettor = -1;
    let lastAggPre = -1;
    // ---- postflop walk state
    let street = 'preflop';
    let betThisStreet = false;
    let bettor = -1;
    let betCount = 0;
    let actedThisStreet = new Set();
    let checked = new Set();
    let xrOppStreet = new Set();
    const allIn = new Set();
    const lines = Array.from({ length: n }, () => []);

    for (const e of h.events) {
      if (e.type === 'street') {
        street = e.street;
        if (street === 'flop') reachedFlop = true;
        betThisStreet = false;
        bettor = -1;
        betCount = 0;
        actedThisStreet = new Set();
        checked = new Set();
        xrOppStreet = new Set();
        continue;
      }
      if (e.type !== 'action') continue;
      const p = e.player;
      const s = this.players[p];
      const a = e.action;
      lines[p].push(a[0].toUpperCase());
      if (e.allIn) allIn.add(p);
      if (e.street === 'preflop') {
        const ps = pos[p];
        if (raises === 0 && voluntary === 0 && ps !== 'BB') {
          opp.rfiOpp[p] = true;
          if (a === 'raise') did.rfi[p] = true;
          if (a === 'call') did.limp[p] = true;
          if (STEAL_POSITIONS.has(ps)) {
            opp.stealOpp[p] = true;
            if (a === 'raise') did.steal[p] = true;
          }
        }
        if (raises === 1 && p !== opener) {
          opp.threeBetOpp[p] = true;
          if (a === 'raise') did.threeBet[p] = true;
          if ((ps === 'SB' || ps === 'BB') && STEAL_POSITIONS.has(pos[opener]) && voluntary === 1) {
            opp.ftsOpp[p] = true;
            if (a === 'fold') did.fts[p] = true;
          }
        }
        if (raises === 2) {
          if (p === opener) {
            opp.f3bOpp[p] = true;
            if (a === 'fold') did.f3b[p] = true;
          }
          if (p !== threeBettor) {
            opp.fourBetOpp[p] = true;
            if (a === 'raise') did.fourBet[p] = true;
          }
        }
        if (a === 'call' || a === 'raise' || a === 'bet') {
          vp[p] = true;
          voluntary++;
        }
        if (a === 'raise' || a === 'bet') {
          pf[p] = true;
          raises++;
          if (raises === 1) opener = p;
          if (raises === 2) threeBettor = p;
          lastAggPre = p;
        }
        if (a === 'fold') foldedPre[p] = true;
        continue;
      }

      // ---- postflop
      if (a === 'bet' || a === 'raise') s.aggr++;
      else if (a === 'call') s.calls++;
      else if (a === 'fold') s.postFolds++;
      if (e.toCall > 0) {
        s.facedBet++;
        if (a === 'fold') s.foldedToBet++;
        if (checked.has(p) && !xrOppStreet.has(p)) {
          xrOppStreet.add(p);
          s.xrOpp++;
          if (a === 'raise') s.xr++;
        }
      }
      if (e.street === 'flop') {
        if (!betThisStreet && p === lastAggPre) {
          opp.cbetOpp[p] = true;
          if (a === 'bet') did.cbet[p] = true;
        }
        if (!betThisStreet && p !== lastAggPre && lastAggPre >= 0 && !actedThisStreet.has(lastAggPre)) {
          const pfaLive = game.players[lastAggPre].inHand && !foldedPre[lastAggPre] && !allIn.has(lastAggPre);
          if (pfaLive) {
            opp.donkOpp[p] = true;
            if (a === 'bet') did.donk[p] = true;
          }
        }
        if (betThisStreet && bettor === lastAggPre && betCount === 1 && p !== lastAggPre && e.toCall > 0) {
          opp.ftcbOpp[p] = true;
          if (a === 'fold') did.ftcb[p] = true;
        }
      }
      if (a === 'check') checked.add(p);
      if (a === 'bet' || a === 'raise') {
        betThisStreet = true;
        bettor = p;
        betCount++;
      }
      actedThisStreet.add(p);
    }

    // a walk: everyone folded to the big blind, who never had a decision (left out of the VPIP/PFR sample)
    const liveAtEnd = game.players.filter((p) => p.inHand && !p.folded);
    const walkBB = !reachedFlop && liveAtEnd.length === 1 && liveAtEnd[0].id === h.bb && !h.events.some((e) => e.type === 'action' && e.player === h.bb) ? h.bb : -1;

    game.players.forEach((p, i) => {
      if (!p.inHand) return;
      const s = this.players[i];
      s.hands++;
      if (i === walkBB) s.walks++;
      if (vp[i]) s.vpip++;
      if (pf[i]) s.pfr++;
      for (const k of Object.keys(opp)) if (opp[k][i]) s[k]++;
      for (const k of Object.keys(did)) if (did[k][i]) s[k]++;
      const saw = reachedFlop && !foldedPre[i];
      if (saw) {
        s.sawFlop++;
        if (r.won[i] > 0) s.wwsf++;
        if (r.showdown && !p.folded) {
          s.wtsd++;
          if (r.won[i] > 0) s.wsd++;
        }
      }
      if (r.showdown && !p.folded && p.hole.length === 2) {
        this.showdowns.push({ hand: h.number, player: i, cls: handClass(p.hole[0], p.hole[1]), hole: [...p.hole], line: lines[i].join('') });
      }
      s.net += r.net[i] / bbAmt;
      s.results.push(r.net[i] / bbAmt);
      s.evResults.push(r.evNet[i] / bbAmt);
    });
    this.hands.push({ number: h.number, bb: bbAmt, net: r.net.slice(), evNet: r.evNet.slice() });
  }

  /** Tendency stats with 95% Wilson intervals for player i. */
  tendencies(i) {
    const s = this.players[i];
    const prop = (k, n) => ({ k, n, p: n ? k / n : NaN, ci: wilsonInterval(k, n) });
    const decided = s.hands - (s.walks || 0); // walks gave no preflop decision
    return {
      name: s.name,
      hands: s.hands,
      walks: s.walks || 0,
      vpip: prop(s.vpip, decided),
      pfr: prop(s.pfr, decided),
      rfi: prop(s.rfi, s.rfiOpp),
      limp: prop(s.limp, s.rfiOpp),
      threeBet: prop(s.threeBet, s.threeBetOpp),
      foldTo3Bet: prop(s.f3b, s.f3bOpp),
      fourBet: prop(s.fourBet, s.fourBetOpp),
      steal: prop(s.steal, s.stealOpp),
      foldToSteal: prop(s.fts, s.ftsOpp),
      cbet: prop(s.cbet, s.cbetOpp),
      foldToCbet: prop(s.ftcb, s.ftcbOpp),
      donk: prop(s.donk, s.donkOpp),
      checkRaise: prop(s.xr, s.xrOpp),
      wtsd: prop(s.wtsd, s.sawFlop),
      wsd: prop(s.wsd, s.wtsd),
      wwsf: prop(s.wwsf, s.sawFlop),
      ftb: prop(s.foldedToBet, s.facedBet),
      af: s.calls ? s.aggr / s.calls : s.aggr ? Infinity : NaN,
      afq: prop(s.aggr, s.aggr + s.calls + s.postFolds),
    };
  }

  /** Win-rate statistics for player i, in big blinds. */
  winrate(i) {
    const s = this.players[i];
    const rs = new RunningStats();
    for (const x of s.results) rs.push(x);
    const evs = new RunningStats();
    for (const x of s.evResults) evs.push(x);
    const n = rs.n;
    const mean = rs.mean; // bb per hand
    const sd = rs.sd; // bb per hand
    const ci = n > 1 ? rs.ci(1.96) : [NaN, NaN];
    const evNet = s.evResults.reduce((a, b) => a + b, 0);
    return {
      hands: n,
      netBB: s.net,
      bbPerHand: mean,
      bb100: mean * 100,
      sdPerHand: sd,
      sd100: sd * 10, // SD scales with sqrt(n): sqrt(100) = 10
      ci100: [ci[0] * 100, ci[1] * 100],
      se100: rs.se * 100,
      evNetBB: evNet,
      evBb100: evs.mean * 100,
      luckBB: s.net - evNet,
      // hands needed so the 95% CI excludes zero, if the true rate equals the observed one
      handsForSignificance: mean ? Math.ceil(((1.96 * sd) / mean) ** 2) : Infinity,
    };
  }

  /** Cumulative net and all-in-EV series (in bb) for player i. */
  series(i) {
    const s = this.players[i];
    let a = 0;
    let b = 0;
    const net = [0];
    const ev = [0];
    for (let k = 0; k < s.results.length; k++) {
      a += s.results[k];
      b += s.evResults[k];
      net.push(a);
      ev.push(b);
    }
    return { net, ev };
  }
}
