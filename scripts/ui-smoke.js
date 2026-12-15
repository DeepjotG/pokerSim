// End-to-end smoke test of the whole app in headless Chromium (Playwright): lobby -> Quick play, several hands
// played with the dock buttons, every Coach & Stats tab, keyboard flows (hint, undo, shortcuts), replay, settings,
// 2/3/6/9-seat tables, a Sit & Go to completion at Instant speed, 20 push/fold drill decisions, Watch bots, and the
// phone layout (390x844: no horizontal overflow, the page never scrolls during play), in dark and light themes.
// Fails on any console error or page error, and on visible 'NaN', 'undefined' or 'null'.
//
// Usage: npm run test:ui            (needs Playwright + Chromium: npm i -D playwright && npx playwright install chromium)
//        SHOTS=/some/dir npm run test:ui   also saves screenshots there.
// Exit code: 0 = all steps passed, 1 = a step failed, 2 = Playwright missing.

import { createRequire } from 'node:module';
import { startServer } from './serve.js';

const PORT = Number(process.env.PORT) || 8099;
const URL = `http://localhost:${PORT}/index.html`;
const SHOTS = process.env.SHOTS || '';
const GUARD_MS = 340; // the dock ignores clicks for 300 ms after a new decision appears (misclick guard)
const BAD_TEXT = /\b(NaN|undefined|null)\b/;

let chromium;
try {
  // require() honours NODE_PATH / global installs, which ESM import does not
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.error('ui-smoke: Playwright is not installed (npm i -D playwright && npx playwright install chromium).');
  process.exit(2);
}

const results = [];
const consoleErrors = [];

function check(cond, message) {
  if (!cond) throw new Error(message);
}

async function step(page, name, fn) {
  const t0 = Date.now();
  try {
    const note = await fn();
    results.push({ name, ok: true });
    console.log(`  ok    ${name} (${Date.now() - t0} ms)${note ? ` · ${note}` : ''}`);
  } catch (err) {
    results.push({ name, ok: false, error: err.message });
    console.log(`  FAIL  ${name} (${Date.now() - t0} ms): ${err.message}`);
    await shot(page, `fail-${name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`);
  }
}

async function shot(page, name) {
  if (!SHOTS || !page) return;
  await page.screenshot({ path: `${SHOTS}/smoke-${name}.png` }).catch(() => {});
}

