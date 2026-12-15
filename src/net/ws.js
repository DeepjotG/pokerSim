// Minimal server-side WebSocket (RFC 6455) on top of node:http's 'upgrade' event. Zero dependencies.
//
//   server.on('upgrade', (req, socket, head) => {
//     const ws = acceptUpgrade(req, socket, head, { maxPayload: 16 * 1024 });
//     if (!ws) return;                         // the request was answered with an HTTP error
//     ws.on('message', (text) => ws.send(text));
//     ws.on('close', (code, reason) => {});
//   });
//
// Supported: the opening handshake (version 13, no extensions, no subprotocols), text messages (UTF-8 checked with a
// fatal TextDecoder), fragmentation, 7/16/64-bit payload lengths, ping/pong, the closing handshake, a heartbeat
// (server pings; a peer that stays silent for a whole interval is terminated) and a backpressure guard (a peer that
// does not read is terminated instead of buffering without limit).
// Failures close the connection with the RFC codes: 1002 protocol error (unmasked frame, reserved bits, bad opcode,
// bad continuation, fragmented or oversized control frame, bad close payload), 1003 binary data (text only),
// 1007 invalid UTF-8, 1009 message too big.

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const CONNECTING = 0;
export const OPEN = 1;
export const CLOSING = 2;
export const CLOSED = 3;

const EMPTY = Buffer.alloc(0);
const STATUS_TEXT = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed', 426: 'Upgrade Required', 429: 'Too Many Requests', 503: 'Service Unavailable' };

/** Sec-WebSocket-Accept for a Sec-WebSocket-Key. */
export function acceptKey(key) {
  return createHash('sha1').update(String(key) + WS_GUID).digest('base64');
}

/** A Sec-WebSocket-Key must be the base64 encoding of 16 bytes. */
function validKey(key) {
  return typeof key === 'string' && /^[A-Za-z0-9+/]{21}[AQgw]==$/.test(key);
}

/** Close codes a peer may send (RFC 6455 7.4 + IANA registry). */
export function isValidCloseCode(code) {
  return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1014) || (code >= 3000 && code <= 4999);
}

/** Answer an upgrade request with an HTTP error and drop the socket. */
export function rejectUpgrade(socket, status, text = STATUS_TEXT[status] || 'Error', headers = {}) {
  try {
    const body = String(text);
    const extra = Object.entries(headers)
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join('');
    socket.on('error', () => {});
    socket.end(`HTTP/1.1 ${status} ${STATUS_TEXT[status] || 'Error'}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n${extra}\r\n${body}`);
    const t = setTimeout(() => socket.destroy(), 1000);
    if (t.unref) t.unref();
  } catch {
    socket.destroy();
  }
  return null;
}

/**
 * Complete the server side of the opening handshake. Returns a WebSocket, or null after answering an invalid
 * request with an HTTP error (400, 405, or 426 for an unsupported version).
 * @param {object} [opts] { maxPayload (bytes, default 16 KiB), pingInterval (ms, default 30000, 0 = off),
 *                          maxBuffered (bytes of unsent data before the peer is dropped, default 4 MiB),
 *                          maxFragments (frames one fragmented message may span, default 64),
 *                          maxPings (pings answered per 10 s before the peer is dropped, default 30),
 *                          closeTimeout (ms to wait for the peer's close frame, default 3000) }
 */
