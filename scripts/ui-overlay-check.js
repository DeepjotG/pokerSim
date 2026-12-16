// Playwright check of the Coach & Stats overlay, the HUD layer and the push/fold drill panel.
// Drives the dev harness dev/overlay.html (a real Controller game with the real bots) on port $PORT (default 8103) at 1440x900 and
// 390x844, dark and light. Fails on console errors / page errors, visible 'NaN' / 'undefined' / 'null', horizontal
// overflow, the page scrolling on the phone, or a broken flow (tabs, snaps, coach timing, hint, HUD, review, drill).
// Usage: node scripts/ui-overlay-check.js            (SHOTS=<dir> saves overlay-*.png screenshots there)
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { startServer } from './serve.js';

let chromium;
try {
  // require() honours NODE_PATH / global installs, which ESM import does not
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.error('ui-overlay-check: Playwright is not installed (npm i -D playwright && npx playwright install chromium).');
  process.exit(2);
}
const PORT = Number(process.env.PORT) || 8103;
const BASE = `http://localhost:${PORT}/dev/overlay.html`;
const SHOTS = process.env.SHOTS || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const failures = [];
const passed = [];
const shots = [];
const ok = (where, what) => passed.push(`${where}: ${what}`);
const fail = (where, what) => failures.push(`${where}: ${what}`);
const expect = (cond, where, what) => (cond ? ok(where, what) : fail(where, what));

const server = await startServer(PORT);
const browser = await chromium.launch();

async function openPage(name, { w, h, theme, params = '' }) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, hasTouch: w < 700 });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') fail(name, `console error: ${m.text()}`);
  });
  page.on('pageerror', (e) => fail(name, `page error: ${e.message}`));
  await page.goto(`${BASE}?theme=${theme}&speed=instant${params}`);
  await page.waitForFunction(() => window.harness && window.harness.controller.session, null, { timeout: 15000 });
  await page.evaluate(() => window.harness.setSettings({ autoDealDelay: 120 }));
  return { page, ctx };
}

const shot = async (page, name) => {
  if (!SHOTS) return;
  const path = `${SHOTS}/overlay-${name}.png`;
  await page.waitForTimeout(120);
  await page.screenshot({ path });
  shots.push(path);
};

/** One hero action with a fixed, mixed policy (called only on the hero's turn). */
const HERO_STEP = () => {
  const h = window.harness;
  const s = h.controller.session;
  if (!s || s.over || !s.isHumanTurn()) return false;
  window.__k = ((window.__k || 7) * 1103515245 + 12345) % 2147483648;
  const r = window.__k / 2147483648;
  const L = s.game.legalActions();
  if (L.toCall > 0) h.act(r < 0.5 ? 'call' : r < 0.82 ? 'fold' : L.canRaise ? 'raise' : 'call', L.canRaise ? Math.min(L.maxRaiseTo, L.minRaiseTo) : undefined);
  else h.act(r < 0.65 || !L.canRaise ? 'check' : 'raise', L.canRaise ? L.minRaiseTo : undefined);
  return true;
};

async function playUntil(page, cond, { maxMs = 30000, act = true } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    if (await page.evaluate(cond)) return true;
    if (act) await page.evaluate(HERO_STEP);
    await page.waitForTimeout(60);
  }
  return false;
}
const handsPlayed = (n) => new Function(`return window.harness.controller.session.handsPlayed >= ${n}`);
const heroTurn = () => {
  const s = window.harness.controller.session;
  return !!s && !s.over && s.isHumanTurn() && !!window.harness.controller.tableState().legal;
};

