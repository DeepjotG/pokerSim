// Lobby check (Playwright, headless): dev/lobby.html on port $PORT (default 8102), desktop 1440x900 and phone 390x844, dark and
// light, against the real bot catalogue (src/bots/catalog.js through src/ui/bridge.js).
// Checks: every mode produces a valid Session (built and dealt by the harness), picker search / filters / tabs /
// assign / random / Esc, the bot builder saves a bot that appears under 'My bots' and is seated with its params,
// its note and sliders say what the saved bot will play (Skill on near-optimal templates, sliders a template never
// uses, Overbets) and a saved bot opens again for editing,
// Quick play (first run and last setup), Mystery, assists, seed; no console errors, no horizontal overflow, no
// 'undefined' / 'NaN' / 'null' on screen, 44 px touch targets on the phone.
// Usage: node scripts/ui-lobby-check.js            (SHOTS=<dir> saves lobby-*.png screenshots there)
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { startServer } from './serve.js';

let chromium;
try {
  // require() honours NODE_PATH / global installs, which ESM import does not
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.error('ui-lobby-check: Playwright is not installed (npm i -D playwright && npx playwright install chromium).');
  process.exit(2);
}
const PORT = Number(process.env.PORT) || 8102;
const SHOTS = process.env.SHOTS || '';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const results = [];
const shots = [];

const server = await startServer(PORT);
const browser = await chromium.launch();

async function newPage({ viewport, theme = 'dark', reducedMotion = 'no-preference' }) {
  const phone = viewport.width < 600;
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, isMobile: phone, hasTouch: phone, colorScheme: theme, reducedMotion });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && page.errors.push(`console: ${m.text()}`));
  page.query = `theme=${theme}`;
  page.setDefaultTimeout(8000);
  activePage = page;
  await gotoLobby(page);
  return page;
}

async function gotoLobby(page) {
  await page.goto(`http://localhost:${PORT}/dev/lobby.html?${page.query}`);
  await page.waitForSelector('html[data-ready="true"]');
  await page.waitForSelector('#sit-down');
}

let activePage = null; // recovered after a failed check

async function check(name, fn, page = activePage) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t0, error: String(err && err.message ? err.message : err).split('\n').slice(0, 6).join('\n') });
    if (page) await recover(page);
  }
}

