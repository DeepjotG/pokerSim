import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once, EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { acceptKey, acceptUpgrade, WebSocket as ServerSocket, isValidCloseCode } from '../src/net/ws.js';

// ------------------------------------------------------------------ helpers

/** Echo server: every text message is sent back. ?max=N sets maxPayload, ?ping=N the heartbeat interval. */
async function echoServer() {
  const events = [];
  const server = createServer((req, res) => res.writeHead(404).end());
  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url, 'http://x');
    const ws = acceptUpgrade(req, socket, head, {
      maxPayload: Number(u.searchParams.get('max')) || 1 << 20,
      pingInterval: Number(u.searchParams.get('ping')) || 0,
    });
    if (!ws) return;
    ws.on('message', (text) => {
      if (text === '__close__') ws.close(4001, 'server says bye');
      else ws.send(text);
    });
    ws.on('close', (code, reason) => events.push({ code, reason }));
    ws.on('error', () => {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port, events };
}

/** A hand-rolled client that speaks raw frames, so the tests can send anything (unmasked, oversized, broken). */
class RawClient {
  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.head = null;
    this.frames = [];
    this.ended = false;
    this.waiters = [];
    sock.on('data', (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this._parse();
    });
    sock.on('close', () => {
      this.ended = true;
      this._wake();
    });
    sock.on('error', () => {});
  }

  _wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  _parse() {
    if (this.head === null) {
      const i = this.buf.indexOf('\r\n\r\n');
      if (i < 0) return;
      this.head = this.buf.subarray(0, i).toString();
      this.buf = this.buf.subarray(i + 4);
      this._wake();
    }
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        len = Number(b.readBigUInt64BE(2));
        off = 10;
      }
      if (b.length < off + len) return;
      this.frames.push({ fin: !!(b[0] & 0x80), opcode: b[0] & 0x0f, masked: !!(b[1] & 0x80), lenBytes: off, payload: Buffer.from(b.subarray(off, off + len)) });
      this.buf = b.subarray(off + len);
      this._wake();
    }
  }

  async waitFor(pred, ms = 3000) {
    const t0 = Date.now();
    while (!pred()) {
      if (Date.now() - t0 > ms) throw new Error('timed out waiting');
      await new Promise((r) => {
        this.waiters.push(r);
        setTimeout(r, 50);
      });
    }
  }

  async nextFrame(ms = 3000) {
    await this.waitFor(() => this.frames.length > 0 || this.ended, ms);
    return this.frames.shift() || null;
  }

  /** Wait for the server's close frame: { code, reason } (null if the socket closed without one). */
  async closeFrame(ms = 3000) {
    for (;;) {
      const f = await this.nextFrame(ms);
      if (!f) return null;
      if (f.opcode === 0x8) return { code: f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1005, reason: f.payload.subarray(2).toString() };
    }
  }

  frame(opcode, payload = Buffer.alloc(0), { fin = true, mask = true, rsv = 0, len64 = null } = {}) {
    const p = Buffer.from(payload);
    const len = len64 === null ? p.length : len64;
    let header;
    if (len64 === null && len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len64 === null && len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = (fin ? 0x80 : 0) | rsv | opcode;
    if (!mask) return Buffer.concat([header, p]);
    header[1] |= 0x80;
    const key = randomBytes(4);
    const body = Buffer.alloc(p.length);
    for (let i = 0; i < p.length; i++) body[i] = p[i] ^ key[i & 3];
    return Buffer.concat([header, key, body]);
  }

  send(opcode, payload, opts) {
    this.sock.write(this.frame(opcode, payload, opts));
  }

  close() {
    this.sock.destroy();
  }
}