/** Visible-text and layout checks. */
async function audit(page, where, { phone = false } = {}) {
  const r = await page.evaluate(() => {
    const vis = (n) => n && n.offsetParent !== null;
    const parts = ['#overlay', '#drill', '#table', '#dock', '.ov-hint-pop'].map((s) => document.querySelector(s)).filter(vis);
    const text = parts.map((n) => n.innerText).join('\n');
    const bad = text.match(/\b(NaN|undefined|null|Infinity)\b/g);
    const se = document.scrollingElement;
    const body = document.querySelector('#overlay .ov-body');
    const wide = [...document.querySelectorAll('#overlay .ov-panel:not([hidden]) *')].filter((n) => {
      const b = n.getBoundingClientRect();
      const o = document.querySelector('#overlay').getBoundingClientRect();
      return b.width > 0 && (b.right > o.right + 1 || b.left < o.left - 1);
    });
    return {
      bad: bad ? [...new Set(bad)] : [],
      overflowX: se.scrollWidth > window.innerWidth + 1,
      pageScroll: se.scrollTop !== 0 || se.scrollHeight > window.innerHeight + 1,
      bodyOverflowX: body && body.offsetParent !== null ? body.scrollWidth > body.clientWidth + 1 : false,
      wide: wide.slice(0, 3).map((n) => `${n.tagName.toLowerCase()}.${[...n.classList].join('.')}`),
    };
  });
  expect(!r.bad.length, where, r.bad.length ? `visible text contains ${r.bad.join(', ')}` : 'no NaN/undefined/null visible');
  expect(!r.overflowX, where, r.overflowX ? 'page overflows horizontally' : 'no horizontal page overflow');
  expect(!r.bodyOverflowX && !r.wide.length, where, r.bodyOverflowX || r.wide.length ? `overlay content overflows horizontally (${r.wide.join(', ')})` : 'overlay content fits its width');
  if (phone) expect(!r.pageScroll, where, r.pageScroll ? 'the page itself scrolls' : 'page does not scroll');
}

async function clickTab(page, id) {
  await page.click(`#overlay [role=tab][data-tab=${id}]`);
  await page.waitForTimeout(160);
  const sel = await page.getAttribute(`#overlay [role=tab][data-tab=${id}]`, 'aria-selected');
  return sel === 'true';
}