async function newPage(browser, { width, height, theme, touch = false }) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: theme, hasTouch: touch, isMobile: touch });
  const page = await ctx.newPage();
  const tag = `${width}x${height} ${theme}`;
  page.on('pageerror', (e) => consoleErrors.push(`[${tag}] page error: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`[${tag}] console: ${m.text()}`);
  });
  await page.goto(URL);
  await page.waitForFunction(() => window.pokerApp && window.pokerApp.lobby, null, { timeout: 15000 });
  await page.evaluate(() => {
    try {
      localStorage.clear();
    } catch {
      /* private mode */
    }
  });
  return page;
}

// ------------------------------------------------------------------ page helpers

const app = {
  start: (page, setup, settings = {}) =>
    page.evaluate(
      ({ setup, settings }) => {
        const a = window.pokerApp;
        a.startGame(setup ? a.buildGame(setup) : a.quickGame());
        a.setSettings({ overlayOpen: false, ...settings });
        if (a.overlay && a.overlay.isOpen()) a.overlay.open(false);
      },
      { setup, settings },
    ),
  state: (page) =>
    page.evaluate(() => {
      const c = window.pokerApp.controller;
      const s = c.session;
      const st = c.tableState();
      return {
        phase: c.phase,
        hands: s ? s.handsPlayed : 0,
        hand: st ? st.handNumber : 0,
        over: !!(s && s.over),
        decisions: c.decisions.length,
        toCall: st && st.legal ? st.legal.toCall : null,
        canRaise: !!(st && st.legal && st.legal.canRaise),
        modal: document.querySelector('#modal-root .modal h2')?.textContent || '',
      };
    }),
  waitHero: (page, timeout = 20000) =>
    page
      .waitForFunction(() => window.pokerApp.controller.phase === 'hero' || !!document.querySelector('#modal-root .modal'), null, { timeout })
      .then(() => page.evaluate(() => window.pokerApp.controller.phase === 'hero'))
      .catch(() => false),
};

async function cleanText(page, selector, where) {
  const text = await page.evaluate((sel) => {
    const n = document.querySelector(sel);
    return n ? n.innerText : '';
  }, selector);
  const m = text.match(BAD_TEXT);
  check(!m, `${where}: visible text contains '${m && m[0]}' … "${m ? text.slice(Math.max(0, m.index - 60), m.index + 30).replace(/\s+/g, ' ') : ''}"`);
  return text;
}

async function layoutOk(page, where, { noScroll = false } = {}) {
  const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: innerWidth, sh: document.documentElement.scrollHeight, ih: innerHeight }));
  check(m.sw <= m.iw, `${where}: horizontal overflow (scrollWidth ${m.sw} > ${m.iw})`);
  if (noScroll) check(m.sh <= m.ih + 1, `${where}: the page scrolls (scrollHeight ${m.sh} > ${m.ih} + 1)`);
  const pods = await page.evaluate(() => {
    const rs = [...document.querySelectorAll('#table .seat .s-plate')].map((e) => e.getBoundingClientRect());
    const stage = document.querySelector('#stage').getBoundingClientRect();
    let overlaps = 0;
    for (let i = 0; i < rs.length; i++) {
      for (let j = i + 1; j < rs.length; j++) {
        const a = rs[i];
        const b = rs[j];
        if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1) overlaps++;
      }
    }
    const clipped = rs.filter((r) => r.left < stage.left - 1 || r.right > stage.right + 1 || r.top < stage.top - 1 || r.bottom > stage.bottom + 1).length;
    return { n: rs.length, overlaps, clipped };
  });
  check(pods.overlaps === 0, `${where}: ${pods.overlaps} overlapping seat pods`);
  check(pods.clipped === 0, `${where}: ${pods.clipped} seat pods outside the stage`);
  return pods;
}

/** Plays until `count` more hands are finished, acting with the dock buttons (or keys). */
async function playHands(page, count, { keys = false, tap = false, timeout = 60000, pick } = {}) {
  const start = await app.state(page);
  const t0 = Date.now();
  let acted = 0;
  while (Date.now() - t0 < timeout) {
    const s = await app.state(page);
    if (s.hands >= start.hands + count || s.modal) break;
    if (s.phase === 'hero') {
      await page.waitForTimeout(GUARD_MS);
      const choice = pick ? pick(s, acted) : 'passive';
      const before = s.decisions;
      if (keys) await page.keyboard.press({ fold: 'f', passive: 'c', raise: 'r' }[choice] || 'c');
      else {
        const sel = { fold: '#act-fold', passive: '#act-passive', raise: '#act-raise' }[choice] || '#act-passive';
        const enabled = await page.$eval(sel, (b) => !b.disabled).catch(() => false);
        const target = enabled ? sel : '#act-passive';
        if (tap) await page.tap(target);
        else await page.click(target);
        // phone: the first tap on Bet/Raise opens the sizing row, the second one bets
        if (target === '#act-raise' && tap) {
          await page.waitForTimeout(120);
          if ((await app.state(page)).decisions === before) await page.tap('#act-raise');
        }
      }
      await page.waitForFunction((b) => window.pokerApp.controller.decisions.length > b || window.pokerApp.controller.phase !== 'hero', before, { timeout: 4000 }).catch(() => {});
      acted++;
    } else if (s.phase === 'handOver') {
      const deal = await page.$('#deal-next:not([disabled])');
      if (deal && (await deal.isVisible())) await (tap ? deal.tap() : deal.click()).catch(() => {});
      else await page.waitForTimeout(80);
    } else await page.waitForTimeout(60);
  }
  const end = await app.state(page);
  check(end.hands >= start.hands + count || end.modal, `played ${end.hands - start.hands} of ${count} hands in ${timeout / 1000} s`);
  return { hands: end.hands - start.hands, acted };
}

async function visitOverlayTabs(page, where, { tap = false } = {}) {
  const tabs = await page.$$eval('#overlay [role=tab][data-tab]', (els) => els.filter((e) => e.offsetParent !== null && !e.disabled).map((e) => e.dataset.tab));
  check(tabs.length >= 4, `${where}: only ${tabs.length} overlay tabs visible`);
  for (const id of tabs) {
    const sel = `#overlay [role=tab][data-tab="${id}"]`;
    if (tap) await page.tap(sel);
    else await page.click(sel);
    await page.waitForTimeout(350);
    const selected = await page.$eval(sel, (e) => e.getAttribute('aria-selected'));
    check(selected === 'true', `${where}: tab '${id}' did not open`);
    await cleanText(page, '#overlay', `${where} tab '${id}'`);
  }
  return tabs;
}