async function rawConnect(port, { path = '/', headers = {} } = {}) {
  const sock = connect(port, '127.0.0.1');
  await once(sock, 'connect');
  const c = new RawClient(sock);
  const key = headers['Sec-WebSocket-Key'] ?? randomBytes(16).toString('base64');
  const h = { Host: `127.0.0.1:${port}`, Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13', ...headers };
  const lines = Object.entries(h)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `${k}: ${v}`);
  sock.write(`GET ${path} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
  await c.waitFor(() => c.head !== null || c.ended);
  c.key = key;
  return c;
}

const text = (s) => Buffer.from(s, 'utf8');

// ------------------------------------------------------------------ tests

test('accept key: the RFC 6455 example', () => {
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  assert.ok(isValidCloseCode(1000) && isValidCloseCode(4001) && isValidCloseCode(3000));
  assert.ok(!isValidCloseCode(1005) && !isValidCloseCode(1006) && !isValidCloseCode(999) && !isValidCloseCode(5000) && !isValidCloseCode(1004));
});

test('handshake: 101 with the right accept key; bad requests are refused with HTTP errors', async () => {
  const { server, port } = await echoServer();
  try {
    const c = await rawConnect(port);
    assert.match(c.head, /^HTTP\/1\.1 101 /);
    assert.match(c.head, new RegExp(`Sec-WebSocket-Accept: ${acceptKey(c.key).replace(/[+/]/g, '\\$&')}`));
    c.close();
    const v8 = await rawConnect(port, { headers: { 'Sec-WebSocket-Version': '8' } });
    assert.match(v8.head, /^HTTP\/1\.1 426 /);
    assert.match(v8.head, /Sec-WebSocket-Version: 13/);
    const noKey = await rawConnect(port, { headers: { 'Sec-WebSocket-Key': null } });
    assert.match(noKey.head, /^HTTP\/1\.1 400 /);
    const badKey = await rawConnect(port, { headers: { 'Sec-WebSocket-Key': 'not-a-key' } });
    assert.match(badKey.head, /^HTTP\/1\.1 400 /);
    for (const x of [v8, noKey, badKey]) x.close();
  } finally {
    server.close();
  }
});

test('masked text frames of 0, 125, 126, 65535 and 65536 bytes are echoed with 7/16/64-bit lengths', async () => {
  const { server, port } = await echoServer();
  try {
    const c = await rawConnect(port);
    for (const n of [0, 125, 126, 65535, 65536]) {
      const msg = 'é'.repeat(Math.floor(n / 2)) + (n % 2 ? 'x' : ''); // multi-byte UTF-8, exactly n bytes
      assert.equal(Buffer.byteLength(msg), n);
      c.send(0x1, text(msg));
      const f = await c.nextFrame();
      assert.equal(f.opcode, 0x1);
      assert.equal(f.fin, true);
      assert.equal(f.masked, false, 'server frames are never masked');
      assert.equal(f.payload.length, n);
      assert.equal(f.payload.toString('utf8'), msg);
      assert.equal(f.lenBytes, n < 126 ? 2 : n < 65536 ? 4 : 10, `length encoding for ${n} bytes`);
    }
    c.close();
  } finally {
    server.close();
  }
});

test('fragmented messages are reassembled (with a ping in between); ping gets a pong with the same payload', async () => {
  const { server, port } = await echoServer();
  try {
    const c = await rawConnect(port);
    c.send(0x9, text('are you there'));
    const pong = await c.nextFrame();
    assert.equal(pong.opcode, 0xa);
    assert.equal(pong.payload.toString(), 'are you there');
    // "héllo wörld" split inside a multi-byte character
    const whole = text('héllo wörld');
    c.send(0x1, whole.subarray(0, 2), { fin: false });
    c.send(0x0, whole.subarray(2, 7), { fin: false });
    c.send(0x9, text('mid'));
    c.send(0x0, whole.subarray(7), { fin: true });
    const a = await c.nextFrame();
    assert.equal(a.opcode, 0xa, 'control frames may arrive between fragments');
    const b = await c.nextFrame();
    assert.equal(b.opcode, 0x1);
    assert.equal(b.payload.toString(), 'héllo wörld');
    c.close();
  } finally {
    server.close();
  }
});

test('close handshake: the server echoes the code and closes the TCP connection', async () => {
  const { server, port, events } = await echoServer();
  try {
    const c = await rawConnect(port);
    const p = Buffer.concat([Buffer.from([0x03, 0xe8]), text('bye')]);
    c.send(0x8, p);
    const cf = await c.closeFrame();
    assert.equal(cf.code, 1000);
    await c.waitFor(() => c.ended);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(events.at(-1), { code: 1000, reason: 'bye' });
    // server-initiated close
    const d = await rawConnect(port);
    d.send(0x1, text('__close__'));
    const sf = await d.closeFrame();
    assert.deepEqual(sf, { code: 4001, reason: 'server says bye' });
    d.send(0x8, Buffer.from([0x0f, 0xa1]));
    await d.waitFor(() => d.ended);
  } finally {
    server.close();
  }
});

test('protocol violations close with the RFC codes (1002, 1003, 1007, 1009)', async () => {
  const { server, port } = await echoServer();
  const cases = [
    ['unmasked frame', (c) => c.send(0x1, text('hi'), { mask: false }), 1002],
    ['reserved bits', (c) => c.send(0x1, text('hi'), { rsv: 0x40 }), 1002],
    ['unknown opcode', (c) => c.send(0x3, text('hi')), 1002],
    ['continuation without a start', (c) => c.send(0x0, text('hi')), 1002],
    ['new message inside a fragmented one', (c) => (c.send(0x1, text('a'), { fin: false }), c.send(0x1, text('b'))), 1002],
    ['fragmented control frame', (c) => c.send(0x9, text('x'), { fin: false }), 1002],
    ['oversized control frame', (c) => c.send(0x9, Buffer.alloc(126)), 1002],
    ['close with a reserved code', (c) => c.send(0x8, Buffer.from([0x03, 0xed])), 1002],
    ['close with a 1-byte payload', (c) => c.send(0x8, Buffer.from([0x03])), 1002],
    ['binary message', (c) => c.send(0x2, Buffer.from([1, 2, 3])), 1003],
    ['invalid UTF-8', (c) => c.send(0x1, Buffer.from([0x68, 0xff, 0xfe, 0x69])), 1007],
    ['invalid UTF-8 across fragments', (c) => (c.send(0x1, Buffer.from([0xe2, 0x82]), { fin: false }), c.send(0x0, Buffer.from([0x28]))), 1007],
  ];
  try {
    for (const [name, act, code] of cases) {
      const c = await rawConnect(port);
      act(c);
      const cf = await c.closeFrame();
      assert.ok(cf, `${name}: a close frame`);
      assert.equal(cf.code, code, name);
      await c.waitFor(() => c.ended);
    }
    // oversize: by payload, by a fragmented total, and by a huge 64-bit header (rejected before any payload)
    for (const [name, act] of [
      ['2000-byte message', (c) => c.send(0x1, Buffer.alloc(2000, 97))],
      ['fragments adding up', (c) => (c.send(0x1, Buffer.alloc(600, 97), { fin: false }), c.send(0x0, Buffer.alloc(600, 97)))],
      ['64-bit length of 2^40', (c) => c.sock.write(c.frame(0x1, Buffer.alloc(0), { len64: 2 ** 40 }))],
    ]) {
      const c = await rawConnect(port, { path: '/?max=1024' });
      act(c);
      const cf = await c.closeFrame();
      assert.equal(cf && cf.code, 1009, name);
      await c.waitFor(() => c.ended);
    }
    // 64-bit length with the most significant bit set is a protocol error
    const m = await rawConnect(port);
    const f = m.frame(0x1, Buffer.alloc(0), { len64: 0 });
    f[2] = 0x80;
    m.sock.write(f);
    assert.equal((await m.closeFrame()).code, 1002);
  } finally {
    server.close();
  }
});

test('heartbeat: a silent peer is terminated, a peer that answers pings stays', async () => {
  const { server, port, events } = await echoServer();
  try {
    const silent = await rawConnect(port, { path: '/?ping=60' });
    const first = await silent.nextFrame();
    assert.equal(first.opcode, 0x9, 'the server pings');
    await silent.waitFor(() => silent.ended, 2000);
    await silent.waitFor(() => events.length > 0, 2000);
    assert.equal(events.at(-1).code, 1006);

    const alive = await rawConnect(port, { path: '/?ping=60' });
    const t0 = Date.now();
    while (Date.now() - t0 < 400) {
      const f = await alive.nextFrame(1000);
      assert.ok(f, 'still connected');
      if (f.opcode === 0x9) alive.send(0xa, f.payload);
    }
    assert.equal(alive.ended, false);
    alive.close();
  } finally {
    server.close();
  }
});

test('interop with the global WebSocket client: unicode text both ways, application close codes', async () => {
  const { server, port } = await echoServer();
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
    await once(ws, 'open');
    const got = new Promise((r) => ws.addEventListener('message', (e) => r(e.data), { once: true }));
    ws.send('♠♥ ünïcödé 🂡');
    assert.equal(await got, '♠♥ ünïcödé 🂡');
    const closed = new Promise((r) => ws.addEventListener('close', (e) => r({ code: e.code, reason: e.reason })));
    ws.send('__close__');
    assert.deepEqual(await closed, { code: 4001, reason: 'server says bye' });
  } finally {
    server.close();
  }
});

test('backpressure guard: a peer that stops reading is dropped instead of buffering forever', () => {
  const sock = new EventEmitter();
  sock.writableLength = 0;
  sock.written = 0;
  sock.write = (b) => {
    sock.written += b.length;
    sock.writableLength += b.length; // nothing is ever flushed
    return false;
  };
  sock.end = () => {};
  sock.destroyed = false;
  sock.destroy = () => {
    sock.destroyed = true;
    queueMicrotask(() => sock.emit('close'));
  };
  const ws = new ServerSocket(sock, Buffer.alloc(0), { maxBuffered: 10_000, pingInterval: 0 });
  let closed = null;
  ws.on('close', (code) => (closed = code));
  let sent = 0;
  while (ws.send('x'.repeat(1000))) sent++;
  assert.ok(sent >= 9 && sent <= 10, `sent ${sent} before the guard tripped`);
  assert.equal(sock.destroyed, true);
  return new Promise((r) => setTimeout(r, 10)).then(() => assert.equal(closed, 1006));
});

test('a fragmented message may span at most 64 frames: empty-fragment floods close with 1009', async () => {
  const { server, port } = await echoServer();
  try {
    const ok = await rawConnect(port);
    ok.send(0x1, text('a'), { fin: false });
    for (let i = 0; i < 62; i++) ok.send(0x0, Buffer.alloc(0), { fin: false });
    ok.send(0x0, text('b'), { fin: true }); // 64 frames in all: accepted
    const echo = await ok.nextFrame();
    assert.equal(echo.opcode, 0x1);
    assert.equal(echo.payload.toString(), 'ab');
    ok.close();

    const bad = await rawConnect(port);
    bad.send(0x1, text('a'), { fin: false });
    for (let i = 0; i < 64; i++) bad.send(0x0, Buffer.alloc(0), { fin: false }); // the 65th frame trips the cap
    const closed = await bad.closeFrame();
    assert.equal(closed.code, 1009);
    await bad.waitFor(() => bad.ended);
  } finally {
    server.close();
  }
});

test('ping flood: more than 30 pings in 10 s closes with 1008 after answering the first 30', async () => {
  const { server, port } = await echoServer();
  try {
    const c = await rawConnect(port);
    for (let i = 0; i < 31; i++) c.send(0x9, text(`p${i}`));
    let pongs = 0;
    let close = null;
    for (;;) {
      const f = await c.nextFrame();
      if (!f) break;
      if (f.opcode === 0xa) pongs++;
      if (f.opcode === 0x8) {
        close = f.payload.readUInt16BE(0);
        break;
      }
    }
    assert.equal(pongs, 30);
    assert.equal(close, 1008);
  } finally {
    server.close();
  }
});

test('pongs count toward the unread-output guard: a peer that pings but never reads is dropped', async () => {
  const sock = new EventEmitter();
  sock.writableLength = 0;
  sock.write = (b) => {
    sock.writableLength += b.length; // nothing is ever flushed
    return false;
  };
  sock.end = () => {};
  sock.destroyed = false;
  sock.destroy = () => {
    sock.destroyed = true;
    queueMicrotask(() => sock.emit('close'));
  };
  const ws = new ServerSocket(sock, Buffer.alloc(0), { maxBuffered: 1000, maxPings: 1000, pingInterval: 0 });
  ws.on('error', () => {});
  const ping = RawClient.prototype.frame.call(null, 0x9, Buffer.alloc(125, 7));
  for (let i = 0; i < 50 && !sock.destroyed; i++) sock.emit('data', ping);
  assert.equal(sock.destroyed, true, 'the guard dropped the peer');
  assert.ok(sock.writableLength <= 1000 + 127, `buffered ${sock.writableLength} bytes`);
});