// ====================================================================== desktop
async function desktop(theme) {
  const W = `desktop-${theme}`;
  const { page, ctx } = await openPage(W, { w: 1440, h: 900, theme, params: '&open=1&hud=1&mode=cash&seats=6&seed=4242' });
  expect(await page.isVisible('#overlay .ov-tabs[role=tablist]'), W, 'overlay open with a tablist');
  expect(await page.evaluate(() => document.querySelector('#overlay').classList.contains('ov-drawer')), W, 'drawer layout on desktop');
  expect(await playUntil(page, handsPlayed(6)), W, 'played 6 hands');
  expect(await playUntil(page, heroTurn), W, 'reached a hero decision');
  await page.waitForSelector('#overlay .ov-coach .ov-mix-bar', { timeout: 5000 }).catch(() => {});
  expect(await page.isVisible('#overlay .ov-coach .ov-mix-bar'), W, 'Spot: coach card with mix bar');
  const tiles = await page.$$eval('#overlay .ov-tile', (n) => n.length);
  expect(tiles >= 3, W, `Spot: ${tiles} key-number tiles`);
  expect(await page.isVisible('.hud-glance'), W, 'HUD glance line on the hero turn');
  await audit(page, `${W} spot`);
  await shot(page, `${W}-spot`);
  // tile 'how'
  await page.click('#overlay .ov-tile[role=button] >> nth=0');
  expect(await page.isVisible('#overlay .ov-tile.show-how .ov-tile-how'), W, 'tile shows its one-line how');
  // source popover
  if (await page.isVisible('#overlay .ov-src')) {
    await page.click('#overlay .ov-src');
    const t = await page.textContent('#overlay .ov-pop');
    expect(/Never labelled GTO/.test(t || ''), W, 'source popover is honest about approximations');
    await page.click('#overlay .ov-src');
  }
  // lens switch
  await page.click('#overlay .ov-seg-b:has-text("Exploit")');
  await page.waitForTimeout(150);
  const lens = await page.evaluate(() => [window.harness.settings.coachMode, window.harness.controller.settings.coachMode]);
  expect(lens[0] === 'exploit' && lens[1] === 'exploit', W, 'lens switch -> settings + controller coachMode exploit');
  await page.click('#overlay .ov-seg-b:has-text("Balanced")');
  // all tabs
  for (const id of ['ranges', 'players', 'review', 'session']) {
    expect(await clickTab(page, id), W, `tab ${id} selected (aria-selected)`);
    await page.waitForTimeout(250);
    await audit(page, `${W} ${id}`);
    await shot(page, `${W}-${id}`);
  }
  // ranges grid
  await clickTab(page, 'ranges');
  const cells = await page.$$eval('#overlay .hm', (g) => g.map((x) => x.querySelectorAll('.hm-c').length));
  expect(cells.length > 0 && cells.every((c) => c === 169), W, `Ranges: ${cells.length} 13x13 grids`);
  // keyboard: arrows move between tabs
  await page.focus('#overlay [role=tab][data-tab=ranges]');
  await page.keyboard.press('ArrowRight');
  expect((await page.getAttribute('#overlay [role=tab][data-tab=players]', 'aria-selected')) === 'true', W, 'ArrowRight moves to the next tab');
  // review: history, filters, star, copy
  await clickTab(page, 'review');
  expect(await page.isVisible('#overlay .ov-rv-hand'), W, 'Review: last hand shown');
  const rows = await page.$$eval('#overlay .ov-hist-row', (n) => n.length);
  expect(rows >= 5, W, `Review: history has ${rows} rows`);
  await page.click('#overlay .ov-hist-row >> nth=2');
  await page.waitForTimeout(150);
  expect(await page.isVisible('#overlay .ov-hist-row.is-sel'), W, 'Review: history row selects a hand');
  await page.click('#overlay .ov-star');
  expect(await page.isVisible('#overlay .ov-star.is-on'), W, 'Review: star toggles');
  await page.click('#overlay .ov-filter:has-text("Starred")');
  expect((await page.$$eval('#overlay .ov-hist-row', (n) => n.length)) === 1, W, 'Review: Starred filter lists the starred hand');
  await page.click('#overlay .ov-filter:has-text("All")');
  await page.click('#overlay .ov-btn:has-text("Copy hand history")');
  await page.waitForTimeout(200);
  const copied = (await page.isVisible('#overlay .ov-btn:has-text("Copied")')) || (await page.isVisible('#overlay .ov-rv-copy'));
  expect(copied, W, 'Review: copy hand history (clipboard or text fallback)');
  await page.click('#overlay .ov-btn:has-text("Replay on table")');
  expect(await page.evaluate(() => window.harness.log.some((l) => /Replay hand/.test(l))), W, 'Review: Replay calls actions.replayHand');
  await page.waitForTimeout(600); // hindsight equities (idle time)
  await audit(page, `${W} review-selected`);
  await shot(page, `${W}-review-hand`);
  if (theme === 'dark') await reviewDetails(page, W); // read from the stored decisions: the same in both themes
  // session chart
  await clickTab(page, 'session');
  await page.waitForTimeout(200);
  expect(await page.isVisible('#overlay .ov-chart svg'), W, 'Session: cumulative chart drawn');
  const graded = await page.evaluate(() => window.harness.controller.decisions.filter((d) => d.grade && d.grade.grade).length);
  if (graded >= 10) {
    const leaks = await page.$$eval('#overlay .ov-leaks li, #overlay .ov-leaks p', (n) => n.length);
    expect(leaks >= 1, W, `Session: leak finder after ${graded} graded decisions`);
    await page.$eval('#overlay .ov-leaks', (n) => n.scrollIntoView({ block: 'start' }));
    await audit(page, `${W} session-leaks`);
    await shot(page, `${W}-session-leaks`);
  }
  // Esc closes while focus is inside
  await page.focus('#overlay [role=tab][data-tab=session]');
  await page.keyboard.press('Escape');
  expect(await page.isHidden('#overlay'), W, 'Esc closes the overlay');
  // hint popover with the overlay closed
  expect(await playUntil(page, heroTurn), W, 'hero decision for the hint');
  await page.keyboard.press('g');
  await page.waitForSelector('.ov-hint-pop', { timeout: 3000 }).catch(() => {});
  expect(await page.isVisible('.ov-hint-pop'), W, 'G shows the hint popover above the dock');
  expect(await page.evaluate(() => window.harness.controller.practice.hints >= 1), W, 'hint counted (markHint)');
  await audit(page, `${W} hint`);
  await shot(page, `${W}-hint`);
  await page.keyboard.press('Escape');
  expect(await page.isHidden('.ov-hint-pop'), W, 'Esc closes the hint popover');
  // HUD badge -> Players on that seat
  const badge = await page.$('.hud-seat');
  if (badge) {
    await badge.click();
    await page.waitForTimeout(250);
    expect(await page.isVisible('#overlay .ov-player.is-focus'), W, 'HUD badge opens Players focused on that seat');
    // colour tag on that player (persists in the store)
    const sw = await page.$('#overlay .ov-player.is-focus .ov-tagsw[data-color=red]');
    if (sw) {
      await sw.click();
      await page.waitForTimeout(80);
      expect(await page.isVisible('#overlay .ov-player.is-focus .ov-player-h .ov-ptag[data-color=red]'), W, 'colour tag shows on the player card');
      expect((await page.getAttribute('#overlay .ov-player.is-focus .ov-tagsw[data-color=red]', 'aria-checked')) === 'true', W, 'colour tag radio checked');
      await page.click('#overlay .ov-player.is-focus .ov-tagsw[data-color=""]');
    } else fail(W, 'no colour tag picker on the focused player');
  } else fail(W, 'no HUD seat badge');
  // coach timing After I act: concealed card + Show hint
  await page.evaluate(() => window.harness.setSettings({ coachTiming: 'afterAct' }));
  await page.evaluate(() => window.harness.overlay.setTab('spot'));
  await page.evaluate(HERO_STEP);
  expect(await playUntil(page, heroTurn, { act: false, maxMs: 15000 }), W, 'next hero decision (afterAct)');
  await page.waitForTimeout(250);
  expect(await page.isVisible('#overlay .ov-coach.is-concealed'), W, 'afterAct: coach card concealed');
  const hidden = await page.evaluate(() => {
    const t = (k) => document.querySelector(`#overlay .ov-tile[data-tile=${k}]`);
    const g = document.querySelector('#dock .hud-glance');
    return {
      eq: t('eq') ? t('eq').classList.contains('is-concealed') : null,
      evcall: t('evcall') ? t('evcall').classList.contains('is-concealed') : null,
      evbet: t('evbet') ? t('evbet').classList.contains('is-concealed') : null,
      glance: g ? g.textContent : '',
    };
  });
  expect(hidden.eq !== true, W, 'afterAct: equity (a number, not the answer) stays visible');
  expect(hidden.evcall !== false && hidden.evbet !== false, W, 'afterAct: EV tiles concealed');
  expect(!/EV call/.test(hidden.glance), W, `afterAct: glance line without EV (${hidden.glance})`);
  await shot(page, `${W}-concealed`);
  await page.click('#overlay .ov-veil .ov-btn');
  await page.waitForTimeout(200);
  expect(!(await page.isVisible('#overlay .ov-coach.is-concealed')) && (await page.isVisible('#overlay .ov-coach .ov-mix-bar')), W, 'Show hint reveals the coach');
  await page.evaluate(HERO_STEP);
  await page.waitForTimeout(150);
  expect((await page.isVisible('#overlay .ov-gradecard')) || (await page.evaluate(() => window.harness.controller.session.isHumanTurn())), W, 'after acting the Spot tab shows the grade');
  // Exam (After the hand, no hints): nothing the coach worked out shows before the hand is over, and no tile offers a
  // hint that the preset does not allow
  await page.evaluate(() => window.harness.setSettings({ coachTiming: 'afterHand', assistPreset: 'exam' }));
  await page.evaluate(() => window.harness.overlay.setTab('spot'));
  await page.evaluate(HERO_STEP); // a decision drawn before the change would still show the old settings
  expect(await playUntil(page, heroTurn, { act: false, maxMs: 15000 }), W, 'next hero decision (Exam)');
  await page.evaluate(() => window.harness.overlay.refresh());
  await page.waitForTimeout(250);
  const examTiles = await page.evaluate(() => [...document.querySelectorAll('#overlay .ov-tile.is-concealed .ov-tile-s')].map((e) => e.textContent));
  expect(examTiles.length > 0 && examTiles.every((t) => !/hint/i.test(t)), W, `Exam: concealed tiles offer no hint (${examTiles.join(' | ')})`);
  const midHand = await page.evaluate(() => {
    const c = window.harness.controller;
    const L = c.tableState().legal;
    c.act(L.canCheck ? { type: 'check' } : { type: 'call' });
    c.setPaused(true); // hold the table while the hand is still in play
    return !c.session.isHandOver();
  });
  if (midHand) {
    await page.evaluate(() => window.harness.overlay.setTab('ranges'));
    await page.waitForTimeout(250);
    const rg = await page.evaluate(() => ({ grids: document.querySelectorAll('#ov-panel-ranges .hm').length, veil: !!document.querySelector('#ov-panel-ranges .ov-veil'), hintBtn: !!document.querySelector('#ov-panel-ranges .ov-veil .ov-btn') }));
    expect(rg.grids === 0 && rg.veil && !rg.hintBtn, W, `Exam: the ranges of the decision just made stay hidden while the hand is in play (${JSON.stringify(rg)})`);
  } else ok(W, 'Exam: the hand ended with the hero\'s action (nothing to hold back)');
  await page.evaluate(() => window.harness.controller.setPaused(false));
  await page.evaluate(() => window.harness.setSettings({ coachTiming: 'live', assistPreset: '' }));
  // tournament (follow-turn off, or the next hero decision would switch back to Spot before the screenshot)
  await page.evaluate(() => window.harness.setSettings({ followTurn: false }));
  await page.evaluate(() => window.harness.newGame('tournament', { seats: 6, seed: 99 }));
  await playUntil(page, handsPlayed(3));
  await page.evaluate(() => window.harness.overlay.setTab('tournament'));
  await page.waitForTimeout(250);
  expect(await page.isVisible('#overlay [role=tab][data-tab=tournament]'), W, 'SNG tab shown in tournaments');
  const sngRows = await page.$$eval('#overlay .ov-sng tbody tr', (n) => n.length);
  expect(sngRows === 6, W, `SNG: ${sngRows} rows with chips, M, ICM`);
  await audit(page, `${W} tournament`);
  await shot(page, `${W}-tournament`);
  await page.evaluate(() => window.harness.setSettings({ followTurn: true }));
  // watch bots (spectator)
  await page.evaluate(() => window.harness.newGame('watch', { seats: 6, seed: 7 }));
  await playUntil(page, handsPlayed(2), { act: false });
  await page.evaluate(() => window.harness.overlay.setTab('spot'));
  await page.waitForTimeout(200);
  expect(await page.isVisible('#overlay .ov-watch'), W, 'spectator: Spot explains watch mode');
  await page.evaluate(() => window.harness.overlay.setTab('session'));
  await page.waitForTimeout(200);
  expect(await page.isVisible('#overlay .ov-lb'), W, 'spectator: Session leaderboard');
  await audit(page, `${W} watch`);
  // drill
  await drillFlow(page, W, false);
  await ctx.close();
}

