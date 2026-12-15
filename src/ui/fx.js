// Table animation helpers: Web Animations API on transform/opacity only, FLIP flights of cards and chips on a
// separate fx layer, a speed factor (Instant = no animation) and reduced-motion handling.
//
// Every helper returns a Promise that resolves when the animation is over (or immediately when motion is off) and
// never throws: animations are cosmetic and must never stall the game loop. `finishAll()` jumps every running
// animation to its end state (Space = "skip the running animation").
//
//   configure({ animations: 'full'|'reduced'|'off', speed: 'realistic'|'normal'|'fast'|'instant' })
//   motion()                       -> 'full' | 'reduced' | 'off'   (prefers-reduced-motion caps it at 'reduced')
//   dur(ms)                        -> ms scaled by the speed factor
//   animate(el, keyframes, opts)   -> Promise
//   fly(fromEl|rect, toEl|rect, { node, duration, delay, easing, fade, scaleTo, layer }) -> Promise
//   floatText(anchorEl, text, { cls, layer, rise, duration }) -> Promise
//   pop(el), fadeIn(el), flipUp(cardEl, opts)

const SPEED_FACTOR = { realistic: 1.15, normal: 1, fast: 0.3, instant: 0, slow: 1.15, turbo: 0.12 };

let level = 'full';
let factor = 1;
let defaultLayer = null;
const running = new Set();
let mq = null;
try {
  mq = globalThis.matchMedia ? globalThis.matchMedia('(prefers-reduced-motion: reduce)') : null;
} catch {
  mq = null;
}

export function setLayer(layer) {
  defaultLayer = layer;
}

export function configure({ animations, speed } = {}) {
  if (animations) level = animations;
  if (speed) factor = SPEED_FACTOR[speed] ?? 1;
}

/** Effective motion level: 'full' | 'reduced' | 'off'. */
export function motion() {
  if (factor === 0 || level === 'off') return 'off';
  if (level === 'reduced' || (mq && mq.matches)) return 'reduced';
  return 'full';
}

export function speedFactor() {
  return factor;
}

/** Scale a duration (ms at Normal speed) to the current speed. */
export function dur(ms) {
  return Math.max(0, Math.round(ms * factor));
}

/** Animate `el` with the Web Animations API. Resolves on finish or cancel; never rejects. */
export function animate(el, keyframes, opts = {}) {
  if (!el || typeof el.animate !== 'function' || motion() === 'off') return Promise.resolve();
  let a;
  try {
    a = el.animate(keyframes, { fill: 'none', easing: 'ease-out', ...opts });
  } catch {
    return Promise.resolve();
  }
  running.add(a);
  return a.finished
    .catch(() => {})
    .then(() => {
      running.delete(a);
    });
}

/** Jump every running animation to its end (their completion handlers still run). */
export function finishAll() {
  for (const a of [...running]) {
    try {
      a.finish();
    } catch {
      try {
        a.cancel();
      } catch {
        /* ignore */
      }
    }
  }
}

export function cancelAll() {
  for (const a of [...running]) {
    try {
      a.cancel();
    } catch {
      /* ignore */
    }
  }
  running.clear();
}

export function busy() {
  return running.size > 0;
}

function rectOf(x) {
  if (!x) return null;
  if (typeof x.getBoundingClientRect === 'function') return x.getBoundingClientRect();
  return x;
}

/** Centre of a rect relative to the layer. */
function centreIn(layer, r) {
  const L = layer.getBoundingClientRect();
  return { x: r.left + r.width / 2 - L.left, y: r.top + r.height / 2 - L.top, w: r.width, h: r.height };
}

/**
 * FLIP flight: `node` (appended to the fx layer) travels from the centre of `from` to the centre of `to`.
 * Reduced motion: no travel, a short fade at the destination. Off: nothing.
 */
