// Multiplayer end-to-end check in headless Chromium: a host creates a table from the lobby, two friends join from
// the invite code (one on a phone), the host starts, everyone plays real hands with the dock buttons, then a guest
// leaves and the host ends the game.
//
// What it proves:
//   - guests get a plain poker table: no Coach & Stats, HUD, hint, hand-strength label, equity badges, glance line,
//     grade toasts or Review (absent from the page, not just hidden);
//   - nobody gets single-player controls at a shared table (undo, skip, next hand, speed, spectator buttons);
//   - the host's coach works (advice on the host's own turn, overlay opens);
//   - every WebSocket frame a guest receives: no other player's hole cards before a showdown or all-in, and no
//     coach material (advice, grades, bot reads);
//   - a friend at a table the host closes before its first hand is told so, once;
//   - hosting and keeping a seat work when the browser cannot save site data, and the seat token is in no address,
//     title, history entry, console line or friend's page;
//   - no console or page errors, and no visible 'NaN', 'undefined' or 'null'.
//
// Usage: npm run test:mp       SHOTS=/some/dir npm run test:mp   also saves screenshots.
// Exit code: 0 = all checks passed, 1 = a check failed, 2 = Playwright missing.

import { createRequire } from 'node:module';
import { startServer } from './serve.js';

const PORT = Number(process.env.PORT) || 8097;
const BASE = `http://localhost:${PORT}`;
const SHOTS = process.env.SHOTS || '';
const HANDS = Number(process.env.HANDS) || 5;
const BAD_TEXT = /\b(NaN|undefined|null)\b/;
const COACH_KEYS = /"(advice|grade|graded|botStates|reads|mood|evLoss)"\s*:|"coach"\s*:\s*true/;

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.error('ui-mp-check: Playwright is not installed (npm i -D playwright && npx playwright install chromium).');
  process.exit(2);
}

const results = [];
const errors = [];
const leaks = [];
let framesChecked = 0;

function check(cond, message) {
  if (!cond) throw new Error(message);
}

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const note = await fn();
    results.push({ name, ok: true });
    console.log(`  ok    ${name} (${Date.now() - t0} ms)${note ? ` · ${note}` : ''}`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`  FAIL  ${name} (${Date.now() - t0} ms): ${err.message}`);
  }
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/mp-${name}.png` }).catch(() => {});
}

/** Watch every frame a player receives: no hidden cards of others, no coach material. */
function watchFrames(page, tag, isGuest) {
  page.on('websocket', (ws) => {
    let you = -1;
    let canShow = false;
    ws.on('framereceived', ({ payload }) => {
      const text = typeof payload === 'string' ? payload : payload.toString('utf8');
      let m;
      try {
        m = JSON.parse(text);
      } catch {
        return;
      }
      framesChecked++;
      if (m.t === 'welcome') you = m.you.seat;
      if (isGuest && COACH_KEYS.test(text)) leaks.push(`[${tag}] coach material in a '${m.t}' frame`);
      const st = m.state;
      if (!st || !Array.isArray(st.seats)) return;
      if (m.t === 'hand') canShow = false;
      if (m.t === 'update' && (m.events || []).some((e) => e.type === 'allin-runout' || e.type === 'showdown')) canShow = true;
      if (st.result && st.result.showdown) canShow = true;
      if (m.t === 'hand' && m.resume && (st.result || st.allIn)) canShow = true;
      for (const s of st.seats) {
        if (s.seat === you || !Array.isArray(s.cards)) continue;
        if (s.cards.some((c) => c >= 0) && !canShow) leaks.push(`[${tag}] seat ${s.seat + 1}'s cards in a '${m.t}' frame (hand ${st.handNumber})`);
      }
    });
  });
}