/** After a failed check: close drawers / dialogs and get back to the lobby, so later checks start clean. */
async function recover(page) {
  try {
    for (let i = 0; i < 3; i++) await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
    if (await page.isVisible('#back-to-lobby')) await backToLobby(page);
  } catch {
    /* the next check reports its own failure */
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function shot(page, name, opts = {}) {
  await page.waitForTimeout(220); // let drawer / sheet animations finish
  if (!SHOTS) return;
  const path = `${SHOTS}/lobby-${name}.png`;
  await page.screenshot({ path, ...opts });
  shots.push(path);
}

/** No horizontal overflow in the document, the lobby and any open drawer / dialog. */
async function noOverflow(page, where) {
  const o = await page.evaluate(() => {
    const out = { doc: document.documentElement.scrollWidth - window.innerWidth };
    for (const sel of ['#lobby', '.bp-drawer', '.bp-list', '.bb-dialog', '.bb-main', '.bb-body']) {
      const e = document.querySelector(sel);
      if (e && e.offsetParent !== null) out[sel] = e.scrollWidth - e.clientWidth;
    }
    out.docScroll = document.scrollingElement.scrollHeight - window.innerHeight;
    return out;
  });
  for (const [k, v] of Object.entries(o)) {
    if (k === 'docScroll') assert(v <= 1, `${where}: the page itself scrolls (${v}px)`);
    else assert(v <= 1, `${where}: horizontal overflow in ${k} (${v}px)`);
  }
}

/** No placeholder leaks in visible text. */
async function cleanText(page, where) {
  const text = await page.evaluate(() =>
    ['#lobby', '.bp-drawer', '.bb-dialog', '#harness']
      .map((s) => document.querySelector(s))
      .filter((e) => e && e.offsetParent !== null)
      .map((e) => e.innerText)
      .join('\n'),
  );
  const bad = text.match(/\b(undefined|NaN|null|\[object Object\])\b/g);
  assert(!bad, `${where}: visible text contains ${bad && [...new Set(bad)].join(', ')}`);
}

function noErrors(page, where) {
  assert(!page.errors.length, `${where}: ${page.errors.length} console/page errors:\n${page.errors.slice(0, 5).join('\n')}`);
}

async function sitDown(page, selector = '#sit-down') {
  await page.click(selector);
  await page.waitForSelector('#started[data-valid="true"], #started[data-valid="false"]', { state: 'attached' });
  await page.waitForFunction(() => document.querySelector('#started').textContent.length > 2);
  const valid = await page.getAttribute('#started', 'data-valid');
  const data = JSON.parse(await page.textContent('#started'));
  assert(valid === 'true', `game "${data.label}" is invalid: ${JSON.stringify(data.report).slice(0, 400)}`);
  return data;
}

async function backToLobby(page) {
  await page.click('#back-to-lobby');
  await page.waitForSelector('#sit-down', { state: 'visible' });
}

async function openPicker(page, target = 'seat-1') {
  await page.click(`[data-target="${target}"]`);
  await page.waitForSelector('.bp-drawer .bp-card, .bp-drawer .bp-empty');
  // let the slide-in finish before measuring
  await page.waitForFunction(() => document.querySelector('.bp-drawer').getAnimations().every((a) => a.playState !== 'running'));
}

async function closedPicker(page) {
  await page.waitForSelector('.bp-backdrop', { state: 'detached' });
}

const seatName = (page, target) => page.textContent(`[data-target="${target}"] .lb-seat-name`);

// ---------------------------------------------------------------- 1. every mode -> valid session (two configs)

const MODE_CASES = [
  { name: 'cash 6-max', steps: [['[data-mode="cash"]'], ['.lb-seg-size [data-value="6"]']], expect: { mode: 'cash', seats: 6, human: true } },
  { name: 'cash 9-max BB ante top-up', steps: [['[data-mode="cash"]'], ['.lb-seg-size [data-value="9"]'], ['[data-row="ante"] [data-value="bb"]'], ['[data-row="stacks"] [data-value="reset"]']], expect: { mode: 'cash', seats: 9, human: true, anteType: 'bb' } },
  { name: 'cash 2 players 20 bb', steps: [['[data-mode="cash"]'], ['.lb-seg-size [data-value="2"]'], ['[data-row="depth"] [data-value="20"]']], expect: { mode: 'cash', seats: 2, human: true, stack: 40 } },
  { name: 'SNG 9 players hyper', steps: [['[data-mode="sng"]'], ['.lb-seg-size [data-value="9"]'], ['[data-row="structure"] [data-value="hyper"]']], expect: { mode: 'tournament', seats: 9, human: true, hpl: 5 } },
  { name: 'SNG 3 players 500 chips', steps: [['[data-mode="sng"]'], ['.lb-seg-size [data-value="3"]'], ['[data-row="sngstack"] [data-value="500"]']], expect: { mode: 'tournament', seats: 3, human: true, stack: 500 } },
  { name: 'heads-up cash 15 bb', steps: [['[data-mode="hu"]'], ['[data-row="huformat"] [data-value="cash"]'], ['[data-row="hudepth"] [data-value="15"]']], expect: { mode: 'cash', seats: 2, human: true, stack: 30, ante: 0 } },
  { name: 'heads-up SNG', steps: [['[data-mode="hu"]'], ['[data-row="huformat"] [data-value="sng"]']], expect: { mode: 'tournament', seats: 2, human: true } },
  { name: 'push/fold drill', steps: [['[data-mode="drill"]']], expect: { mode: 'pushfold', seats: 2, human: true, drill: true } },
  { name: 'watch bots 7 cash', steps: [['[data-mode="watch"]'], ['[data-row="watchformat"] [data-value="cash"]'], ['.lb-seg-size [data-value="7"]']], expect: { mode: 'cash', seats: 7, human: false } },
  { name: 'watch bots 4 SNG', steps: [['[data-mode="watch"]'], ['[data-row="watchformat"] [data-value="sng"]'], ['.lb-seg-size [data-value="4"]']], expect: { mode: 'tournament', seats: 4, human: false } },
];

async function modeMatrix(page, tag) {
  for (const c of MODE_CASES) {
    await check(`${tag}: ${c.name} -> valid session`, async () => {
      for (const [sel] of c.steps) await page.click(sel);
      const data = await sitDown(page);
      const s = data.session;
      assert(s.mode === c.expect.mode, `mode ${s.mode} != ${c.expect.mode}`);
      assert(s.seats.length === c.expect.seats, `seats ${s.seats.length} != ${c.expect.seats}`);
      const humans = s.seats.filter((x) => x.human);
      assert(humans.length === (c.expect.human ? 1 : 0), `human seats: ${humans.length}`);
      if (c.expect.human) assert(s.seats[0].name === 'You', 'hero is "You" in seat 0');
      assert(new Set(s.seats.map((x) => x.name)).size === s.seats.length, 'unique seat names');
      if (c.expect.stack) assert(s.startingStack === c.expect.stack, `startingStack ${s.startingStack}`);
      if (c.expect.hpl) assert(s.handsPerLevel === c.expect.hpl, `handsPerLevel ${s.handsPerLevel}`);
      if (c.expect.anteType) assert(s.anteType === c.expect.anteType && s.ante > 0, `ante ${s.ante} ${s.anteType}`);
      if (c.expect.ante === 0) assert(s.ante === 0, `ante ${s.ante}`);
      if (c.expect.drill) assert(Array.isArray(s.drillStacks) && s.drillStacks[0] === 3 && s.drillStacks.at(-1) === 15, `drillStacks ${s.drillStacks}`);
      if (s.mode === 'tournament') assert(Array.isArray(s.schedule) && s.schedule.length > 5, 'schedule');
      assert(data.report.hands >= 1, 'hands dealt');
      await backToLobby(page);
    });
  }
}

// ---------------------------------------------------------------- run

// A. desktop, dark: the main flows
{
  const page = await newPage({ viewport: DESKTOP, theme: 'dark' });
  await check('desktop dark: loads clean', async () => {
    await noOverflow(page, 'desktop dark');
    await cleanText(page, 'desktop dark');
    const sit = await page.isVisible('#sit-down');
    const quick = await page.isVisible('#quick-play');
    assert(sit && quick, '#sit-down and #quick-play visible');
    const seats = await page.$$eval('.lb-seat', (n) => n.length);
    assert(seats === 6, `preview shows 6 seats, got ${seats}`);
    await shot(page, 'desktop-dark');
    noErrors(page, 'desktop dark load');
  });

  await check('desktop dark: Quick play on first run = 6-max cash 100 bb, Mixed, Clean', async () => {
    const data = await sitDown(page, '#quick-play');
    assert(data.label === '6-max cash · 100 bb', `label ${data.label}`);
    assert(data.session.seats.length === 6 && data.session.startingStack === 200 && data.session.bigBlind === 2, 'cash 100 bb, 6 seats');
    assert(data.settings.assistPreset === 'clean', `assists ${data.settings.assistPreset}`);
    await shot(page, 'started');
    await backToLobby(page);
  });

  await modeMatrix(page, 'desktop dark');

  await check('desktop dark: SNG payouts and schedule preview', async () => {
    await page.click('[data-mode="sng"]');
    await page.click('.lb-seg-size [data-value="9"]');
    const pay = await page.$$eval('.lb-pay .lb-pay-share', (n) => n.map((x) => x.textContent));
    assert(pay.join(' ') === '50% 30% 20%', `payouts ${pay}`);
    await page.click('[data-row="payouts"] .lb-details > summary');
    const levels = await page.$$eval('.lb-schedule li', (n) => n.length);
    assert(levels >= 10, `schedule rows ${levels}`);
    await page.click('.lb-seg-size [data-value="5"]');
    const pay5 = await page.$$eval('.lb-pay .lb-pay-share', (n) => n.map((x) => x.textContent));
    assert(pay5.join(' ') === '65% 35%', `payouts for 5: ${pay5}`);
    await page.click('.lb-seg-size [data-value="9"]');
    await page.evaluate(() => document.querySelector('.lb-sec-stakes').scrollIntoView());
    await shot(page, 'sng-desktop');
    await page.click('[data-row="payouts"] .lb-details > summary');
  });

  await check('desktop dark: heads-up and drill fix the table at 2 seats', async () => {
    await page.click('[data-mode="hu"]');
    const enabled = await page.$$eval('.lb-seg-size input:not([disabled])', (n) => n.map((x) => x.value));
    assert(enabled.join() === '2', `enabled sizes ${enabled}`);
    assert((await page.$$('.lb-seat')).length === 2, 'two seats in the preview');
    assert(await page.isVisible('.lb-oneopp'), 'one-opponent card');
    await page.click('[data-mode="drill"]');
    assert(await page.isVisible('.lb-dual'), 'drill depth range');
    // move the low thumb with the keyboard
    await page.focus('.lb-dual-lo');
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight');
    const out = await page.textContent('.lb-dual-out');
    assert(out.replace(/\s/g, '') === '7–15bb', `drill range ${out}`);
    const data = await sitDown(page);
    assert(data.session.drillStacks[0] === 7 && data.session.drillStacks.length === 9, `drillStacks ${data.session.drillStacks}`);
    await backToLobby(page);
    await shot(page, 'drill-desktop');
    await page.click('[data-mode="cash"]');
  });

  await check('desktop dark: picker search, filters, tabs, keyboard', async () => {
    await page.click('.lb-seg-size [data-value="6"]');
    await openPicker(page, 'seat-1');
    const total = await page.$$eval('.bp-card', (n) => n.length);
    const botCount = await page.evaluate(() => window.lobbyHarness.BOTS.length);
    assert(total === botCount, `All tab shows ${total} of ${botCount} bots`);
    assert(await page.evaluate(() => document.activeElement.classList.contains('bp-search-input')), 'search box focused');
    await page.fill('.bp-search-input', 'fish');
    await page.waitForTimeout(50);
    const hits = await page.$$eval('.bp-card', (n) => n.map((c) => `${c.dataset.bot} ${c.innerText}`.toLowerCase()));
    assert(hits.length > 0 && hits.length < total, `search 'fish' -> ${hits.length}`);
    assert(hits.every((t) => t.includes('fish')), 'every hit mentions fish');
    await page.fill('.bp-search-input', 'zzzz-no-bot');
    assert(await page.isVisible('.bp-empty'), 'empty state for no matches');
    await page.click('.bp-empty .bp-btn');
    assert((await page.$$('.bp-card')).length === total, 'clear restores the list');
    // filters
    await page.click('.bp-chip[data-filter="tight"]');
    const tight = await page.$$eval('.bp-card', (n) =>
      n.map((c) => {
        const v = c.querySelector('.bp-fp-val').textContent.match(/\d+(\.\d+)?/g).map(Number);
        return (v[0] + (v[1] ?? v[0])) / 2;
      }),
    );
    assert(tight.length > 0 && tight.every((m) => m <= 24), `tight filter: VPIP mids ${tight}`);
    await page.click('.bp-chip[data-filter="aggressive"]');
    const both = (await page.$$('.bp-card')).length;
    assert(both <= tight.length, 'filters combine');
    await page.click('.bp-chip[data-filter="d5"]');
    await page.click('.bp-chip-clear');
    assert((await page.$$('.bp-card')).length === total, 'Clear resets filters');
    // tabs with the keyboard
    await page.focus('.bp-tab[aria-selected="true"]');
    await page.keyboard.press('ArrowRight');
    const sel = await page.getAttribute('.bp-tab[aria-selected="true"]', 'data-tab');
    assert(sel !== 'all', `ArrowRight moved to ${sel}`);
    const groupCount = await page.$$eval('.bp-card', (n) => n.length);
    const tabN = Number(await page.textContent('.bp-tab[aria-selected="true"] .bp-tab-n'));
    assert(groupCount === tabN, `tab count ${tabN} = cards ${groupCount}`);
    await page.click('.bp-tab[data-tab="mine"]');
    assert(await page.isVisible('.bp-empty'), "'My bots' empty state");
    await page.click('.bp-tab[data-tab="all"]');
    // optimal popover
    const info = await page.$('.bp-card .bp-info');
    if (info) {
      await info.click();
      const pop = await page.textContent('.bp-card .bp-pop:not([hidden])');
      assert(/approximation/i.test(pop) && /heads-up jam-or-fold/i.test(pop), `optimal popover: ${pop}`);
      assert(!/\bGTO\b|solved/i.test(pop.replace(/not a solver/i, '')), 'honest wording');
    }
    await noOverflow(page, 'picker desktop');
    await cleanText(page, 'picker desktop');
    await shot(page, 'picker-desktop');
    await page.keyboard.press('Escape');
    await closedPicker(page);
    const focused = await page.evaluate(() => document.activeElement && document.activeElement.dataset.target);
    assert(focused === 'seat-1', `focus back on the seat (got ${focused})`);
  });

  await check('desktop dark: assign This seat / All open seats / Random', async () => {
    await openPicker(page, 'seat-1');
    const first = await page.$eval('.bp-card:nth-child(3)', (c) => ({ id: c.dataset.bot, name: c.querySelector('.bp-name').textContent }));
    await page.click(`.bp-card[data-bot="${first.id}"] [data-action="seat"]`);
    await closedPicker(page);
    const short = await page.evaluate((id) => {
      const b = window.lobbyHarness.BOTS.find((x) => x.id === id);
      return b.short || b.name;
    }, first.id);
    assert((await seatName(page, 'seat-1')) === short, `seat-1 shows ${short}`);
    assert(await page.isVisible('[data-target="seat-1"] .lb-seat-pin'), 'seat-1 is kept (pin badge)');
    // all open seats with another bot
    await openPicker(page, 'seat-2');
    const other = await page.$eval('.bp-card:nth-child(5)', (c) => c.dataset.bot);
    await page.click(`.bp-card[data-bot="${other}"] [data-action="open"]`);
    await closedPicker(page);
    const ids = await page.evaluate(() => window.lobbyHarness.lobby.getSetup().seats.slice(0, 5).map((s) => s.ref));
    assert(ids[1] === first.id, `kept seat untouched: ${ids}`);
    assert([0, 2, 3, 4].every((i) => ids[i] === other), `open seats -> ${other}: ${ids}`);
    assert((await page.$eval('[data-preset] input:checked', (i) => i.value).catch(() => 'custom')) === 'custom' || (await page.isVisible('.lb-preset-static')), 'preset shows Custom lineup');
    // random from a category
    await openPicker(page, 'seat-3');
    await page.click('.bp-tab[data-tab]:nth-child(2)');
    const pool = await page.$$eval('.bp-card', (n) => n.map((c) => c.dataset.bot));
    await page.click('[data-action="random"]');
    await closedPicker(page);
    const r3 = await page.evaluate(() => window.lobbyHarness.lobby.getSetup().seats[3].ref); // seat-3 = bot seat index 3
    assert(pool.includes(r3), `random pick ${r3} from the category`);
    const data = await sitDown(page);
    assert(data.session.seats[2].botId === first.id, 'seated bot matches the pick (seat-1 = session seat 2)');
    await backToLobby(page);
    // release all kept seats
    await page.click('.lb-pinned .lb-link');
    const kept = await page.evaluate(() => window.lobbyHarness.lobby.getSetup().seats.filter((s) => s.pinned).length);
    assert(kept === 0, 'Release all');
  });

  await check('desktop dark: seat names and Your seat (move left / right)', async () => {
    await page.click('[data-mode="cash"]');
    await page.click('.lb-seg-size [data-value="6"]');
    await page.click('[data-preset="mixed"]');
    await openPicker(page, 'seat-1');
    await page.fill('.bp-seatname-input', 'Big Fish');
    await page.keyboard.press('Escape');
    await closedPicker(page);
    assert((await seatName(page, 'seat-1')) === 'Big Fish', 'the preview shows the typed name');
    const refs = () => page.evaluate(() => window.lobbyHarness.lobby.getSetup().seats.slice(0, 5).map((s) => s.ref));
    const before = await refs();
    await page.click('[data-rot="right"]');
    const after = await refs();
    assert(JSON.stringify(after) === JSON.stringify([before[4], ...before.slice(0, 4)]), `move right turns the ring: ${before} -> ${after}`);
    assert((await seatName(page, 'seat-2')) === 'Big Fish', 'the typed name moves with its bot');
    await page.waitForFunction(() => /On your left: .+\. On your right: .+\./.test(document.querySelector('#lobby .lb-sr[role="status"]').textContent));
    const data = await sitDown(page);
    assert(data.session.seats[3].name === 'Big Fish', `typed name at the table: ${data.session.seats.map((s) => s.name)}`);
    assert(data.session.seats[1].botId === after[0] && data.session.seats[5].botId === after[4], 'session seat order follows the preview');
    await backToLobby(page);
    await page.click('[data-rot="left"]');
    assert(JSON.stringify(await refs()) === JSON.stringify(before), 'move left undoes it');
    // with bot types hidden the seats are shuffled, so the control gives way to a note
    await page.click('.lb-sec-opp .lb-switch');
    assert((await page.isHidden('.lb-seat-tools')) && (await page.isVisible('.lb-seat-note')), 'types hidden: note instead of the seat control');
    await page.click('.lb-sec-opp .lb-switch');
    assert(await page.isVisible('.lb-seat-tools'), 'seat control back');
    // clear the name again (later checks expect bot names)
    await openPicker(page, 'seat-1');
    await page.fill('.bp-seatname-input', '');
    await page.keyboard.press('Escape');
    await closedPicker(page);
    assert((await seatName(page, 'seat-1')) !== 'Big Fish', 'name cleared');
  });

  await check('desktop dark: builder saves a bot -> My bots -> seated with its params', async () => {
    await openPicker(page, 'seat-1');
    await page.click('[data-action="create"]');
    await page.waitForSelector('.bb-dialog');
    assert(await page.evaluate(() => document.activeElement.classList.contains('bb-input')), 'name field focused');
    const groups = await page.$$eval('.bb-group-name', (n) => n.map((x) => x.textContent));
    assert(groups.length >= 1, `slider groups: ${groups}`);
    await page.fill('.bb-input', 'Test Rock');
    await page.$eval('.bb-row[data-key="vpip"] input', (e) => {
      e.value = '0.12';
      e.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const style = await page.textContent('.bb-style');
    assert(style && style.length > 2, `style label: ${style}`);
    assert(/tight|nit|rock/i.test(style), `12% VPIP reads tight: ${style}`);
    const changed = await page.textContent('.bb-changed-count');
    assert(/changed/.test(changed), 'changed badge');
    await noOverflow(page, 'builder desktop');
    await cleanText(page, 'builder desktop');
    await shot(page, 'builder-desktop');
    // Esc on the builder closes only the builder
    await page.keyboard.press('Escape');
    await page.waitForSelector('.bb-dialog', { state: 'detached' });
    assert(await page.isVisible('.bp-drawer'), 'picker still open after closing the builder');
    await page.click('[data-action="create"]');
    await page.waitForSelector('.bb-dialog');
    await page.fill('.bb-input', '');
    await page.click('.bb-dialog [data-action="save"]');
    assert((await page.textContent('.bb-error')).length > 0, 'empty name is refused');
    await page.fill('.bb-input', 'Test Rock');
    await page.$eval('.bb-row[data-key="vpip"] input', (e) => {
      e.value = '0.12';
      e.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.click('.bb-dialog [data-action="save"]');
    await page.waitForSelector('.bb-dialog', { state: 'detached' });
    const tab = await page.getAttribute('.bp-tab[aria-selected="true"]', 'data-tab');
    assert(tab === 'mine', `picker switched to My bots (${tab})`);
    const mine = await page.$$eval('.bp-card', (n) => n.map((c) => c.querySelector('.bp-name').textContent));
    assert(mine.includes('Test Rock'), `My bots: ${mine}`);
    await shot(page, 'mybots-desktop');
    await page.click('.bp-card[data-bot^="custom:"] [data-action="seat"]');
    await closedPicker(page);
    assert((await seatName(page, 'seat-1')) === 'Test Rock', 'seat shows the custom bot');
    const data = await sitDown(page);
    const seat = data.session.seats.find((s) => s.name === 'Test Rock');
    assert(seat && seat.bot && seat.bot.name === 'Test Rock' && seat.bot.base === seat.botId, `custom seat cfg ${JSON.stringify(seat)}`);
    assert(Math.abs(seat.bot.params.vpip - 0.12) < 1e-9, `params carried: vpip ${seat.bot.params.vpip}`);
    await backToLobby(page);
    // persisted across reloads
    await gotoLobby(page);
    await openPicker(page, 'seat-2');
    const n = Number(await page.textContent('.bp-tab[data-tab="mine"] .bp-tab-n'));
    assert(n === 1, `My bots after reload: ${n}`);
    // Edit opens the builder on the saved bot (its name and its sliders), and the change is saved
    await page.click('.bp-tab[data-tab="mine"]');
    await page.click('.bp-card [data-action="edit"]');
    await page.waitForSelector('.bb-dialog');
    assert((await page.textContent('.bb-title')) === 'Edit “Test Rock”', `builder title: ${await page.textContent('.bb-title')}`);
    assert((await page.inputValue('.bb-input')) === 'Test Rock', 'the builder shows the saved name');
    assert(Math.abs(Number(await page.inputValue('.bb-row[data-key="vpip"] input')) - 0.12) < 1e-9, 'the builder shows the saved slider value');
    await page.fill('.bb-input', 'Test Rock 2');
    await page.click('.bb-dialog [data-action="save"]');
    await page.waitForSelector('.bb-dialog', { state: 'detached' });
    const edited = await page.$$eval('.bp-card .bp-name', (c) => c.map((x) => x.textContent));
    assert(edited.join() === 'Test Rock 2', `My bots after the edit: ${edited}`);
    const kept = await page.evaluate(() => JSON.parse(localStorage.getItem('pokersim.v2.customBots')).map((b) => `${b.name} ${b.params.vpip}`));
    assert(kept.join() === 'Test Rock 2 0.12', `stored after the edit: ${kept}`);
    noErrors(page, 'edit a saved bot');
    // delete (two steps)
    await page.click('.bp-tab[data-tab="mine"]');
    await page.click('.bp-card [data-action="delete"]');
    assert((await page.textContent('.bp-card [data-action="delete"]')) === 'Confirm delete', 'delete asks to confirm');
    await page.click('.bp-card [data-action="delete"]');
    assert(await page.isVisible('.bp-empty'), 'bot deleted');
    await page.keyboard.press('Escape');
    await closedPicker(page);
    assert(!(await page.$eval('[data-target="seat-1"]', (b) => b.textContent.includes('Test Rock'))), 'seat refilled after delete');
  });

  await check('desktop dark: builder note and sliders say what the saved bot plays (Skill, ignored sliders, Overbets)', async () => {
    await openPicker(page, 'seat-1');
    await page.click('[data-action="create"]');
    await page.waitForSelector('.bb-dialog');
    const tpl = (id) => page.selectOption('.bb-dialog select[id^="bb-tpl"]', id);
    const set = (k, v) =>
      page.$eval(`.bb-row[data-key="${k}"] input, .bb-row[data-key="${k}"] select`, (e, x) => {
        e.value = String(x);
        e.dispatchEvent(new Event('input', { bubbles: true }));
      }, v);
    const row = (k) =>
      page.$eval(`.bb-row[data-key="${k}"]`, (r) => {
        const i = r.querySelector('input, select');
        const d = i.getAttribute('aria-describedby');
        return { val: r.querySelector('output').textContent, off: i.disabled, said: d ? document.getElementById(d).textContent : '' };
      });
    const note = () => page.textContent('.bb-note');
    const disabled = () => page.$$eval('.bb-row input, .bb-row select', (n) => n.filter((x) => x.disabled).map((x) => x.closest('.bb-row').dataset.key));
    await tpl('abc'); // whatever sits in seat 1 by now, ABC plays the 2% default
    assert((await row('overbet')).val === '2%', `Overbets shows the template's 2%: ${(await row('overbet')).val}`);
    // Solver-lite: Tilt alone keeps Skill 100% and has no effect; a play slider drops Skill, its own reset brings it back
    await tpl('gto');
    await set('tilt', 1);
    const tilt = await row('tilt');
    assert((await row('skill')).val === '100%' && tilt.said === 'No effect at Skill 100%' && !tilt.off, `Tilt on Solver-lite: ${JSON.stringify(tilt)}`);
    assert(/Your change to Tilt has no effect at Skill 100%/.test(await note()), `note: ${await note()}`);
    await set('vpip', 0.4);
    assert((await row('skill')).val === '0%' && (await row('tilt')).said === '', 'a play slider drops Skill to 0% and Tilt plays');
    await page.click('.bb-row[data-key="vpip"] .bb-reset');
    assert((await row('skill')).val === '100%', `VPIP's reset restores Skill: ${(await row('skill')).val}`);
    // a gimmick reads no slider: all switched off, its own stats shown
    await tpl('callbot');
    const all = await page.$$eval('.bb-row', (n) => n.length);
    assert((await disabled()).length === all, `Always call: ${(await disabled()).length} of ${all} sliders off`);
    assert((await row('vpip')).said === 'Not used by Always call', 'reason read out with the slider');
    assert((await page.textContent('.bb-style')) === 'Calls everything' && /own target stats/.test(await page.textContent('.bb-fine')), 'its own style and stats');
    // the Pot-Odds Robot: the calling extras its price rule skips
    await tpl('math');
    assert(JSON.stringify((await disabled()).sort()) === JSON.stringify(['drawChase', 'float', 'heroCall', 'sticky']), `Pot-Odds Robot: ${await disabled()}`);
    assert(/never use Sticky, Draw chasing, Hero calls or Float/.test(await note()), `note: ${await note()}`);
    await page.setViewportSize(PHONE);
    await tpl('callbot');
    await noOverflow(page, 'builder, every slider off, phone width');
    await cleanText(page, 'builder notes');
    await page.setViewportSize(DESKTOP);
    // a saved bot opens again for editing, with its sliders and the same marks
    await tpl('math');
    await page.fill('.bb-input', 'Robot copy');
    await page.click('.bb-dialog [data-action="save"]');
    await page.waitForSelector('.bb-dialog', { state: 'detached' });
    await page.click('.bp-card[data-bot^="custom:"] [data-action="edit"]');
    await page.waitForSelector('.bb-dialog');
    assert(/Robot copy/.test(await page.textContent('.bb-title')) && (await row('float')).off, 'the saved bot opens for editing');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.bb-dialog', { state: 'detached' });
    await page.click('.bp-card[data-bot^="custom:"] [data-action="delete"]');
    await page.click('.bp-card[data-bot^="custom:"] [data-action="delete"]');
    await page.keyboard.press('Escape');
    await closedPicker(page);
    noErrors(page, 'builder notes');
  });

  await check('desktop dark: builder preview shows the VPIP the bot will play, not the slider', async () => {
    await openPicker(page, 'seat-1');
    await page.click('[data-action="create"]');
    await page.waitForSelector('.bb-dialog');
    await page.selectOption('.bb-dialog select[id^="bb-tpl-"]', 'abc');
    const set = (key, value) =>
      page.$eval(
        `.bb-row[data-key="${key}"] input`,
        (e, v) => {
          e.value = v;
          e.dispatchEvent(new Event('input', { bubbles: true }));
        },
        String(value),
      );
    // the first row of the estimate is VPIP, shown as "≈21%"
    const vpip = async () => Number((await page.textContent('.bb-fp .bp-fp-row .bp-fp-val')).replace(/[^0-9.]/g, ''));
    const own = await vpip();
    assert(own >= 19 && own <= 22, `an untouched ABC copy previews ABC's VPIP: ${own}`);
    await set('vpip', 0.95);
    const wide = await vpip();
    assert(wide > 30 && wide < 50, `VPIP slider 95% on an ABC copy (5% limping) previews ${wide}%`);
    await set('limp', 1);
    const limping = await vpip();
    assert(limping > 75, `... and ${limping}% once it limps every hand it does not raise`);
    assert(/Limping/.test(await page.textContent('.bb-row[data-key="vpip"] .bb-help')), 'the VPIP help names Limping');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.bb-dialog', { state: 'detached' });
    await page.keyboard.press('Escape');
    await closedPicker(page);
  });

  await check('desktop dark: Mystery, assists, seed, difficulty slider', async () => {
    await page.click('[data-mode="cash"]');
    await page.click('[data-preset="mystery"]');
    assert(!(await page.isChecked('.lb-sec-opp .lb-switch input')), 'reveal off with Mystery');
    await page.click('.lb-seg-assist [data-value="exam"]');
    await page.fill('.lb-sec-more .lb-text', 'blind test');
    const a = await sitDown(page);
    assert(a.settings.hideBotTypes === true && a.settings.revealFoldedInReview === false, 'types hidden');
    assert(a.settings.coachTiming === 'afterHand' && a.settings.allowUndo === false && a.settings.showHandStrength === false, 'Exam patch');
    const botNames = await page.evaluate(() => new Set(window.lobbyHarness.BOTS.flatMap((b) => [b.name, b.short])).size && window.lobbyHarness.BOTS.flatMap((b) => [b.name, b.short]));
    assert(a.session.seats.slice(1).every((s) => !botNames.includes(s.name)), 'neutral names');
    await backToLobby(page);
    const b = await sitDown(page);
    assert(JSON.stringify(a.session.seats) === JSON.stringify(b.session.seats) && a.session.seed === b.session.seed, 'same seed, same table');
    await backToLobby(page);
    await page.fill('.lb-sec-more .lb-text', '');
    await page.click('.lb-seg-assist [data-value="clean"]');
    // difficulty slider walks the presets
    await page.focus('.lb-diff input');
    await page.keyboard.press('Home');
    const easy = await page.$eval('[data-preset] input:checked', (i) => i.value);
    await page.keyboard.press('End');
    const hard = await page.$eval('[data-preset] input:checked', (i) => i.value);
    assert(easy !== hard, `slider: ${easy} -> ${hard}`);
    assert(await page.isChecked('.lb-sec-opp .lb-switch input'), 'reveal back on after leaving Mystery');
    await page.click('[data-preset="mixed"]');
    noErrors(page, 'desktop dark flows');
  });

  await check('desktop dark: last setup -> Quick play', async () => {
    await page.click('[data-mode="sng"]');
    await page.click('.lb-seg-size [data-value="9"]');
    await page.click('[data-row="structure"] [data-value="turbo"]');
    await sitDown(page);
    await gotoLobby(page);
    const sub = await page.textContent('#quick-play .lb-quick-sub');
    assert(/SNG · 9 players/.test(sub), `Quick play remembers: ${sub}`);
    assert((await page.$eval('[data-mode="sng"] input', (i) => i.checked)), 'lobby reopens on the last setup');
    const q = await sitDown(page, '#quick-play');
    assert(q.label === 'SNG · 9 players · Turbo', `quick label ${q.label}`);
    await backToLobby(page);
    assert(await page.isVisible('.lb-back'), "'Back to table' offered when a game can resume");
    noErrors(page, 'desktop dark quick play');
  });
  await page.context().close();
}

// B. phone, light: layout, touch targets, flows
{
  const page = await newPage({ viewport: PHONE, theme: 'light' });
  await check('phone light full: loads clean, sticky Sit down bar, 44 px targets', async () => {
    const n = await page.evaluate(() => window.lobbyHarness.BOTS.length);
    assert(n >= 40, `full catalogue loaded (${n} bots)`);
    await noOverflow(page, 'phone light');
    await cleanText(page, 'phone light');
    const bar = await page.$eval('.lb-sit', (e) => ({ pos: getComputedStyle(e).position, bottom: e.getBoundingClientRect().bottom }));
    assert(bar.pos === 'fixed' && Math.abs(bar.bottom - 844) <= 1, `sticky bar ${JSON.stringify(bar)}`);
    await shot(page, 'phone-light');
    const small = await page.evaluate(() => {
      const sel = 'button, select, [role="tab"], label.lb-seg-opt, label.lb-mode, label.lb-preset, label.lb-switch, label.lb-num, .lb-text, input[type="range"], summary';
      return [...document.querySelectorAll(sel)]
        .filter((e) => e.offsetParent !== null && !e.closest('.lb-sr') && !e.classList.contains('lb-link') && !e.classList.contains('bp-info'))
        .map((e) => ({ e, r: e.getBoundingClientRect() }))
        .filter(({ r }) => r.width > 0 && (r.height < 43.5 || r.width < 30))
        .map(({ e, r }) => `${e.tagName.toLowerCase()}.${[...e.classList].join('.')} ${Math.round(r.width)}x${Math.round(r.height)}`);
    });
    assert(!small.length, `touch targets under 44 px: ${small.slice(0, 8).join(', ')}`);
    await page.setViewportSize({ width: PHONE.width, height: 4000 });
    await page.waitForTimeout(150);
    await shot(page, 'phone-light-full');
    await page.setViewportSize(PHONE);
    noErrors(page, 'phone light load');
  });

  await modeMatrix(page, 'phone light full');

  await check('phone light full: picker sheet + builder full screen + My bots', async () => {
    await page.click('[data-mode="cash"]');
    await page.click('.lb-seg-size [data-value="9"]');
    await openPicker(page, 'seat-4');
    const sheet = await page.$eval('.bp-drawer', (e) => e.getBoundingClientRect());
    assert(Math.abs(sheet.bottom - 844) <= 1 && sheet.width === 390, `bottom sheet ${JSON.stringify(sheet)}`);
    const small = await page.evaluate(() =>
      [...document.querySelectorAll('.bp-drawer button, .bp-drawer input:not([type=checkbox]), .bp-drawer label.bp-pin')]
        .filter((e) => e.offsetParent !== null && !e.classList.contains('bp-info'))
        .map((e) => ({ e, r: e.getBoundingClientRect() }))
        .filter(({ r }) => r.height < 43.5)
        .map(({ e, r }) => `${e.tagName.toLowerCase()}.${[...e.classList].join('.')} ${Math.round(r.height)}`),
    );
    assert(!small.length, `picker touch targets under 44 px: ${small.slice(0, 8).join(', ')}`);
    await page.fill('.bp-search-input', 'maniac');
    const hits = (await page.$$('.bp-card')).length;
    assert(hits >= 1, 'search on phone');
    await page.fill('.bp-search-input', '');
    await noOverflow(page, 'picker phone');
    await cleanText(page, 'picker phone');
    await shot(page, 'picker-phone');
    await page.click('.bp-card:nth-child(2) [data-action="copy"]');
    await page.waitForSelector('.bb-dialog');
    const dlg = await page.$eval('.bb-dialog', (e) => e.getBoundingClientRect());
    assert(dlg.width === 390 && dlg.height === 844, `builder full screen ${dlg.width}x${dlg.height}`);
    await noOverflow(page, 'builder phone');
    await cleanText(page, 'builder phone');
    await shot(page, 'builder-phone');
    await page.fill('.bb-input', 'Phone Bot');
    await page.click('.bb-dialog [data-action="save-seat"]');
    await page.waitForSelector('.bb-dialog', { state: 'detached' });
    await closedPicker(page);
    assert((await seatName(page, 'seat-4')) === 'Phone Bot', 'Save & use seats the new bot');
    const data = await sitDown(page);
    const seat = data.session.seats.find((s) => s.name === 'Phone Bot');
    assert(seat && seat.bot && seat.bot.base === seat.botId && Object.keys(seat.bot.params).length >= 10, 'custom seat cfg with the full parameter set');
    await backToLobby(page);
    noErrors(page, 'phone flows');
  });

  await check('phone light full: drill and watch screens', async () => {
    await page.click('[data-mode="drill"]');
    await page.evaluate(() => document.querySelector('.lb-sec-stakes').scrollIntoView());
    await shot(page, 'drill-phone');
    await page.click('[data-mode="watch"]');
    await page.click('[data-row="watchformat"] [data-value="cash"]');
    await page.click('.lb-seg-size [data-value="9"]');
    await page.evaluate(() => document.querySelector('.lb-preview').scrollIntoView());
    await noOverflow(page, 'watch phone');
    await shot(page, 'watch-phone');
    noErrors(page, 'phone drill/watch');
  });
  await page.context().close();
}

// C. the other theme and size combinations (one with reduced motion): load, layout, screenshots
for (const cfg of [
  { viewport: DESKTOP, theme: 'light', name: 'desktop-light' },
  { viewport: DESKTOP, theme: 'dark', name: 'desktop-dark-full' },
  { viewport: PHONE, theme: 'dark', name: 'phone-dark' },
  { viewport: PHONE, theme: 'dark', name: 'phone-dark-full', reducedMotion: 'reduce' },
]) {
  const page = await newPage(cfg);
  await check(`${cfg.name}: loads clean, every size renders, picker opens`, async () => {
    const nBots = await page.evaluate(() => window.lobbyHarness.BOTS.length);
    assert(nBots >= 40, `full catalogue loaded (${nBots} bots)`);
    await noOverflow(page, cfg.name);
    await cleanText(page, cfg.name);
    await shot(page, cfg.name);
    for (const n of [2, 3, 4, 5, 6, 7, 8, 9]) {
      await page.click(`.lb-seg-size [data-value="${n}"]`);
      const seats = (await page.$$('.lb-seat')).length;
      assert(seats === n, `size ${n}: preview shows ${seats} seats`);
      // seats must not overlap each other in the preview
      const overlap = await page.$$eval('.lb-seat', (els) => {
        const rs = els.map((e) => e.querySelector('.lb-seat-av').getBoundingClientRect());
        for (let i = 0; i < rs.length; i++)
          for (let j = i + 1; j < rs.length; j++) {
            const a = rs[i];
            const b = rs[j];
            if (a.left < b.right - 2 && b.left < a.right - 2 && a.top < b.bottom - 2 && b.top < a.bottom - 2) return `${i}/${j}`;
          }
        return null;
      });
      assert(!overlap, `size ${n}: avatars overlap (${overlap})`);
    }
    if (cfg.name === 'desktop-dark-full') {
      await page.click('[data-mode="watch"]');
      await page.click('[data-preset="mystery"]');
      await shot(page, 'watch-mystery-desktop');
      await page.click('[data-mode="cash"]');
    }
    await openPicker(page, 'seat-1');
    await noOverflow(page, `${cfg.name} picker`);
    await cleanText(page, `${cfg.name} picker`);
    if (cfg.name !== 'phone-dark') await shot(page, `${cfg.name}-picker`);
    await page.keyboard.press('Escape');
    await closedPicker(page);
    noErrors(page, cfg.name);
  });
  await page.context().close();
}

// D. storage unavailable: everything still works (in-memory)
{
  const context = await browser.newContext({ viewport: DESKTOP });
  await context.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } });
  });
  const page = await context.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && page.errors.push(`console: ${m.text()}`));
  page.query = 'theme=dark';
  activePage = page;
  await check('storage blocked: lobby, builder and Sit down still work', async () => {
    await gotoLobby(page);
    await openPicker(page, 'seat-1');
    await page.click('[data-action="create"]');
    await page.waitForSelector('.bb-dialog');
    await page.click('.bb-dialog [data-action="save-seat"]');
    await page.waitForSelector('.bb-dialog', { state: 'detached' });
    await closedPicker(page);
    const data = await sitDown(page);
    assert(data.session.seats[2].bot, 'custom bot kept in memory and seated');
    noErrors(page, 'storage blocked');
  });
  await context.close();
}

await browser.close();
server.close();

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  (${r.ms} ms)${r.ok ? '' : `\n      ${r.error.replace(/\n/g, '\n      ')}`}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${SHOTS ? `; ${shots.length} screenshots in ${SHOTS}` : ''}`);
process.exit(failed.length ? 1 : 0);