// ------------------------------------------------------------------ the run

const server = await startServer(PORT);
const browser = await chromium.launch();
const t0 = Date.now();
console.log(`ui-smoke: ${URL}`);

try {
  // ============================================================ desktop, dark
  console.log('desktop 1440x900, dark');
  const page = await newPage(browser, { width: 1440, height: 900, theme: 'dark' });

  await step(page, 'lobby -> Quick play', async () => {
    await page.waitForSelector('#lobby #quick-play', { state: 'visible', timeout: 10000 });
    await cleanText(page, '#lobby', 'lobby');
    await shot(page, 'lobby-desktop');
    await page.click('#lobby #quick-play');
    await page.waitForFunction(() => document.getElementById('app').dataset.screen === 'table' && !!document.querySelector('#table .seat.hero'), null, { timeout: 10000 });
    const n = await page.$$eval('#table .seat', (els) => els.length);
    check(n >= 2, `table has ${n} seats`);
    check(await page.isHidden('#lobby'), 'lobby still visible');
    return `${n} seats`;
  });

  await step(page, 'play several hands with the dock buttons', async () => {
    await page.evaluate(() => window.pokerApp.setSettings({ speed: 'fast' }));
    const pick = (s, k) => (k % 4 === 1 && s.canRaise ? 'raise' : k % 4 === 3 && s.toCall > 0 ? 'fold' : 'passive');
    const r = await playHands(page, 4, { pick });
    await cleanText(page, '#app', 'table');
    await layoutOk(page, 'desktop table');
    await shot(page, 'table-desktop');
    return `${r.hands} hands, ${r.acted} decisions`;
  });

  await step(page, 'O opens Coach & Stats; every tab renders cleanly', async () => {
    await app.waitHero(page);
    await page.keyboard.press('o');
    await page.waitForFunction(() => window.pokerApp.overlay && window.pokerApp.overlay.isOpen(), null, { timeout: 3000 });
    const tabs = await visitOverlayTabs(page, 'overlay');
    await layoutOk(page, 'table with overlay');
    await shot(page, 'overlay-desktop');
    await page.keyboard.press('o');
    await page.waitForFunction(() => !window.pokerApp.overlay.isOpen(), null, { timeout: 3000 });
    return tabs.join(', ');
  });

  await step(page, 'keyboard: hint, act, undo, shortcuts sheet', async () => {
    check(await app.waitHero(page), 'no hero turn');
    await page.waitForTimeout(GUARD_MS);
    await page.keyboard.press('g');
    await page.waitForTimeout(300);
    const hinted = await page.evaluate(() => window.pokerApp.controller.practice.hints);
    check(hinted >= 1, 'G did not register a hint');
    if (await page.evaluate(() => window.pokerApp.overlay.isOpen())) await page.keyboard.press('o');
    const before = await page.evaluate(() => window.pokerApp.controller.practice.takebacks);
    await page.keyboard.press('c');
    await page.waitForTimeout(150);
    const canUndo = await page.evaluate(() => window.pokerApp.controller.canUndo);
    let undone = 'undo off';
    if (canUndo) {
      await page.keyboard.press('z');
      await page.waitForFunction((b) => window.pokerApp.controller.practice.takebacks > b && window.pokerApp.controller.phase === 'hero', before, { timeout: 4000 });
      undone = 'undo ok';
    }
    await page.keyboard.press('?');
    await page.waitForSelector('#modal-root .keys-modal', { state: 'visible', timeout: 3000 });
    await cleanText(page, '#modal-root', 'shortcuts sheet');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#modal-root .keys-modal', { state: 'detached', timeout: 3000 });
    return `hint ok, ${undone}, cheat sheet ok`;
  });

  await step(page, 'replay a finished hand on the table', async () => {
    await playHands(page, 1);
    await page.evaluate(() => window.pokerApp.setSettings({ autoDeal: false }));
    const n = await page.evaluate(() => window.pokerApp.controller.session.history.at(-1).number);
    await page.evaluate((num) => window.pokerApp.replay.open(num), n);
    await page.waitForSelector('#stage .replay-banner', { state: 'visible', timeout: 3000 });
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('End');
    await page.waitForTimeout(300);
    const label = await page.$eval('.replay-label', (e) => e.textContent);
    check(/wins|win|split|Hand over/.test(label), `last replay frame reads '${label}'`);
    await cleanText(page, '#app', 'replay');
    await shot(page, 'replay-desktop');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#stage .replay-banner', { state: 'detached', timeout: 3000 });
    const st = await page.evaluate(() => ({ open: window.pokerApp.replay.isOpen(), paused: window.pokerApp.controller.paused }));
    check(!st.open && !st.paused, `replay did not close cleanly: ${JSON.stringify(st)}`);
    await page.evaluate(() => window.pokerApp.setSettings({ autoDeal: true }));
    return `hand #${n}: '${label}'`;
  });

  await step(page, 'settings drawer changes and persists a setting', async () => {
    await page.click('#btn-menu');
    await page.click('#app-menu >> text=Settings');
    await page.waitForSelector('.drawer.settings', { state: 'visible', timeout: 3000 });
    await cleanText(page, '#modal-root', 'settings drawer');
    await page.click('.drawer.settings [aria-label="Four-colour deck"]');
    await page.waitForTimeout(150);
    const on = await page.evaluate(() => document.body.classList.contains('four-color') && window.pokerApp.getSettings().fourColor === true);
    check(on, 'four-colour deck did not switch on');
    const stored = await page.evaluate(() => Object.keys(localStorage).some((k) => (localStorage.getItem(k) || '').includes('"fourColor":true')));
    check(stored, 'the setting was not saved to localStorage');
    await page.click('.drawer.settings [aria-label="Four-colour deck"]');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.drawer.settings', { state: 'detached', timeout: 3000 });
    return 'four-colour deck on, saved, off';
  });

  await step(page, 'tables of 2, 3, 6 and 9 seats lay out without overlaps', async () => {
    const out = [];
    for (const size of [2, 3, 6, 9]) {
      await app.start(page, { mode: 'cash', size, depth: 100, preset: 'mixed', seed: String(40 + size), assist: 'clean' }, { speed: 'fast', hud: true });
      check(await app.waitHero(page), `${size} seats: no hero turn`);
      await page.waitForTimeout(400);
      const pods = await layoutOk(page, `${size} seats`);
      check(pods.n === size, `${size} seats: ${pods.n} pods drawn`);
      await cleanText(page, '#app', `${size} seats`);
      await shot(page, `seats-${size}-desktop`);
      out.push(size);
    }
    return out.join(', ');
  });

  await step(page, 'Sit & Go to completion at Instant speed', async () => {
    await app.start(page, { mode: 'sng', size: 6, structure: 'hyper', preset: 'mixed', seed: '', assist: 'clean' }, { speed: 'instant' });
    const tStart = Date.now();
    let watched = false;
    let tourneyTab = false;
    while (Date.now() - tStart < 150000) {
      const s = await app.state(page);
      if (s.modal) {
        const watch = await page.$('#modal-root button:has-text("Watch to the end")');
        if (watch && !watched) {
          watched = true;
          await watch.click();
          await page.waitForSelector('#modal-root .modal', { state: 'detached', timeout: 3000 }).catch(() => {});
          continue;
        }
        break;
      }
      if (s.phase === 'hero') {
        if (!tourneyTab && s.hand >= 2) {
          tourneyTab = true;
          await page.evaluate(() => window.pokerApp.overlay.setTab('tournament', { open: true }));
          await page.waitForTimeout(350);
          await cleanText(page, '#overlay', 'tournament tab');
          await page.evaluate(() => window.pokerApp.overlay.open(false));
        }
        await page.waitForTimeout(GUARD_MS);
        const before = s.decisions;
        await page.keyboard.press(s.toCall > 0 && s.hand % 3 !== 0 ? 'f' : 'c');
        await page.waitForFunction((b) => window.pokerApp.controller.decisions.length > b || window.pokerApp.controller.phase !== 'hero', before, { timeout: 3000 }).catch(() => {});
      } else await page.waitForTimeout(30);
    }
    const fin = await page.evaluate(() => {
      const s = window.pokerApp.controller.session;
      return { places: s.places.length, n: s.game.players.length, hands: s.handsPlayed, title: document.querySelector('#modal-root .modal h2')?.textContent || '', rows: document.querySelectorAll('#modal-root .standings tbody tr').length };
    });
    check(fin.title, 'no results dialog');
    check(fin.places === fin.n, `tournament not finished: ${fin.places} of ${fin.n} places`);
    check(fin.rows === fin.n, `standings show ${fin.rows} of ${fin.n} players`);
    await cleanText(page, '#modal-root', 'SNG results');
    await shot(page, 'sng-results-desktop');
    await page.keyboard.press('Escape');
    return `${fin.hands} hands, '${fin.title}'${watched ? ', watched to the end' : ''}`;
  });

  await step(page, 'game over: no late results sheet after a take-back or New game; Watch to the end keeps the saved speed', async () => {
    // seed 'bust1': the hero's jam on hand 1 is called and loses (found by simulation), five bots play on
    const SETUP = { mode: 'sng', size: 6, structure: 'hyper', preset: 'mixed', seed: 'bust1', assist: 'clean', practiceSng: true };
    const modalTitle = () => page.evaluate(() => document.querySelector('#modal-root .modal h2')?.textContent || '');
    const jamAndBust = async () => {
      check(await app.waitHero(page), 'no hero turn');
      await page.evaluate(() => {
        const c = window.pokerApp.controller;
        window.__over = 0;
        if (!window.__overHook) window.__overHook = c.on('gameOver', () => (window.__over = performance.now())) || true;
        c.act({ type: 'allin' });
      });
      await page.waitForFunction(() => window.__over > 0, null, { timeout: 20000 });
      const st = await page.evaluate(() => {
        const s = window.pokerApp.controller.session;
        return { over: s.over, hero: s.game.players[s.hero].stack, alive: s.game.players.filter((p) => p.stack > 0).length };
      });
      check(st.over && st.hero === 0 && st.alive >= 2, `the hero should bust on hand 1 with bots left: ${JSON.stringify(st)}`);
    };
    await app.start(page, SETUP, { speed: 'fast' });
    // 1. a take-back right after the bust: the hand is live again, so no results sheet may cover it
    await jamAndBust();
    await page.keyboard.press('z');
    await page.waitForFunction(() => window.pokerApp.controller.phase === 'hero' && !window.pokerApp.controller.session.over, null, { timeout: 3000 });
    await page.waitForTimeout(2500);
    check(!(await modalTitle()), `a results sheet opened over the hand that was taken back: '${await modalTitle()}'`);
    check((await app.state(page)).phase === 'hero', 'the taken-back decision is no longer waiting');
    // 2. New game right after the bust: the lobby opens, and no results sheet pops up over it
    await jamAndBust();
    await page.click('#dock .over-row button:has-text("New game")');
    await page.waitForFunction(() => document.querySelector('#app').dataset.screen === 'lobby', null, { timeout: 3000 });
    await page.waitForTimeout(2500);
    check(!(await modalTitle()), `a results sheet opened over the lobby: '${await modalTitle()}'`);
    check((await page.evaluate(() => document.querySelector('#app').dataset.screen)) === 'lobby', 'not in the lobby any more');
    // 3. Watch to the end runs at Instant for that tournament only: nothing is saved, the next game has the chosen speed
    await app.start(page, SETUP, { speed: 'fast' });
    await jamAndBust();
    await page.waitForSelector('#modal-root button:has-text("Watch to the end")', { timeout: 5000 });
    await page.click('#modal-root button:has-text("Watch to the end")');
    const during = await page.evaluate(() => ({ now: window.pokerApp.getSettings().speed, saved: JSON.parse(localStorage.getItem('pokersim.v2.settings') || '{}').speed }));
    check(during.now === 'instant', `watching should run at Instant, is ${during.now}`);
    check(during.saved === 'fast', `the saved speed changed to ${during.saved}`);
    await page.waitForFunction(() => window.pokerApp.controller.session.places.length === 6 && !!document.querySelector('#modal-root .modal'), null, { timeout: 120000 });
    await page.click('#modal-root button:has-text("Rematch")');
    await page.waitForFunction(() => window.pokerApp.controller.session && window.pokerApp.controller.session.handsPlayed === 0 && !document.querySelector('#modal-root .modal'), null, { timeout: 5000 });
    const after = await page.evaluate(() => ({ now: window.pokerApp.getSettings().speed, saved: JSON.parse(localStorage.getItem('pokersim.v2.settings') || '{}').speed, label: document.querySelector('#btn-speed')?.getAttribute('aria-label') || '' }));
    check(after.now === 'fast' && after.saved === 'fast', `the rematch should run at the saved speed (fast): now ${after.now}, saved ${after.saved}`);
    check(/Fast/.test(after.label), `the speed button says '${after.label}'`);
    return `no late sheet (take-back, New game); watching ran at ${during.now}, rematch at ${after.now}`;
  });

  await step(page, 'hands no longer kept: plain text in Costliest decisions, a note in the Review', async () => {
    await app.start(page, { mode: 'cash', size: 6, preset: 'mixed', seed: 'kept1', assist: 'clean', stacks: 'rebuy' }, { speed: 'instant' });
    // jam the first decision of three hands (a blunder with most hands), then drop the first two hands from the
    // history, as the 500-hand limit does in a long session
    for (let h = 0; h < 3; h++) {
      check(await app.waitHero(page), 'no hero turn');
      const before = (await app.state(page)).hands;
      await page.evaluate(() => window.pokerApp.controller.act({ type: 'allin' }));
      await page.waitForFunction((b) => window.pokerApp.controller.session.handsPlayed > b, before, { timeout: 15000 });
    }
    const info = await page.evaluate(() => {
      const c = window.pokerApp.controller;
      const bad = c.decisions.filter((d) => d.grade && ['inaccuracy', 'mistake', 'blunder'].includes(d.grade.grade)).map((d) => d.handNumber);
      const gone = c.session.history.splice(0, 2).map((r) => r.number);
      return { bad, gone, kept: c.session.history.map((r) => r.number) };
    });
    check(info.bad.some((n) => info.gone.includes(n)), `no costly decision in the dropped hands: ${JSON.stringify(info)}`);
    await page.evaluate(() => window.pokerApp.overlay.setTab('session', { open: true }));
    await page.waitForSelector('#overlay .ov-worst li', { timeout: 5000 });
    const rows = await page.evaluate(() => [...document.querySelectorAll('#overlay .ov-worst li')].map((li) => ({ text: li.firstElementChild.textContent, link: li.firstElementChild.tagName === 'BUTTON' })));
    for (const r of rows) {
      const n = Number((r.text.match(/#(\d+)/) || [])[1]);
      if (info.gone.includes(n)) check(!r.link && /no longer kept/.test(r.text), `hand #${n} is gone but still a link: '${r.text}'`);
      else check(r.link, `hand #${n} is kept but not a link: '${r.text}'`);
    }
    check(rows.some((r) => !r.link), `no dropped hand among the costliest decisions: ${JSON.stringify(rows)}`);
    // the Review, asked for a hand that is gone, says so instead of silently showing another hand
    await page.evaluate((n) => window.pokerApp.overlay.setTab('review', { hand: n, open: true }), info.gone[0]);
    await page.waitForSelector('#overlay .ov-rv-gone', { timeout: 5000 });
    const note = await page.evaluate(() => document.querySelector('#overlay .ov-rv-gone').textContent);
    check(note.includes(`Hand #${info.gone[0]} is no longer kept`) && /Showing hand #\d+, the latest/.test(note), `review note: '${note}'`);
    await cleanText(page, '#overlay', 'review of a dropped hand');
    await page.evaluate(() => window.pokerApp.overlay.open(false));
    return `${rows.filter((r) => !r.link).length} of ${rows.length} costliest are plain text; note: '${note}'`;
  });

  await step(page, '20 push/fold drill decisions', async () => {
    await app.start(page, { mode: 'drill', drillLo: 5, drillHi: 12, seed: '', assist: 'clean' }, { speed: 'instant' });
    await page.waitForSelector('#drill:not([hidden]) .drill', { state: 'visible', timeout: 5000 });
    const tStart = Date.now();
    let made = 0;
    let firstSpot = null;
    while (made < 20 && Date.now() - tStart < 120000) {
      if (!(await app.waitHero(page, 15000))) break;
      await page.waitForTimeout(GUARD_MS);
      // the first spot has no previous verdict: the prompt line must still read cleanly (checked after the run)
      if (made === 0) firstSpot = await cleanText(page, '#drill', 'drill panel (first spot)').then(() => null).catch((err) => err);
      const before = await page.evaluate(() => window.pokerApp.controller.decisions.length);
      await page.keyboard.press(made % 2 ? 'f' : 'j');
      const moved = await page.waitForFunction((b) => window.pokerApp.controller.decisions.length > b, before, { timeout: 1500 }).then(() => true).catch(() => false);
      if (!moved) await page.keyboard.press('c'); // a spot where folding is not offered (checking is free)
      made = (await page.evaluate(() => window.pokerApp.controller.decisions.length));
    }
    check(made >= 20, `only ${made} drill decisions`);
    if (firstSpot) throw firstSpot;
    await page.waitForTimeout(400);
    const msg = await cleanText(page, '#drill', 'drill panel');
    check(msg.trim().length > 0, 'the drill panel is empty');
    await shot(page, 'drill-desktop');
    return `${made} decisions`;
  });

  await step(page, 'Watch bots: no hero, spectator controls', async () => {
    await app.start(page, { mode: 'watch', size: 6, preset: 'mixed', seed: '', assist: 'clean' }, { speed: 'fast' });
    await page.waitForFunction(() => (window.pokerApp.controller.session.handsPlayed || 0) >= 2, null, { timeout: 40000 });
    check((await page.$$('#table .seat.hero')).length === 0, 'a hero seat is drawn');
    check(await page.isVisible('#spec-pause'), 'no spectator pause button');
    await page.click('#spec-cards');
    await page.click('#spec-cards');
    await cleanText(page, '#app', 'watch bots');
    await layoutOk(page, 'watch bots');
    await shot(page, 'watch-desktop');
    return 'ok';
  });
  await page.context().close();

  // ============================================================ desktop, light (theme pass)
  console.log('desktop 1440x900, light');
  const light = await newPage(browser, { width: 1440, height: 900, theme: 'light' });
  await step(light, 'light theme: a hand at 6-max', async () => {
    const theme = await light.evaluate(() => document.documentElement.dataset.theme);
    check(theme === 'light', `data-theme is '${theme}'`);
    await light.click('#lobby #quick-play');
    await playHands(light, 1, {});
    await layoutOk(light, 'light table');
    await cleanText(light, '#app', 'light table');
    await shot(light, 'table-desktop-light');
    return 'ok';
  });
  await light.context().close();

  // ============================================================ phone, light and dark
  for (const theme of ['light', 'dark']) {
    console.log(`phone 390x844, ${theme}`);
    const phone = await newPage(browser, { width: 390, height: 844, theme, touch: true });
    await step(phone, `phone ${theme}: Quick play, hands by touch, no page scroll`, async () => {
      await phone.waitForSelector('#lobby #quick-play', { state: 'visible', timeout: 10000 });
      await layoutOk(phone, 'phone lobby');
      await phone.tap('#lobby #quick-play');
      await phone.waitForFunction(() => document.getElementById('app').dataset.screen === 'table', null, { timeout: 10000 });
      await phone.evaluate(() => window.pokerApp.setSettings({ speed: 'fast' }));
      check(await app.waitHero(phone), 'no hero turn');
      await phone.waitForTimeout(GUARD_MS);
      await layoutOk(phone, 'phone table', { noScroll: true });
      if ((await app.state(phone)).canRaise) {
        await phone.tap('#act-raise');
        await phone.waitForSelector('#dock .sizing:not([hidden])', { state: 'visible', timeout: 2000 });
        await layoutOk(phone, 'phone sizing row', { noScroll: true });
        await shot(phone, `sizing-phone-${theme}`);
        await phone.tap('#dock');
      }
      const r = await playHands(phone, 2, { tap: true, pick: (s, k) => (k === 1 && s.canRaise ? 'raise' : 'passive') });
      await layoutOk(phone, 'phone after hands', { noScroll: true });
      await cleanText(phone, '#app', 'phone table');
      await shot(phone, `table-phone-${theme}`);
      return `${r.hands} hands`;
    });
    await step(phone, `phone ${theme}: Coach sheet tabs, no page scroll`, async () => {
      await app.waitHero(phone);
      await phone.tap('#btn-coach');
      await phone.waitForFunction(() => window.pokerApp.overlay.isOpen(), null, { timeout: 3000 });
      await phone.waitForTimeout(300);
      const tabs = await visitOverlayTabs(phone, 'phone sheet', { tap: true });
      await layoutOk(phone, 'phone with the sheet open', { noScroll: true });
      await shot(phone, `sheet-phone-${theme}`);
      await phone.evaluate(() => window.pokerApp.overlay.open(false));
      await phone.waitForTimeout(250);
      await layoutOk(phone, 'phone after closing the sheet', { noScroll: true });
      return `${tabs.length} tabs`;
    });
    if (theme === 'light') {
      await step(phone, 'phone: 9-max and heads-up layouts', async () => {
        for (const setup of [{ mode: 'cash', size: 9 }, { mode: 'hu', huFormat: 'cash' }]) {
          await app.start(phone, { depth: 100, preset: 'mixed', seed: '9', assist: 'clean', ...setup }, { speed: 'fast' });
          check(await app.waitHero(phone), `${setup.mode} ${setup.size || 2}: no hero turn`);
          await phone.waitForTimeout(400);
          await layoutOk(phone, `phone ${setup.size || 2} seats`, { noScroll: true });
          await shot(phone, `seats-${setup.size || 2}-phone`);
        }
        return 'ok';
      });
    }
    await phone.context().close();
  }

  // ============================================================ junk in storage (ROB-4)
  // A hand-edited or foreign value under any key (a string, a number, true, an array, broken JSON, a '__proto__' key)
  // must not stop the app from booting or a hand from being played.
  console.log('desktop 1280x800, junk in storage');
  const JUNK = ['"abc"', '5', 'true', '[1,2]', '{"__proto__":{"polluted":1},"speed":7}', 'not json{'];
  const KEYS = ['settings', 'tableSettings', 'lastSetup', 'mpHost', 'mpName', 'customBots', 'notes', 'playerTags', 'overlaySheet', 'starred'];
  for (const junk of JUNK) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: 'dark' });
    await ctx.addInitScript(
      ({ keys, value }) => {
        for (const k of keys) localStorage.setItem(`pokersim.v2.${k}`, value);
      },
      { keys: KEYS, value: junk },
    );
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(`page error: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && errs.push(`console: ${m.text()}`));
    await step(page, `boots and plays with ${junk} under every key`, async () => {
      await page.goto(URL);
      await page.waitForFunction(() => window.pokerApp && window.pokerApp.lobby, null, { timeout: 15000 });
      await page.click('#lobby #quick-play');
      await page.waitForFunction(() => document.getElementById('app').dataset.screen === 'table' && !!document.querySelector('#table .seat.hero'), null, { timeout: 10000 });
      check(await app.waitHero(page), 'no hero turn');
      check(await page.evaluate(() => ({}).polluted === undefined), 'Object.prototype was polluted');
      await page.keyboard.press('o');
      await page.waitForFunction(() => window.pokerApp.overlay.isOpen(), null, { timeout: 3000 });
      check(!errs.length, errs.slice(0, 3).join(' | '));
      return 'ok';
    });
    consoleErrors.push(...errs.map((e) => `[junk ${junk}] ${e}`));
    await ctx.close();
  }
} finally {
  await browser.close();
  server.close();
}

const failed = results.filter((r) => !r.ok);
if (consoleErrors.length) {
  console.log(`\nconsole / page errors (${consoleErrors.length}):`);
  for (const e of [...new Set(consoleErrors)].slice(0, 20)) console.log(`  ${e}`);
}
console.log(`\nui-smoke: ${results.length - failed.length}/${results.length} steps passed, ${consoleErrors.length} console errors, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
process.exit(failed.length || consoleErrors.length ? 1 : 0);