export function fly(from, to, { node, duration = 220, delay = 0, easing = 'cubic-bezier(.2,.7,.3,1)', fade = false, scaleTo = 1, layer = defaultLayer, rotate = 0 } = {}) {
  const m = motion();
  if (m === 'off' || !layer || !node) return Promise.resolve();
  const a = rectOf(from);
  const b = rectOf(to);
  if (!a || !b) return Promise.resolve();
  const p = centreIn(layer, a);
  const q = centreIn(layer, b);
  if (![p.x, p.y, q.x, q.y].every(Number.isFinite)) return Promise.resolve();
  layer.append(node);
  const nw = node.offsetWidth || 0;
  const nh = node.offsetHeight || 0;
  const d = dur(duration);
  const dl = dur(delay);
  if (m === 'reduced') {
    node.style.left = `${q.x - nw / 2}px`;
    node.style.top = `${q.y - nh / 2}px`;
    return animate(node, [{ opacity: 0 }, { opacity: fade ? 0 : 1 }], { duration: 120, delay: dl, fill: 'both' }).then(() => node.remove());
  }
  node.style.left = `${p.x - nw / 2}px`;
  node.style.top = `${p.y - nh / 2}px`;
  const dx = q.x - p.x;
  const dy = q.y - p.y;
  const frames = [
    { transform: 'translate(0px, 0px) scale(1) rotate(0deg)', opacity: 1 },
    { transform: `translate(${dx}px, ${dy}px) scale(${scaleTo}) rotate(${rotate}deg)`, opacity: fade ? 0 : 1 },
  ];
  return animate(node, frames, { duration: d, delay: dl, easing, fill: 'both' }).then(() => node.remove());
}

/** '+18.5 bb' floating up from an element. */
export function floatText(anchor, text, { cls = '', layer = defaultLayer, rise = 34, duration = 1100 } = {}) {
  if (!layer || !anchor || motion() === 'off') return Promise.resolve();
  const r = rectOf(anchor);
  if (!r) return Promise.resolve();
  const c = centreIn(layer, r);
  const n = document.createElement('div');
  n.className = `fx-float ${cls}`.trim();
  n.textContent = text;
  layer.append(n);
  n.style.left = `${c.x - n.offsetWidth / 2}px`;
  n.style.top = `${c.y - c.h / 2 - n.offsetHeight}px`;
  const reduced = motion() === 'reduced';
  const frames = reduced
    ? [{ opacity: 0 }, { opacity: 1, offset: 0.15 }, { opacity: 1, offset: 0.8 }, { opacity: 0 }]
    : [
        { transform: 'translateY(6px)', opacity: 0 },
        { transform: 'translateY(0px)', opacity: 1, offset: 0.15 },
        { transform: `translateY(${-rise}px)`, opacity: 1, offset: 0.75 },
        { transform: `translateY(${-rise - 8}px)`, opacity: 0 },
      ];
  return animate(n, frames, { duration: Math.max(500, dur(duration)), easing: 'ease-out', fill: 'both' }).then(() => n.remove());
}

/** Small scale pop (bubbles, tags). Uses the individual `scale` property, so a centring transform is kept. */
export function pop(el, { duration = 140 } = {}) {
  if (motion() !== 'full') return fadeIn(el);
  return animate(el, [{ scale: '0.6', opacity: 0 }, { scale: '1', opacity: 1 }], { duration: Math.max(1, dur(duration)), easing: 'cubic-bezier(.3,1.4,.5,1)' });
}

export function fadeIn(el, { duration = 120 } = {}) {
  if (motion() === 'off') return Promise.resolve();
  return animate(el, [{ opacity: 0 }, { opacity: 1 }], { duration: Math.max(60, dur(duration)) });
}

/** Turn a face-down card face-up (the caller already removed the .down class). */
export function flipUp(card, { duration = 200, delay = 0 } = {}) {
  const m = motion();
  if (m === 'off' || !card) return Promise.resolve();
  const inner = card.querySelector('.pc-in');
  if (!inner) return Promise.resolve();
  if (m === 'reduced') return animate(card, [{ opacity: 0.2 }, { opacity: 1 }], { duration: 120, delay: dur(delay), fill: 'backwards' });
  return animate(inner, [{ transform: 'rotateY(180deg)' }, { transform: 'rotateY(0deg)' }], { duration: Math.max(1, dur(duration)), delay: dur(delay), easing: 'cubic-bezier(.3,.6,.3,1)', fill: 'backwards' });
}
