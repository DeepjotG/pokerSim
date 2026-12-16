// Bot catalogue: the shared parameter set (= the custom-bot editor sliders), every bot archetype, the lobby
// groups and one-click table presets.
//
//   PARAMS          47 shared policy parameters { key, label, group, min, max, step, default, help } (numeric) or
//                   { key, label, group, options: [{ value, label }], default, help } (choice). Defaults are the
//                   ABC player's values. src/bots/policy.js reads exactly these keys.
//   DEFAULTS        { key: default } for every PARAMS entry.
//   BOTS            the catalogue: { id, name, short (<= 10 chars), avatar
//                   (one emoji, decorative), tier, difficulty 1-5, style, summary, howToBeat, engine
//                   ('policy' | 'advisor' | 'special'), special? (module name in src/bots/special.js), callRule?
//                   ('price' | 'pairs': a hard calling rule, see policy.js), params (overrides of DEFAULTS),
//                   fingerprint { vpip, pfr, af, wtsd: [lo, hi] | null, ...extra } }.
//   BOT_GROUPS      lobby picker groups { id, label, tiers? | ids? } (every bot is in at least one group).
//   TABLE_PRESETS   { id, name, description, bots: [ids...] } (cycled over the bot seats).
//   getBot(id), describeParams(params), paramsFor(def), customParams(base, edits), ignoredParams(base, edits),
//   PARAM_KEYS.
//
// FINGERPRINTS are MEASURED, not wished for: every range below was checked with scripts/calibrate-bots.js on the
// standard test table (STT: 6-max, 100bb constant stacks, the bot in seat 0 vs ABC, ABC, TAG, fish and nit)
// using the session Tracker's definitions (walks count as hands, so VPIP < 100% even for bots that always enter).
// The parametric bots were fitted on 20000-hand samples and verified on other seeds with the pass rule of scripts/sim-bots.js
// (95% Wilson intervals touch the range; AF within its range +- one standard error); the advisor-driven bots'
// ranges come from their measured play. Where the first draft asked for a range the policy (or poker) cannot
// produce, the range was corrected here and the change is listed in CATALOGUE_NOTES. Fingerprints depend on the
// field: a nit at a maniac table drifts. `baseline: true` marks dynamic bots whose ranges describe their resting
// state (calm, neutral mood, no grudge, before mirroring): the STT measures them with their memory reset after every
// hand; their dynamic behaviour has its own tests.
//
// HONESTY: no bot is "unbeatable". The optimal tier is a near-optimal approximation (charts + a range-aware
// heuristic postflop policy); exact Nash exists only for heads-up jam-or-fold.

// ------------------------------------------------------------------ parameters

const num = (key, label, group, min, max, step, def, help) => ({ key, label, group, min, max, step, default: def, help });

/** The shared parametric-policy parameters (custom-bot editor sliders). Defaults = ABC. */
export const PARAMS = [
  // ---- Preflop
  num('vpip', 'Hands played (VPIP)', 'Preflop', 0.02, 0.95, 0.01, 0.21, 'The widest range of hands it considers playing. Hands it does not raise come in only as often as Limping and Flat-call opens allow, so it may play fewer: Predicted style estimates its VPIP.'),
  num('pfr', 'Preflop raises (PFR)', 'Preflop', 0, 0.9, 0.01, 0.15, 'Target share of hands it raises preflop (kept at or below VPIP); the gap is limps and calls.'),
  num('posAware', 'Position awareness', 'Preflop', 0, 1, 0.05, 0.8, 'How much its ranges widen toward the button and tighten up front (0 = same hands from every seat).'),
  {
    key: 'handRank',
    label: 'Hand ranking',
    group: 'Preflop',
    options: [
      { value: 'equity', label: 'Equity (standard)' },
      { value: 'playability', label: 'Playability (pairs, suited connectors)' },
      { value: 'fishy', label: 'Fishy (any ace, suited, faces)' },
      { value: 'uniform', label: 'Random (any two cards)' },
    ],
    default: 'equity',
    help: 'Which hands it thinks are good: real equity, multiway playability, "pretty" cards, or no idea at all.',
  },
  num('limp', 'Limping', 'Preflop', 0, 1, 0.05, 0.05, 'How often a playable hand that is not good enough to raise limps in instead of folding (also limp-calls raises).'),
  num('iso', 'Isolate limpers', 'Preflop', 0, 1, 0.05, 0.5, 'How often its raising hands raise over limpers instead of limping behind.'),
  num('trap', 'Preflop traps', 'Preflop', 0, 0.8, 0.05, 0.05, 'How often premium hands (QQ+, AK) limp or just call to trap.'),
  num('threeBet', '3-bet', 'Preflop', 0, 0.25, 0.01, 0.04, 'Share of hands it 3-bets (or squeezes) facing a single raise; less against bigger raises.'),
  num('flat', 'Flat-call opens', 'Preflop', 0, 1, 0.05, 0.7, 'Share of its non-3-bet continuing hands that call a raise (0 = 3-bet or fold).'),
  num('polar', 'Polarization', 'Preflop', 0, 1, 0.05, 0.2, 'Re-raises and big bets: 0 = only the best hands, 1 = best hands plus blocker and draw bluffs.'),
  num('foldTo3Bet', 'Fold to 3-bet', 'Preflop', 0.2, 0.95, 0.05, 0.65, 'How often it folds its opening hand when re-raised.'),
  num('defend', 'Blind defence', 'Preflop', 0.3, 1.8, 0.05, 0.8, 'Big-blind defence relative to a pot-odds-correct width (1 = correct, below 1 over-folds).'),
  num('sizeSens', 'Price sensitivity', 'Preflop', 0, 1, 0.05, 0.8, 'How quickly it folds more against bigger raises (0 = calls a 10x raise as often as a 2x raise).'),
  num('openSize', 'Open size (bb)', 'Preflop', 2, 8, 0.25, 3, 'Open-raise size in big blinds, plus 1bb per limper. 3-bets are 3x in position, 4x out of position.'),
  num('minRaise', 'Min-raises', 'Preflop', 0, 1, 0.05, 0, 'Chance that any bet or raise is the minimum legal amount.'),
  num('jam', 'All-in raises', 'Preflop', 0, 1, 0.05, 0, 'Chance that a preflop raise is an all-in shove (at any street it shoves when a raise would commit 40% of its stack).'),
  num('pushFoldBB', 'Push/fold depth (bb)', 'Preflop', 0, 25, 1, 10, 'At or below this effective stack it plays jam-or-fold before the flop.'),
  // ---- Postflop
  num('valueThresh', 'Value threshold', 'Postflop', 0.45, 0.85, 0.01, 0.6, 'Equity against the hands that would call that it needs to bet or raise for value (lower = thinner value).'),
  num('aggr', 'Aggression', 'Postflop', 0, 1, 0.05, 0.75, 'How often a value hand bets or raises rather than checking or calling.'),
  num('cbet', 'Continuation bet', 'Postflop', 0, 1, 0.05, 0.55, 'Flop c-bet frequency as the preflop raiser without a value hand (less multiway and on wet boards).'),
  num('barrel', 'Barrel', 'Postflop', 0, 1, 0.05, 0.25, 'How often it bets again on the next street after betting, without improving.'),
  num('bluff', 'Bluffing', 'Postflop', 0, 0.9, 0.01, 0.06, 'How often it bets air when checked to (divided by the number of opponents).'),
  num('semiBluff', 'Semi-bluffing', 'Postflop', 0, 1, 0.05, 0.4, 'How often it bets or raises its strong draws (8+ outs).'),
  num('donk', 'Donk bets', 'Postflop', 0, 1, 0.05, 0.05, 'How often it leads into the preflop raiser out of position with any piece of the board.'),
  num('blockBet', 'Block bets', 'Postflop', 0, 1, 0.05, 0, 'How often it leads small (about 25% pot) out of position with a medium hand on the turn or river.'),
  num('slowplay', 'Slow-play', 'Postflop', 0, 1, 0.05, 0.1, 'How often a monster checks or just calls to trap.'),
  num('checkRaise', 'Check-raise', 'Postflop', 0, 0.6, 0.01, 0.05, 'How often it check-raises (value or semi-bluff) after checking out of position.'),
  num('float', 'Float', 'Postflop', 0, 0.6, 0.01, 0.05, 'How often it calls a flop bet in position with a weak hand, planning to bluff later.'),
  // ---- Calling
  num('callMargin', 'Call margin', 'Calling', -0.4, 0.2, 0.01, 0.03, 'Equity above the pot odds it wants before calling (below 0 = calls too much).'),
  num('sticky', 'Sticky', 'Calling', 0, 1, 0.05, 0.1, 'Chance that top pair or better refuses to fold to any bet.'),
  num('drawChase', 'Draw chasing', 'Calling', 0, 1, 0.05, 0.2, 'How much it pays for draws on implied odds (1 = calls any price with any draw).'),
  num('heroCall', 'Hero calls', 'Calling', 0, 1, 0.05, 0.05, 'Chance it calls a river bet with any bluff-catcher, whatever the price.'),
  num('raiseFear', 'Fear of raises', 'Calling', 0, 1, 0.05, 0.3, 'Extra folding when facing raises and re-raises (scared money).'),
  num('mdf', 'Balance (MDF)', 'Calling', 0, 1, 0.05, 0, 'Blend toward balanced defence and balanced river bluffing.'),
  // ---- Sizing
  num('betSize', 'Bet size (x pot)', 'Sizing', 0.2, 2, 0.05, 0.6, 'Typical postflop bet as a fraction of the pot (slightly smaller on the flop, bigger on the river).'),
  num('sizeNoise', 'Size randomness', 'Sizing', 0, 0.6, 0.05, 0.1, 'Random spread around its usual bet sizes.'),
  num('sizeTell', 'Size tell', 'Sizing', -1, 1, 0.1, 0.2, 'How bet size follows hand strength: +1 big means strong, -1 big means weak (reverse tell), 0 balanced.'),
  num('overbet', 'Overbets', 'Sizing', 0, 1, 0.01, 0.02, 'Chance of a 1.5-3x pot overbet (or a jam) with a polarized hand: the nuts or air.'),
  // ---- Brain
  {
    key: 'rangeModel',
    label: 'Opponent model',
    group: 'Brain',
    options: [
      { value: 0, label: 'Random hands (level 0)' },
      { value: 1, label: 'Ranges from the action' },
      { value: 2, label: 'Ranges + tracked stats' },
    ],
    default: 1,
    help: 'What it thinks you hold: any two cards, a range narrowed by your betting, or that plus your HUD stats.',
  },
  num('sims', 'Thinking depth', 'Brain', 60, 1500, 20, 300, 'Monte Carlo trials per equity estimate (more = steadier decisions, slower).'),
  num('noise', 'Randomness', 'Brain', 0, 0.15, 0.01, 0.03, 'Random jitter on every threshold (less predictable play).'),
  num('skill', 'Skill (play like Solver-lite)', 'Brain', 0, 1, 0.05, 0, 'Chance that a decision is replaced by the near-optimal coach mix: raises any style toward strong play.'),
  num('blunder', 'Blunders', 'Brain', 0, 1, 0.01, 0, 'Chance that a decision is replaced by a random legal action (the stupidity dial).'),
  num('adapt', 'Adaptation', 'Brain', 0, 1, 0.05, 0, 'How strongly it exploits tendencies it has measured on its opponents (only once the evidence is solid).'),
  num('tilt', 'Tilt', 'Brain', 0, 1, 0.05, 0, 'How badly it steams after bad beats and big losses (plays looser and wilder while tilted).'),
  num('tiltDecay', 'Tilt cool-down (hands)', 'Brain', 5, 100, 5, 20, 'Hands for its tilt to halve.'),
  num('tells', 'Timing tells', 'Brain', -1, 1, 0.1, 0, 'How long it takes to act follows its strength: + slow with big hands, - fast with big hands, 0 steady tempo (no effect at Instant speed).'),
];