export function acceptUpgrade(req, socket, head, opts = {}) {
  if (req.method !== 'GET') return rejectUpgrade(socket, 405);
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  const connection = String(req.headers.connection || '')
    .toLowerCase()
    .split(',')
    .map((s) => s.trim());
  if (upgrade !== 'websocket' || !connection.includes('upgrade')) return rejectUpgrade(socket, 400, 'Expected a WebSocket upgrade');
  if (req.headers['sec-websocket-version'] !== '13') return rejectUpgrade(socket, 426, 'Unsupported WebSocket version', { 'Sec-WebSocket-Version': '13' });
  const key = req.headers['sec-websocket-key'];
  if (!validKey(key)) return rejectUpgrade(socket, 400, 'Invalid Sec-WebSocket-Key');
  try {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`);
  } catch {
    socket.destroy();
    return null;
  }
  return new WebSocket(socket, head, opts);
}

/** Truncate a close reason to at most `max` UTF-8 bytes without splitting a character. */
function reasonBytes(reason, max = 123) {
  let s = String(reason || '');
  let b = Buffer.from(s, 'utf8');
  while (b.length > max) {
    s = Array.from(s).slice(0, -1).join('');
    b = Buffer.from(s, 'utf8');
  }
  return b;
}

/**
 * One server-side WebSocket connection. Events: 'message' (text), 'close' (code, reason) — emitted exactly once —,
 * 'error' (err, informational: the connection closes right after). Never throws from socket callbacks.
 */
export class WebSocket extends EventEmitter {
  constructor(socket, head = EMPTY, { maxPayload = 16 * 1024, pingInterval = 30_000, maxBuffered = 4 * 1024 * 1024, maxFragments = 64, maxPings = 30, closeTimeout = 3000 } = {}) {
    super();
    this.socket = socket;
    this.readyState = OPEN;
    this.maxPayload = maxPayload;
    this.maxBuffered = maxBuffered;
    this.maxFragments = maxFragments; // bounds a fragmented message by frame count too (empty fragments cost memory)
    this.maxPings = maxPings;
    this._pings = { since: 0, n: 0 };
    this.closeTimeout = closeTimeout;
    this.closeCode = null;
    this.closeReason = '';
    this._buf = EMPTY;
    this._frag = null; // { opcode, parts, size } while a fragmented message is being received
    this._alive = true;
    this._failed = false; // we failed the connection: ignore whatever else arrives
    this._peerClosed = false; // the peer's close frame was received
    this._closeTimer = null;
    this._decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    try {
      socket.setNoDelay(true);
      socket.setTimeout(0);
      socket.setKeepAlive(true, 60_000);
    } catch {
      /* not a net.Socket (tests) */
    }
    socket.on('data', (d) => this._safe(() => this._onData(d)));
    socket.on('end', () => this._safe(() => socket.end()));
    socket.on('error', (err) => this._safe(() => this.emit('error', err)));
    socket.on('close', () => this._finalize());
    this._pingTimer = pingInterval > 0 ? setInterval(() => this._safe(() => this._heartbeat()), pingInterval) : null;
    if (this._pingTimer && this._pingTimer.unref) this._pingTimer.unref();
    if (head && head.length) this._safe(() => this._onData(head));
  }

  /** Send a text message. Returns false when the connection is not open (or was just dropped by the guard). */
  send(text) {
    if (this.readyState !== OPEN) return false;
    return this._sendFrame(0x1, Buffer.from(String(text), 'utf8'));
  }

  ping(payload = EMPTY) {
    if (this.readyState === OPEN) this._sendFrame(0x9, Buffer.from(payload).subarray(0, 125));
  }

  /** Start the closing handshake (the TCP connection is dropped if the peer does not answer in time). */
  close(code = 1000, reason = '') {
    if (this.readyState !== OPEN) return;
    this.readyState = CLOSING;
    const r = reasonBytes(reason);
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code, 0);
    r.copy(p, 2);
    this._sendFrame(0x8, p);
    this.closeCode = code;
    this.closeReason = String(reason || '');
    this._armCloseTimer();
  }

  /** Drop the connection immediately (no closing handshake). */
  terminate() {
    if (this.readyState === CLOSED) return;
    if (this.closeCode === null) this.closeCode = 1006;
    this.readyState = CLOSING;
    try {
      this.socket.destroy();
    } catch {
      /* already gone */
    }
  }

  // ---------------------------------------------------------------- internals

  _safe(fn) {
    try {
      fn();
    } catch (err) {
      // a broken listener or a malformed frame must never take the server down
      try {
        this.emit('error', err);
      } catch {
        /* no error listener problems either */
      }
      this.terminate();
    }
  }

  _armCloseTimer() {
    if (this._closeTimer) return;
    this._closeTimer = setTimeout(() => this.terminate(), this.closeTimeout);
    if (this._closeTimer.unref) this._closeTimer.unref();
  }

  _heartbeat() {
    if (this.readyState !== OPEN) return;
    if (!this._alive) {
      // nothing at all (not even a pong) since the last ping: the peer is gone
      this.closeCode = 1006;
      this.closeReason = 'heartbeat timeout';
      this.terminate();
      return;
    }
    this._alive = false;
    this._sendFrame(0x9, EMPTY);
  }

  _sendFrame(opcode, payload) {
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeUInt32BE(Math.floor(len / 0x100000000), 2);
      header.writeUInt32BE(len >>> 0, 6);
    }
    header[0] = 0x80 | opcode;
    try {
      this.socket.write(len ? Buffer.concat([header, payload]) : header);
    } catch {
      /* the socket is closing; 'close' follows */
      return false;
    }
    if (this.socket.writableLength > this.maxBuffered) {
      // the peer stopped reading (text, pongs or anything else piling up): drop it rather than buffering without
      // limit — it can reconnect and resume
      this._failed = true;
      this.terminate();
      return false;
    }
    return true;
  }

  /** Fail the connection: send a close frame with `code` and drop the TCP connection. */
  _fail(code, reason) {
    if (this.readyState === OPEN) {
      const r = reasonBytes(reason);
      const p = Buffer.alloc(2 + r.length);
      p.writeUInt16BE(code, 0);
      r.copy(p, 2);
      this._sendFrame(0x8, p);
      this.closeCode = code;
      this.closeReason = String(reason || '');
    }
    this.readyState = CLOSING;
    this._buf = EMPTY;
    this._frag = null;
    try {
      this.socket.end();
    } catch {
      /* ignore */
    }
    this._armCloseTimer();
    return false;
  }

  _onData(chunk) {
    if (this.readyState === CLOSED || this._failed || this._peerClosed) return;
    this._alive = true; // any byte proves the peer is alive
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    while (this._buf.length && !this._failed && !this._peerClosed && this._parseFrame());
  }

  /** Parse one frame from the buffer. Returns true when a frame was consumed and parsing may continue. */
  _parseFrame() {
    const b = this._buf;
    if (b.length < 2) return false;
    const fin = (b[0] & 0x80) !== 0;
    const rsv = b[0] & 0x70;
    const opcode = b[0] & 0x0f;
    const masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f;
    let off = 2;
    if (rsv) return this._failParse(1002, 'reserved bits set');
    const control = opcode >= 0x8;
    if (control) {
      if (opcode > 0xa) return this._failParse(1002, 'unknown opcode');
      if (!fin) return this._failParse(1002, 'fragmented control frame');
      if (len > 125) return this._failParse(1002, 'control frame too long');
    } else if (opcode > 0x2) return this._failParse(1002, 'unknown opcode');
    if (!masked) return this._failParse(1002, 'client frames must be masked');
    if (len === 126) {
      if (b.length < 4) return false;
      len = b.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (b.length < 10) return false;
      const hi = b.readUInt32BE(2);
      if (hi & 0x80000000) return this._failParse(1002, 'invalid payload length');
      len = hi * 0x100000000 + b.readUInt32BE(6);
      off = 10;
    }
    if (!control) {
      // reject before buffering the payload
      const pending = opcode === 0x0 && this._frag ? this._frag.size : 0;
      if (len > this.maxPayload || pending + len > this.maxPayload) return this._failParse(1009, 'message too big');
    }
    if (b.length < off + 4 + len) return false;
    const mask = b.subarray(off, off + 4);
    off += 4;
    const payload = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) payload[i] = b[off + i] ^ mask[i & 3];
    this._buf = b.length === off + len ? EMPTY : b.subarray(off + len);
    return this._onFrame(fin, opcode, payload);
  }

  _failParse(code, reason) {
    this._failed = true;
    return this._fail(code, reason);
  }

  _onFrame(fin, opcode, payload) {
    if (opcode === 0x8) return this._onCloseFrame(payload);
    if (opcode === 0x9) {
      const now = Date.now();
      if (now - this._pings.since > 10_000) this._pings = { since: now, n: 0 };
      if (++this._pings.n > this.maxPings) return this._failParse(1008, 'too many pings');
      if (this.readyState === OPEN) return this._sendFrame(0xa, payload); // pong with the same application data
      return true;
    }
    if (opcode === 0xa) return true; // pong: liveness is tracked on every byte received
    if (this.readyState !== OPEN) return true; // data after our close frame is ignored
    if (opcode === 0x0) {
      if (!this._frag) return this._failParse(1002, 'unexpected continuation frame');
      if (this._frag.parts.length >= this.maxFragments) return this._failParse(1009, 'message has too many fragments');
      this._frag.parts.push(payload);
      this._frag.size += payload.length;
      if (!fin) return true;
      const { opcode: op, parts } = this._frag;
      this._frag = null;
      return this._deliver(op, Buffer.concat(parts));
    }
    if (this._frag) return this._failParse(1002, 'expected a continuation frame');
    if (opcode === 0x2) return this._failParse(1003, 'binary messages are not supported');
    if (!fin) {
      this._frag = { opcode, parts: [payload], size: payload.length };
      return true;
    }
    return this._deliver(opcode, payload);
  }

  _deliver(opcode, payload) {
    let text;
    try {
      text = this._decoder.decode(payload);
    } catch {
      return this._failParse(1007, 'invalid UTF-8');
    }
    this.emit('message', text);
    // keep parsing after a listener closed the connection (the peer's close frame may already be buffered)
    return !this._failed && this.readyState !== CLOSED;
  }

  _onCloseFrame(payload) {
    let code = 1005;
    let reason = '';
    if (payload.length === 1) return this._failParse(1002, 'invalid close frame');
    if (payload.length >= 2) {
      code = payload.readUInt16BE(0);
      if (!isValidCloseCode(code)) return this._failParse(1002, 'invalid close code');
      try {
        reason = this._decoder.decode(payload.subarray(2));
      } catch {
        return this._failParse(1007, 'invalid UTF-8 in close reason');
      }
    }
    if (this.readyState === OPEN) {
      // the peer started the closing handshake: echo its status code
      this._sendFrame(0x8, code === 1005 ? EMPTY : payload.subarray(0, 2));
      this.closeCode = code;
      this.closeReason = reason;
    }
    this.readyState = CLOSING;
    this._peerClosed = true;
    this._buf = EMPTY;
    // the handshake is complete: the server closes the TCP connection first (RFC 6455 7.1.1)
    try {
      this.socket.end();
    } catch {
      /* ignore */
    }
    this._armCloseTimer();
    return false;
  }

  _finalize() {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    if (this._pingTimer) clearInterval(this._pingTimer);
    if (this._closeTimer) clearTimeout(this._closeTimer);
    this._pingTimer = null;
    this._closeTimer = null;
    this._buf = EMPTY;
    this._frag = null;
    const code = this.closeCode === null ? 1006 : this.closeCode;
    try {
      this.emit('close', code, this.closeReason || '');
    } catch {
      /* listeners must not break teardown */
    }
  }
}
