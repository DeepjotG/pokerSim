// Multiplayer over the network: a real server on a free port (scripts/serve.js startServer), Node's global
// WebSocket as the client, the HTTP API, the limits, and the static file server's path safety.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { startServer, publicPath } from '../scripts/serve.js';
import { originAllowed } from '../src/net/server.js';
import { PROTOCOL_VERSION, CLOSE, LIMITS } from '../src/net/protocol.js';
import { RNG } from '../src/core/rng.js';

const FORBIDDEN_KEYS = new Set(['reason', 'mix', 'tag', 'advice', 'grade', 'graded', 'seed', 'deck', 'rng', 'evRng']);

let server;
let port;
const logs = [];

before(async () => {
  // pace 0: no cosmetic delays, so the clients act far faster than people; the message rate limit is tested on its own
  server = await startServer(0, { host: '127.0.0.1', mp: { log: (...a) => logs.push(a.join(' ')), room: { pace: 0 }, pingInterval: 0, limits: { messagesPerWindow: 100_000 } } });
  port = server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

// ------------------------------------------------------------------ helpers

function request(path, { method = 'GET', headers = {}, body = null, p = port } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: p, path, method, headers: { Connection: 'close', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

const postJson = (path, obj, headers = {}, p = port) => request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof obj === 'string' ? obj : JSON.stringify(obj), p });

function upgrade(path, headers = {}, p = port) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: p,
      path,
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers },
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    req.on('response', (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', (e) => resolve(e.code));
    req.end();
  });
}

function waitFor(pred, ms = 30_000, what = 'condition') {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      let ok = false;
      try {
        ok = pred();
      } catch (err) {
        reject(err);
        return;
      }
      if (ok) resolve();
      else if (Date.now() - t0 > ms) reject(new Error(`timed out waiting for ${what}`));
      else setTimeout(tick, 5);
    };
    tick();
  });
}

function walk(x, path, fn) {
  if (Array.isArray(x)) x.forEach((v, i) => walk(v, `${path}[${i}]`, fn));
  else if (x && typeof x === 'object') {
    for (const [k, v] of Object.entries(x)) {
      const p = path ? `${path}.${k}` : k;
      fn(k, v, p);
      walk(v, p, fn);
    }
  }
}