export const PARAM_KEYS = PARAMS.map((p) => p.key);

/** Default value of every parameter (the ABC player). */
export const DEFAULTS = Object.freeze(Object.fromEntries(PARAMS.map((p) => [p.key, p.default])));

// ------------------------------------------------------------------ bots

const fp = (vpip, pfr, af, wtsd, extra = {}) => ({ vpip, pfr, af, wtsd, ...extra });

// Shared parameter sets (spread into several bots).
const TAG = { vpip: 0.22, pfr: 0.18, posAware: 1, threeBet: 0.06, foldTo3Bet: 0.6, cbet: 0.6, barrel: 0.4, bluff: 0.12, semiBluff: 0.6, aggr: 0.8, callMargin: 0.02, iso: 0.65 };
// Parametric stand-in for the advisor-driven bots: used only when such a bot is the base of a custom bot with skill
// below 1, and to show sensible slider values in the editor.
const SOLVER_LIKE = { vpip: 0.26, pfr: 0.21, posAware: 1, threeBet: 0.08, polar: 0.8, foldTo3Bet: 0.5, flat: 0.5, cbet: 0.6, barrel: 0.45, bluff: 0.18, semiBluff: 0.6, checkRaise: 0.1, float: 0.12, aggr: 0.8, mdf: 1, rangeModel: 1, sims: 600, openSize: 2.5, noise: 0.02, sizeTell: 0, iso: 0.7, skill: 1 };
const ADVISOR_NOTE = 'near-optimal approximation; exact Nash only in heads-up jam-or-fold';

