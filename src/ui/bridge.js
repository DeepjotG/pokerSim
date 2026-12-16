// The ONLY module through which the UI reaches the strategy engine and the bot catalogue.
export { BOTS, BOT_GROUPS, TABLE_PRESETS, PARAMS, getBot, describeParams, customParams, ignoredParams } from '../bots/catalog.js';
export { createBot, customCalibration } from '../bots/brain.js';
export { tellScale } from '../bots/policy.js';
export { preflopStats, measuredStats } from '../bots/preview.js';
export { advise, gradeDecision, warmUp } from '../strategy/advisor.js';
