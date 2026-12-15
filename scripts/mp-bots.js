// Headless multiplayer players, for trying a table without a room full of friends.
//
// Connects N random-acting players to a multiplayer room over the WebSocket protocol (Node 22+, built-in
// WebSocket). Each player takes an open seat (or watches when none is left), plays random legal actions and
// prints one line per finished hand.
//
//   join a table someone hosts in the browser (the code is in the invite link):
//     node scripts/mp-bots.js --url http://localhost:8080 --room ABC234 --players 2 --hands 50
//   create a cash table (2 bots), seat the players (the first one hosts) and start it:
//     node scripts/mp-bots.js --create --players 3 --hands 100
//
// Options
//   --url URL       the server (http(s):// or ws(s)://; default http://localhost:8080)
//   --room CODE     the room to join
//   --players N     players to connect (default 2)
//   --hands H       leave after H hands (default 50; 0 = stay until the game is over)
//   --create        create a table first (with --bots bots); the first player is the host and starts the game
//   --bots N        bots at a created table (default 2)
//   --tournament    create a Sit & Go instead of a cash game
//   --delay MS      thinking time per decision (default 400)
//   --seed N        seed of the players' random decisions
//   --quiet         print the summary only

import { PROTOCOL_VERSION } from '../src/net/protocol.js';
import { RNG, randomSeed } from '../src/core/rng.js';

const NAMES = ['Robo Ann', 'Robo Bob', 'Robo Cleo', 'Robo Dan', 'Robo Eve', 'Robo Fay', 'Robo Gil', 'Robo Hal', 'Robo Ivy'];
const BOT_IDS = ['tag', 'fish', 'lag', 'nit', 'station', 'maniac', 'abc', 'callbot'];