export const BOTS = [
  // ================================================================ optimal
  {
    id: 'gto',
    name: 'Solver-lite',
    short: 'Solver',
    avatar: '🧠',
    tier: 'optimal',
    difficulty: 5,
    style: 'Near-optimal (approx.)',
    engine: 'advisor',
    summary: `Balanced, position-correct play that never adjusts to you: a ${ADVISOR_NOTE}.`,
    howToBeat: 'There is no simple leak to attack, so use it as a benchmark: aim to break even and study its range splits in the coach overlay.',
    params: { ...SOLVER_LIKE },
    // measured (advisor-driven, STT, 5000 hands): VPIP 23.8, PFR 18.8, 3B 5.6, CB 56, AF 1.34, WTSD 40.9
    fingerprint: fp([20, 28], [15, 23], [1.0, 2.2], [33, 48], { threeBet: [4, 8], cbet: [45, 68] }),
  },
  {
    id: 'nash',
    name: 'Nash Shover',
    short: 'Nash',
    avatar: '♠️',
    tier: 'optimal',
    difficulty: 5,
    style: 'Push/fold',
    engine: 'advisor',
    special: 'nash',
    summary: `Short-stack push/fold specialist: at 15bb or less it only jams or folds (a ${ADVISOR_NOTE}); deeper it plays like Solver-lite.`,
    howToBeat: 'Call its jams only with hands the coach marks as +EV calls, never min-raise into it, and remember its multiway charts are approximations.',
    params: { ...SOLVER_LIKE, pushFoldBB: 15, jam: 1 },
    // measured (advisor-driven, 10bb STT): VPIP 24.6, PFR 23.9, WTSD 95.9 (5000 hands; 92.1 on another seed, 3000
    // hands: big-blind checks in limped pots see flops that are not all-in), 100% of raises all-in
    fingerprint: fp([22, 32], [18, 30], null, [90, 100], { depthBB: 10, allInRaiseShare: [95, 100] }),
  },
  // ================================================================ strong
  {
    id: 'shark',
    name: 'Shark',
    short: 'Shark',
    avatar: '🦈',
    tier: 'strong',
    difficulty: 5,
    style: 'Exploitative',
    engine: 'advisor',
    special: 'shark',
    summary: 'Max-EV exploiter: starts from the near-optimal baseline and leans on every leak it can measure in each opponent\'s stats.',
    howToBeat: 'It punishes predictable leaks: mix up your lines, do not over-fold to c-bets, and change gears once it starts attacking you.',
    params: { ...SOLVER_LIKE, vpip: 0.24, pfr: 0.2, rangeModel: 2, adapt: 1, sims: 500, mdf: 0.2, noise: 0.03 },
    // measured (advisor-driven, exploit mode, STT, 5000 hands): VPIP 26.4, PFR 21.7, CB 70, AF 1.61, WTSD 38.1
    fingerprint: fp([22, 31], [17, 26], [1.2, 2.4], [31, 45], { cbet: [55, 82] }),
  },
  {
    id: 'tag',
    name: 'Solid TAG reg',
    short: 'TAG',
    avatar: '🎯',
    tier: 'strong',
    difficulty: 4,
    style: 'TAG',
    engine: 'policy',
    summary: 'Textbook winning regular: plays few hands, raises them, bets for value and bluffs sensibly.',
    howToBeat: 'Steal less from its blinds, 3-bet it light now and then, and give credit to its big turn and river raises.',
    params: { ...TAG },
    fingerprint: fp([19, 25], [15, 21], [2.5, 4.0], [25, 32], { threeBet: [5, 8], cbet: [55, 70] }),
  },
  {
    id: 'lag',
    name: 'LAG pro',
    short: 'LAG',
    avatar: '🔥',
    tier: 'strong',
    difficulty: 4,
    style: 'LAG',
    engine: 'policy',
    special: 'gears',
    summary: 'Loose-aggressive winner: plays lots of hands and applies constant pressure, but stays disciplined.',
    howToBeat: 'Widen your 4-bet and call ranges against its 3-bets, check-raise its wide c-bets, and call down a little lighter on scare-card rivers.',
    params: { vpip: 0.34, pfr: 0.27, threeBet: 0.1, polar: 0.7, cbet: 0.7, barrel: 0.55, bluff: 0.25, semiBluff: 0.85, float: 0.25, checkRaise: 0.12, overbet: 0.15, valueThresh: 0.58, aggr: 0.85, callMargin: 0, iso: 0.75 },
    fingerprint: fp([30, 38], [24, 31], [3.0, 5.0], [25, 33], { threeBet: [8, 12], cbet: [65, 80] }),
  },
  {
    id: 'aggro3b',
    name: '3-Bet Machine',
    short: '3-Bettor',
    avatar: '💥',
    tier: 'strong',
    difficulty: 4,
    style: '3-bet or fold',
    engine: 'policy',
    summary: 'Aggressive regular that 3-bets or folds against an open (it rarely flat-calls) and also squeezes raise-and-call pots.',
    howToBeat: '4-bet it lighter (A5s, KQs), flat its 3-bets in position with strong hands, and raise its small c-bets.',
    params: { vpip: 0.25, pfr: 0.22, threeBet: 0.15, flat: 0.1, polar: 0.8, foldTo3Bet: 0.5, cbet: 0.75, barrel: 0.35, bluff: 0.15, iso: 0.7 },
    fingerprint: fp([22, 28], [19, 25], [2.5, 4.0], [24, 32], { threeBet: [12, 17] }),
  },
  {
    id: 'shortstack',
    name: 'Short-stack specialist',
    short: 'Shorty',
    avatar: '📏',
    tier: 'strong',
    difficulty: 3,
    style: 'Short stack',
    engine: 'policy',
    special: 'shortstack',
    buyInBB: 40,
    summary: 'Buys in for 40bb and plays a simple commit-or-fold game that is hard to exploit.',
    howToBeat: 'Do not over-fold to its jams (call as wide as the coach\'s EV says), and do not bluff it once it has committed.',
    params: { vpip: 0.18, pfr: 0.16, jam: 0.6, pushFoldBB: 25, valueThresh: 0.55, aggr: 0.9, bluff: 0.05, iso: 0.7 },
    fingerprint: fp([15, 21], [13, 19], [3.0, 6.0], [32, 45], { depthBB: 40, allInRaiseShare: [20, 100] }),
  },
  {
    id: 'icm-pro',
    name: 'ICM pro',
    short: 'ICM pro',
    avatar: '🏆',
    tier: 'strong',
    difficulty: 4,
    style: 'Tournament TAG',
    engine: 'policy',
    special: 'icm',
    summary: 'Tournament specialist: jams or folds when short and tightens its calls near the money by the ICM bubble factor; solid ABC poker in cash games.',
    howToBeat: 'Near the bubble, shove wider into it when it has a medium stack: it must fold hands it would call in a cash game.',
    params: { ...TAG, vpip: 0.21, pfr: 0.17, pushFoldBB: 15 },
    fingerprint: fp([18, 25], [14, 21], [2.2, 4.0], [25, 33]),
  },
  {
    id: 'bubble-bully',
    name: 'Bubble bully',
    short: 'Bully',
    avatar: '🐘',
    tier: 'strong',
    difficulty: 3,
    style: 'Big-stack bully',
    engine: 'policy',
    special: 'bubbleBully',
    summary: 'With the biggest stack near the money it raises and jams relentlessly at the medium and short stacks; a LAG-leaning regular otherwise.',
    howToBeat: 'Near the bubble, re-jam on it with a wider range when you cover the short stacks, and keep calling with your strong hands.',
    params: { vpip: 0.27, pfr: 0.22, threeBet: 0.08, polar: 0.6, cbet: 0.7, barrel: 0.45, bluff: 0.18, semiBluff: 0.7, aggr: 0.8, iso: 0.75, pushFoldBB: 12 },
    fingerprint: fp([24, 31], [19, 26], [2.5, 4.5], [24, 33]),
  },
  // ---------------------------------------------------------------- leak trainers (near-optimal + one leak)
  {
    id: 'leak-turn-overfold',
    name: 'Leak: turn over-folder',
    short: 'Turn fold',
    avatar: '🐢',
    tier: 'strong',
    difficulty: 4,
    style: 'Near-optimal + 1 leak',
    engine: 'advisor',
    special: 'leak',
    leak: 'turnOverfold',
    summary: 'Solver-lite with exactly one leak: facing a turn bet it folds far too often (about 1.7x as often as it should) and continues only with strong hands.',
    howToBeat: 'Leak: over-folds to turn bets. Exploit: barrel the turn with your air and draws after it calls the flop.',
    params: { ...SOLVER_LIKE },
    // measured (STT, 5000 hands): VPIP 24.2, PFR 19.4, AF 1.62, WTSD 36.6 (Solver-lite: 40.9), FtB 43.8 (39.2)
    fingerprint: fp([20, 28], [15, 23], [1.1, 2.4], [29, 44]),
  },
  {
    id: 'leak-no-3bet-bluff',
    name: 'Leak: value-only 3-bets',
    short: 'No bluff3',
    avatar: '🕊️',
    tier: 'strong',
    difficulty: 4,
    style: 'Near-optimal + 1 leak',
    engine: 'advisor',
    special: 'leak',
    leak: 'no3betBluff',
    summary: 'Solver-lite with exactly one leak: it never 3-bets as a bluff, so its preflop re-raises are pure value.',
    howToBeat: 'Leak: 3-bets value only. Exploit: fold your medium hands to its 3-bets and steal freely against its flats.',
    params: { ...SOLVER_LIKE },
    // measured (STT, 5000 hands): VPIP 23.6, PFR 18.3, 3B 3.8 (Solver-lite: 5.6), AF 1.46, WTSD 38.8
    fingerprint: fp([20, 28], [15, 23], [1.0, 2.2], [32, 46], { threeBet: [2, 5.5] }),
  },
  {
    id: 'leak-bb-overfold',
    name: 'Leak: big-blind folder',
    short: 'BB fold',
    avatar: '🚪',
    tier: 'strong',
    difficulty: 4,
    style: 'Near-optimal + 1 leak',
    engine: 'advisor',
    special: 'leak',
    leak: 'bbOverfold',
    summary: 'Solver-lite with exactly one leak: in the big blind it folds to steals about 1.6 times as often as it should.',
    howToBeat: 'Leak: over-folds the big blind. Exploit: open wider from the cutoff, button and small blind when it is in the big blind.',
    params: { ...SOLVER_LIKE },
    // measured (STT, 5000 hands): VPIP 23.7, PFR 18.8, AF 1.39, WTSD 40.6 (the leak only shows in big-blind spots)
    fingerprint: fp([19, 28], [15, 23], [1.0, 2.2], [33, 48]),
  },
  {
    id: 'leak-river-passive',
    name: 'Leak: passive river',
    short: 'Rivr pass',
    avatar: '🤐',
    tier: 'strong',
    difficulty: 4,
    style: 'Near-optimal + 1 leak',
    engine: 'advisor',
    special: 'leak',
    leak: 'riverPassive',
    summary: 'Solver-lite with exactly one leak: it never bets or raises the river without the nuts.',
    howToBeat: 'Leak: river passivity. Exploit: fold to its river bets and raises unless you beat the nuts, and bet thin when it checks to you.',
    params: { ...SOLVER_LIKE },
    // measured (STT, 5000 hands): VPIP 24.1, PFR 19.0, AF 1.17, WTSD 45.6 (Solver-lite: 1.34, 40.9)
    fingerprint: fp([20, 28], [15, 23], [0.8, 1.8], [38, 54]),
  },
  {
    id: 'leak-calls-3bets-oop',
    name: 'Leak: flats 3-bets OOP',
    short: 'OOP flat',
    avatar: '🪑',
    tier: 'strong',
    difficulty: 4,
    style: 'Near-optimal + 1 leak',
    engine: 'advisor',
    special: 'leak',
    leak: 'calls3betsOOP',
    summary: 'Solver-lite with exactly one leak: out of position it flat-calls 3-bets far too wide instead of folding.',
    howToBeat: 'Leak: calls 3-bets out of position too wide. Exploit: 3-bet it bigger for value from position and c-bet the flop relentlessly.',
    params: { ...SOLVER_LIKE },
    // measured (STT, 5000 hands): VPIP 24.0, PFR 18.9, fold to 3-bet 35.9 (Solver-lite: 45.9), AF 1.55, WTSD 39.0
    fingerprint: fp([20, 28], [15, 23], [1.1, 2.3], [32, 46], { foldTo3Bet: [20, 45] }),
  },
  // ================================================================ dynamic
  {
    id: 'adaptive',
    name: 'The Learner',
    short: 'Learner',
    avatar: '🦉',
    tier: 'dynamic',
    difficulty: 5,
    style: 'Adaptive',
    engine: 'advisor',
    special: 'adaptive',
    summary: 'Starts balanced, then studies YOU: it detects your leaks from your stats, exploits them, and backs off when you fix them.',
    howToBeat: 'Fix the leaks it names in the overlay, then exploit its lag: once it has over-adjusted, switch strategies.',
    params: { ...SOLVER_LIKE, adapt: 0.8, rangeModel: 2 },
    // measured (STT, 5000 hands; nobody to study there, so it plays as Solver-lite): VPIP 23.8, PFR 18.8, AF 1.34, WTSD 40.9
    fingerprint: fp([20, 28], [15, 23], [1.0, 2.2], [33, 48]),
  },
  {
    id: 'tilter',
    name: 'Tilt Monkey',
    short: 'Tilter',
    avatar: '😤',
    tier: 'dynamic',
    difficulty: 3,
    style: 'TAG → Maniac',
    engine: 'special',
    special: 'tilt',
    summary: 'Plays solid poker until it loses a big pot or takes a bad beat, then steams and spews for a while.',
    howToBeat: 'Tighten up and value-bet relentlessly just after it loses a big pot; respect it when it is calm.',
    params: { ...TAG, tilt: 0.9, tiltDecay: 20 },
    fingerprint: fp([19, 25], [15, 21], [2.5, 4.0], [25, 32], { baseline: true }),
  },
  {
    id: 'mirror',
    name: 'Mirror',
    short: 'Mirror',
    avatar: '🪞',
    tier: 'dynamic',
    difficulty: 3,
    style: 'Your style',
    engine: 'special',
    special: 'mirror',
    summary: 'Plays YOUR style back at you from your own tracked stats, so you practise against your own leaks.',
    howToBeat: 'Whatever beats it is the fix for your own game; the overlay shows which of your numbers it copied.',
    params: {},
    fingerprint: fp([18, 24], [13, 19], [1.8, 3.0], [26, 34], { baseline: true }),
  },
  {
    id: 'shapeshifter',
    name: 'Shapeshifter',
    short: 'Shifter',
    avatar: '🎭',
    tier: 'dynamic',
    difficulty: 4,
    style: 'Gear changer',
    engine: 'special',
    special: 'shapeshifter',
    summary: 'Silently switches style (TAG, LAG, nit, station, maniac, trapper) every 40-120 hands to train you to spot gear changes.',
    howToBeat: 'Watch rolling 30-hand stats rather than session totals, and re-adjust when they move.',
    params: {},
    // measured (STT, 2000 hands, 4 seeds): VPIP 30-38, PFR 18-22, AF 1.9-2.1, WTSD 37-43 (depends on the personas drawn)
    fingerprint: fp([20, 50], [10, 32], [1.0, 4.0], [28, 50]),
  },
  {
    id: 'grudge',
    name: 'Grudge player',
    short: 'Grudge',
    avatar: '😠',
    tier: 'dynamic',
    difficulty: 3,
    style: 'TAG + grudges',
    engine: 'special',
    special: 'grudge',
    summary: 'Ego-driven: after you win a big pot from it or show it a bluff, it targets you with light 3-bets and calls.',
    howToBeat: 'After you win a big pot from it, widen your value range and let it spew into you; do not bluff it while it is angry.',
    params: { ...TAG },
    fingerprint: fp([19, 26], [15, 21], [2.5, 4.0], [25, 32], { baseline: true }),
  },
  {
    id: 'moody',
    name: 'Mood swinger',
    short: 'Moody',
    avatar: '🌦️',
    tier: 'dynamic',
    difficulty: 3,
    style: 'Moody ABC',
    engine: 'special',
    special: 'moody',
    summary: 'Its session result changes its style: it protects profits when up, chases losses when stuck, loosens on a heater and gets frustrated when card-dead.',
    howToBeat: 'Bluff it while it protects a profit; value-bet it thin while it is stuck or on a heater.',
    params: {},
    fingerprint: fp([18, 24], [13, 19], [1.8, 3.0], [26, 34], { baseline: true }), // neutral mood = ABC
  },
  {
    id: 'hero-bully',
    name: 'Hero bully',
    short: 'H-Bully',
    avatar: '👊',
    tier: 'dynamic',
    difficulty: 3,
    style: 'Targets you',
    engine: 'special',
    special: 'heroBully',
    summary: 'Picks on the human player: steals your blinds, 3-bets your opens and isolates your limps; plays ABC against everyone else.',
    howToBeat: 'Its attacks on you are wide: 4-bet and re-steal lighter, and check-raise its c-bets in pots it opened against you.',
    params: { vpip: 0.22, pfr: 0.17, iso: 0.6 },
    fingerprint: fp([18, 25], [13, 20], [1.8, 3.2], [25, 34]),
  },
  {
    id: 'table-captain',
    name: 'Table captain',
    short: 'Captain',
    avatar: '⚓',
    tier: 'dynamic',
    difficulty: 3,
    style: 'Bullies the weak',
    engine: 'special',
    special: 'captain',
    summary: 'Runs the table by attacking the shortest stack and the weakest player: raises their limps, 3-bets their opens and barrels them.',
    howToBeat: 'When you are its target, call down lighter and trap with strong hands; when you are not, stay out of its way.',
    params: { vpip: 0.24, pfr: 0.19, threeBet: 0.06, cbet: 0.65, barrel: 0.4, bluff: 0.12, iso: 0.7 },
    fingerprint: fp([20, 28], [15, 23], [2.0, 4.0], [24, 33]),
  },
  // ================================================================ medium
  {
    id: 'abc',
    name: 'ABC Player',
    short: 'ABC',
    avatar: '📘',
    tier: 'medium',
    difficulty: 3,
    style: 'ABC',
    engine: 'policy',
    summary: 'Straightforward, honest poker: raises good hands, bets when ahead, checks or folds when behind; also the reference opponent for every fingerprint test.',
    howToBeat: 'Steal when it checks, fold to its raises, and value-bet one pair: it pays off with worse pairs.',
    params: {},
    fingerprint: fp([18, 24], [13, 19], [1.8, 3.0], [26, 34]),
  },
  {
    id: 'math',
    name: 'Pot-Odds Robot',
    short: 'Math',
    avatar: '🧮',
    tier: 'medium',
    difficulty: 2,
    style: 'Level-0 math',
    engine: 'policy',
    summary: 'Calls exactly when its equity against RANDOM hands beats the price and never considers what you might hold.',
    howToBeat: 'Equity against random hands overrates its one-pair hands against your real betting range: value-bet bigger and skip bluffs, because it calls on price.',
    callRule: 'price',
    params: { vpip: 0.21, pfr: 0.14, rangeModel: 0, callMargin: 0, bluff: 0.08, aggr: 0.65, sizeTell: 0.3 },
    fingerprint: fp([18, 24], [12, 17], [1.2, 2.2], [44, 60]),
  },
  {
    id: 'nitreg',
    name: 'Nit-reg grinder',
    short: 'Nit-reg',
    avatar: '🧊',
    tier: 'medium',
    difficulty: 3,
    style: 'Nit-reg',
    engine: 'policy',
    summary: 'Disciplined but too tight: a 16/13 grinder that folds to aggression and rarely bluffs.',
    howToBeat: '3-bet it relentlessly, float its flop c-bets, and bet the turn when it checks.',
    params: { vpip: 0.16, pfr: 0.13, threeBet: 0.03, polar: 0, foldTo3Bet: 0.78, defend: 0.55, cbet: 0.7, barrel: 0.2, bluff: 0.05, raiseFear: 0.55, valueThresh: 0.65 },
    fingerprint: fp([14, 18], [11, 15], [1.8, 3.2], [24, 37], { foldTo3Bet: [70, 85] }),
  },
  {
    id: 'autopilot',
    name: 'Autopilot multi-tabler',
    short: 'Autopilot',
    avatar: '🤖',
    tier: 'medium',
    difficulty: 3,
    style: 'Auto c-bettor',
    engine: 'special',
    special: 'autopilot',
    summary: 'Plays by default without thinking: auto c-bets every flop, gives up on the turn, never adapts.',
    howToBeat: 'Check-raise or float its flop c-bets and take the pot on the turn.',
    params: { vpip: 0.21, pfr: 0.17, openSize: 2.5, cbet: 0.88, barrel: 0.15, raiseFear: 0.6, bluff: 0.05, noise: 0, sizeNoise: 0, betSize: 0.5 },
    fingerprint: fp([18, 24], [14, 20], [2.0, 3.5], [24, 37], { cbet: [80, 92] }),
  },
  {
    id: 'fps',
    name: 'Fancy-play syndrome',
    short: 'FPS',
    avatar: '🎩',
    tier: 'medium',
    difficulty: 3,
    style: 'Tricky',
    engine: 'policy',
    summary: 'Overthinks every hand: slow-plays, check-raise bluffs, floats and triple-barrels to look clever.',
    howToBeat: 'Value-bet straightforwardly, call its check-raises lighter, and avoid bluffing into its traps on dry boards.',
    params: { vpip: 0.3, pfr: 0.18, flat: 0.8, trap: 0.3, checkRaise: 0.3, float: 0.35, slowplay: 0.45, bluff: 0.25, barrel: 0.45, overbet: 0.15 },
    fingerprint: fp([26, 34], [15, 21], [2.2, 4.0], [24, 33], { checkRaise: [15, 25] }),
  },
  {
    id: 'fitorfold',
    name: 'Fit-or-fold',
    short: 'Fit/fold',
    avatar: '🧩',
    tier: 'medium',
    difficulty: 2,
    style: 'Fit or fold',
    engine: 'special',
    special: 'fitorfold',
    summary: 'Continues only when the flop hits it (a pair or better, or a good draw); otherwise gives up at once.',
    howToBeat: 'Bet every flop it checks, since it misses about two-thirds of the time, and fold when it fights back.',
    params: { vpip: 0.25, pfr: 0.17, cbet: 0.15, bluff: 0, float: 0, callMargin: 0.1, sticky: 0.4 },
    fingerprint: fp([22, 30], [14, 20], [1.8, 3.2], [24, 38], { foldToCbet: [65, 80], cbet: [30, 45] }),
  },
  {
    id: 'setminer',
    name: 'Set miner',
    short: 'Setminer',
    avatar: '⛏️',
    tier: 'medium',
    difficulty: 2,
    style: 'Set mining',
    engine: 'special',
    special: 'setminer',
    summary: 'Calls raises with small pairs hoping to flop a set, and folds most of the rest.',
    howToBeat: 'Raise smaller against it to deny implied odds, c-bet freely, and believe its turn raises.',
    params: { vpip: 0.2, pfr: 0.08, threeBet: 0.02, slowplay: 0.6, bluff: 0.02, callMargin: 0.1 },
    fingerprint: fp([16, 24], [5, 10], [1.2, 2.5], [20, 30]),
  },
  {
    id: 'posblind',
    name: 'Position-blind',
    short: 'Pos-blind',
    avatar: '🙈',
    tier: 'medium',
    difficulty: 2,
    style: 'Position-blind',
    engine: 'policy',
    summary: 'Plays the same hands from every seat, opening from under the gun what it opens on the button.',
    howToBeat: '3-bet its weak early-position opens, and steal less against its tighter-than-normal button range.',
    params: { posAware: 0, vpip: 0.24, pfr: 0.17 },
    fingerprint: fp([21, 27], [14, 20], [1.8, 3.0], [26, 34], { rfiUtgBtnRatio: [0.8, 1.25] }),
  },
  {
    id: 'honest',
    name: 'Honest Abe',
    short: 'Honest',
    avatar: '😇',
    tier: 'medium',
    difficulty: 2,
    style: 'Never bluffs',
    engine: 'policy',
    summary: 'Bets only with real hands or the odd strong draw, never as a pure bluff: when it bets big, it has it.',
    howToBeat: 'Fold to its river bets without a strong hand, and bluff it when it checks twice.',
    params: { vpip: 0.22, pfr: 0.14, bluff: 0, semiBluff: 0.1, threeBet: 0.03, polar: 0, valueThresh: 0.75, aggr: 0.9, sizeTell: 0.4, cbet: 0.1, barrel: 0 },
    fingerprint: fp([19, 26], [11, 16], [1.0, 2.0], [28, 38]),
  },
  {
    id: 'overbettor',
    name: 'Polarized overbettor',
    short: 'Overbet',
    avatar: '📢',
    tier: 'medium',
    difficulty: 3,
    style: 'Polarized',
    engine: 'policy',
    summary: 'Bets huge or not at all: overbets with the nuts and with air, and checks most of its medium hands.',
    howToBeat: 'Call its overbets only with strong bluff-catchers (the defence needed against an overbet is small), and bet into its medium-strength checks.',
    params: { vpip: 0.26, pfr: 0.2, polar: 1, betSize: 1.3, overbet: 0.6, bluff: 0.2, valueThresh: 0.7, aggr: 0.85 },
    fingerprint: fp([23, 30], [17, 23], [2.5, 4.5], [24, 32], { meanBetPot: [110, 400] }),
  },
  {
    id: 'chip-gambler',
    name: 'Chip gambler',
    short: 'Gambler',
    avatar: '🪙',
    tier: 'medium',
    difficulty: 2,
    style: 'Ignores ICM',
    engine: 'special',
    special: 'gambler',
    summary: 'Chip-EV maximalist that ignores tournament pressure and calls all-ins light whenever the pot looks big.',
    howToBeat: 'Jam only hands that are ahead of its wide calling range, and let it bust itself on the bubble.',
    params: { vpip: 0.28, pfr: 0.19, threeBet: 0.06, callMargin: -0.02, pushFoldBB: 12 },
    fingerprint: fp([24, 32], [15, 23], [1.6, 3.2], [26, 36]),
  },
  // ================================================================ weak
  {
    id: 'nit',
    name: 'Rock / Nit',
    short: 'Nit',
    avatar: '🪨',
    tier: 'weak',
    difficulty: 1,
    style: 'Nit',
    engine: 'policy',
    summary: 'Plays only premium hands and folds everything else.',
    howToBeat: 'Steal its blinds constantly, and fold when it raises or 3-bets.',
    params: { vpip: 0.1, pfr: 0.08, posAware: 0.3, threeBet: 0.02, foldTo3Bet: 0.75, valueThresh: 0.7, cbet: 0.4, bluff: 0.02, raiseFear: 0.6, callMargin: 0.08 },
    fingerprint: fp([7, 12], [5, 10], [1.5, 3.0], [28, 40]),
  },
  {
    id: 'weaktight',
    name: 'Scared money',
    short: 'Scared',
    avatar: '😨',
    tier: 'weak',
    difficulty: 2,
    style: 'Weak-tight',
    engine: 'policy',
    summary: 'Tight and passive, and gives up to any pressure or scary board card.',
    howToBeat: 'Bet and raise relentlessly; give up when it suddenly fights back.',
    params: { vpip: 0.16, pfr: 0.08, flat: 0.9, foldTo3Bet: 0.85, defend: 0.45, aggr: 0.45, cbet: 0.3, bluff: 0.02, raiseFear: 0.85, callMargin: 0.12 },
    fingerprint: fp([13, 19], [6, 11], [0.6, 1.4], [30, 44], { ftb: [60, 78] }),
  },
  {
    id: 'station',
    name: 'Calling station',
    short: 'Station',
    avatar: '📞',
    tier: 'weak',
    difficulty: 1,
    style: 'Station',
    engine: 'policy',
    summary: 'Calls everything, rarely raises, and never folds a pair.',
    howToBeat: 'Value-bet thin and big with any decent hand, and never bluff it.',
    callRule: 'pairs',
    params: { vpip: 0.52, pfr: 0.05, limp: 0.6, flat: 1, rangeModel: 0, callMargin: -0.25, sticky: 0.85, drawChase: 0.7, aggr: 0.2, bluff: 0.02, raiseFear: 0, iso: 0.2, cbet: 0.2, semiBluff: 0.1 },
    fingerprint: fp([45, 58], [3, 8], [0.2, 0.6], [72, 92], { ftb: [0, 8] }),
  },
  {
    id: 'fish',
    name: 'Loose-passive fish',
    short: 'Fish',
    avatar: '🐟',
    tier: 'weak',
    difficulty: 1,
    style: 'Fish',
    engine: 'policy',
    summary: 'Recreational player: too many hands, limps, calls, chases, and loves "pretty" cards.',
    howToBeat: 'Isolate its limps with big raises and value-bet all three streets.',
    params: { vpip: 0.44, pfr: 0.08, handRank: 'fishy', limp: 0.7, posAware: 0.3, sizeSens: 0.4, rangeModel: 0, callMargin: -0.12, sticky: 0.5, drawChase: 0.6, aggr: 0.45, bluff: 0.05, sizeTell: 0.6, iso: 0.3 },
    fingerprint: fp([38, 50], [5, 11], [0.6, 1.3], [34, 46], { limpShare: [60, 100] }),
  },
  {
    id: 'whale',
    name: 'Whale',
    short: 'Whale',
    avatar: '🐋',
    tier: 'weak',
    difficulty: 1,
    style: 'Whale',
    engine: 'policy',
    summary: 'Big-spending recreational: plays most hands, calls huge bets, and now and then makes wild bluffs.',
    howToBeat: 'Play solid value hands, bet big, never bluff, and accept the variance.',
    params: { vpip: 0.75, pfr: 0.14, handRank: 'fishy', limp: 0.75, sizeSens: 0.1, rangeModel: 0, callMargin: -0.3, sticky: 0.9, drawChase: 1, bluff: 0.12, overbet: 0.2, blunder: 0.08, sizeTell: 0.5, posAware: 0.3 },
    fingerprint: fp([65, 85], [8, 20], [0.7, 2.0], [45, 62]),
  },
  {
    id: 'maniac',
    name: 'Maniac',
    short: 'Maniac',
    avatar: '🤪',
    tier: 'weak',
    difficulty: 2,
    style: 'Maniac',
    engine: 'policy',
    summary: 'Raises and re-raises everything with an enormous bluff frequency.',
    howToBeat: 'Tighten up, let it bluff, call down with medium-strong hands, and trap it.',
    params: { vpip: 0.65, pfr: 0.5, posAware: 0.3, threeBet: 0.2, polar: 0.5, jam: 0.15, cbet: 0.95, barrel: 0.8, bluff: 0.6, semiBluff: 1, aggr: 0.95, callMargin: -0.06, raiseFear: 0, betSize: 0.9, overbet: 0.2, iso: 0.9 },
    fingerprint: fp([55, 75], [40, 60], [4.0, 9.0], [34, 50]),
  },
  {
    id: 'limper',
    name: 'Open-limper',
    short: 'Limper',
    avatar: '🐌',
    tier: 'weak',
    difficulty: 1,
    style: 'Limper',
    engine: 'policy',
    summary: 'Limps into almost every pot, limp-calls raises, and limp-re-raises its aces.',
    howToBeat: 'Isolate its limps with 4-5bb raises, and slow down when it limp-re-raises.',
    params: { vpip: 0.34, pfr: 0.04, limp: 0.95, trap: 0.6, threeBet: 0.01, aggr: 0.5, bluff: 0.05, callMargin: -0.05, iso: 0.1 },
    fingerprint: fp([30, 40], [2, 6], [0.8, 1.8], [30, 40], { limpShare: [70, 100] }),
  },
  {
    id: 'big-opener',
    name: 'Big opener',
    short: 'BigOpen',
    avatar: '🎪',
    tier: 'weak',
    difficulty: 1,
    style: 'Live low stakes',
    engine: 'policy',
    summary: 'Live-poker regular from the low stakes: opens to 5-8bb, calls raises far too wide, and plays fit-or-fold after the flop.',
    howToBeat: 'Fold your marginal hands to its big opens, re-raise it big with value, and bet when it checks.',
    params: { vpip: 0.3, pfr: 0.14, openSize: 6.5, sizeNoise: 0.2, sizeSens: 0.15, flat: 0.95, limp: 0.3, threeBet: 0.02, callMargin: -0.04, raiseFear: 0.2, cbet: 0.45, bluff: 0.04 },
    fingerprint: fp([26, 34], [11, 18], [0.9, 2.2], [28, 40]),
  },
  {
    id: 'minraiser',
    name: 'Min-raiser',
    short: 'Min-raise',
    avatar: '🤏',
    tier: 'weak',
    difficulty: 2,
    style: 'Min-raiser',
    engine: 'policy',
    summary: 'Always raises the minimum: 2bb opens, min 3-bets, min-bets and min-raises after the flop.',
    howToBeat: 'Call its min-raises at great pot odds and raise its min-bets, which are mostly medium hands.',
    params: { vpip: 0.26, pfr: 0.18, minRaise: 0.9, betSize: 0.25, aggr: 0.7, bluff: 0.1 },
    fingerprint: fp([22, 30], [15, 22], [2.0, 3.5], [26, 40], { minRaiseShare: [85, 100] }),
  },
  {
    id: 'donk',
    name: 'Donk-bettor',
    short: 'Donk',
    avatar: '🫏',
    tier: 'weak',
    difficulty: 2,
    style: 'Donk-leader',
    engine: 'policy',
    summary: 'Leads into the preflop raiser out of position with any piece of the board.',
    howToBeat: 'Raise its donk bets with strong hands and good draws; the weak part of its range folds.',
    params: { vpip: 0.35, pfr: 0.1, donk: 0.55, betSize: 0.45, barrel: 0.2, callMargin: -0.04, raiseFear: 0.5, defend: 1.3 },
    fingerprint: fp([30, 40], [7, 13], [1.5, 3.0], [30, 40], { donk: [35, 60] }),
  },
  {
    id: 'trapper',
    name: 'Slow-player',
    short: 'Trapper',
    avatar: '🪤',
    tier: 'weak',
    difficulty: 2,
    style: 'Trapper',
    engine: 'policy',
    summary: 'Never bets its big hands: checks and calls to trap, then check-raises late.',
    howToBeat: 'Check behind more often, and fold one-pair hands to its turn check-raise.',
    params: { vpip: 0.22, pfr: 0.09, trap: 0.6, slowplay: 0.85, checkRaise: 0.25, aggr: 0.35, bluff: 0.04, valueThresh: 0.7 },
    fingerprint: fp([18, 26], [6, 12], [0.8, 1.6], [30, 40]),
  },
  {
    id: 'overbluffer',
    name: 'Bluff-aholic',
    short: 'Bluffer',
    avatar: '🃏',
    tier: 'weak',
    difficulty: 2,
    style: 'Over-bluffer',
    engine: 'policy',
    summary: 'Cannot resist bluffing: barrels scare cards and fires rivers with nothing.',
    howToBeat: 'Call down with bluff-catchers (any decent pair), and do not bluff it back.',
    params: { vpip: 0.34, pfr: 0.24, threeBet: 0.09, bluff: 0.55, barrel: 0.7, semiBluff: 1, cbet: 0.85, overbet: 0.2 },
    fingerprint: fp([30, 38], [20, 28], [3.5, 7.0], [22, 32]),
  },
  {
    id: 'herocaller',
    name: 'Hero-caller',
    short: 'HeroCall',
    avatar: '🦸',
    tier: 'weak',
    difficulty: 2,
    style: 'Hero-caller',
    engine: 'policy',
    summary: 'Suspicious of every bet: calls rivers with ace-high or bottom pair "to keep you honest".',
    howToBeat: 'Never bluff its river; value-bet thinner (second pair is good) on the river.',
    params: { vpip: 0.26, pfr: 0.14, heroCall: 0.8, callMargin: -0.05, bluff: 0.08 },
    fingerprint: fp([23, 30], [11, 17], [1.2, 2.2], [38, 50]),
  },
  {
    id: 'drawchaser',
    name: 'Draw chaser',
    short: 'Chaser',
    avatar: '🏃',
    tier: 'weak',
    difficulty: 1,
    style: 'Draw chaser',
    engine: 'policy',
    summary: 'Chases flush and straight draws at almost any price and loves suited cards.',
    howToBeat: 'Bet big on draw-heavy boards to charge it, and slow down when the flush arrives.',
    params: { vpip: 0.4, pfr: 0.09, handRank: 'playability', limp: 0.5, drawChase: 1, semiBluff: 0.1, aggr: 0.5, callMargin: 0.05 },
    fingerprint: fp([35, 45], [6, 12], [0.8, 1.6], [28, 38]),
  },
  {
    id: 'sticky',
    name: 'Sticky',
    short: 'Sticky',
    avatar: '🍯',
    tier: 'weak',
    difficulty: 2,
    style: 'Married to pairs',
    engine: 'policy',
    summary: 'Marries top pair and overpairs: never folds one big pair, whatever the action.',
    howToBeat: 'When you beat top pair, bet all three streets big; never bluff it when the board gives it a pair.',
    params: { vpip: 0.28, pfr: 0.15, sticky: 0.92, callMargin: -0.08, raiseFear: 0, aggr: 0.6 },
    fingerprint: fp([25, 32], [12, 18], [1.0, 2.0], [40, 55]),
  },
  {
    id: 'beginner',
    name: 'Nervous beginner',
    short: 'Beginner',
    avatar: '🐣',
    tier: 'weak',
    difficulty: 1,
    style: 'Telegraphs',
    engine: 'policy',
    summary: 'Telegraphs its hand: its bet size follows its strength, small when weak and pot-size with monsters.',
    howToBeat: 'Read its sizes: fold to its big bets, raise its small ones.',
    params: { vpip: 0.35, pfr: 0.08, limp: 0.7, openSize: 5, rangeModel: 0, sizeTell: 1, tells: 1, bluff: 0.03, raiseFear: 0.6, callMargin: -0.04, iso: 0.2 },
    fingerprint: fp([30, 40], [5, 11], [0.8, 1.6], [33, 45], { sizeStrengthCorr: [0.6, 1] }),
  },
  {
    id: 'hollywood',
    name: 'Hollywood actor',
    short: 'Hollywood',
    avatar: '🎬',
    tier: 'weak',
    difficulty: 2,
    style: 'Reverse tells',
    engine: 'policy',
    summary: 'Reverse tells: bets big when weak to look strong, and small with monsters to induce.',
    howToBeat: 'Call its big bets and fold to its tiny ones, then use the overlay to check whether the read held.',
    params: { vpip: 0.28, pfr: 0.16, sizeTell: -1, tells: -1, bluff: 0.25, betSize: 0.7 },
    fingerprint: fp([24, 32], [13, 19], [1.5, 3.0], [28, 38], { sizeStrengthCorr: [-1, -0.4] }),
  },
  {
    id: 'blocker',
    name: 'Weak-leader',
    short: 'Blocker',
    avatar: '🧱',
    tier: 'weak',
    difficulty: 2,
    style: 'Block bettor',
    engine: 'policy',
    summary: 'Out of position on the turn and river it leads small with medium hands to set its own price.',
    howToBeat: 'Raise its small leads: they are capped medium hands that fold.',
    params: { vpip: 0.27, pfr: 0.13, blockBet: 0.7, raiseFear: 0.7, bluff: 0.05 },
    fingerprint: fp([24, 31], [10, 16], [1.2, 2.4], [32, 42]),
  },
  {
    id: 'punter',
    name: 'Preflop jammer',
    short: 'Punter',
    avatar: '🎰',
    tier: 'weak',
    difficulty: 1,
    style: 'Jammer',
    engine: 'policy',
    summary: 'Shoves 100bb before the flop with about half its pairs and big aces, plus plenty of weaker hands, looking for a coin flip.',
    howToBeat: 'Call its jams only with hands that crush its range (TT+, AK, AQs); the overlay shows the call\'s EV.',
    params: { vpip: 0.2, pfr: 0.14, jam: 0.85, limp: 0.3, flat: 0.15, raiseFear: 0 },
    fingerprint: fp([16, 24], [11, 18], [1.5, 3.5], [30, 50], { allInRaiseShare: [70, 100] }),
  },
  {
    id: 'desperado',
    name: 'Desperado',
    short: 'Desperado',
    avatar: '🤠',
    tier: 'weak',
    difficulty: 2,
    style: 'Tight, then any two',
    engine: 'special',
    special: 'desperado',
    summary: 'Plays like a nit until its stack drops below three rounds of blinds and antes, then jams any two cards.',
    howToBeat: 'Steal from it while it is deep; once it is desperate, call its jams with any hand that beats a random one.',
    params: { vpip: 0.12, pfr: 0.09, threeBet: 0.03, foldTo3Bet: 0.7, valueThresh: 0.68, bluff: 0.03, raiseFear: 0.5, callMargin: 0.06 },
    fingerprint: fp([8, 15], [6, 12], [1.4, 3.2], [26, 40]),
  },
  {
    id: 'limp-shover',
    name: 'Limp-shover',
    short: 'LimpShove',
    avatar: '🪃',
    tier: 'weak',
    difficulty: 2,
    style: 'Limp, then shove',
    engine: 'special',
    special: 'limpShover',
    buyInBB: 30, // cash games: sits (and rebuys) with 30bb, the depth its limp-shove plan is built for
    summary: 'Limps a wide range and shoves all-in over any raise when 30bb or shorter (deeper, only its premiums); when short it sometimes calls and then jams the flop (stop-and-go).',
    howToBeat: 'Isolate its limps only with hands that can call a shove (TT+, AJ+), and check behind with the rest.',
    params: { vpip: 0.3, pfr: 0.06, limp: 0.95, iso: 0.1, trap: 0.3, threeBet: 0.02, raiseFear: 0, aggr: 0.6, pushFoldBB: 15 },
    fingerprint: fp([24, 36], [4, 14], [1.0, 3.5], [30, 55], { depthBB: 30, limpShare: [55, 100] }),
  },
  // ================================================================ gimmicks
  {
    id: 'random',
    name: 'Clueless (random)',
    short: 'Random',
    avatar: '🎲',
    tier: 'gimmick',
    difficulty: 1,
    style: 'Random',
    engine: 'special',
    special: 'random',
    summary: 'Picks fold, check, call or raise uniformly at random, with random sizes (it never folds a free check).',
    howToBeat: 'Play solid poker and value-bet strong hands; its bluffs get called at random.',
    params: { blunder: 1 },
    fingerprint: fp([60, 75], [30, 45], [1.5, 3.5], [25, 48]),
  },
  {
    id: 'callbot',
    name: 'Always call',
    short: 'Caller',
    avatar: '🔁',
    tier: 'gimmick',
    difficulty: 1,
    style: 'Calls everything',
    engine: 'special',
    special: 'callbot',
    summary: 'Checks or calls every time: never folds and never raises.',
    howToBeat: 'Pure value: bet every hand that beats an average hand, and never bluff.',
    params: { vpip: 0.95, pfr: 0, limp: 1, flat: 1, defend: 1.8, callMargin: -0.4, sticky: 1, heroCall: 1, drawChase: 1, aggr: 0, bluff: 0, cbet: 0, semiBluff: 0, raiseFear: 0, rangeModel: 0 },
    fingerprint: fp([88, 97], [0, 0], [0, 0], [98, 100], { ftb: [0, 0] }),
  },
  {
    id: 'raisebot',
    name: 'Always raise',
    short: 'Raiser',
    avatar: '⏫',
    tier: 'gimmick',
    difficulty: 1,
    style: 'Raises everything',
    engine: 'special',
    special: 'raisebot',
    summary: 'Min-raises whenever it can and calls only when raising is not allowed; after the fourth raise of a street it just calls.',
    howToBeat: 'Re-raise big with strong hands, and check-call to let it bet into you.',
    params: { vpip: 0.95, pfr: 0.9, minRaise: 1, threeBet: 0.25, aggr: 1, bluff: 0.9, cbet: 1, barrel: 1, semiBluff: 1, callMargin: -0.4, sticky: 1 },
    fingerprint: fp([97, 100], [90, 100], [8, 1000], [40, 75], { minRaiseShare: [85, 100] }),
  },
  {
    id: 'jambot',
    name: 'Always all-in',
    short: 'Jammer',
    avatar: '💣',
    tier: 'gimmick',
    difficulty: 1,
    style: 'All-in',
    engine: 'special',
    special: 'jambot',
    summary: 'Shoves its whole stack at its first decision of every hand.',
    howToBeat: 'Call with any hand that has more than 50% equity against a random hand heads-up (roughly the top half of hands); the overlay does the maths.',
    params: { vpip: 0.95, pfr: 0.9, jam: 1, pushFoldBB: 25, callMargin: -0.4, sticky: 1 },
    fingerprint: fp([92, 100], [92, 100], null, [100, 100], { allInRaiseShare: [100, 100] }),
  },
  {
    id: 'checkfold',
    name: 'Check-fold',
    short: 'CheckFold',
    avatar: '🏳️',
    tier: 'gimmick',
    difficulty: 1,
    style: 'Never invests',
    engine: 'special',
    special: 'checkfold',
    summary: 'Never puts money in voluntarily: checks when it is free and folds to any bet.',
    howToBeat: 'Bet any two cards whenever it is in the pot.',
    params: { vpip: 0.02, pfr: 0, limp: 0, flat: 0, defend: 0.3, callMargin: 0.2, aggr: 0, bluff: 0, cbet: 0, semiBluff: 0, raiseFear: 1 },
    fingerprint: fp([0, 0], [0, 0], null, [15, 60], { ftb: [100, 100] }),
  },
];

