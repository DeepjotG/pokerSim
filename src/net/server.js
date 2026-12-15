// Multiplayer front door: the rooms registry, a small JSON API and the WebSocket endpoint, attached to an existing
// node:http server (scripts/serve.js). Zero dependencies.
//
//   const mp = attachMultiplayer(server, { room: { pace: 1 } });
//
//   POST /api/rooms          body {name, cfg, options} (JSON, <= 64 KiB) -> 201 {room, token, seat, v} | 4xx {error, text}
//   GET  /api/rooms/:code    -> 200 {room, mode, started, over, hostName, open, players, size} | 404
//   GET  /api/info           -> 200 {version, lan, urls}: protocol version, whether friends on the network can
//                               reach this server, and the LAN URLs it listens on
//   GET  /ws                 WebSocket upgrade (same origin only). First message: {t:'hello', v, room, token?}
//
// Limits (src/net/protocol.js LIMITS): rooms per server, WebSockets per IP, room creations per IP per minute,
// messages per socket per 10 s (excess: error, then close 1008), malformed messages per socket (close 1008),
// inbound frame size (close 1009), request body size (413). Rooms nobody uses are cleaned up. Handlers never throw:
// a bad request gets a JSON error, a broken socket is dropped, and the server keeps serving everyone else.

import { networkInterfaces } from 'node:os';
import { acceptUpgrade, rejectUpgrade } from './ws.js';
import { Room, randomRoomCode } from './room.js';
import { PROTOCOL_VERSION, LIMITS, CLOSE, ERRORS, sanitizeRoomRequest, normalizeRoomCode, validateClientMessage } from './protocol.js';

const JSON_HEADERS = Object.freeze({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });

/** http://<address>:<port> for every non-internal IPv4 address of this machine (private ranges first). */
export function lanUrls(port) {
  const out = [];
  let ifaces = {};
  try {
    ifaces = networkInterfaces();
  } catch {
    return out;
  }
  for (const list of Object.values(ifaces)) {
    for (const a of list || []) {
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (!v4 || a.internal || a.address.startsWith('169.254.')) continue;
      out.push(a.address);
    }
  }
  const rank = (ip) => (/^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  return [...new Set(out)].sort((a, b) => rank(a) - rank(b)).map((ip) => `http://${ip}:${port}`);
}

const isLoopback = (addr) => addr === '::1' || /^127\./.test(addr) || /^::ffff:127\./.test(addr);

/** What /api/info says about where this server can be reached. */
export function reachability(server) {
  const a = server && typeof server.address === 'function' ? server.address() : null;
  if (!a || typeof a !== 'object') return { lan: false, urls: [] };
  if (a.address === '0.0.0.0' || a.address === '::') {
    const urls = lanUrls(a.port);
    return { lan: urls.length > 0, urls };
  }
  if (isLoopback(a.address)) return { lan: false, urls: [] };
  const host = a.family === 'IPv6' || a.family === 6 ? `[${a.address}]` : a.address;
  return { lan: true, urls: [`http://${host}:${a.port}`] };
}

/** A browser's Origin (when it sends one) must be this very server: http(s)://<Host header>. */
export function originAllowed(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true; // not a browser page (curl, Node clients): nothing to protect
  if (typeof origin !== 'string' || origin === 'null') return false;
  let u;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = String(req.headers.host || '').toLowerCase();
  if (!host) return false;
  const withPort = (h, proto) => (/:\d+$/.test(h) || /^\[.*\]:\d+$/.test(h) ? h : `${h}:${proto === 'https:' ? 443 : 80}`);
  return withPort(u.host.toLowerCase(), u.protocol) === withPort(host, u.protocol);
}

function clientIp(req) {
  const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

function sendJson(req, res, status, obj, headers = {}) {
  try {
    if (res.headersSent) {
      res.end();
      return;
    }
    const body = JSON.stringify(obj);
    res.writeHead(status, { ...JSON_HEADERS, 'Content-Length': Buffer.byteLength(body), ...headers });
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    try {
      res.destroy();
    } catch {
      /* gone */
    }
  }
}

const fail = (req, res, status, error, text, headers) => sendJson(req, res, status, { error, text: text || ERRORS[error] || error }, headers);

/** Read a request body of at most `max` bytes (rejects with .status 413 / 408 / 400). */
function readBody(req, max, timeoutMs) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > max) {
      reject(Object.assign(new Error('The request is too large.'), { status: 413 }));
      return;
    }
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      finish(Object.assign(new Error('The request took too long.'), { status: 408 }));
      try {
        req.destroy();
      } catch {
        /* gone */
      }
    }, timeoutMs);
    if (timer.unref) timer.unref();
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > max) {
        finish(Object.assign(new Error('The request is too large.'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks)));
    req.on('error', () => finish(Object.assign(new Error('The request failed.'), { status: 400 })));
    req.on('close', () => finish(Object.assign(new Error('The request was cut off.'), { status: 400 })));
  });
}

