// PokerSim server: the app's files and multiplayer tables (src/net/server.js). Zero dependencies.
//
//   npm start       http://localhost:8080, reachable from this computer only (single player, or hosting through a tunnel)
//   npm run host    (node scripts/serve.js --lan) also reachable from your network: friends open the
//                   http://<your LAN address>:8080 it prints
//
// Environment: PORT (default 8080), HOST (default 127.0.0.1; 0.0.0.0 = every network interface).
// Only the app's public files are served (index.html, favicon, css/, src/, dev/): never dotfiles, .git,
// node_modules, scripts/ or tests/. Malformed URLs get 400, other methods than GET/HEAD get 405.

import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, realpath } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachMultiplayer, lanUrls } from '../src/net/server.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '');
const PORT = Number(process.env.PORT || 8080);
// --lan (npm run host): every network interface, so friends on the same network can join; works on every OS
const HOST = process.argv.includes('--lan') ? '0.0.0.0' : process.env.HOST || '127.0.0.1';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};
const PUBLIC_DIRS = new Set(['css', 'src', 'dev']);
const PUBLIC_FILES = /^(index\.html|favicon\.(ico|svg|png))$/;

/**
 * Map a request URL to a public file: { file } or { status } (400 malformed, 403 traversal, 404 not public).
 * Pure path logic (no file system access), exported for tests.
 */
export function publicPath(rawUrl) {
  const url = String(rawUrl || '');
  const pathname = url.split(/[?#]/)[0];
  if (!pathname.startsWith('/')) return { status: 400 };
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return { status: 400 };
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return { status: 400 };
  const parts = decoded.split('/').filter((p) => p !== '');
  if (parts.some((p) => p === '..' || p === '.')) return { status: 403 };
  if (parts.some((p) => p.startsWith('.') || p === 'node_modules')) return { status: 404 };
  if (!parts.length) parts.push('index.html');
  if (parts.length === 1 ? !PUBLIC_FILES.test(parts[0]) : !PUBLIC_DIRS.has(parts[0])) return { status: 404 };
  return { file: join(ROOT, ...parts) };
}

const TEXT = { 400: 'Bad request', 403: 'Forbidden', 404: 'Not found', 405: 'Method not allowed', 500: 'Server error' };

function plain(res, status, headers = {}) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = TEXT[status] || 'Error';
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'X-Content-Type-Options': 'nosniff', ...headers });
  res.end(body);
}

async function serveStatic(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return plain(res, 405, { Allow: 'GET, HEAD' });
  const p = publicPath(req.url);
  if (p.status) return plain(res, p.status);
  let info;
  try {
    // the real path must stay inside the app (no symlinks out of it)
    const real = await realpath(p.file);
    if (real !== ROOT && !real.startsWith(ROOT + sep)) return plain(res, 404);
    info = await stat(real);
    if (!info.isFile()) return plain(res, 404);
    p.file = real;
  } catch {
    return plain(res, 404);
  }
  res.writeHead(200, {
    'Content-Type': TYPES[extname(p.file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': info.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', // invite links carry the room code
  });
  if (req.method === 'HEAD') return res.end();
  const stream = createReadStream(p.file);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

/**
 * Start the server. Resolves with the http.Server (multiplayer registry at server.mp) once it listens.
 * @param {number} [port]  default PORT (0 = any free port)
 * @param {object} [opts]  { host (default HOST env or 127.0.0.1), mp: options for attachMultiplayer }
 */
export function startServer(port = PORT, { host = HOST, mp = {} } = {}) {
  const server = createServer((req, res) => {
    serveStatic(req, res).catch(() => plain(res, 500));
  });
  server.on('clientError', (err, socket) => {
    try {
      if (socket.writable && !socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      else socket.destroy();
    } catch {
      /* gone */
    }
  });
  attachMultiplayer(server, mp);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startServer()
    .then((server) => {
      const { address, port } = server.address();
      console.log(`PokerSim is running at http://localhost:${port}`);
      if (address === '0.0.0.0' || address === '::') {
        const urls = lanUrls(port);
        if (urls.length) console.log(`Friends on your network can join at ${urls.join(' or ')}`);
        else console.log('No network address found: friends cannot reach this computer right now.');
      } else console.log('Only this computer can connect. To play with friends on your network: npm run host');
    })
    .catch((err) => {
      console.error(err && err.code === 'EADDRINUSE' ? `Port ${PORT} is already in use: try PORT=${PORT + 1} npm start` : `Could not start: ${err && err.message}`);
      process.exit(1);
    });
}