/** A WebSocket player: joins, plays random legal actions, and checks what it receives against its seat. */
function player(name, { room, token = null, seed = 1, p = port, auto = true } = {}) {
  const rng = new RNG(seed);
  const ws = new WebSocket(`ws://127.0.0.1:${p}/ws`);
  const c = { name, ws, msgs: [], seat: -1, token, closed: null, violations: [], errors: [], lastHandEnd: null, gameOver: null, maxHandEnd: 0, auto };
  c.send = (m) => ws.send(JSON.stringify(m));
  const bad = (text) => c.violations.length < 10 && c.violations.push(`${name}: ${text}`);
  ws.onopen = () => {
    if (room) c.send({ t: 'hello', v: PROTOCOL_VERSION, room, ...(c.token ? { token: c.token } : {}) });
  };
  ws.onerror = () => {};
  ws.onclose = (e) => {
    c.closed = { code: e.code, reason: e.reason };
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    c.msgs.push(m);
    if (m.t === 'welcome') {
      c.seat = m.you.seat;
      if (m.you.token) c.token = m.you.token;
    }
    walk(m, '', (k, v, path) => {
      if (FORBIDDEN_KEYS.has(k)) bad(`forbidden key ${path} in ${m.t}`);
      if (k === 'token' && !(m.t === 'welcome' && path === 'you.token')) bad(`token in ${m.t}`);
      if (k === 'hole' && !(m.t === 'yourTurn' && path === 'view.hole')) bad(`hole cards in ${m.t} at ${path}`);
      if (k === 'heroHand' && v !== null) bad('hand label sent');
    });
    if (m.state) {
      const st = m.state;
      if (st.heroSeat !== c.seat) bad(`state for seat ${st.heroSeat}, I am ${c.seat}`);
      const live = st.seats.filter((x) => x.inHand && !x.folded).length;
      for (const x of st.seats) {
        if (!x.cards) continue;
        if (x.seat === c.seat) {
          if (x.cards[0] < 0) bad('own cards hidden');
        } else if (x.cards[0] >= 0 && !(st.result && st.result.showdown && x.inHand && !x.folded && live > 1)) bad(`saw seat ${x.seat}'s cards without a showdown`);
      }
    }
    if (m.t === 'handEnd') {
      const r = m.record.result;
      const shown = new Set(r && r.showdown ? Object.keys(r.scores).map(Number) : []);
      m.record.holes.forEach((h, i) => {
        if (h.length && i !== c.seat && !shown.has(i)) bad(`record shows seat ${i}'s cards`);
      });
      c.lastHandEnd = m;
      c.maxHandEnd = Math.max(c.maxHandEnd, m.record.number);
    }
    if (m.t === 'yourTurn' && m.view.seat !== c.seat) bad('yourTurn for another seat');
    if (m.t === 'gameOver') c.gameOver = m;
    if (m.t === 'needName') c.send({ t: 'join', name });
    if (m.t === 'yourTurn' && c.auto) {
      const L = m.legal;
      const r = rng.next();
      let action;
      if (r < 0.15) action = { type: L.toCall > 0 ? 'fold' : 'check' };
      else if (r < 0.7 || !L.canRaise) action = { type: L.toCall > 0 ? 'call' : 'check' };
      else if (r < 0.95) action = { type: 'raise', amount: Math.min(L.maxRaiseTo, L.minRaiseTo + rng.int(3) * m.view.bigBlind) };
      else action = { type: 'allin' };
      c.send({ t: 'act', turn: m.turn, action });
    }
    if (m.t === 'error') c.errors.push(m.code);
  };
  return c;
}

const TABLE = {
  name: 'Hana',
  cfg: { mode: 'cash', seats: [{ name: 'You', human: true }, { open: true }, { open: true }, { name: 'tag', botId: 'tag' }, { name: 'fish', botId: 'fish' }, { name: 'cb', botId: 'callbot' }], smallBlind: 1, bigBlind: 2, startingStack: 200 },
  options: { timer: 30 },
};

// ------------------------------------------------------------------ the tests