/**
 * Review details checked against the stored decisions: the EV line's 'best in the mix' is the best play the coach
 * makes (not a 0% alternative with a higher estimate), and in the live log every grade sits on its own action, also
 * when an earlier own action of the hand has no stored decision (a shared table: a turn the server played).
 */
async function reviewDetails(page, W) {
  await page.evaluate(() => window.harness.setSettings({ followTurn: false })); // stay on the Review tab at the hero's turns
  // a kept decision where an action the coach never makes has the highest estimate
  const GAP = () => {
    const c = window.harness.controller;
    const kept = new Set(c.session.history.map((r) => r.number));
    const ev = (a, bb) => (typeof a.evBB === 'number' ? a.evBB : typeof a.ev === 'number' ? a.ev / bb : null);
    for (const d of c.decisions) {
      const acts = d.advice && Array.isArray(d.advice.actions) ? d.advice.actions : [];
      const played = acts.filter((a) => a.freq > 0);
      if (!kept.has(d.handNumber) || !played.length || played.some((a) => ev(a, d.bigBlind) === null)) continue;
      const all = Math.max(...acts.map((a) => ev(a, d.bigBlind)).filter((x) => x !== null));
      const bar = Math.max(...played.map((a) => ev(a, d.bigBlind)));
      if (all - bar >= 0.05) return { hand: d.handNumber, own: c.decisions.filter((x) => x.handNumber === d.handNumber).indexOf(d), all, bar };
    }
    return null;
  };
  expect(await playUntil(page, GAP), W, 'a decision where a 0% alternative has the highest EV estimate');
  const gap = await page.evaluate(GAP);
  if (gap) {
    await page.evaluate((n) => window.harness.overlay.setTab('review', { hand: n }), gap.hand);
    await page.waitForSelector(`#overlay .ov-rv-hand[data-hand="${gap.hand}"] .ov-tl-ev`, { timeout: 5000 }).catch(() => {});
    const line = await page.evaluate(({ hand, own }) => {
      const row = document.querySelectorAll(`#overlay .ov-rv-hand[data-hand="${hand}"] .ov-tl-row.is-hero`)[own];
      const p = row && row.querySelector('.ov-tl-ev');
      return p ? p.textContent : '';
    }, gap);
    const m = /best in the mix ([+−])([\d.]+) bb/.exec(line);
    const shown = m ? (m[1] === '−' ? -1 : 1) * Number(m[2]) : null;
    expect(shown !== null && Math.abs(shown - gap.bar) < 0.006, W, `Review EV line: 'best in the mix' is the best play the coach makes (${gap.bar.toFixed(2)} bb, not the 0% alternative's ${gap.all.toFixed(2)}): '${line}'`);
  }
  // the live log, at the hero's third turn of a hand, with the first decision of that hand taken out
  await page.evaluate(() => window.harness.overlay.setTab('review'));
  const THIRD = () => {
    const c = window.harness.controller;
    const s = c.session;
    if (!s || s.over || !s.hand || !s.isHumanTurn() || !c.tableState().legal) return false;
    return s.hand.events.filter((e) => e.type === 'action' && e.player === s.hero).length >= 2;
  };
  const t0 = Date.now();
  let third = false;
  while (!(third = await page.evaluate(THIRD)) && Date.now() - t0 < 40000) {
    await page.evaluate(() => {
      const s = window.harness.controller.session;
      if (s && !s.over && s.isHumanTurn()) window.harness.act(s.game.legalActions().toCall > 0 ? 'call' : 'check');
    });
    await page.waitForTimeout(60);
  }
  expect(third, W, 'reached the hero\'s third turn of one hand');
  if (third) {
    const rest = await page.evaluate(() => {
      const c = window.harness.controller;
      const n = c.session.hand.number;
      const i = c.decisions.findIndex((d) => d.handNumber === n);
      window.__cut = { i, d: c.decisions.splice(i, 1)[0] };
      document.querySelector('#ov-panel-review').replaceChildren(); // nothing stale: the panel is drawn anew
      window.harness.overlay.refresh();
      return c.decisions.filter((d) => d.handNumber === n).map((d) => (d.grade ? d.grade.grade : null));
    });
    await page.waitForSelector('#overlay .ov-rv-live .ov-tl-row.is-hero', { timeout: 5000 }).catch(() => {});
    const chips = await page.$$eval('#overlay .ov-rv-live .ov-tl-row.is-hero', (rows) => rows.map((r) => (r.querySelector('.ov-grade') || { dataset: {} }).dataset.grade || null));
    expect(chips.length === rest.length + 1 && chips[0] === null && rest.every((g, k) => chips[k + 1] === g), W, `Review live log: after an own action without a decision, each grade stays on its own action (chips ${JSON.stringify(chips)}, decisions ${JSON.stringify(rest)})`);
    await page.evaluate(() => {
      window.harness.controller.decisions.splice(window.__cut.i, 0, window.__cut.d);
      window.harness.overlay.refresh();
    });
  }
  await page.evaluate(() => window.harness.setSettings({ followTurn: true }));
}

