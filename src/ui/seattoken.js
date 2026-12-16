// The seat token of a shared table: the secret the server gives a seated player (src/net/room.js), and the only thing
// that lets a browser come back to that seat (a lost connection, a reload, the host arriving from the lobby).
//
// It must not depend on localStorage alone: a full or blocked storage cannot be written, and a host without the token
// lands on the join form of their own table, which can then never start. So:
//   - the page keeps its own token in memory: a lost connection never needs storage;
//   - beyond the page it is kept in the first place that can be written: localStorage (this browser: a reload, other
//     tabs, later visits), else sessionStorage (this tab);
//   - when neither can be written, it is handed to the next page of this tab in window.name (the lobby sending the
//     host to the table, the table page reloading itself), and that page takes it out at once.
// Never in a URL: the browser's history keeps every address a tab opened, a fragment removed at once included. Never
// in the page title, the history entry or a log, and never sent to anyone but the server. No DOM access at import
// time: the window is a parameter, so Node tests run it.

import * as store from './store.js';

/** A token as the server issues it (randomToken: hex); anything else read back is ignored. */
const TOKEN = /^[0-9a-f]{16,64}$/;
const HANDOVER = 'pokersim-seat:'; // window.name while a token is being handed over
const HANDOVER_MS = 10_000; // a hand-over the next page did not take (the navigation was stopped) is dropped then
const key = (room) => `mp.${room}`;
const isToken = (t) => typeof t === 'string' && TOKEN.test(t);

/**
 * The seat token of this page at table `room`.
 *   get()       the token to say hello with: this page's own, else what this browser kept for the table
 *   set(token)  this page's seat; kept beyond the page in the first place that can be written
 *   clear()     the seat is given up (left, removed, table closed): forgotten everywhere
 *   kept        how far the seat is kept: 'device' (localStorage), 'tab' (sessionStorage: this tab only), 'none' (this
 *               page only: a reload loses it); null while this page has no seat
 */
export function seatKeeper(room) {
  const k = key(room);
  let token = null;
  let kept = null;
  const stored = () => [store.load(k, null), store.load(k, null, { session: true })].find(isToken) || null;
  return {
    get: () => token || stored(),
    set(t) {
      if (!isToken(t)) return;
      token = t;
      if (store.save(k, t)) {
        kept = 'device';
        store.remove(k, { session: true }); // left there when localStorage was full: stale now
      } else {
        store.remove(k); // an older token that could not be replaced must not win after a reload
        kept = store.save(k, t, { session: true }) ? 'tab' : 'none';
      }
    },
    clear() {
      token = null;
      kept = null;
      store.remove(k);
      store.remove(k, { session: true });
    },
    get kept() {
      return kept;
    },
  };
}

/**
 * Hand the token of a seat at `room` to the next page this tab opens (window.name outlives the page; it is no storage,
 * so it works when the browser blocks site data). That page takes it out at once (takeHandover). Returns false when it
 * could not be handed over.
 */
export function handOver(room, token, win = globalThis) {
  if (!isToken(token) || !room) return false;
  try {
    win.name = `${HANDOVER}${room}:${token}`;
  } catch {
    return false;
  }
  try {
    // the next page never came (the navigation was stopped): window.name would keep it for whatever opens next
    win.setTimeout(() => takeHandover(null, win), HANDOVER_MS);
  } catch {
    /* no timers (Node tests) */
  }
  return true;
}

/**
 * At load: the token handed to this page for table `room`, or null. A hand-over is taken out of window.name whether it
 * is for this table or not, so it never lasts beyond the next page; any other window.name is left alone.
 */
export function takeHandover(room, win = globalThis) {
  let name;
  try {
    name = String(win.name || '');
  } catch {
    return null;
  }
  if (!name.startsWith(HANDOVER)) return null;
  try {
    win.name = '';
  } catch {
    /* read-only: nothing more to do */
  }
  const m = /^([^:]*):([^:]*)$/.exec(name.slice(HANDOVER.length)); // ROOM:TOKEN, nothing else
  return m && typeof room === 'string' && m[1] === room.toUpperCase() && isToken(m[2]) ? m[2] : null;
}

/**
 * The lobby sends the host to table `room` (POST /api/rooms answered with the host's token): the token is saved for
 * the table page, or, when nothing can be saved, handed over in this tab. Returns the address to open: the plain table
 * link, never with the token.
 */
export function hostArrival(room, token, win = globalThis) {
  const seat = seatKeeper(room);
  seat.set(token);
  if (seat.kept === 'none') handOver(room, token, win);
  return `/?room=${room}`;
}
