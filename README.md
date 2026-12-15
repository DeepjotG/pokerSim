# PokerSim: No-Limit Hold'em practice simulator

Play No-Limit Texas Hold'em against 59 bot styles, from near-optimal to deliberately stupid.
The table is the main screen. A **Coach & Stats** overlay (press **O**) explains each decision: the coach's mix of actions,
EV per action, equity against estimated ranges, pot odds, MDF, ranges, opponent stats, hand review and your session results.

No dependencies, no build step: plain JavaScript (ES modules), HTML and CSS.

## Run it

```bash
npm start
```

Then open http://localhost:8080. Single-player works from any static server (browsers block ES modules from `file://`);
multiplayer needs this server (`npm start` or `npm run host`).

## Play with friends

```bash
npm run host
```

It prints an address such as `http://192.168.1.20:8080` that friends on your network can open.

1. **Host:** in the lobby, open **Play with friends › Host a table for friends**. Set your name, how many seats friends get
   (the other seats keep their bots), the action timer (off, 15, 30 or 60 s), bot speed, and whether friends get their own coach.
   The table itself (cash, Sit & Go or heads-up, stakes, opponents) comes from the normal lobby setup. Press **Create table**.
2. **Invite:** the waiting room shows a 6-character table code and an invite link (**Copy link**). Friends open the link,
   or type the code under **Join a friend's table**, pick a name and take a seat. Anyone can also just watch.
3. **Start:** the host presses **Start game**. In a cash game friends can still join later; they are dealt in when the big blind reaches them.

What each player gets:

| | Host | Friends |
|---|---|---|
| Their own hole cards, the public action, cards shown at showdown | yes | yes |
| Coach & Stats, HUD, hints, grades, hand-strength label, review | yes, private | only if the host turns on "Friends get their own private coach" (each sees only their own) |
| Pause after the hand, end the game, remove a player | yes | no |
| Sit out (cash) / step away, leave | yes | yes |

How it stays fair and private:
- The host's computer runs the table: it shuffles (crypto RNG), deals and checks every action. A browser only sends "fold / call / raise to X".
- Each player is sent only what their seat may see: other players' cards arrive only when they are shown down. The coach runs inside your own browser on your own view and nothing about it is ever sent.
- At a shared table there are no take-backs, skips or speed changes. Players who sit out when a blind is due are dealt in again on the big blind, so sitting out can't dodge blinds.
- A closed tab keeps the seat: its turns are checked or folded after a short grace, and reopening the link in the same browser gets you back in.

## Game modes

| Mode | What it is |
|---|---|
| **Cash** | 2–9 players, 10–500 bb deep. Antes: none, big-blind ante or classic. Stacks: auto-rebuy, top up every hand, or no rebuys. |
| **Sit & Go** | Hyper, turbo or regular blind levels, payouts, eliminations and ICM. Practice SNGs allow take-backs. |
| **Heads-up** | One opponent, as cash (5–200 bb) or as a heads-up SNG. |
| **Push/fold drill** | 3–15 bb jam-or-fold spots. Train the small blind, the big blind or both, graded against the heads-up Nash solution. |
| **Watch bots** | A bots-only table to study styles, with all cards optionally face-up. |

In the lobby, click any seat to pick its bot. There are 14 table presets (Mixed, Fish tank, Tough regs, All optimal, Leak trainers, Silly bots…),
a difficulty slider, a **Mystery** table (bot types hidden until the end), and a **custom bot builder** with 47 sliders.
A seed replays identical cards.

## The bots (59)

| Group | Examples |
|---|---|
| **Optimal** (2) | **Solver** (near-optimal: preflop charts, a balanced postflop policy, a river solver); **Nash** (heads-up push/fold) |
| **Strong** (12) | Shark (exploits your tracked stats), TAG, LAG, 3-bet machine, short-stacker, ICM pro, bubble bully, 5 **leak trainers** (near-optimal with one labelled leak each) |
| **Dynamic** (8) | Learner (adapts to you), Tilter, Mirror (plays your style back), Shapeshifter, Grudge, Moody, Hero-bully, Table captain |
| **Medium** (11) | ABC, pot-odds robot, nit-reg, autopilot, fancy-play syndrome, fit-or-fold, set miner, position-blind, honest, overbettor, gambler |
| **Weak** (21) | Nit, scared money, calling station, fish, whale, maniac, limper, min-raiser, donk-bettor, slow-player, bluff-aholic, hero-caller, draw chaser, sticky, beginner (with tells), Hollywood (reverse tells)… |
| **Gimmicks** (5) | Random, always call, always raise, always all-in, check-fold |

Every bot card shows its style, a summary, **how to beat it**, and its target VPIP / PFR / AF / WTSD.

## Coach & Stats overlay

| Tab | What it shows |
|---|---|
| **Spot** | The coach's mix and best action, EV of each action (with a range), the reasons, and key numbers: equity ± error vs ranges and vs random, pot odds, EV(call), EV(bet), SPR, MDF, outs, implied odds. Each number has a one-line "how it's computed". Balanced or Exploit lens. |
| **Ranges** | 13×13 grids of each opponent's estimated range and of your own perceived range. Actual hands are ringed after the hand. |
| **Players** | Each opponent's stats with sample size and 95% intervals, a style read, exploit tips and notes. |
| **Review** | Street-by-street timeline of each hand: your grades, the coach's mix, EV lost, and hindsight equity vs the real cards. Replay on the table, retry from any decision, copy the hand history, star hands. |
| **Session** | Net and bb/100 ± CI, all-in-EV ("luck") line, accuracy, EV lost per 100, costliest decisions, a **leak finder** by spot type and position. |
| **SNG** | Blind levels, payouts and ICM equity (Sit & Go only). |