async function drillFlow(page, W, phone) {
  await page.evaluate(() => window.harness.overlay.open(false));
  // drill at 'fast' speed with a short auto-deal pause, so the chart flash between hands can be observed
  await page.evaluate(() => window.harness.setSettings({ speed: 'fast', autoDealDelay: 900 }));
  // heads-up, the harness's default drill (the page URL's seats=6 would otherwise apply): every other hand the hero
  // jams or folds in the small blind, whatever the bots' random choices
  await page.evaluate(() => window.harness.newGame('pushfold', { seats: 2, seed: 31 }));
  expect(await page.isVisible('#drill .drill-bar'), W, 'drill panel shown in push/fold mode');
  let decisions = 0;
  let sawChart = false;
  const t0 = Date.now();
  while (decisions < 12 && Date.now() - t0 < 45000) {
    if (await page.evaluate(heroTurn)) {
      await page.evaluate(() => {
        const s = window.harness.controller.session;
        const L = s.game.legalActions();
        window.__d = (window.__d || 0) + 1;
        if (window.__d % 3 === 0) window.harness.act('fold');
        else if (L.canRaise) window.harness.act('raise', L.maxRaiseTo);
        else window.harness.act(L.toCall > 0 ? 'call' : 'check');
      });
      decisions++;
      await page.waitForTimeout(350);
      if (!sawChart && (await page.isVisible('#drill .drill-chart'))) {
        sawChart = true;
        await shot(page, `${W}-drill`);
      }
    } else await page.waitForTimeout(60);
  }
  expect(decisions >= 10, W, `drill: ${decisions} decisions`);
  expect(await page.isVisible('#drill .drill-verdict, #drill .ov-grade, #drill .is-prompt'), W, 'drill: verdict or prompt shown');
  expect(sawChart, W, 'drill: Nash chart flashes after a decision');
  const acc = await page.textContent('#drill .drill-stats');
  expect(/Accuracy\s*\d+%/.test(acc || ''), W, `drill: score bar (${(acc || '').replace(/\s+/g, ' ').trim()})`);
  await audit(page, `${W} drill`, { phone });
}

