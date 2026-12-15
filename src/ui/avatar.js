// Generated avatars: initials on a coloured disc (inline SVG; no emoji fonts or images needed).
// The ring colour shows the bot family (tier) when bot types are revealed; Mystery mode shows a neutral '?'.
// Colours come from CSS variables (--tier-<tier>) with fallbacks, so themes can restyle them.

const TIER_FALLBACK = {
  hero: '#f5f5f2',
  optimal: '#d4a017',
  strong: '#338ced',
  dynamic: '#9887ef',
  medium: '#00a888',
  weak: '#3fb950',
  gimmick: '#e24d8b',
  mystery: '#8a8f98',
};

const DISC = ['#3b4a6b', '#5b3b6b', '#3b6b5a', '#6b553b', '#6b3b45', '#3b5f6b', '#4f6b3b', '#6b3b62', '#46466b'];

function hash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  return h >>> 0;
}

export function initials(name) {
  const parts = String(name || '?').replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

/**
 * avatarEl({ name, key, tier, hero, hidden, size }) -> <span class="avatar"> containing an SVG.
 * key: stable id for the disc colour (bot id or seat name); tier: catalogue tier for the ring colour;
 * hidden: Mystery mode (neutral '?').
 */
export function avatarEl({ name = '?', key = '', tier = null, hero = false, hidden = false, size = 44 } = {}) {
  const ns = 'http://www.w3.org/2000/svg';
  const wrap = document.createElement('span');
  wrap.className = 'avatar';
  wrap.style.setProperty('--avatar-size', `${size}px`);
  const ringKey = hidden ? 'mystery' : hero ? 'hero' : tier || 'mystery';
  const ring = `var(--tier-${ringKey}, ${TIER_FALLBACK[ringKey] || TIER_FALLBACK.mystery})`;
  const disc = hidden ? '#4a4f56' : DISC[hash(String(key || name)) % DISC.length];
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 44 44');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  const c1 = document.createElementNS(ns, 'circle');
  c1.setAttribute('cx', '22');
  c1.setAttribute('cy', '22');
  c1.setAttribute('r', '20');
  c1.setAttribute('fill', disc);
  c1.setAttribute('stroke', ring);
  c1.setAttribute('stroke-width', '3');
  const t = document.createElementNS(ns, 'text');
  t.setAttribute('x', '22');
  t.setAttribute('y', '22');
  t.setAttribute('text-anchor', 'middle');
  t.setAttribute('dominant-baseline', 'central');
  t.setAttribute('font-size', hidden ? '20' : '16');
  t.setAttribute('font-weight', '700');
  t.setAttribute('font-family', 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif');
  t.setAttribute('fill', '#ffffff');
  t.textContent = hidden ? '?' : initials(name);
  svg.append(c1, t);
  wrap.append(svg);
  return wrap;
}