// ------------------------------------------------------------------ groups and presets

export const BOT_GROUPS = [
  { id: 'top', label: 'Optimal & strong', tiers: ['optimal', 'strong'] },
  { id: 'dynamic', label: 'Dynamic', tiers: ['dynamic'] },
  { id: 'regs', label: 'Regulars', tiers: ['medium'] },
  { id: 'rec', label: 'Recreational / weak', tiers: ['weak'] },
  { id: 'gimmick', label: 'Gimmicks', tiers: ['gimmick'] },
  { id: 'silly', label: 'Silly / stupid', ids: ['random', 'callbot', 'raisebot', 'jambot', 'checkfold', 'whale', 'maniac', 'punter', 'beginner', 'minraiser', 'limper', 'desperado'] },
  { id: 'leaks', label: 'Leak trainers', ids: ['leak-turn-overfold', 'leak-no-3bet-bluff', 'leak-bb-overfold', 'leak-river-passive', 'leak-calls-3bets-oop'] },
  { id: 'tournament', label: 'Tournament & short stack', ids: ['nash', 'icm-pro', 'bubble-bully', 'chip-gambler', 'desperado', 'limp-shover', 'shortstack', 'punter'] },
  { id: 'targeting', label: 'Targets you', ids: ['hero-bully', 'table-captain', 'adaptive', 'mirror', 'grudge', 'shark'] },
  { id: 'live', label: 'Live low stakes', ids: ['big-opener', 'limper', 'fish', 'station', 'whale', 'abc', 'beginner', 'sticky'] },
];