async function newPlayer(browser, { tag, width, height, theme, mobile = false, guest }) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, colorScheme: theme, hasTouch: mobile, isMobile: mobile });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`[${tag}] page error: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`[${tag}] console: ${m.text()}`);
  });
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  watchFrames(page, tag, guest);
  return page;
}

const phase = (page) => page.evaluate(() => (window.pokerApp && window.pokerApp.controller ? window.pokerApp.controller.phase : null));

/** Act when it is this player's turn (check, else call; now and then a min-raise), with the real dock buttons. */
async function actIfTurn(page, k) {
  const ready = await page.evaluate(() => {
    const c = window.pokerApp && window.pokerApp.controller;
    const st = c && c.tableState();
    return !!(st && st.phase === 'hero' && st.legal);
  });
  if (!ready) return false;
  await page.waitForTimeout(360); // the dock ignores clicks for 300 ms after a decision appears
  const raise = k % 7 === 3 && (await page.locator('#act-raise:not([disabled])').count());
  const btn = page.locator(raise ? '#act-raise' : '#act-passive');
  if (!(await btn.isEnabled().catch(() => false))) return false;
  await btn.click();
  if (raise) {
    // desktop: the bet is armed, a second press sends it; phone: the sizing panel opens, the button sends it
    await page.waitForTimeout(120);
    if ((await phase(page)) === 'hero') await page.locator('#act-raise').click().catch(() => {});
  }
  return true;
}

async function visibleText(page) {
  return page.evaluate(() => document.body.innerText);
}

async function main() {
  const server = await startServer(PORT, { host: '127.0.0.1' });
  const browser = await chromium.launch();
  let host, ann, bob;
  let code = '';
  try {
    host = await newPlayer(browser, { tag: 'host', width: 1280, height: 800, theme: 'dark', guest: false });
    ann = await newPlayer(browser, { tag: 'ann', width: 390, height: 844, theme: 'light', mobile: true, guest: true });
    bob = await newPlayer(browser, { tag: 'bob', width: 1024, height: 768, theme: 'dark', guest: true });

    await step('host creates a table from the lobby', async () => {
      await host.goto(`${BASE}/`);
      await host.waitForSelector('.lb-sec-friends');
      await host.click('.lb-host-wrap > summary');
      await host.fill('#mp-host-name', 'Sam');
      await host.click('.lb-sec-friends .lb-seg-opt[data-value="2"]');
      await host.click('.lb-sec-friends .lb-seg-opt[data-value="15"]');
      await host.click('.lb-sec-friends .lb-seg-opt[data-value="fast"]');
      await host.click('#mp-create');
      await host.waitForURL(/\?room=[A-Z0-9]{6}$/, { timeout: 8000 });
      code = new URL(host.url()).searchParams.get('room');
      await host.waitForSelector('#mp-wait:not([hidden])');
      const shown = await host.textContent('.mp-code');
      check(shown === code, `the waiting room shows ${shown}, the URL has ${code}`);
      const link = await host.inputValue('#mp-link');
      check(link.endsWith(`/?room=${code}`), `invite link ${link}`);
      check((await host.getAttribute('#mp-start', 'aria-disabled')) === 'false', 'Start is enabled with bots seated');
      await shot(host, 'host-waiting');
      return `table ${code}, link ${link}`;
    });

    for (const [page, name] of [
      [ann, 'Ann'],
      [bob, 'Bob'],
    ]) {
      await step(`${name} joins with the code`, async () => {
        await page.goto(`${BASE}/?room=${code}`);
        await page.waitForSelector('#mp-name');
        await page.fill('#mp-name', name);
        await page.click('#mp-take-seat');
        await page.waitForSelector('#mp-wait:not([hidden])');
        const title = await page.textContent('#mp-wait-title');
        check(/Waiting for Sam to start/.test(title), `title: ${title}`);
        check((await page.locator('#mp-start').count()) === 0, 'a guest has no Start button');
        await shot(page, `${name.toLowerCase()}-waiting`);
      });
    }

    await step('host sees both friends and starts', async () => {
      await host.waitForFunction(() => document.querySelectorAll('.mp-seat[data-kind="human"]').length === 2, null, { timeout: 5000 });
      await host.click('#mp-start');
      for (const p of [host, ann, bob]) await p.waitForFunction(() => window.pokerApp.controller.tableState() !== null, null, { timeout: 10000 });
      for (const p of [host, ann, bob]) check(await p.locator('#mp-wait').isHidden(), 'the waiting card hides at the start');
    });

    await step('guests have no training layer (absent from the page)', async () => {
      const absent = ['#btn-coach', '#overlay', '#btn-hud', '#btn-hint', '.s-hud', '.s-strength', '.s-eq', '.glance-slot', '#review-hand', '.toast.grade'];
      const found = [];
      for (const [p, tag] of [
        [ann, 'ann'],
        [bob, 'bob'],
      ])
        for (const sel of absent) if ((await p.locator(sel).count()) > 0) found.push(`${tag} ${sel}`);
      check(!found.length, `present: ${found.join(', ')}`);
      return `${absent.length} selectors × 2 guests`;
    });

    await step('no single-player controls for anyone', async () => {
      const absent = ['#btn-undo', '#btn-skip', '#skip-hand', '#retry-hand', '#deal-next', '#btn-speed', '#spec-pause', '#spec-cards', '#spec-skip'];
      const found = [];
      for (const [p, tag] of [
        [host, 'host'],
        [ann, 'ann'],
        [bob, 'bob'],
      ])
        for (const sel of absent) if ((await p.locator(sel).count()) > 0) found.push(`${tag} ${sel}`);
      check(!found.length, `present: ${found.join(', ')}`);
      check((await host.locator('#btn-coach').count()) === 1, 'the host keeps Coach & Stats');
      check((await host.locator('#btn-pause').count()) === 1, 'the host keeps Pause');
      check((await ann.locator('#btn-pause').count()) === 0, 'guests have no Pause');
    });

    let hostAdvice = 0;
    let actions = 0;
    await step(`play ${HANDS} hands with the dock buttons`, async () => {
      const startHand = await host.evaluate(() => window.pokerApp.controller.tableState().handNumber);
      const deadline = Date.now() + 150_000;
      let k = 0;
      while (Date.now() < deadline) {
        const st = await host.evaluate(() => {
          const c = window.pokerApp.controller;
          const s = c.tableState();
          return { hand: s ? s.handNumber : 0, hero: c.phase === 'hero', advice: c.phase === 'hero' ? !!c.currentAdvice() : false };
        });
        if (st.hand - startHand >= HANDS) break;
        if (st.hero) {
          // the host's own coach: advice for the host's own decision (computed in the host's browser)
          for (let i = 0; i < 20 && !(await host.evaluate(() => !!window.pokerApp.controller.currentAdvice())); i++) await host.waitForTimeout(100);
          if (await host.evaluate(() => !!window.pokerApp.controller.currentAdvice())) hostAdvice++;
        }
        for (const p of [host, ann, bob]) if (await actIfTurn(p, k++)) actions++;
        await host.waitForTimeout(120);
      }
      const played = (await host.evaluate(() => window.pokerApp.controller.tableState().handNumber)) - startHand;
      check(played >= HANDS, `only ${played} hands in 150 s`);
      check(actions > 0, 'nobody acted');
      return `${played} hands, ${actions} button presses, host advice seen ${hostAdvice} times`;
    });

    await step('host coach gives advice and the overlay opens', async () => {
      check(hostAdvice > 0, 'no advice on any host turn');
      await host.keyboard.press('o');
      await host.waitForSelector('#overlay:not([hidden])', { timeout: 3000 });
      await shot(host, 'host-coach');
      await host.keyboard.press('o');
    });

    await step('host: every Coach & Stats tab works at a shared table', async () => {
      const tabs = ['spot', 'ranges', 'players', 'review', 'session'];
      const before = errors.length;
      await host.evaluate(() => window.pokerApp.overlay.open(true));
      for (const id of tabs) {
        await host.evaluate((t) => window.pokerApp.overlay.setTab(t), id);
        await host.waitForTimeout(400);
        const text = await host.evaluate(() => document.querySelector('#overlay').innerText);
        const m = BAD_TEXT.exec(text);
        check(!m, `${id}: "${m && text.slice(Math.max(0, m.index - 40), m.index + 20)}"`);
        if (id === 'players' || id === 'review') await shot(host, `host-tab-${id}`);
      }
      await host.evaluate(() => window.pokerApp.overlay.open(false));
      check(errors.length === before, errors.slice(before).join('; '));
      return `${tabs.length} tabs`;
    });

    await step('guest view: own cards only, no coach text', async () => {
      const st = await ann.evaluate(() => {
        const s = window.pokerApp.controller.tableState();
        return { hero: s.heroSeat, others: s.seats.filter((x) => !x.isHero && Array.isArray(x.cards) && x.cards.some((c) => c >= 0) && !(s.result && s.result.showdown)).length, heroHand: s.heroHand };
      });
      check(st.hero >= 0, 'Ann has a seat');
      check(st.heroHand === null, 'no hand-strength label computed for a guest');
      check(st.others === 0, `${st.others} other seats show cards outside a showdown`);
      await shot(ann, 'ann-table');
      await shot(bob, 'bob-table');
    });

    await step('no visible NaN / undefined / null', async () => {
      for (const [p, tag] of [
        [host, 'host'],
        [ann, 'ann'],
        [bob, 'bob'],
      ]) {
        const t = await visibleText(p);
        const m = BAD_TEXT.exec(t);
        check(!m, `${tag}: "${m && t.slice(Math.max(0, m.index - 40), m.index + 20)}"`);
      }
    });

    await step('Ann sits out, then comes back with the dock button', async () => {
      const mine = (page, key) => page.evaluate((k) => {
        const c = window.pokerApp.controller;
        return !!(c.info && c.you.seat >= 0 && c.info.seats[c.you.seat][k]);
      }, key);
      const playOn = async (until, ms, what) => {
        const deadline = Date.now() + ms;
        let k = 0;
        while (!(await until())) {
          check(Date.now() < deadline, what);
          for (const p of [host, ann, bob]) await actIfTurn(p, k++);
          await host.waitForTimeout(120);
        }
      };
      await ann.click('#btn-menu');
      check((await ann.textContent('#app-menu [data-id="sitout"] .mi-label')) === 'Sit out', 'the menu offers Sit out');
      await ann.click('#app-menu [data-id="sitout"]');
      await ann.waitForFunction(() => {
        const c = window.pokerApp.controller;
        return c.info.seats[c.you.seat].sittingOut;
      }, null, { timeout: 5000 });
      // she still plays the hand she is in; after it the dock says where she stands and offers the way back
      await playOn(() => ann.locator('#im-back').isVisible(), 60_000, 'no "I’m back" button in the dock within 60 s');
      const note = await ann.textContent('.away-row .dock-status');
      check(/sitting out/i.test(note), `dock note: ${note}`);
      await shot(ann, 'ann-sitting-out');
      const hn = await host.evaluate(() => window.pokerApp.controller.tableState().handNumber);
      await playOn(async () => (await host.evaluate(() => window.pokerApp.controller.tableState().handNumber)) > hn, 60_000, 'the table stopped while Ann sat out');
      check(await ann.locator('#im-back').isVisible(), 'the button stays while she sits out');
      check(!(await ann.evaluate(() => window.pokerApp.controller.tableState().heroInHand)), 'dealt in while sitting out');
      await ann.waitForTimeout(360);
      await ann.click('#im-back');
      await ann.waitForFunction(() => {
        const c = window.pokerApp.controller;
        return !c.info.seats[c.you.seat].sittingOut;
      }, null, { timeout: 5000 });
      await ann.waitForSelector('#im-back', { state: 'hidden', timeout: 3000 });
      check(!(await mine(ann, 'away')), 'still away after "I’m back"');
      // dealt in again (after the big blind reaches her, if she missed it)
      await playOn(() => ann.evaluate(() => {
        const s = window.pokerApp.controller.tableState();
        return !!(s && s.seats[s.heroSeat] && s.seats[s.heroSeat].inHand);
      }), 90_000, 'Ann was not dealt in again within 90 s');
      return `note "${note}"`;
    });

    await step('Sit & Go: an away player gets "I’m back" in the dock and the menu, and plays again', async () => {
      const kim = await newPlayer(browser, { tag: 'kim', width: 1100, height: 760, theme: 'light', guest: false });
      try {
        await kim.goto(`${BASE}/`);
        await kim.waitForSelector('.lb-sec-friends');
        await kim.click('[data-mode="sng"]');
        await kim.click('.lb-seg-size [data-value="4"]');
        await kim.click('.lb-host-wrap > summary');
        await kim.fill('#mp-host-name', 'Kim');
        await kim.click('.lb-sec-friends [aria-label="Seats for friends"] .lb-seg-opt[data-value="1"]');
        await kim.click('.lb-sec-friends [aria-label="Action timer"] .lb-seg-opt[data-value="15"]');
        await kim.click('.lb-sec-friends [aria-label="Bot speed"] .lb-seg-opt[data-value="fast"]');
        await kim.click('#mp-create');
        await kim.waitForURL(/\?room=[A-Z0-9]{6}$/, { timeout: 8000 });
        await kim.waitForSelector('#mp-wait:not([hidden])');
        await kim.click('#mp-start');
        // nobody took the friend's seat: the app asks before it starts without it
        await kim.click('.modal button:has-text("Start now")', { timeout: 5000 });
        await kim.waitForFunction(() => window.pokerApp.controller.tableState() !== null, null, { timeout: 10000 });
        check((await kim.evaluate(() => window.pokerApp.controller.info.mode)) === 'tournament', 'not a Sit & Go');
        await kim.click('#btn-menu');
        check(await kim.locator('#app-menu [data-id="sitout"]').isHidden(), 'a Sit & Go offers no "Sit out"');
        await kim.keyboard.press('Escape');
        // what the room does after two timeouts in a row: the player is away, her hands are checked or folded
        await kim.evaluate(() => window.pokerApp.controller.sitOut(true));
        await kim.waitForFunction(() => {
          const c = window.pokerApp.controller;
          return c.info.seats[c.you.seat].away;
        }, null, { timeout: 5000 });
        await kim.waitForSelector('#im-back', { state: 'visible', timeout: 5000 });
        const note = await kim.textContent('.away-row .dock-status');
        check(/You are away/.test(note), `dock note: ${note}`);
        await kim.click('#btn-menu');
        check(await kim.locator('#app-menu [data-id="sitout"]').isVisible(), 'the menu has no way back');
        check((await kim.textContent('#app-menu [data-id="sitout"] .mi-label')) === 'I’m back', 'menu label');
        await kim.keyboard.press('Escape');
        await shot(kim, 'kim-away');
        // the game goes on without her pressing anything
        const hn = await kim.evaluate(() => window.pokerApp.controller.tableState().handNumber);
        await kim.waitForFunction((n) => window.pokerApp.controller.tableState().handNumber > n, hn, { timeout: 60_000 });
        check((await kim.evaluate(() => window.pokerApp.controller.phase)) !== 'hero', 'an away player was asked to act');
        await kim.waitForTimeout(360);
        await kim.click('#im-back');
        await kim.waitForFunction(() => {
          const c = window.pokerApp.controller;
          return !c.info.seats[c.you.seat].away;
        }, null, { timeout: 5000 });
        await kim.waitForSelector('#im-back', { state: 'hidden', timeout: 3000 });
        // her own turn comes back to her, and the dock button plays it
        const deadline = Date.now() + 60_000;
        let acted = false;
        while (!acted) {
          check(Date.now() < deadline, 'no turn for Kim within 60 s of coming back');
          acted = await actIfTurn(kim, 0);
          await kim.waitForTimeout(120);
        }
        return `note "${note}"`;
      } finally {
        await kim.context().close().catch(() => {});
      }
    });

    await step('Bob leaves the table', async () => {
      await bob.click('#btn-menu');
      await bob.click('#app-menu [data-id="leave"]');
      await bob.waitForSelector('.modal .btn.primary, .modal button.primary', { timeout: 3000 });
      await bob.click('.modal-actions .btn.primary');
      await bob.waitForURL(`${BASE}/`, { timeout: 5000 });
      await host.waitForFunction(() => window.pokerApp.controller.info.seats.some((s) => s.leaving || (s.kind === 'open' && !s.name.includes('Bob'))), null, { timeout: 5000 });
    });

    await step('host ends the game: results for everyone', async () => {
      await host.click('#btn-menu');
      await host.click('#app-menu [data-id="end"]');
      await host.waitForSelector('.modal.confirm .btn.danger', { timeout: 3000 });
      await host.click('.modal.confirm .btn.danger');
      for (const p of [host, ann]) await p.waitForSelector('.modal.results', { timeout: 8000 });
      const hostTitle = await host.textContent('.modal.results h2');
      const annRows = await ann.locator('.modal.results table.standings tbody tr').count();
      check(/Game over/.test(hostTitle), `host title: ${hostTitle}`);
      check(annRows >= 4, `Ann's standings have ${annRows} rows`);
      check((await ann.locator('.modal.results .tile-label:text("Accuracy")').count()) === 0, 'no accuracy tile for a guest');
      await shot(host, 'host-results');
      await shot(ann, 'ann-results');
      return `${annRows} players in the standings`;
    });

    /** Lobby > Host a table for friends > Create table; resolves with the table code once the waiting room shows. */
    const createTable = async (page, name, { guestCoach = false } = {}) => {
      await page.goto(`${BASE}/`);
      await page.waitForSelector('.lb-sec-friends');
      await page.click('.lb-host-wrap > summary');
      await page.fill('#mp-host-name', name);
      if (guestCoach) await page.click('.lb-host label.lb-switch:has-text("Friends get their own private coach")');
      await page.waitForFunction(() => !document.querySelector('#mp-create').disabled, null, { timeout: 8000 });
      await page.click('#mp-create');
      await page.waitForSelector('#mp-wait:not([hidden])', { timeout: 10000 });
      return new URL(page.url()).searchParams.get('room');
    };
    const takeSeatAs = async (page, room, name) => {
      await page.goto(`${BASE}/?room=${room}`);
      await page.waitForSelector('#mp-name');
      await page.fill('#mp-name', name);
      await page.click('#mp-take-seat');
      await page.waitForSelector('#mp-wait:not([hidden])');
    };
    const toastTexts = (page) => page.evaluate(() => [...document.querySelectorAll('#toasts .toast .toast-text')].map((t) => t.textContent));

    await step('host closes a table before its first hand: a seated friend is told, once', async () => {
      const sam = await newPlayer(browser, { tag: 'host2', width: 1280, height: 800, theme: 'dark', guest: false });
      const cleo = await newPlayer(browser, { tag: 'cleo', width: 1024, height: 768, theme: 'dark', guest: true });
      try {
        // the title of every dialog either page opens, on whatever page it is at that moment
        const seen = { sam: [], cleo: [] };
        for (const [p, who] of [[sam, 'sam'], [cleo, 'cleo']]) {
          await p.exposeFunction('__dialogSeen', (title) => seen[who].push(title));
          await p.addInitScript(() => {
            new MutationObserver((list) => {
              for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1 && n.matches('.backdrop')) window.__dialogSeen(n.querySelector('h2').textContent);
            }).observe(document, { childList: true, subtree: true });
          });
        }
        const room = await createTable(sam, 'Sam');
        await takeSeatAs(cleo, room, 'Cleo');
        await sam.click('#mp-leave'); // the waiting room's 'Close table'
        await sam.waitForSelector('.modal.confirm .btn.danger', { timeout: 3000 });
        await sam.click('.modal.confirm .btn.danger');
        await sam.waitForURL(`${BASE}/`, { timeout: 5000 });
        // the friend: no waiting room, no game, no results sheet; the page says what happened and offers the way out
        await cleo.waitForSelector('.modal.confirm', { timeout: 5000 });
        const said = await cleo.evaluate(() => ({ title: document.querySelector('.modal.confirm h2').textContent, text: document.querySelector('.modal.confirm .confirm-text').textContent, buttons: [...document.querySelectorAll('.modal.confirm .modal-actions button')].map((b) => b.textContent) }));
        check(said.title === 'The host closed the table.', `dialog title: ${said.title}`);
        check(said.text === 'You can start or join another table from the lobby.' && said.buttons.join() === 'Stay here,Back to the lobby', `dialog: ${JSON.stringify(said)}`);
        check(await cleo.locator('#mp-wait').isHidden(), 'the waiting room should be gone');
        check(seen.sam.join('|') === 'Close this table?', `the host should only have confirmed the close: ${JSON.stringify(seen.sam)}`);
        await cleo.click('.modal.confirm .modal-actions button:has-text("Stay here")');
        await cleo.waitForSelector('.modal.confirm', { state: 'detached', timeout: 3000 });
        // a minute later the server closes the room (done here at once): the friend was told already, no second dialog
        server.mp.rooms.get(room).destroy();
        await cleo.waitForFunction(() => window.pokerApp.mp.net.status === 'closed', null, { timeout: 5000 });
        await cleo.waitForTimeout(500);
        check(seen.cleo.join('|') === 'The host closed the table.', `the friend's dialogs: ${JSON.stringify(seen.cleo)}`);
        // ... and the menu still leads out
        await cleo.click('#btn-menu');
        await cleo.click('#app-menu [data-id="leave"]');
        await cleo.waitForURL(`${BASE}/`, { timeout: 5000 });
        return `friend told once: '${said.title}'`;
      } finally {
        await sam.context().close();
        await cleo.context().close();
      }
    });

    await step('storage that cannot be written: hosting works, the token is in no address, seats survive a lost connection and a reload', async () => {
      /**
       * A player whose browser cannot write site data: 'blocked' = the browser blocks it (reading localStorage or
       * sessionStorage throws), 'quota' = every write fails, 'full' = only localStorage is full (sessionStorage works).
       */
      const noStorage = async (tag, guest, how) => {
        const page = await newPlayer(browser, { tag, width: 1280, height: 800, theme: 'dark', guest });
        page.said = []; // every console line, to check that the token is never logged
        page.on('console', (m) => page.said.push(m.text()));
        page.urls = []; // every address the tab had, lobby included (the browser's history keeps them all)
        page.on('framenavigated', (f) => f === page.mainFrame() && page.urls.push(f.url()));
        await page.addInitScript((how) => {
          if (how === 'blocked') {
            for (const k of ['localStorage', 'sessionStorage'])
              Object.defineProperty(window, k, {
                configurable: true,
                get() {
                  throw new DOMException('Access is denied for this document.', 'SecurityError');
                },
              });
          } else {
            const write = Storage.prototype.setItem;
            Storage.prototype.setItem = function (...a) {
              if (how === 'quota' || this === window.localStorage) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
              return write.apply(this, a);
            };
          }
          const Real = window.WebSocket;
          window.__sockets = [];
          window.WebSocket = class extends Real {
            constructor(...a) {
              super(...a);
              window.__sockets.push(this);
            }
          };
        }, how);
        return page;
      };
      const me = (page) => page.evaluate(() => ({ ...window.pokerApp.mp.you, kept: window.pokerApp.mp.seatKept, start: !!document.querySelector('#mp-start'), coachButton: !!document.querySelector('#btn-coach') }));
      const plain = (you) => ({ ...you, token: you.token ? '(set)' : null });
      /** Where the token must never be: an address the tab had, the title, the history entry, window.name, the page. */
      const nowhere = async (page, token, who) => {
        check(token && token.length >= 16, `${who}: no token to look for`);
        check(!page.urls.some((u) => u.includes('#') || u.includes(token)), `${who}: an address carried the token or a fragment: ${JSON.stringify(page.urls.map((u) => u.replace(token, '<token>')))}`);
        const where = await page.evaluate((t) => {
          const nav = performance.getEntriesByType('navigation').map((e) => e.name);
          return { address: location.href.includes(t) || nav.some((n) => n.includes(t)), title: document.title.includes(t), history: JSON.stringify(history.state ?? null).includes(t), name: window.name, page: document.documentElement.outerHTML.includes(t) };
        }, token);
        check(!where.address && !where.title && !where.history && where.name === '' && !where.page, `${who}: the token is left in ${JSON.stringify(where)}`);
        check(!page.said.some((line) => line.includes(token)), `${who}: a console line contains the token`);
      };
      const sam = await noStorage('host-blocked', false, 'blocked');
      const dee = await noStorage('dee-quota', true, 'quota');
      const eve = await noStorage('eve-blocked', false, 'blocked'); // gets her own coach at Tia's table: not a coach-less guest
      const tia = await noStorage('host-full', false, 'full');
      const copycat = await newPlayer(browser, { tag: 'copycat', width: 1024, height: 768, theme: 'dark', guest: true });
      try {
        // 1. site data blocked: the creator still arrives as the host (not on the join form of their own table)
        const room = await createTable(sam, 'Sam');
        const host = await me(sam);
        check(host.isHost && host.seat === 0 && host.start, `the creator should be the host with a Start button: ${JSON.stringify(plain(host))}`);
        check(host.kept === 'none', `nothing can be saved: the page itself keeps the seat, is '${host.kept}'`);
        check((await toastTexts(sam)).includes('Browser storage is unavailable: your seat is lost if you reload or leave this page.'), `the host should be told once what keeps the seat: ${JSON.stringify(await toastTexts(sam))}`);
        check(sam.url() === `${BASE}/?room=${room}` && (await sam.inputValue('#mp-link')).endsWith(`/?room=${room}`), 'the address and the invite link are the plain table link');
        await nowhere(sam, host.token, 'host');
        // a guest who opens the host's address gets the join form, not the host seat
        await copycat.goto(sam.url());
        await copycat.waitForSelector('#mp-name', { timeout: 10000 });
        check(!(await copycat.locator('#mp-start').count()), 'a guest with the host address has no Start button');
        // 2. a friend whose writes all fail keeps the seat when the connection drops
        await takeSeatAs(dee, room, 'Dee');
        const seat = (await me(dee)).seat;
        check(seat > 0, `Dee should be seated: ${seat}`);
        await dee.evaluate(() => window.__sockets[window.__sockets.length - 1].close());
        await dee.waitForFunction(() => window.__sockets.length >= 2 && window.pokerApp.mp.net.status === 'connected', null, { timeout: 10000 });
        const back = await me(dee);
        check(back.seat === seat && back.name === 'Dee', `after the reconnect Dee should have the same seat: ${JSON.stringify(plain(back))}`);
        check(await sam.evaluate((i) => window.pokerApp.mp.info.seats[i].connected && window.pokerApp.mp.info.seats[i].name === 'Dee', seat), 'the host should see Dee seated and online');
        // the host's connection drops too: still the host
        await sam.evaluate(() => window.__sockets[window.__sockets.length - 1].close());
        await sam.waitForFunction(() => window.__sockets.length >= 2 && window.pokerApp.mp.net.status === 'connected', null, { timeout: 10000 });
        check((await me(sam)).isHost && (await me(sam)).start, 'after a lost connection the creator should still be the host');
        // 3. the game starts; leaving such a seat is not sold as something to come back from
        await sam.click('#mp-start');
        for (const p of [sam, dee]) await p.waitForFunction(() => window.pokerApp.controller.tableState() !== null, null, { timeout: 10000 });
        await sam.click('#btn-menu');
        await sam.click('#app-menu [data-id="leave"]');
        await sam.waitForSelector('.modal.confirm', { timeout: 3000 });
        const leave = await sam.textContent('.modal.confirm .confirm-text');
        check(/This browser could not save your seat: leaving gives it up\.$/.test(leave) && !/on this device/.test(leave), `leave text: ${leave}`);
        await sam.click('.modal.confirm .modal-actions button:has-text("Stay")');
        await nowhere(sam, host.token, 'host at play');
        check(!dee.said.some((line) => line.includes(host.token)) && !(await dee.evaluate(() => document.documentElement.outerHTML)).includes(host.token), "the host token should be nowhere in a friend's page");
        // 4. only localStorage full: the tab keeps the seat (sessionStorage), and a reload keeps the host seat
        const room2 = await createTable(tia, 'Tia', { guestCoach: true });
        const t = await me(tia);
        check(t.isHost && t.start && t.kept === 'tab', `full localStorage: ${JSON.stringify(plain(t))}`);
        check((await toastTexts(tia)).includes('Browser storage is unavailable: your seat is kept in this tab only.'), `the host should be told that the tab keeps the seat: ${JSON.stringify(await toastTexts(tia))}`);
        await tia.reload();
        await tia.waitForSelector('#mp-wait:not([hidden])', { timeout: 10000 });
        check((await me(tia)).isHost && (await me(tia)).start, 'after a reload the creator should still be the host');
        await nowhere(tia, t.token, 'host with a full localStorage');
        // 5. site data blocked, a watcher takes a seat at a table where friends get the coach: the page reloads for its
        //    new role and must keep the seat (handed over in the tab, as from the lobby)
        await eve.goto(`${BASE}/?room=${room2}`);
        await eve.waitForSelector('#mp-watch');
        await eve.click('#mp-watch');
        await eve.waitForSelector('#mp-take:not([hidden])', { timeout: 10000 });
        check(!(await me(eve)).coachButton, 'a watcher has no coach');
        eve.removeAllListeners('dialog');
        eve.on('dialog', (d) => d.accept('Eve').catch(() => {})); // no saved name: the table asks for one
        const reloaded = eve.waitForEvent('load', { timeout: 10000 });
        await eve.click('#mp-take');
        await reloaded;
        check(await eve.evaluate(() => performance.getEntriesByType('navigation')[0].type === 'reload'), 'taking the seat should reload the page into the coach page');
        await eve.waitForFunction(() => window.pokerApp && window.pokerApp.mp && window.pokerApp.mp.you.seat >= 0, null, { timeout: 10000 });
        const e = await me(eve);
        check(e.seat > 0 && e.name === 'Eve' && e.coach && e.coachButton && e.kept === 'none', `after the reload Eve should be seated with her coach: ${JSON.stringify(plain(e))}`);
        await nowhere(eve, e.token, 'friend after the reload');
        return 'host seat handed over in the tab (blocked) and kept by sessionStorage (full); reconnects and the role reload keep the seats';
      } finally {
        for (const p of [sam, dee, eve, tia, copycat]) await p.context().close();
      }
    });

    await step('guest frames: no hidden cards, no coach material', async () => {
      check(framesChecked > 50, `only ${framesChecked} frames seen`);
      check(!leaks.length, leaks.slice(0, 5).join('; '));
      return `${framesChecked} frames checked`;
    });
  } finally {
    await browser.close().catch(() => {});
    await new Promise((r) => server.close(r));
  }
  const failed = results.filter((r) => !r.ok).length;
  if (errors.length) {
    console.log(`\n${errors.length} console/page errors:`);
    for (const e of errors.slice(0, 20)) console.log(`  ${e}`);
  }
  console.log(`\n${results.length - failed}/${results.length} steps passed, ${errors.length} console errors`);
  process.exit(failed || errors.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