test('three players over WebSockets for 50+ hands: private views, and everyone agrees on the stacks', async () => {
  const res = await postJson('/api/rooms', TABLE);
  assert.equal(res.status, 201, res.text);
  const { room, token, seat } = res.json;
  assert.match(room, /^[A-HJKMNP-Z2-9]{6}$/);
  assert.match(token, /^[0-9a-f]{32}$/);
  assert.equal(seat, 0);
  assert.equal(res.json.v, PROTOCOL_VERSION);
  const info = await request(`/api/rooms/${room.toLowerCase()}`);
  assert.equal(info.status, 200);
  assert.deepEqual(info.json, { room, mode: 'cash', started: false, over: false, hostName: 'Hana', open: 2, players: 1, size: 6 });

  const host = player('Hana', { room, token, seed: 1 });
  await waitFor(() => host.seat === 0, 5000, 'host welcome');
  const ann = player('Ann', { room, seed: 2 });
  const bob = player('Bob', { room, seed: 3 });
  await waitFor(() => ann.seat > 0 && bob.seat > 0, 5000, 'guests seated');
  assert.notEqual(ann.seat, bob.seat);
  assert.equal(host.msgs.find((m) => m.t === 'welcome').you.coach, true, 'the host has the coach');
  assert.equal(ann.msgs.find((m) => m.t === 'welcome').you.coach, false, 'guests do not');
  host.send({ t: 'start' });
  await waitFor(() => host.maxHandEnd >= 50, 40_000, `50 hands (at ${host.maxHandEnd}; closed: ${JSON.stringify([host, ann, bob].map((c) => c.closed))})`);
  host.send({ t: 'pause', on: true });
  const R = server.mp.rooms.get(room);
  await waitFor(() => R.paused && R.session.isHandOver() && R._endedHand === R.session.hand.number, 20_000, 'the table to pause');
  const last = R.session.hand.number;
  const all = [host, ann, bob];
  await waitFor(() => all.every((c) => c.lastHandEnd && c.lastHandEnd.record.number === last), 10_000, 'every client to see the last hand');
  const stacks = (c) => c.lastHandEnd.state.seats.map((s) => s.stack);
  assert.deepEqual(stacks(ann), stacks(host));
  assert.deepEqual(stacks(bob), stacks(host));
  assert.deepEqual(stacks(host), R.session.game.players.map((p, i) => p.stack + R.seats[i].reserved), 'the server agrees');
  assert.ok(R.chipAudit().ok);
  for (const c of all) assert.deepEqual(c.violations, []);
  for (const c of all) assert.deepEqual(c.errors, [], `${c.name} got errors`);
  // the guests' views of a hand differ only in their own cards
  const handOf = (c) => c.msgs.filter((m) => m.t === 'hand' && !m.resume).at(-1).state;
  const hs = all.map(handOf);
  assert.equal(hs[0].handNumber, hs[1].handNumber);
  assert.ok(all.every((c, k) => hs[k].seats.filter((x) => x.cards && x.cards[0] >= 0).every((x) => x.seat === c.seat)), 'at the deal everyone sees only their own cards');

  host.send({ t: 'end' });
  await waitFor(() => all.every((c) => c.gameOver), 10_000, 'game over');
  assert.deepEqual(ann.gameOver.standings, host.gameOver.standings);
  assert.deepEqual(bob.gameOver.standings, host.gameOver.standings);
  assert.equal(host.gameOver.ended, true);
  assert.deepEqual(logs, []);
  for (const c of all) c.ws.close();
});

test('WebSocket upgrade: same origin only, /ws only; oversize frames close with 1009; bad hellos', async () => {
  assert.equal(await upgrade('/ws', { Origin: 'http://evil.example' }), 403);
  assert.equal(await upgrade('/ws', { Origin: `http://localhost:${port + 1}`, Host: `localhost:${port}` }), 403);
  assert.equal(await upgrade('/ws', { Origin: 'null' }), 403);
  assert.equal(await upgrade('/ws', { Origin: `http://127.0.0.1:${port}` }), 101);
  assert.equal(await upgrade('/ws'), 101, 'no Origin (not a browser): allowed');
  assert.equal(await upgrade('/socket'), 404);
  assert.equal(await upgrade('/ws', { 'Sec-WebSocket-Version': '8' }), 426);

  // a frame over 16 KiB
  const big = player('big', {});
  await waitFor(() => big.ws.readyState === 1, 5000, 'open');
  big.ws.send('x'.repeat(17 * 1024));
  await waitFor(() => big.closed, 5000, 'close');
  assert.equal(big.closed.code, CLOSE.TOO_BIG);

  // hello to a room that does not exist / with an old protocol version
  const lost = player('lost', { room: 'ZZZZZZ' });
  await waitFor(() => lost.closed, 5000, 'close');
  assert.equal(lost.closed.code, CLOSE.NO_ROOM);
  assert.equal(lost.msgs[0].code, 'no_room');
  const { json } = await postJson('/api/rooms', TABLE);
  const old = player('old', {});
  await waitFor(() => old.ws.readyState === 1, 5000, 'open');
  old.send({ t: 'hello', v: PROTOCOL_VERSION + 1, room: json.room });
  await waitFor(() => old.closed, 5000, 'close');
  assert.equal(old.closed.code, CLOSE.VERSION);
  // garbage before hello is answered, not fatal
  const g = player('garbage', {});
  await waitFor(() => g.ws.readyState === 1, 5000, 'open');
  g.ws.send('not json');
  g.send({ t: 'act', turn: 1, action: { type: 'fold' } });
  g.send({ t: 'hello', v: PROTOCOL_VERSION, room: json.room });
  await waitFor(() => g.msgs.some((m) => m.t === 'needName'), 5000, 'needName');
  assert.deepEqual(g.msgs.slice(0, 2).map((m) => m.code), ['bad_message', 'bad_message']);
  assert.equal(g.closed, null);
  g.ws.close();
});