export const TABLE_PRESETS = [
  { id: 'mixed', name: 'Mixed table', description: 'A realistic mix of regulars and recreational players.', bots: ['tag', 'fish', 'lag', 'station', 'abc', 'maniac', 'nit', 'gto'] },
  { id: 'fish-tank', name: 'Fish tank', description: 'Soft table: stations, fish, limpers and one maniac.', bots: ['fish', 'station', 'whale', 'limper', 'beginner', 'callbot', 'fish', 'maniac'] },
  { id: 'tough-regs', name: 'Tough regs', description: 'Strong, aggressive regulars and the near-optimal bots.', bots: ['tag', 'lag', 'shark', 'gto', 'aggro3b', 'nitreg', 'adaptive', 'tag'] },
  { id: 'all-optimal', name: 'All optimal', description: 'Every seat plays the near-optimal (approx.) strategy.', bots: ['gto'] },
  { id: 'maniacs', name: 'Maniacs', description: 'Wild aggression: maniacs, bluffers, jammers and raise-bots.', bots: ['maniac', 'overbluffer', 'raisebot', 'lag', 'punter', 'maniac', 'jambot', 'aggro3b'] },
  { id: 'stations', name: 'Calling stations', description: 'Nobody folds: practise thin value bets and never bluffing.', bots: ['station', 'callbot', 'sticky', 'herocaller', 'whale', 'fish', 'drawchaser', 'station'] },
  { id: 'tilt-city', name: 'Tilt city', description: 'Emotional players: tilters, mood swingers and grudge holders.', bots: ['tilter', 'moody', 'grudge', 'tilter', 'abc', 'fish', 'moody', 'grudge'] },
  { id: 'readers', name: 'Readers', description: 'Bots that study you: the Learner, the Shark and your Mirror.', bots: ['adaptive', 'shark', 'mirror', 'adaptive', 'shark', 'mirror', 'hero-bully', 'tag'] },
  { id: 'shortstack', name: 'Short stacks', description: 'Push/fold specialists and jammers (best with 10-25bb stacks).', bots: ['nash', 'shortstack', 'punter', 'desperado', 'limp-shover', 'nash', 'icm-pro', 'jambot'] },
  { id: 'live-low', name: 'Live low stakes', description: 'Limpers, fish, big opens and calling stations, like a casino 1/2 game.', bots: ['limper', 'fish', 'station', 'big-opener', 'whale', 'abc', 'limper', 'big-opener'] },
  { id: 'leak-trainers', name: 'Leak trainers', description: 'Near-optimal bots with exactly one labelled leak each: find and exploit it.', bots: ['leak-turn-overfold', 'leak-no-3bet-bluff', 'leak-bb-overfold', 'leak-river-passive', 'leak-calls-3bets-oop'] },
  { id: 'tournament', name: 'Tournament field', description: 'ICM-aware pros, a bubble bully, a gambler and short-stack specialists.', bots: ['icm-pro', 'bubble-bully', 'chip-gambler', 'nash', 'desperado', 'limp-shover', 'tag', 'abc'] },
  { id: 'silly', name: 'Silly bots', description: 'Bots that play stupid on purpose: random, always-call, always-raise, always all-in.', bots: ['random', 'callbot', 'raisebot', 'jambot', 'checkfold', 'whale', 'minraiser', 'beginner'] },
  { id: 'targeted', name: 'Targeted', description: 'Everyone picks on you: hero bullies, grudge holders and the Learner.', bots: ['hero-bully', 'table-captain', 'grudge', 'adaptive', 'hero-bully', 'shark'] },
];