/**
 * Add the multiplayer API and WebSocket endpoint to an http.Server. Existing 'request' listeners keep handling
 * everything outside /api/. Returns the registry { rooms, createRoom, close, stats } (also as server.mp).
 * @param {import('node:http').Server} server
 * @param {object} [opts]
 * @param {object} [opts.room]            extra Room options (tests: pace, createBot, scheduler, now, rng, log)
 * @param {Function|null} [opts.log]      error logger (default console.error; null = silent)
 * @param {object} [opts.limits]          overrides of protocol LIMITS (tests)
 * @param {number} [opts.gcIntervalMs]    how often idle rooms are looked for (default 60 s)
 * @param {number} [opts.helloTimeoutMs]  a socket must say hello within this (default 10 s)
 * @param {number} [opts.pingInterval]    WebSocket heartbeat (default 30 s; 0 = off)
 * @param {number} [opts.bodyTimeoutMs]   POST body deadline (default 10 s)
 */
export function attachMultiplayer(server, opts = {}) {
  const L = { ...LIMITS, ...(opts.limits || {}) };
  const log = opts.log === undefined ? (...a) => console.error('[multiplayer]', ...a) : opts.log || (() => {});
  const roomOpts = { log, ...(opts.room || {}) };
  const helloTimeoutMs = opts.helloTimeoutMs ?? 10_000;
  const pingInterval = opts.pingInterval ?? 30_000;
  const bodyTimeoutMs = opts.bodyTimeoutMs ?? 10_000;

  const rooms = new Map(); // code -> Room
  const sockets = new Set(); // per-socket state
  const perIp = new Map(); // ip -> open WebSockets
  const creations = new Map(); // ip -> timestamps of room creations in the last minute
  const pendingCreates = new Map(); // ip -> creations admitted but still reading their body
  let closed = false;
  let seq = 0;

  // ---------------------------------------------------------------- rooms

  /** Live (not finished) rooms created from `ip`, plus creations from it still reading their body. */
  function roomsOf(ip) {
    let n = pendingCreates.get(ip) || 0;
    for (const room of rooms.values()) if (room.creatorIp === ip && !room.destroyed && !room.over) n++;
    return n;
  }

  function createRoom(req, ip = null) {
    let code = null;
    for (let i = 0; i < 100 && !code; i++) {
      const c = randomRoomCode();
      if (!rooms.has(c)) code = c;
    }
    if (!code) throw new Error('no free room code');
    const room = new Room({
      code,
      cfg: req.cfg,
      options: req.options,
      hostName: req.hostName,
      ...roomOpts,
      onDestroy: () => {
        if (rooms.get(code) === room) rooms.delete(code);
      },
    });
    room.creatorIp = ip;
    rooms.set(code, room);
    return room;
  }

  function collect() {
    try {
      for (const room of [...rooms.values()]) if (room.expired()) room.destroy();
      const cutoff = Date.now() - 60_000;
      for (const [ip, list] of creations) {
        const keep = list.filter((t) => t > cutoff);
        if (keep.length) creations.set(ip, keep);
        else creations.delete(ip);
      }
    } catch (err) {
      log('room cleanup failed', err);
    }
  }
  const gc = setInterval(collect, opts.gcIntervalMs ?? 60_000);
  if (gc.unref) gc.unref();

  // ---------------------------------------------------------------- HTTP API

  async function createRoomRequest(req, res) {
    if (!originAllowed(req)) return fail(req, res, 403, 'forbidden', 'Rooms can only be created from this server’s own page.');
    const type = String(req.headers['content-type'] || '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    if (type !== 'application/json') return fail(req, res, 415, 'unsupported_media_type', 'Send JSON (Content-Type: application/json).');
    const ip = clientIp(req);
    const now = Date.now();
    const recent = (creations.get(ip) || []).filter((t) => t > now - 60_000);
    if (recent.length >= L.createsPerMinute) return fail(req, res, 429, 'rate_limited', 'Too many tables created: wait a minute.', { 'Retry-After': '60' });
    if (roomsOf(ip) >= L.roomsPerIp) return fail(req, res, 429, 'too_many_tables', 'You already have the most tables open: finish one, or wait a few minutes for empty ones to close.', { 'Retry-After': '120' });
    // Reserve the slot now, before any await, so concurrent requests from this address see it (no check-then-act race).
    recent.push(now);
    creations.set(ip, recent);
    pendingCreates.set(ip, (pendingCreates.get(ip) || 0) + 1);
    let created = false;
    try {
      let raw;
      try {
        raw = await readBody(req, L.maxBody, bodyTimeoutMs);
      } catch (err) {
        const status = err.status || 400;
        if (status === 413) req.resume(); // discard the rest; the connection closes after the answer
        return fail(req, res, status, status === 413 ? 'too_large' : 'bad_request', err.message, status === 413 ? { Connection: 'close' } : {});
      }
      let body;
      try {
        body = JSON.parse(raw.toString('utf8'));
      } catch {
        return fail(req, res, 400, 'bad_json', 'The request body is not valid JSON.');
      }
      if (closed) return fail(req, res, 503, 'closing', 'The server is shutting down.');
      if (rooms.size >= L.maxRooms) return fail(req, res, 503, 'too_many_rooms', 'The server has too many tables right now: try again later.');
      const r = sanitizeRoomRequest(body);
      if (!r.ok) return fail(req, res, 400, r.error || 'bad_cfg', r.text);
      const room = createRoom(r, ip);
      created = true;
      return sendJson(req, res, 201, { room: room.code, token: room.hostToken, seat: room.hostSeat, v: PROTOCOL_VERSION });
    } finally {
      const n = (pendingCreates.get(ip) || 1) - 1;
      if (n > 0) pendingCreates.set(ip, n);
      else pendingCreates.delete(ip);
      if (!created) {
        // a refused request gives its slot back (only created tables count toward the per-minute limit)
        const list = creations.get(ip);
        const i = list ? list.indexOf(now) : -1;
        if (i >= 0) list.splice(i, 1);
        if (list && !list.length) creations.delete(ip);
      }
    }
  }

  /** Returns true when the request was an API request (answered here). */
  function handleApi(req, res) {
    const url = String(req.url || '');
    if (url !== '/api' && !url.startsWith('/api/') && !url.startsWith('/api?')) return false;
    const path = url.split('?')[0];
    const method = req.method;
    if (path === '/api/rooms') {
      if (method !== 'POST') fail(req, res, 405, 'method_not_allowed', 'Use POST.', { Allow: 'POST' });
      else {
        createRoomRequest(req, res).catch((err) => {
          log('room creation failed', err);
          fail(req, res, 500, 'server_error', 'Something went wrong.');
        });
      }
      return true;
    }
    const m = /^\/api\/rooms\/([^/]{1,16})$/.exec(path);
    if (!m && path !== '/api/info') {
      fail(req, res, 404, 'not_found', 'Unknown API endpoint.');
      return true;
    }
    if (method !== 'GET' && method !== 'HEAD') {
      fail(req, res, 405, 'method_not_allowed', 'Use GET.', { Allow: 'GET, HEAD' });
      return true;
    }
    if (path === '/api/info') {
      sendJson(req, res, 200, { version: PROTOCOL_VERSION, ...reachability(server) });
      return true;
    }
    let code = null;
    try {
      code = normalizeRoomCode(decodeURIComponent(m[1]));
    } catch {
      code = null;
    }
    const room = code ? rooms.get(code) : null;
    if (!room || room.destroyed) fail(req, res, 404, 'no_room');
    else sendJson(req, res, 200, room.summary());
    return true;
  }

  const previous = server.listeners('request');
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    let handled = false;
    try {
      handled = handleApi(req, res);
    } catch (err) {
      log('API request failed', err);
      fail(req, res, 500, 'server_error', 'Something went wrong.');
      return;
    }
    if (handled) return;
    if (!previous.length) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    for (const fn of previous) fn.call(server, req, res);
  });

  // ---------------------------------------------------------------- WebSockets

  function sendTo(st, obj) {
    try {
      if (st.ws.readyState === 1) st.ws.send(JSON.stringify(obj));
    } catch (err) {
      log('send failed', err && err.message);
    }
  }

  function badMessage(st, text) {
    st.bad++;
    sendTo(st, { t: 'error', code: 'bad_message', text: text || ERRORS.bad_message });
    if (st.bad > L.maxBadMessages) st.ws.close(CLOSE.POLICY, 'Too many malformed messages');
  }

  function onText(st, text) {
    if (st.ws.readyState !== 1) return;
    const now = Date.now();
    if (now - st.windowStart >= L.messageWindowMs) {
      st.windowStart = now;
      st.count = 0;
    }
    st.count++;
    if (st.count > L.messagesPerWindow) {
      if (st.count === L.messagesPerWindow + 1) {
        sendTo(st, { t: 'error', code: 'rate_limited', text: ERRORS.rate_limited });
        st.ws.close(CLOSE.POLICY, 'Too many messages');
      }
      return;
    }
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return badMessage(st, 'Messages must be JSON.');
    }
    const v = validateClientMessage(msg);
    if (!v.ok) return badMessage(st, v.text);
    if (!st.room) {
      if (v.msg.t !== 'hello') return badMessage(st, 'Say hello first.');
      if (v.msg.v !== PROTOCOL_VERSION) {
        sendTo(st, { t: 'error', code: 'version', text: ERRORS.version });
        return st.ws.close(CLOSE.VERSION, 'Protocol version mismatch');
      }
      const room = rooms.get(v.msg.room);
      if (!room || room.destroyed || !room.addClient(st.conn)) {
        sendTo(st, { t: 'error', code: 'no_room', text: ERRORS.no_room });
        return st.ws.close(CLOSE.NO_ROOM, 'No such room');
      }
      st.room = room;
      clearTimeout(st.helloTimer);
    }
    st.room.onMessage(st.conn, v.msg);
  }

  function onSocket(ws, ip) {
    const id = `ws${++seq}`;
    perIp.set(ip, (perIp.get(ip) || 0) + 1);
    const st = { id, ip, ws, room: null, windowStart: Date.now(), count: 0, bad: 0, helloTimer: null, conn: null };
    st.conn = {
      id,
      ip,
      send: (obj) => sendTo(st, obj),
      close: (code, reason) => {
        try {
          ws.close(code, reason);
        } catch {
          ws.terminate();
        }
      },
    };
    sockets.add(st);
    st.helloTimer = setTimeout(() => {
      if (!st.room && ws.readyState === 1) {
        sendTo(st, { t: 'error', code: 'bad_message', text: 'Say hello first.' });
        ws.close(CLOSE.POLICY, 'No hello');
      }
    }, helloTimeoutMs);
    if (st.helloTimer.unref) st.helloTimer.unref();
    ws.on('message', (text) => {
      try {
        onText(st, text);
      } catch (err) {
        log('message failed', err);
      }
    });
    ws.on('error', () => {}); // the connection closes right after; 'close' cleans up
    ws.on('close', () => {
      try {
        clearTimeout(st.helloTimer);
        sockets.delete(st);
        const n = (perIp.get(ip) || 1) - 1;
        if (n > 0) perIp.set(ip, n);
        else perIp.delete(ip);
        if (st.room) st.room.removeClient(st.conn);
      } catch (err) {
        log('close failed', err);
      }
    });
  }

  function onUpgrade(req, socket, head) {
    try {
      socket.on('error', () => {});
      const path = String(req.url || '').split('?')[0];
      if (path !== '/ws') return rejectUpgrade(socket, 404, 'Not found');
      if (closed) return rejectUpgrade(socket, 503, 'The server is shutting down');
      if (!originAllowed(req)) return rejectUpgrade(socket, 403, 'Cross-origin WebSocket connections are not allowed');
      const ip = clientIp(req);
      if ((perIp.get(ip) || 0) >= L.socketsPerIp) return rejectUpgrade(socket, 429, 'Too many connections from your address');
      if (sockets.size >= L.maxSockets) return rejectUpgrade(socket, 503, 'The server is busy: try again later');
      const ws = acceptUpgrade(req, socket, head, { maxPayload: L.maxFrame, pingInterval });
      if (ws) onSocket(ws, ip);
    } catch (err) {
      log('upgrade failed', err);
      try {
        socket.destroy();
      } catch {
        /* gone */
      }
    }
  }
  server.on('upgrade', onUpgrade);

  // ---------------------------------------------------------------- shutdown

  function close() {
    if (closed) return;
    closed = true;
    clearInterval(gc);
    for (const room of [...rooms.values()]) {
      try {
        room.destroy();
      } catch (err) {
        log('room destroy failed', err);
      }
    }
    rooms.clear();
    for (const st of [...sockets]) {
      try {
        st.ws.close(CLOSE.GOING_AWAY, 'Server shutting down');
        st.ws.terminate();
      } catch {
        /* gone */
      }
    }
    sockets.clear();
  }

  const serverClose = server.close;
  server.close = function closeWithRooms(...args) {
    close();
    return serverClose.apply(this, args);
  };

  const mp = {
    rooms,
    createRoom: (body) => {
      const r = sanitizeRoomRequest(body);
      if (!r.ok) throw new Error(r.text);
      return createRoom(r);
    },
    collect,
    close,
    stats: () => ({ rooms: rooms.size, sockets: sockets.size, ips: perIp.size }),
  };
  server.mp = mp;
  return mp;
}