// ====================================================================== phone
async function phone(theme) {
  const W = `phone-${theme}`;
  const { page, ctx } = await openPage(W, { w: 390, h: 844, theme, params: '&mode=cash&seats=6&seed=777&hud=1' });
  expect(await playUntil(page, handsPlayed(5)), W, 'played 5 hands');
  expect(await playUntil(page, heroTurn), W, 'reached a hero decision');
  await page.click('#btn-coach');
  await page.waitForTimeout(250);
  const geo = await page.evaluate(() => {
    const o = document.querySelector('#overlay');
    const r = o.getBoundingClientRect();
    const d = document.querySelector('#dock').getBoundingClientRect();
    return { sheet: o.classList.contains('ov-sheet'), snap: o.dataset.snap, bottom: r.bottom, dockTop: d.top, h: r.height, var: getComputedStyle(document.documentElement).getPropertyValue('--ov-sheet-h') };
  });
  expect(geo.sheet, W, 'bottom sheet on phone');
  expect(Math.abs(geo.bottom - geo.dockTop) <= 2, W, `sheet sits on the dock (bottom ${Math.round(geo.bottom)} vs dock ${Math.round(geo.dockTop)})`);
  expect(parseFloat(geo.var) > 0, W, `--ov-sheet-h published (${geo.var.trim()})`);
  await page.evaluate(() => window.harness.overlay.setSnap('half'));
  await page.waitForTimeout(300);
  await audit(page, `${W} half spot`, { phone: true });
  await shot(page, `${W}-half-spot`);
  // peek
  await page.evaluate(() => window.harness.overlay.setSnap('peek'));
  await page.waitForTimeout(300);
  expect(await page.isVisible('#overlay .ov-peek'), W, 'Peek bar visible at the peek snap');
  expect(await page.isHidden('#overlay .ov-body'), W, 'Peek hides the tab content');
  await shot(page, `${W}-peek`);
  // drag the handle up -> full
  const g = await page.$('#overlay .ov-grip');
  const b = await g.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 - i * 50, { steps: 2 });
  await page.mouse.up();
  await page.waitForTimeout(350);
  expect((await page.evaluate(() => window.harness.overlay.snap)) === 'full', W, 'dragging the handle up snaps to Full');
  expect(await page.isVisible('#overlay .ov-mini'), W, 'Full shows the mini-bar (board, cards, pot)');
  await audit(page, `${W} full`, { phone: true });
  await shot(page, `${W}-full-spot`);
  for (const id of ['ranges', 'players', 'review', 'session']) {
    expect(await clickTab(page, id), W, `tab ${id} selected`);
    await page.waitForTimeout(250);
    await audit(page, `${W} ${id}`, { phone: true });
    await shot(page, `${W}-${id}`);
  }
  await page.evaluate(() => window.harness.overlay.setSnap('half'));
  await page.waitForTimeout(250);
  await clickTab(page, 'review');
  await shot(page, `${W}-half-review`);
  // tap the grip cycles snaps; close button
  await page.click('#overlay .ov-handle .ov-close');
  await page.waitForTimeout(200);
  expect(await page.isHidden('#overlay'), W, 'close button closes the sheet');
  expect((await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--ov-sheet-h').trim())) === '0px', W, '--ov-sheet-h back to 0 when closed');
  // hint popover on phone
  expect(await playUntil(page, heroTurn), W, 'hero decision for the hint');
  await page.click('#btn-hint');
  await page.waitForTimeout(200);
  expect(await page.isVisible('.ov-hint-pop'), W, 'hint popover on phone');
  await audit(page, `${W} hint`, { phone: true });
  await shot(page, `${W}-hint`);
  await page.mouse.click(20, 120);
  await page.waitForTimeout(100);
  expect(await page.isHidden('.ov-hint-pop'), W, 'tap outside closes the hint popover');
  // tournament tab on phone
  await page.evaluate(() => window.harness.setSettings({ followTurn: false }));
  await page.evaluate(() => window.harness.newGame('tournament', { seats: 6, seed: 5 }));
  await playUntil(page, handsPlayed(2));
  await page.evaluate(() => window.harness.overlay.setTab('tournament'));
  await page.evaluate(() => window.harness.overlay.setSnap('full'));
  await page.waitForTimeout(300);
  await audit(page, `${W} tournament`, { phone: true });
  await shot(page, `${W}-tournament`);
  await page.evaluate(() => window.harness.setSettings({ followTurn: true }));
  await drillFlow(page, W, true);
  await ctx.close();
}

try {
  for (const theme of ['dark', 'light']) {
    await desktop(theme);
    await phone(theme);
  }
} catch (err) {
  fail('script', err.stack || err.message);
} finally {
  await browser.close();
  server.close();
}

console.log(`overlay check: ${passed.length} passed, ${failures.length} failed`);
if (shots.length) console.log(`screenshots (${shots.length}): ${shots.map((s) => s.split('/').pop()).join(', ')}`);
if (failures.length) {
  console.log(failures.map((f) => `  FAIL ${f}`).join('\n'));
  process.exit(1);
}