// ------------------------------------------------------------------ helpers

const BY_ID = new Map(BOTS.map((b) => [b.id, b]));

/** Catalogue entry by id (or null). */
export function getBot(id) {
  return BY_ID.get(id) || null;
}

/** DEFAULTS overridden by a catalogue entry's params (and optional extra overrides). */
const BRAIN_KEYS = new Set(PARAMS.filter((p) => p.group === 'Brain').map((p) => p.key));
const SLIDER_STEP = Object.fromEntries(PARAMS.map((p) => [p.key, p.step > 0 ? p.step : 0.01]));

/**
 * The parameter overrides a custom bot really plays with: the template's own values under the edited sliders.
 * A near-optimal template copies the coach's strategy on every decision (skill 1), which would make every other
 * slider do nothing. So when such a template has an edited play slider and Skill is still 1, Skill becomes 0: a
 * parametric bot that uses the sliders (raise Skill below 1 to blend the near-optimal play back in).
 */
export function customParams(base, edits = null) {
  const basis = paramsFor(base);
  const merged = { ...((base && base.params) || {}) };
  for (const [k, v] of Object.entries(edits || {})) {
    if (!PARAM_KEYS.includes(k)) continue;
    // the builder snaps every slider to its step: a value within half a step of the template's is not an edit
    if (typeof v === 'number' && typeof basis[k] === 'number' && Math.abs(v - basis[k]) < SLIDER_STEP[k] / 2 + 1e-9) continue;
    merged[k] = v;
  }
  const full = { ...basis, ...merged };
  const shaped = PARAM_KEYS.some((k) => !BRAIN_KEYS.has(k) && full[k] !== basis[k]);
  if (base && base.engine === 'advisor' && shaped && full.skill >= 1) merged.skill = 0;
  return merged;
}