function parseArgs(argv) {
  const a = { url: 'http://localhost:8080', room: null, players: 2, hands: 50, create: false, bots: 2, tournament: false, delay: 400, seed: randomSeed(), quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${k} needs a value`);
      return argv[++i];
    };
    if (k === '--url') a.url = next();
    else if (k === '--room') a.room = next().toUpperCase();
    else if (k === '--players') a.players = Number(next());
    else if (k === '--hands') a.hands = Number(next());
    else if (k === '--create') a.create = true;
    else if (k === '--bots') a.bots = Number(next());
    else if (k === '--tournament') a.tournament = true;
    else if (k === '--delay') a.delay = Number(next());
    else if (k === '--seed') a.seed = Number(next()) >>> 0;
    else if (k === '--quiet') a.quiet = true;
    else if (k === '--help' || k === '-h') {
      a.help = true;
    } else throw new Error(`unknown option ${k}`);
  }
  if (!Number.isInteger(a.players) || a.players < 1 || a.players > 9) throw new Error('--players must be 1 to 9');
  if (!Number.isInteger(a.hands) || a.hands < 0) throw new Error('--hands must be 0 or more');
  if (!Number.isInteger(a.bots) || a.bots < 0 || a.players + a.bots > 9) throw new Error('--bots: at most 9 seats in all');
  if (!Number.isFinite(a.delay) || a.delay < 0) throw new Error('--delay must be 0 or more');
  if (!a.create && !a.room && !a.help) throw new Error('give --room CODE, or --create');
  return a;
}

function randomAction(L, view, rng) {
  const r = rng.next();
  if (r < 0.15) return { type: L.toCall > 0 ? 'fold' : 'check' };
  if (r < 0.7 || !L.canRaise) return { type: L.toCall > 0 ? 'call' : 'check' };
  if (r < 0.96) return { type: 'raise', amount: Math.min(L.maxRaiseTo, L.minRaiseTo + rng.int(4) * view.bigBlind) };
  return { type: 'allin' };
}

async function createRoom(httpBase, a) {
  const seats = [{ human: true }];
  for (let i = 1; i < a.players; i++) seats.push({ open: true });
  for (let i = 0; i < a.bots; i++) seats.push({ botId: BOT_IDS[i % BOT_IDS.length] });
  if (seats.length < 2 || !seats.some((s) => s.open)) seats.push({ open: true }); // a table needs a friend seat
  const cfg = a.tournament ? { mode: 'tournament', seats, startingStack: 1500, handsPerLevel: 8 } : { mode: 'cash', seats, smallBlind: 1, bigBlind: 2, startingStack: 200 };
  const res = await fetch(new URL('/api/rooms', httpBase), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: NAMES[0], cfg, options: { timer: 30 } }) });
  const body = await res.json().catch(() => ({}));
  if (res.status !== 201) throw new Error(`could not create a table: ${res.status} ${body.text || body.error || ''}`);
  return body;
}

/** One player. Resolves with its summary when its connection ends. */
function play(i, { wsUrl, room, token, a, say }) {
  const name = NAMES[i % NAMES.length];
  const rng = new RNG((a.seed + i * 7919) >>> 0);
  return new Promise((resolve) => {
    const me = { name, seat: -1, hands: 0, stack: null, started: false, done: false, leaving: false, errors: 0 };
    const ws = new WebSocket(wsUrl);
    const send = (m) => {
      if (ws.readyState === 1) ws.send(JSON.stringify(m));
    };
    const finish = (why) => {
      if (me.done) return;
      me.done = true;
      me.why = why;
      try {
        ws.close(1000, 'bye');
      } catch {
        /* closed */
      }
    };
    ws.onopen = () => send({ t: 'hello', v: PROTOCOL_VERSION, room, ...(token ? { token } : {}) });
    ws.onerror = () => {};
    ws.onclose = (e) => {
      if (!me.done) me.why = `connection closed (${e.code}${e.reason ? `: ${e.reason}` : ''})`;
      resolve(me);
    };
    ws.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      switch (m.t) {
        case 'needName':
          send({ t: 'join', name });
          break;
        case 'welcome':
          if (me.leaving) break; // after `leave` the server makes us a spectator: keep the seat for the summary
          me.seat = m.you.seat;
          say(`${name}: ${me.seat >= 0 ? `seat ${me.seat + 1}${m.you.isHost ? ' (host)' : ''}` : 'watching (no free seat)'}`);
          break;
        case 'room': {
          // the host starts the game once every player has a seat
          const info = m.info;
          const seated = info.seats.filter((s) => (s.kind === 'host' || s.kind === 'human') && s.connected).length;
          if (i === 0 && a.create && !info.started && !me.started && seated >= a.players) {
            me.started = true;
            send({ t: 'start' });
          }
          if (info.over) finish('the game is over');
          break;
        }
        case 'yourTurn': {
          const turn = m.turn;
          const action = randomAction(m.legal, m.view, rng);
          setTimeout(() => send({ t: 'act', turn, action }), a.delay * (0.5 + rng.next()));
          break;
        }
        case 'handEnd': {
          if (me.seat < 0 || me.leaving) break;
          const seat = m.state.seats[me.seat];
          me.stack = seat ? seat.stack : null;
          if (m.record.holes[me.seat] && m.record.holes[me.seat].length) {
            me.hands++;
            const net = m.record.result.net[me.seat];
            say(`${name}: hand ${m.record.number} ${net > 0 ? `won ${net}` : net < 0 ? `lost ${-net}` : 'even'}, stack ${me.stack}`);
          }
          if (a.hands > 0 && me.hands >= a.hands && !me.leaving) {
            me.leaving = true;
            send({ t: 'leave' });
            setTimeout(() => finish(`played ${me.hands} hands`), 200);
          }
          break;
        }
        case 'gameOver': {
          const mine = m.standings.find((x) => x.seat === me.seat);
          if (mine) me.place = mine.place;
          setTimeout(() => finish('the game is over'), 200);
          break;
        }
        case 'error':
          me.errors++;
          say(`${name}: ${m.code} ${m.text || ''}`);
          break;
        default:
      }
    };
  });
}

async function main() {
  let a;
  try {
    a = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${err.message}\nUsage: node scripts/mp-bots.js --url http://localhost:8080 (--room CODE | --create) [--players N] [--hands H]`);
    process.exit(2);
  }
  if (a.help) {
    console.log('Usage: node scripts/mp-bots.js --url http://localhost:8080 (--room CODE | --create [--bots N] [--tournament]) [--players N] [--hands H] [--delay MS] [--seed N] [--quiet]');
    return;
  }
  const say = a.quiet ? () => {} : (s) => console.log(s);
  const base = new URL(a.url);
  const httpBase = `${base.protocol === 'wss:' || base.protocol === 'https:' ? 'https:' : 'http:'}//${base.host}`;
  const wsUrl = `${httpBase.replace(/^http/, 'ws')}/ws`;
  let room = a.room;
  let hostToken = null;
  if (a.create) {
    const created = await createRoom(httpBase, a);
    room = created.room;
    hostToken = created.token;
    console.log(`Table ${room} created: ${httpBase}/?room=${room}`);
  }
  const runs = [];
  for (let i = 0; i < a.players; i++) {
    runs.push(play(i, { wsUrl, room, token: i === 0 ? hostToken : null, a, say }));
    await new Promise((r) => setTimeout(r, 150)); // seats are taken in order
  }
  const results = await Promise.all(runs);
  for (const r of results) console.log(`${r.name}: seat ${r.seat >= 0 ? r.seat + 1 : '-'}, ${r.hands} hands, stack ${r.stack ?? '-'}${r.place ? `, finished ${r.place}` : ''}${r.errors ? `, ${r.errors} errors` : ''} (${r.why})`);
}

main().catch((err) => {
  console.error(err && err.message ? err.message : err);
  process.exit(1);
});