test('HTTP API: create, look up, info; methods, content type, size, origin and cfg checks', async () => {
  const info = await request('/api/info');
  assert.equal(info.status, 200);
  assert.deepEqual(info.json, { version: PROTOCOL_VERSION, lan: false, urls: [] }, 'bound to 127.0.0.1: this computer only');
  assert.equal(info.headers['cache-control'], 'no-store');
  assert.match(info.headers['content-type'], /^application\/json/);
  assert.equal((await request('/api/rooms/ABCDEF')).json.error, 'no_room');
  assert.equal((await request('/api/rooms/ABCDEF')).status, 404);
  assert.equal((await request('/api/rooms/%E0%A4%A')).status, 404);
  assert.equal((await request('/api/nope')).status, 404);
  const put = await request('/api/rooms', { method: 'PUT' });
  assert.equal(put.status, 405);
  assert.equal(put.headers.allow, 'POST');
  assert.equal((await request('/api/info', { method: 'POST' })).status, 405);
  assert.equal((await request('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(TABLE) })).status, 415);
  assert.equal((await postJson('/api/rooms', '{"name":')).json.error, 'bad_json');
  const huge = await postJson('/api/rooms', JSON.stringify({ ...TABLE, pad: 'x'.repeat(70 * 1024) }));
  assert.equal(huge.status, 413);
  assert.equal((await postJson('/api/rooms', TABLE, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await postJson('/api/rooms', TABLE, { Origin: `http://127.0.0.1:${port}` })).status, 201);
  const noHost = await postJson('/api/rooms', { ...TABLE, cfg: { ...TABLE.cfg, seats: [{ open: true }, { name: 'tag', botId: 'tag' }] } });
  assert.equal(noHost.status, 400);
  assert.equal(noHost.json.error, 'bad_cfg');
  assert.equal((await postJson('/api/rooms', { ...TABLE, cfg: { ...TABLE.cfg, mode: 'pushfold' } })).status, 400);
  assert.equal((await postJson('/api/rooms', [1, 2, 3])).status, 400);
  // numbers are clamped, the seed is ignored, the host's name is cleaned
  const odd = await postJson('/api/rooms', { name: '‮Mallory\u0000', cfg: { ...TABLE.cfg, bigBlind: 1e12, smallBlind: -5, seed: 42 }, options: { timer: 999, guestCoach: 'yes' } });
  assert.equal(odd.status, 201);
  const room = server.mp.rooms.get(odd.json.room);
  assert.equal(room.hostName, 'Mallory');
  assert.equal(room.cfg.bigBlind, 1e6);
  assert.equal(room.cfg.smallBlind, 1);
  assert.equal(room.options.timer, 30);
  assert.equal(room.options.guestCoach, false);
  assert.ok(!('seed' in room.cfg));
  const head = await request(`/api/rooms/${odd.json.room}`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
});

test('static files: the app only; traversal, dotfiles and private folders refused; malformed URLs are 400', async () => {
  const ok = async (path, type) => {
    const r = await request(path);
    assert.equal(r.status, 200, path);
    assert.match(r.headers['content-type'], type, path);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    return r;
  };
  assert.match((await ok('/', /^text\/html/)).text, /<html/i);
  await ok('/index.html', /^text\/html/);
  await ok('/index.html?room=ABCDEF', /^text\/html/);
  await ok('/css/styles.css', /^text\/css/);
  await ok('/src/net/protocol.js', /^text\/javascript/);
  await ok('/src/ui/app.js', /^text\/javascript/);
  await ok('/dev/lobby.html', /^text\/html/);
  const head = await request('/index.html', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  const refused = {
    '/../package.json': 403,
    '/%2e%2e/package.json': 403,
    '/src/%2e%2e/%2e%2e/package.json': 403,
    '/src/../scripts/serve.js': 403,
    '/./index.html': 403,
    '/.git/config': 404,
    '/.git/HEAD': 404,
    '/src/.hidden': 404,
    '/%2egit/config': 404,
    '/.claude/settings.json': 404,
    '/scripts/serve.js': 404,
    '/tests/room.test.js': 404,
    '/node_modules/x/index.js': 404,
    '/src/node_modules/x.js': 404,
    '/package.json': 404,
    '/README.md': 404,
    '/css/': 404,
    '/src': 404,
    '/src/nope.js': 404,
    '/%E0%A4%A': 400,
    '/src/%ZZ': 400,
    '/src/..%5c..%5cpackage.json': 400,
    '/src/%00.js': 400,
  };
  for (const [path, status] of Object.entries(refused)) assert.equal((await request(path)).status, status, path);
  assert.equal((await request('/', { method: 'POST' })).status, 405);
  assert.equal((await request('/index.html', { method: 'DELETE' })).status, 405);
  assert.equal((await request('/index.html', { method: 'POST' })).headers.allow, 'GET, HEAD');
  // raw garbage on the socket gets a 400 and the server carries on
  const answer = await new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write('BLAH /\u0001 HTTP/9\r\n\r\n'));
    let got = '';
    s.on('data', (d) => (got += d));
    s.on('close', () => resolve(got));
    s.on('error', () => resolve(got));
  });
  assert.match(answer, /^HTTP\/1\.1 400/);
  assert.equal((await request('/index.html')).status, 200);
  // the path logic itself
  assert.equal(publicPath('/').file.endsWith('index.html'), true);
  assert.deepEqual(publicPath('relative'), { status: 400 });
  assert.deepEqual(publicPath('/src/../../etc/passwd'), { status: 403 });
  assert.deepEqual(publicPath('//etc/passwd'), { status: 404 });
});

test('limits: room creations per minute, sockets per IP, message rate, malformed messages, hello timeout, idle rooms', async () => {
  let fakeNow = Date.now();
  const s2 = await startServer(0, {
    host: '127.0.0.1',
    mp: { log: null, limits: { createsPerMinute: 3, socketsPerIp: 3, messagesPerWindow: 10, maxBadMessages: 3, maxRooms: 50 }, helloTimeoutMs: 300, pingInterval: 0, room: { now: () => fakeNow, pace: 0 } },
  });
  const p2 = s2.address().port;
  try {
    const codes = [];
    for (let i = 0; i < 4; i++) codes.push((await postJson('/api/rooms', TABLE, {}, p2)).status);
    assert.deepEqual(codes, [201, 201, 201, 429]);
    const [code] = [...s2.mp.rooms.keys()];
    // sockets per IP
    const a = player('a', { room: code, p: p2, auto: false });
    const b = player('b', { room: code, p: p2, auto: false });
    const c = player('c', { room: code, p: p2, auto: false });
    await waitFor(() => [a, b, c].every((x) => x.msgs.length > 0), 5000, 'three sockets');
    assert.equal(await upgrade('/ws', {}, p2), 429, 'a fourth socket from the same address');
    // too many messages: error, then 1008
    for (let i = 0; i < 12; i++) a.send({ t: 'sitOut', on: true });
    await waitFor(() => a.closed, 5000, 'rate limit close');
    assert.equal(a.closed.code, CLOSE.POLICY);
    assert.ok(a.msgs.some((m) => m.code === 'rate_limited'));
    // malformed messages: 1008 after the allowance
    for (let i = 0; i < 4; i++) b.ws.send('{"t":"nope"}');
    await waitFor(() => b.closed, 5000, 'bad message close');
    assert.equal(b.closed.code, CLOSE.POLICY);
    assert.equal(b.msgs.filter((m) => m.code === 'bad_message').length, 4);
    c.ws.close();
    await waitFor(() => s2.mp.stats().sockets === 0, 5000, 'sockets released');
    // no hello in time
    const quiet = player('quiet', { p: p2 });
    await waitFor(() => quiet.closed, 5000, 'hello timeout');
    assert.equal(quiet.closed.code, CLOSE.POLICY);
    // idle rooms are collected: 15 minutes after the last client left
    assert.equal((await request(`/api/rooms/${code}`, { p: p2 })).status, 200);
    fakeNow += 16 * 60_000;
    s2.mp.collect();
    assert.equal((await request(`/api/rooms/${code}`, { p: p2 })).status, 404);
    assert.equal(s2.mp.rooms.size, 0, 'every room was idle');
    // shutting down closes the open sockets
    const { json } = await postJson('/api/rooms', TABLE, { 'X-Forwarded-For': '1.2.3.4' }, p2).catch(() => ({ json: null }));
    assert.equal(json && json.error, 'rate_limited', 'forwarding headers are not trusted');
    const last = player('last', { p: p2 });
    await waitFor(() => last.ws.readyState === 1, 5000, 'open');
    await new Promise((resolve) => s2.close(resolve));
    await waitFor(() => last.closed, 5000, 'closed by the shutdown');
  } finally {
    if (s2.listening) await new Promise((resolve) => s2.close(resolve));
  }
});

test('room creation: a concurrent burst cannot beat the limits, and other addresses can still create tables', async () => {
  const s3 = await startServer(0, { host: '127.0.0.1', mp: { log: null, pingInterval: 0, room: { pace: 0 } } });
  const p3 = s3.address().port;
  const body = JSON.stringify(TABLE);
  // headers now, body 100 ms later (a slow uplink): every request is admitted before any body arrives
  const slowPost = (localAddress = '127.0.0.1') =>
    new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: p3, path: '/api/rooms', method: 'POST', localAddress, headers: { Connection: 'close', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', () => resolve('error'));
      req.flushHeaders();
      setTimeout(() => req.end(body), 100);
    });
  try {
    const codes = await Promise.all(Array.from({ length: 40 }, () => slowPost()));
    const created = codes.filter((c) => c === 201).length;
    assert.equal(created, LIMITS.roomsPerIp, `one address created ${created} tables`);
    assert.equal(codes.filter((c) => c === 429).length, 40 - LIMITS.roomsPerIp);
    assert.equal(s3.mp.rooms.size, LIMITS.roomsPerIp);
    // a refused request gives its per-minute slot back; a different address is unaffected
    assert.equal(await slowPost('127.0.0.2'), 201, 'another address can still create a table');
    // a table that never started closes 2 minutes after it was left empty; one that started waits 15
    const fresh = [...s3.mp.rooms.values()];
    for (const room of fresh) room.emptySince -= 2 * 60_000 + 1;
    s3.mp.collect();
    assert.equal(s3.mp.rooms.size, 0, 'abandoned, never-started tables are collected after 2 minutes');
    assert.equal(await slowPost(), 201, 'the address can create again once its tables are gone');
  } finally {
    await new Promise((resolve) => s3.close(resolve));
  }
});

test('originAllowed: exact scheme-host-port match with the Host header', () => {
  const req = (origin, host) => ({ headers: { ...(origin === undefined ? {} : { origin }), host } });
  assert.equal(originAllowed(req(undefined, 'a:1')), true);
  assert.equal(originAllowed(req('http://a:1', 'a:1')), true);
  assert.equal(originAllowed(req('https://a', 'a')), true);
  assert.equal(originAllowed(req('http://a', 'a:80')), true);
  assert.equal(originAllowed(req('http://A:1', 'a:1')), true);
  assert.equal(originAllowed(req('http://a:2', 'a:1')), false);
  assert.equal(originAllowed(req('http://b:1', 'a:1')), false);
  assert.equal(originAllowed(req('ftp://a:1', 'a:1')), false);
  assert.equal(originAllowed(req('null', 'a:1')), false);
  assert.equal(originAllowed(req('http://a:1', '')), false);
  assert.equal(originAllowed(req('not a url', 'a:1')), false);
});