// What a template's own logic never reads (src/bots/special.js, policy.js), by special module: `keeps` = the only
// sliders it reads, `skips` = sliders it never reads, `reads` = sliders its own decisions read even at Skill 100%.
const OWN_LOGIC = {
  // the gimmicks decide every action themselves, before Skill and Blunders are looked at
  random: { keeps: [] },
  callbot: { keeps: [] },
  raisebot: { keeps: [] },
  jambot: { keeps: [] },
  checkfold: { keeps: [] },
  // the Shapeshifter plays its current persona's parameters and keeps only these of its own
  shapeshifter: { keeps: ['skill', 'blunder', 'sims'] },
  // the short-stacker's sticky rule depends on the stack-to-pot ratio alone
  shortstack: { skips: ['sticky'] },
  // its preflop limp-or-shove decisions use the VPIP slider whatever Skill says
  limpShover: { reads: ['vpip'] },
  // the Learner's counter-strategies are as strong as its Adaptation slider
  adaptive: { reads: ['adapt'] },
};
// a hard calling rule decides every call by itself: the Pot-Odds Robot calls on the price alone
const RULE_SKIPS = { price: ['sticky', 'drawChase', 'heroCall', 'float'] };

/**
 * Sliders that change nothing on a custom bot built on `base` with the slider values `params` (the same rules the bot
 * factory plays by): { key: 'own' | 'skill' }. 'own': the template's own logic never reads it. 'skill': at Skill 100%
 * the near-optimal mix plays every decision the template does not make by its own rules, so only Blunders (and what
 * those rules read) still count; on a near-optimal template that applies to the Brain sliders only, because moving a
 * play slider drops Skill to 0 (customParams).
 */