Practice tools:
- Each decision is graded Best / Good / Fine / Inaccuracy / Mistake / Blunder, by its frequency in the coach's mix and its EV loss as a share of the pot.
- Hint (**G**), take-back (**Z**), "retry this decision" (deals a new run-out, so it can't be used to peek), hand replay, and a HUD with seat stats (**H**).
- Assist presets: **Clean** (table only), **Guided** (coach live), **Learning** (decide first, then see the coach), **Exam** (feedback after the hand only).

Press **?** in the app for every keyboard shortcut.

## How exact are the numbers?

Each source is labelled in the overlay:

| Label | Meaning |
|---|---|
| **Nash (exact)** | Heads-up jam-or-fold equilibrium (CFR+, chip EV; exploitability about 1.5e-5 bb per hand at 10 bb). Exact *within* jam-or-fold. |
| **River solver** | CFR+ on an abstracted river tree (33% / 75% / all-in, one raise), used only when it converges to < 1% of the pot. |
| **Chart** | Preflop charts with rule-based depth, ante and size adjustments. An approximation, not a solve. |
| **Jam/fold approx.** | Multiway short-stack jam/fold with independent callers (no overcalls). |
| **Heuristic** | Postflop policy anchored to MDF and range/nut advantage. EVs are one-step estimates (equity × realization + fold equity). |
| **Exploit** | Balanced play shifted toward a best response to opponents' tracked stats, shrunk toward population averages for small samples. |

Nothing in the app is called "GTO" or "solved" outside the heads-up jam/fold spot. Tournament advice is chip EV, with an ICM warning when payouts matter.

## Proof it works

```bash
npm test              # unit tests (about 2 minutes)
npm run verify        # enumerates all 133,784,560 seven-card hands
npm run test:ui       # end-to-end browser test of the real app (needs Playwright)
npm run test:lobby    # lobby checks (needs Playwright)
npm run test:overlay  # Coach & Stats checks (needs Playwright)
npm run test:mp       # multiplayer: a host and two friends play real hands in three browsers (needs Playwright)
npm run sim:bots      # bot stats and win rates, e.g. node scripts/sim-bots.js 3000 gto,station,fish
```

- **Hand evaluator:** all 2,598,960 five-card and 133,784,560 seven-card hands match the textbook category counts.
- **Rules:** blinds and action order at 2–9 players, min-raises, short all-ins that don't re-open betting (and several that together do), side pots, both ante types, uncalled bets, hands that end during the blinds, tournament places and payouts, undo and retry.
- **Push/fold:** the heads-up solver gives SB jams 58.3% and BB calls 37.4% at 10 bb. Multiway 6-max 10 bb jam ranges are within 0.3 points of reference values.
- **Bots:** each bot's measured VPIP / PFR / AF / WTSD lands in its catalogue range. All 59 bots played 7,465 hands across cash, heads-up, short-stack, ante, 250 bb and SNG formats with 0 errors and 0 illegal actions.
- **Optimal bot vs weak bots** (5,000 hands each, bb/100 ± 95% CI):

  | Format | vs station | vs fish | vs maniac | vs whale | vs random | vs always-call |
  |---|---|---|---|---|---|---|
  | Heads-up | +68 ± 43 | +44 ± 42 | +410 ± 100 | +221 ± 68 | +320 ± 65 | +353 ± 71 |
  | 6-max | +115 ± 49 | +80 ± 45 | +82 ± 61 | +216 ± 84 | +575 ± 147 | +630 ± 139 |

- **Fair play:** bots only see what a real player sees: their own cards, the public action, and cards shown at showdown.
- **Multiplayer privacy:** every message to every client is checked against the server's cards as it is sent (300+ hands with
  random, stale, foreign and illegal actions, timeouts and dropped connections, plus 5,000 garbage messages): no other player's
  hidden cards, no coach material, no tokens but your own. The browser test checks every frame two friends receive the same way.
- **Multiplayer abuse limits:** tables per address, sockets per address, message rate, frame size and fragment floods, ping floods,
  unread output, and removed players kept out for 30 minutes.

## Project layout

```
index.html, css/   app shell; table, lobby and overlay styles
src/core/          cards, seedable RNG, hand evaluator, equity (exact and Monte Carlo), odds, ranges, stats
src/game/          engine (NLHE rules, side pots, antes), session (cash / SNG / drill), tracker (HUD stats), hand history
src/strategy/      preflop charts, jam/fold and push/fold solvers, range model, postflop policy, river solver,
                   exploit layer, ICM, and the coach (advisor.js)
src/bots/          catalogue (59 bots, 47 parameters), parametric policy, special bots, bot factory
src/ui/            controller (game loop), table, action dock, lobby, bot picker and builder, overlay, HUD,
                   review, replay, push/fold drill; remote.js and waiting.js (the multiplayer client)
src/net/           multiplayer server: WebSocket (RFC 6455), rooms, protocol and limits
src/data/          generated tables: heads-up equity matrix, preflop equities, bot calibration
scripts/           server, generators, bot simulation and calibration, browser checks
tests/             node:test unit tests
dev/               stand-alone harnesses for the lobby and the overlay
```