export function ignoredParams(base, params = null) {
  const out = {};
  const own = (base && base.special && OWN_LOGIC[base.special]) || {};
  for (const k of PARAM_KEYS) if ((own.keeps && !own.keeps.includes(k)) || (own.skips && own.skips.includes(k))) out[k] = 'own';
  for (const k of (base && base.callRule && RULE_SKIPS[base.callRule]) || []) out[k] = 'own';
  const skill = params ? { ...paramsFor(base), ...customParams(base, params) }.skill : paramsFor(base).skill;
  if (skill >= 1) {
    for (const k of PARAM_KEYS) {
      if (out[k] || k === 'skill' || k === 'blunder' || (own.reads && own.reads.includes(k))) continue;
      if (base && base.engine === 'advisor' && !BRAIN_KEYS.has(k)) continue;
      out[k] = 'skill';
    }
  }
  return out;
}

export function paramsFor(def, extra = null) {
  const rule = def && def.callRule ? { callRule: def.callRule } : null; // a hard calling rule (see policy.js)
  // a short buy-in specialist keeps its preflop all-in habit for short stacks (up to 1.25x its buy-in)
  const depth = def && def.buyInBB > 0 ? { _jamMaxBB: Math.round(def.buyInBB * 1.25) } : null;
  return { ...DEFAULTS, ...((def && def.params) || {}), ...(rule || {}), ...(depth || {}), ...(extra || {}) };
}

const SHORT_NAMES = {
  vpip: 'VPIP',
  pfr: 'PFR',
  threeBet: '3-bet',
  foldTo3Bet: 'fold to 3-bet',
  cbet: 'c-bet',
  callMargin: 'call margin',
  rangeModel: 'model',
  handRank: 'ranking',
};

/**
 * Short text describing the parameters that differ from the ABC defaults, most important first, e.g.
 * 'VPIP 22%, PFR 18%, 3-bet 6%, c-bet 60%, bluff 12%'.
 */
export function describeParams(params = {}, max = 6) {
  const byKey = new Map(PARAMS.map((p) => [p.key, p]));
  const out = [];
  for (const [k, v] of Object.entries(params || {})) {
    const p = byKey.get(k);
    if (!p || v === p.default || v === undefined) continue;
    const name = SHORT_NAMES[k] || (p.label || k).replace(/\s*\(.*\)$/, '').toLowerCase();
    let text;
    if (p.options) {
      const o = p.options.find((x) => x.value === v);
      text = o ? o.label.replace(/\s*\(.*\)$/, '').toLowerCase() : String(v);
    } else if (p.min >= 0 && p.max <= 1) text = `${Math.round(v * 100)}%`;
    else if (k === 'callMargin') text = `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`;
    else text = `${Math.round(v * 100) / 100}`;
    const weight = p.options ? 0.5 : Math.abs(v - p.default) / (p.max - p.min);
    out.push({ weight, text: `${name} ${text}` });
  }
  if (!out.length) return 'ABC defaults';
  return out
    .sort((a, b) => b.weight - a.weight)
    .slice(0, max)
    .map((x) => x.text)
    .join(', ');
}

/**
 * Why some fingerprint ranges are what they are (changes against the first draft of the catalogue):
 * { ids, change, why }. Read by tests/bots.test.js, which checks that every id still exists.
 * Ranges that proved infeasible on the STT were corrected here, never by widening the test's pass rule.
 */
export const CATALOGUE_NOTES = [
  {
    ids: ['*'],
    change: 'Fingerprints are measured on a mixed STT field (ABC, ABC, TAG, fish and nit with frozen calibration knobs) instead of five ABC bots. A stat passes when its 95% interval (Wilson for proportions) touches the range, and AF passes inside its range widened by one hand-level standard error (the pass rule). allInRaiseShare counts preflop raises only.',
    why: 'A mixed field is closer to a real table. Against five ABC bots every measured AF came out low; with a calling station in the field most pots are checked or called down. This field gives HUD-like AF / WTSD pairs.',
  },
  {
    ids: ['gto', 'adaptive'],
    change: 'VPIP 22-28 -> 20-28, PFR 18-24 -> 15-23, AF 2.0-3.5 -> 1.0-2.2, WTSD 25-32 -> 33-48; 3-bet 4-8 and c-bet 45-68 instead of 7-11 and 50-70 heads-up. The Learner has nobody to study on the STT, so it plays as Solver-lite there.',
    why: 'Set from measured advisor-driven play (5000 STT hands: VPIP 23.8, PFR 18.8, 3B 5.6, CB 56, AF 1.34, WTSD 40.9). The advisor calls more and bets less against this field than the first draft guessed.',
  },
  {
    ids: ['shark'],
    change: 'VPIP 22-30 -> 22-31, PFR 18-25 -> 17-26, AF 2.5-4.5 -> 1.2-2.4, WTSD 24-32 -> 31-45; c-bet 55-82 added.',
    why: 'Measured advisor play in exploit mode (5000 STT hands: VPIP 26.4, PFR 21.7, CB 70, AF 1.61, WTSD 38.1).',
  },
  {
    ids: ['nash'],
    change: 'WTSD ">= 95" -> 90-100 (VPIP 22-32, PFR 18-30 and all-in raises kept).',
    why: 'Measured advisor play at 10bb: WTSD 95.9 on one seed and 92.1 on another. When the field limps, it checks its big blind and sees flops that are not all-in, where it can fold before showdown.',
  },
  {
    ids: ['leak-turn-overfold', 'leak-no-3bet-bluff', 'leak-bb-overfold', 'leak-river-passive', 'leak-calls-3bets-oop'],
    change: 'Solver-lite plus one leak each. Ranges are its measured ranges, shifted where the leak shows on the STT (turn over-folding lowers WTSD, no 3-bet bluffs lowers 3-bet %, a passive river lowers AF and raises WTSD, calling 3-bets lowers fold to 3-bet).',
    why: 'Fingerprints of advisor-driven bots come from measured play (5000 STT hands each).',
  },
  {
    ids: ['weaktight'],
    change: 'WTSD 15-23 -> 30-44 (VPIP, PFR, AF 0.6-1.4 and FtB 60-78 kept). The first ordering test "WTSD TAG > weak-tight" became "WTSD callbot > station > fish > TAG".',
    why: 'A passive player reaches showdown whenever the field checks behind. With FtB 60-78 and AF <= 1.4 its WTSD measures 34-39 on the STT; in a scan of its calibration knobs the lowest WTSD was 26.5, at FtB 83 and AF 5.3 (it almost never calls), so 15-23 is out of reach and its WTSD is not below the TAG\'s (about 27-32).',
  },
  {
    ids: ['nitreg', 'autopilot', 'minraiser'],
    change: 'WTSD: nit-reg and autopilot 22-30 -> 24-37, min-raiser 26-35 -> 26-40 (other ranges kept).',
    why: 'These bots reach showdown often on the STT because the field rarely bets when checked to, and their AF ceilings (3.2, 3.5, 3.5) push the other way: folding more to cut WTSD removes calls and raises AF. Calibrated to AF inside its range, they measure WTSD 32-34 (nit-reg, autopilot) and 35-39 (min-raiser) across seeds (4 x 8000 hands each).',
  },
  {
    ids: ['fitorfold'],
    change: 'WTSD 20-28 -> 24-38 (AF, c-bet 30-45 and fold to c-bet 65-80 kept).',
    why: 'Folding 65-80% to c-bets leaves it in the pot whenever the field checks the flop, and those pots are mostly checked down: with every other range met it measures WTSD 32-34 on the STT (8000 hands).',
  },
  {
    ids: ['station'],
    change: 'Fold to bet 10-25 -> 0-8 and WTSD 42-58 -> 72-92.',
    why: 'Its card says it calls everything and never folds a pair. The earlier ranges (FtB 25-42, WTSD 42-58) were only reachable with a calibration shift that made it fold pairs. With the shift capped at 0 and the never-fold-a-pair rule it measures FtB 1.9 and WTSD 82.4 (STT, 20000 hands).',
  },
  {
    ids: ['math'],
    change: 'WTSD 32-45 -> 44-60.',
    why: 'It calls exactly when its equity against random hands reaches the price, with no calibration shift. Random-hand equity is high, so it calls down far more than a regular: WTSD 51.7, fold to bet 14.5, fold to c-bet 0 (STT, 20000 hands).',
  },
  {
    ids: ['punter'],
    change: 'WTSD 65-95 -> 30-50.',
    why: 'At 100bb the field folds to most of its preflop shoves, so few of its flops are seen all-in (measured about 45%).',
  },
  {
    ids: ['whale', 'drawchaser'],
    change: 'Parameter limp: whale .5 -> .75, draw chaser .05 (default) -> .5.',
    why: 'Both play many more hands than they raise (whale VPIP 75 / PFR 14, draw chaser 40 / 9). With little limping, most hands they would play but not raise were folded when first in, and their VPIP stayed below the first range even at the widest calibration.',
  },
  {
    ids: ['moody', 'mirror', 'tilter', 'grudge'],
    change: 'The STT fingerprint is the resting state (`baseline: true`): neutral mood = ABC\'s ranges, the mirror before it has read anyone = ABC\'s ranges, calm tilter and grudge-free grudge = TAG\'s ranges.',
    why: 'Their dynamic states (stuck, tilted, mirroring, grudge) are checked by dedicated tests that force the state, not by the STT, where the state would depend on the luck of the session.',
  },
  {
    ids: ['shapeshifter'],
    change: 'PFR 10-32, AF 1.0-4.0 and WTSD 28-50 added to the overall VPIP 20-50.',
    why: 'Measured on 4 seeds x 2000 hands (VPIP 30-38, PFR 18-22, AF 1.9-2.1, WTSD 37-43); the mix depends on the personas it draws.',
  },
  {
    ids: ['icm-pro', 'bubble-bully', 'chip-gambler', 'desperado', 'limp-shover', 'hero-bully', 'table-captain', 'big-opener'],
    change: 'Measured STT ranges; the limp-shover is measured at 30bb, its intended depth.',
    why: 'Their ranges are what their parameters produce on the STT.',
  },
];
