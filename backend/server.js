const express = require('express');
const Docker = require('dockerode');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// Servedash version — keep in sync with the git tag / GHCR image tag on release.
const VERSION = '1.4.0';

const app = express();
// Don't announce the framework in every response (X-Powered-By: Express).
app.disable('x-powered-by');
// The mounted socket by default. With DOCKER_HOST set (for example
// tcp://socket-proxy:2375), dockerode connects there instead, so Servedash
// can sit behind a Docker socket proxy that only allows what it should do.
const DOCKER_ENDPOINT = process.env.DOCKER_HOST || '/var/run/docker.sock';
const docker = process.env.DOCKER_HOST ? new Docker() : new Docker({ socketPath: '/var/run/docker.sock' });

// Persistent data directory (mount a volume here to keep order across restarts)
const DATA_DIR = process.env.DATA_DIR || '/app-data';
const ORDER_FILE = path.join(DATA_DIR, 'order.json');

// Refresh interval (seconds) the frontend uses for auto-refresh. 0 = off.
const REFRESH_INTERVAL = parseInt(process.env.REFRESH_INTERVAL, 10) || 0;

// Image update check interval (minutes). 0 = manual only (button click).
const UPDATE_CHECK_INTERVAL = parseInt(process.env.UPDATE_CHECK_INTERVAL, 10) || 0;

function ensureDataDir() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (e) {
    console.warn(`Could not create data dir ${DATA_DIR}: ${e.message}`);
  }
}
ensureDataDir();

/* ──────────────────────────────────────────────────────────
   IMAGE UPDATE DETECTION (read-only)
   Supports public images on Docker Hub, GHCR (ghcr.io), and
   LinuxServer (lscr.io). Compares the local image digest with
   the remote digest for the same tag. Private images and other
   registries are reported as 'unsupported'. Results are cached.
   ────────────────────────────────────────────────────────── */

// A registry that never answers must not hang the update check.
const REGISTRY_TIMEOUT_MS = 15000;

const UPDATE_CACHE = new Map(); // "<registry>/<repo>:<tag>" -> { remoteDigest, checkedAt }
const UPDATE_TTL = 30 * 60 * 1000; // 30 min

// Per-registry config. Each entry knows its registry host and how to get
// an anonymous pull token for a repo.
const REGISTRIES = {
  'docker.io': {
    host: 'registry-1.docker.io',
    tokenUrl: (repo) => `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`,
  },
  'ghcr.io': {
    host: 'ghcr.io',
    tokenUrl: (repo) => `https://ghcr.io/token?service=ghcr.io&scope=repository:${repo}:pull`,
  },
  'lscr.io': {
    host: 'lscr.io',
    // lscr.io serves the images but hands out no tokens of its own any more
    // (/token is 404); its 401 points at GHCR's token service instead.
    tokenUrl: (repo) => `https://ghcr.io/token?service=ghcr.io&scope=repository:${repo}:pull`,
  },
};

// Parse an image reference into { registry, repo, tag }.
// Returns null only for images on registries we can't check (private/other).
function parseImage(ref) {
  if (!ref) return null;
  let rest = ref;
  let tag = 'latest';

  // split tag (but not the registry port colon)
  const lastColon = rest.lastIndexOf(':');
  const lastSlash = rest.lastIndexOf('/');
  if (lastColon > lastSlash) {
    tag = rest.slice(lastColon + 1);
    rest = rest.slice(0, lastColon);
  }

  // digest-pinned images (@sha256:...) — can't meaningfully "update"
  if (rest.includes('@')) return null;

  // detect explicit registry host (contains '.' or ':' before first slash, or 'localhost')
  const firstSlash = rest.indexOf('/');
  let host = 'docker.io';
  let repoPath = rest;
  if (firstSlash > 0) {
    const maybeHost = rest.slice(0, firstSlash);
    if (maybeHost.includes('.') || maybeHost.includes(':') || maybeHost === 'localhost') {
      host = maybeHost;
      repoPath = rest.slice(firstSlash + 1);
    }
  }

  // only the registries we know how to query anonymously
  if (!REGISTRIES[host]) return null;

  // Docker Hub official images need the library/ prefix
  let repo = repoPath;
  if (host === 'docker.io' && !repo.includes('/')) repo = 'library/' + repo;

  return { registry: host, repo, tag };
}

// Get an anonymous pull token for a repo on a given registry
async function registryToken(registry, repo) {
  const cfg = REGISTRIES[registry];
  const r = await fetch(cfg.tokenUrl(repo), { signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS) });
  if (!r.ok) throw new Error(`token ${r.status}`);
  const j = await r.json();
  // Docker Hub returns { token }, GHCR/lscr return { token } too (sometimes { access_token })
  return j.token || j.access_token;
}

// Strict "X.Y.Z" (optional leading "v"), e.g. "1.2.1" or "v1.2.1". Anything
// with extra suffixes (e.g. "1.2.1-alpine", "1.2.1-rc1") is treated as a
// non-version tag and falls back to plain digest comparison instead — those
// suffix variants aren't safely comparable as "newer/older" by number alone.
const SEMVER_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

function parseSemver(tag) {
  const m = SEMVER_TAG_RE.exec(tag);
  return m ? [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)] : null;
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

// Fetch the remote manifest digest for a parsed image
async function remoteDigest(parsed) {
  const cfg = REGISTRIES[parsed.registry];
  const token = await registryToken(parsed.registry, parsed.repo);
  const url = `https://${cfg.host}/v2/${parsed.repo}/manifests/${parsed.tag}`;
  const r = await fetch(url, {
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
    method: 'HEAD',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: [
        'application/vnd.docker.distribution.manifest.v2+json',
        'application/vnd.docker.distribution.manifest.list.v2+json',
        'application/vnd.oci.image.index.v1+json',
        'application/vnd.oci.image.manifest.v1+json',
      ].join(', '),
    },
  });
  if (!r.ok) throw new Error(`manifest ${r.status}`);
  return r.headers.get('docker-content-digest');
}

const TAGS_CACHE = new Map(); // "<registry>/<repo>" -> { tags, checkedAt }

// Fetch the repo's tag list (best-effort — one page, large n; the registry
// API doesn't guarantee order so we just scan everything returned).
async function listTags(parsed) {
  const cfg = REGISTRIES[parsed.registry];
  const token = await registryToken(parsed.registry, parsed.repo);
  const r = await fetch(`https://${cfg.host}/v2/${parsed.repo}/tags/list?n=1000`, {
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`tags list ${r.status}`);
  const j = await r.json();
  return j.tags || [];
}

// For a pinned version tag (e.g. "1.2.1"), comparing that exact tag's
// digest can never detect an update — once a version tag is published it
// never changes, so local always matches remote. Instead, look at the
// repo's full tag list for a higher version number.
async function checkVersionUpdate(parsed) {
  const cacheKey = `${parsed.registry}/${parsed.repo}`;
  const cached = TAGS_CACHE.get(cacheKey);
  const now = Date.now();

  let tags;
  if (cached && now - cached.checkedAt < UPDATE_TTL) {
    tags = cached.tags;
  } else {
    tags = await listTags(parsed);
    TAGS_CACHE.set(cacheKey, { tags, checkedAt: now });
  }

  const local = parseSemver(parsed.tag);
  let latest = local;
  let latestTag = parsed.tag;
  for (const t of tags) {
    const v = parseSemver(t);
    if (v && compareSemver(v, latest) > 0) { latest = v; latestTag = t; }
  }
  return compareSemver(latest, local) > 0
    ? { status: 'update', latestVersion: latestTag }
    : { status: 'current' };
}

// Check a single container's image for updates. Never throws.
async function checkImageUpdate(imageRef, localDigests) {
  const parsed = parseImage(imageRef);
  if (!parsed) return { status: 'unsupported' };

  if (parseSemver(parsed.tag)) {
    try {
      return await checkVersionUpdate(parsed);
    } catch (e) {
      return { status: 'error', message: e.message };
    }
  }

  const cacheKey = `${parsed.registry}/${parsed.repo}:${parsed.tag}`;
  const cached = UPDATE_CACHE.get(cacheKey);
  const now = Date.now();

  let remote;
  if (cached && now - cached.checkedAt < UPDATE_TTL) {
    remote = cached.remoteDigest;
  } else {
    try {
      remote = await remoteDigest(parsed);
      UPDATE_CACHE.set(cacheKey, { remoteDigest: remote, checkedAt: now });
    } catch (e) {
      return { status: 'error', message: e.message };
    }
  }
  if (!remote) return { status: 'error', message: 'no remote digest' };

  // localDigests look like "repo@sha256:abc..." — extract the sha part
  const localShas = (localDigests || []).map(d => {
    const at = d.indexOf('@');
    return at >= 0 ? d.slice(at + 1) : d;
  });

  if (localShas.length === 0) return { status: 'unknown' };
  const upToDate = localShas.includes(remote);
  return { status: upToDate ? 'current' : 'update', remoteDigest: remote };
}

/* ──────────────────────────────────────────────────────────
   REQUEST ORIGIN CHECK
   Servedash has no login, and its API can stop containers and
   open a root shell. "Keep it on a trusted network" isn't enough
   on its own: a web page from any other site, opened in a browser
   on that network, can send requests to it. So anything that
   changes state (POST, and the terminal WebSocket) must come from
   Servedash's own page.

   Browsers always label where a request comes from, and a page on
   another site can't fake these headers:
   - Sec-Fetch-Site: "same-origin" for Servedash's own page. Sent by
     all current browsers, and correct behind a reverse proxy too.
   - Origin: fallback for older browsers; compared with the Host the
     request was sent to (or X-Forwarded-Host from a proxy).
   Requests with neither header don't come from a browser (curl,
   scripts). They could reach the API anyway, so they're allowed.
   ────────────────────────────────────────────────────────── */
function isSameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin';

  const origin = req.headers.origin;
  if (!origin) return true;
  let originHost;
  try { originHost = new URL(origin).host; } catch { return false; }
  const hosts = [req.headers.host, req.headers['x-forwarded-host']]
    .filter(Boolean)
    .flatMap((h) => String(h).split(',').map((s) => s.trim().toLowerCase()));
  return hosts.includes(originHost.toLowerCase());
}

// Security headers on every response.
// - CSP: scripts only from Servedash itself, so injected inline script or
//   inline event handlers (onclick=, onmouseover=) won't run even if some
//   escaping is ever missed. Inline styles stay allowed: the UI sets widths
//   with style="", which can't run code.
// - frame-ancestors / X-Frame-Options: no other site can load Servedash in
//   a hidden frame and trick a click on Stop.
const HOST_RE = /^[A-Za-z0-9.\-:[\]]+$/;
app.use((req, res, next) => {
  const host = HOST_RE.test(req.headers.host || '') ? req.headers.host : null;
  // 'self' covers ws(s): in current browsers; the explicit entries help older Safari.
  const connect = ["'self'"].concat(host ? [`ws://${host}`, `wss://${host}`] : []).join(' ');
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    `connect-src ${connect}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // Browser features Servedash never uses stay off for it and anything it loads.
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), usb=(), payment=(), interest-cohort=()');
  next();
});

// Reject state-changing requests from other sites (see isSameOrigin above).
app.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || isSameOrigin(req)) return next();
  res.status(403).json({ error: 'Cross-site request blocked' });
});

app.use(express.json());

// One line per security-relevant event on stdout (docker logs), so a login
// burst or a stopped container can be traced later. Never the password.
function audit(req, event, detail = '') {
  const addr = (req.socket && req.socket.remoteAddress) || '-';
  console.log(`[audit] ${new Date().toISOString()} ${addr} ${event}${detail ? ` ${detail}` : ''}`);
}

// Container ids and names only use [a-zA-Z0-9_.-]. Anything else is refused
// before it reaches Docker: the id goes into Docker API paths unescaped
// (/containers/<id>/json), so "../../images/prune?" would otherwise point a
// request at a different Docker endpoint. Docker currently answers such paths
// with a redirect that dockerode doesn't follow, but that is luck, not design.
const CONTAINER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,254}$/;
app.param('id', (req, res, next, id) => {
  if (CONTAINER_ID_RE.test(id)) return next();
  res.status(400).json({ error: 'Invalid container id' });
});

/* ──────────────────────────────────────────────────────────
   OPTIONAL PASSWORD + READ-ONLY MODE
   Off unless SERVEDASH_PASSWORD (or SERVEDASH_PASSWORD_FILE, for
   Docker secrets) is set, so existing setups keep working.

   With a password, every page, API call and the terminal WebSocket
   needs a session cookie. That also closes DNS rebinding: a page on
   the attacker's domain can reach this port, but the browser never
   sends it the cookie, which belongs to the name you log in with.

   READ_ONLY=true blocks everything that changes containers, in the
   backend. Hiding buttons in the UI is only a convenience: anyone
   can call the API directly.
   ────────────────────────────────────────────────────────── */

// Reads NAME, or the file named by NAME_FILE. If a file was given but can't
// be read, refuse to start: silently running without the password would be
// worse than not running.
function readSecretEnv(name) {
  const file = process.env[`${name}_FILE`];
  if (file) {
    try {
      return fs.readFileSync(file, 'utf8').replace(/\r?\n$/, '');
    } catch (e) {
      console.error(`Cannot read ${name}_FILE (${file}): ${e.message}`);
      process.exit(1);
    }
  }
  return process.env[name] || '';
}

const PASSWORD = readSecretEnv('SERVEDASH_PASSWORD');
const AUTH_ENABLED = PASSWORD.length > 0;
const envFlag = (name) => /^(1|true|yes|on)$/i.test(process.env[name] || '');
const READ_ONLY = envFlag('READ_ONLY');
// For people who run without a password on purpose (e.g. behind an
// authenticating proxy): hides the "No password" badge in the page. The
// startup log still says so.
const HIDE_PASSWORD_WARNING = envFlag('HIDE_PASSWORD_WARNING');

// Compare fixed-length hashes so the comparison takes the same time no
// matter how much of the password matched.
const PASSWORD_HASH = crypto.createHash('sha256').update(PASSWORD).digest();
function passwordMatches(input) {
  const h = crypto.createHash('sha256').update(String(input)).digest();
  return crypto.timingSafeEqual(h, PASSWORD_HASH);
}

// Sessions live in memory: a restart logs everyone out, which is fine for a
// dashboard and means there is no session file to protect.
const SESSION_COOKIE = 'sd_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_SESSIONS = 1000;
const sessions = new Map(); // token -> expiresAt

setInterval(() => {
  const now = Date.now();
  for (const [t, exp] of sessions) if (exp < now) sessions.delete(t);
}, 60 * 60 * 1000).unref();

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function hasSession(req) {
  if (!AUTH_ENABLED) return true;
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token) return false;
  const exp = sessions.get(token);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(token); return false; }
  return true;
}

// HttpOnly: page scripts (and any XSS) can't read it. SameSite=Strict: the
// browser doesn't send it on requests started by other sites. Secure when
// served over https (directly or through a TLS-terminating proxy).
function sessionCookie(req, token, maxAgeSec) {
  const https = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${https ? '; Secure' : ''}`;
}

// Login rate limit. Keyed by the socket address, not X-Forwarded-For (any
// client can set that header). Behind a reverse proxy every client shares
// the proxy's address, so the per-address limit acts as a global one there.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_PER_ADDR = 10;
const LOGIN_MAX_TOTAL = 100;
const loginFails = new Map(); // address -> { count, first }
const totalFails = { count: 0, first: 0 };

function failState(entry, now) {
  if (!entry || now - entry.first > LOGIN_WINDOW_MS) return { count: 0, first: now };
  return entry;
}

app.post('/api/login', (req, res) => {
  if (!AUTH_ENABLED) return res.json({ success: true });
  const addr = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const mine = failState(loginFails.get(addr), now);
  const total = failState(totalFails, now);
  if (mine.count >= LOGIN_MAX_PER_ADDR || total.count >= LOGIN_MAX_TOTAL) {
    const wait = Math.ceil((LOGIN_WINDOW_MS - (now - Math.min(mine.first, total.first))) / 1000);
    res.setHeader('Retry-After', String(Math.max(wait, 1)));
    audit(req, 'login-blocked', '(too many failed attempts)');
    return res.status(429).json({ error: 'Too many failed attempts. Try again later.' });
  }

  const password = req.body && typeof req.body.password === 'string' ? req.body.password : '';
  if (!passwordMatches(password)) {
    loginFails.set(addr, { count: mine.count + 1, first: mine.first });
    Object.assign(totalFails, { count: total.count + 1, first: total.first });
    audit(req, 'login-failed');
    return res.status(401).json({ error: 'Wrong password' });
  }

  loginFails.delete(addr);
  if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value); // drop the oldest
  const token = crypto.randomBytes(32).toString('base64url');
  sessions.set(token, now + SESSION_TTL_MS);
  res.setHeader('Set-Cookie', sessionCookie(req, token, SESSION_TTL_MS / 1000));
  audit(req, 'login');
  res.json({ success: true });
});

app.post('/api/logout', (req, res) => {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (token) sessions.delete(token);
  res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
  res.json({ success: true });
});

// Lets the login page skip itself when a session already exists. Needed
// because of SameSite=Strict: following a link from another site loads the
// page without the cookie, so the server sends you to /login, and the login
// page's own (same-site) request then does carry it.
app.get('/api/session', (req, res) => {
  res.json({ auth: AUTH_ENABLED, loggedIn: AUTH_ENABLED && hasSession(req) });
});

const FRONTEND_DIR = path.join(__dirname, '../frontend/public');
app.get('/login', (req, res) => {
  if (!AUTH_ENABLED) return res.redirect(302, '/');
  res.sendFile(path.join(FRONTEND_DIR, 'login.html'));
});

// Everything below needs a session when a password is set.
const PUBLIC_PATHS = new Set([
  '/login', '/login.js', '/api/login', '/api/logout', '/api/session',
  '/favicon.ico', '/servedash-icon.svg', '/apple-touch-icon.png', '/icon-512.png',
]);
app.use((req, res, next) => {
  if (!AUTH_ENABLED || PUBLIC_PATHS.has(req.path) || hasSession(req)) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Login required' });
  // Pages and assets: send browsers to the login page. This also keeps a
  // plain "wget http://127.0.0.1:3000/" healthcheck working (it follows the
  // redirect and gets 200).
  if (req.method === 'GET' || req.method === 'HEAD') return res.redirect(302, '/login');
  res.status(401).json({ error: 'Login required' });
});

// Read-only: deny by default. Only these POSTs are allowed, so an endpoint
// added later is blocked until someone decides it is safe here.
const READ_ONLY_ALLOWED_POSTS = new Set(['/api/login', '/api/logout', '/api/order']);
app.use((req, res, next) => {
  if (!READ_ONLY || ['GET', 'HEAD', 'OPTIONS'].includes(req.method) || READ_ONLY_ALLOWED_POSTS.has(req.path)) return next();
  res.status(403).json({ error: 'Servedash is in read-only mode' });
});

app.use(express.static(FRONTEND_DIR));

// GET runtime config for the frontend
app.get('/api/config', (req, res) => {
  res.json({
    version: VERSION,
    refreshInterval: REFRESH_INTERVAL,
    updateCheckInterval: UPDATE_CHECK_INTERVAL,
    auth: AUTH_ENABLED,
    readOnly: READ_ONLY,
    passwordWarning: !AUTH_ENABLED && !HIDE_PASSWORD_WARNING,
  });
});

// GET saved container order (array of container names). Empty array if none.
app.get('/api/order', (req, res) => {
  try {
    if (!fs.existsSync(ORDER_FILE)) return res.json({ order: [] });
    const raw = fs.readFileSync(ORDER_FILE, 'utf8');
    const data = JSON.parse(raw);
    res.json({ order: Array.isArray(data.order) ? data.order : [] });
  } catch (err) {
    res.json({ order: [] });
  }
});

// POST saved container order. Body: { order: ["name1","name2",...] }
app.post('/api/order', (req, res) => {
  const order = req.body && Array.isArray(req.body.order) ? req.body.order : null;
  if (!order) return res.status(400).json({ error: 'order must be an array' });
  try {
    ensureDataDir();
    fs.writeFileSync(ORDER_FILE, JSON.stringify({ order }, null, 2));
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET image update status for all containers.
// Returns { updates: { "<containerName>": { status, ... } } }
// status: 'update' | 'current' | 'unsupported' | 'error' | 'unknown'
app.get('/api/updates', async (req, res) => {
  try {
    const containers = await docker.listContainers({ all: true });

    // Inspect each container to get its image ref + local digests.
    // De-duplicate by image ref so we hit the registry once per image.
    const byImage = new Map(); // imageRef -> localDigests[]
    const containerImage = {};  // name -> imageRef

    await Promise.all(containers.map(async (c) => {
      const name = c.Names[0].replace(/^\//, '');
      try {
        const info = await docker.getContainer(c.Id).inspect();
        const imageRef = info.Config.Image; // e.g. "nginx:latest"
        containerImage[name] = imageRef;
        if (!byImage.has(imageRef)) {
          // get local digests from the image itself
          let digests = [];
          try {
            const img = await docker.getImage(imageRef).inspect();
            digests = img.RepoDigests || [];
          } catch { /* image may be untagged locally */ }
          byImage.set(imageRef, digests);
        }
      } catch {
        containerImage[name] = c.Image;
      }
    }));

    // Check each unique image once
    const imageResults = {};
    await Promise.all([...byImage.entries()].map(async ([ref, digests]) => {
      imageResults[ref] = await checkImageUpdate(ref, digests);
    }));

    // Map back to container names
    const updates = {};
    for (const [name, ref] of Object.entries(containerImage)) {
      updates[name] = imageResults[ref] || { status: 'unknown' };
    }

    res.json({ updates });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ──────────────────────────────────────────────────────────
   ONE-CLICK IMAGE UPDATE (pull + recreate)
   Unlike the read-only check above, this actually replaces the
   container. Containers matching known "safe" shapes (no compose/
   Portainer stack ownership, no legacy linking, single default
   network) can be recreated with one click; anything else is
   flagged risky with reasons and requires client confirmation,
   which the server re-validates rather than trusting.
   ────────────────────────────────────────────────────────── */

// Our own container id (null when not running in a container). Servedash must
// never recreate itself: stopping the old container kills this very process,
// so the "create the new one" step never runs and Servedash is just gone.
// Docker bind-mounts /etc/hostname etc. from .../containers/<id>/, which shows
// up in mountinfo; fall back to the hostname, which defaults to the short id.
const SELF_ID = (() => {
  try {
    const m = /containers\/([0-9a-f]{64})\//.exec(fs.readFileSync('/proc/self/mountinfo', 'utf8'));
    if (m) return m[1];
  } catch { /* not Linux, or no procfs */ }
  return null;
})();

function isSelf(id) {
  if (SELF_ID) return id === SELF_ID;
  const h = os.hostname();
  return /^[0-9a-f]{12}$/.test(h) && id.startsWith(h);
}

// What the UI needs to tell the user how to update Servedash by hand.
function selfUpdateInfo(info) {
  const labels = info.Config.Labels || {};
  return {
    image: info.Config.Image,
    composeService: labels['com.docker.compose.service'] || null,
    composeDir: labels['com.docker.compose.project.working_dir'] || null,
    portainer: Object.keys(labels).some((k) => k.startsWith('io.portainer.')),
  };
}

function classifyRisk(info) {
  const reasons = [];
  const labels = (info.Config && info.Config.Labels) || {};

  if (labels['com.docker.compose.project']) {
    reasons.push('Managed by docker-compose. Recreating it here may drift from your compose file, and the next "docker compose up -d" may not behave as expected.');
  }
  if (Object.keys(labels).some((k) => k.startsWith('io.portainer.'))) {
    reasons.push('Managed by a Portainer stack. Recreating it here may put it out of sync with Portainer.');
  }
  const hc = info.HostConfig || {};
  if ((hc.VolumesFrom || []).length) reasons.push('Uses VolumesFrom (mounts volumes from another container).');
  if ((hc.Links || []).length) reasons.push('Uses legacy container links (--link).');

  const nets = Object.entries((info.NetworkSettings && info.NetworkSettings.Networks) || {});
  const hasCustomNet = nets.length > 1 || nets.some(([, n]) =>
    (n.IPAMConfig && n.IPAMConfig.IPv4Address) || (n.Aliases || []).some((a) => !a.startsWith(info.Id.slice(0, 12)))
  );
  if (hasCustomNet) reasons.push('Custom network configuration (multiple networks, a static IP, or network aliases).');

  return { risky: reasons.length > 0, reasons };
}

// GET risk assessment for updating a single container
app.get('/api/containers/:id/update-risk', async (req, res) => {
  try {
    const info = await docker.getContainer(req.params.id).inspect();
    if (isSelf(info.Id)) return res.json({ self: selfUpdateInfo(info) });
    res.json(classifyRisk(info));
  } catch (err) {
    res.status(err.statusCode === 404 ? 404 : 500).json({ error: err.message });
  }
});

const UPDATE_IN_PROGRESS = new Set(); // container ids currently being recreated

// Pull an image, awaiting completion (dockerode's pull() streams progress events).
function pullImage(imageRef) {
  return new Promise((resolve, reject) => {
    docker.pull(imageRef, (err, stream) => {
      if (err) return reject(err);
      docker.modem.followProgress(stream, (err2) => (err2 ? reject(err2) : resolve()));
    });
  });
}

// Rebuild a createContainer NetworkingConfig from an inspected container's
// NetworkSettings, preserving aliases / static IPs per network.
function rebuildNetworkingConfig(networks) {
  const EndpointsConfig = {};
  for (const [netName, net] of Object.entries(networks || {})) {
    EndpointsConfig[netName] = {
      Aliases: net.Aliases || undefined,
      IPAMConfig: net.IPAMConfig && net.IPAMConfig.IPv4Address ? { IPv4Address: net.IPAMConfig.IPv4Address } : undefined,
    };
  }
  return { EndpointsConfig };
}

// Poll until a container reports Running, or give up.
async function waitUntilRunning(container, attempts = 10, delayMs = 500) {
  for (let i = 0; i < attempts; i++) {
    const info = await container.inspect();
    if (info.State.Running) return true;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

// POST recreate a container against a freshly pulled image. Body: { confirm: boolean }
// Order matters: never stop the old container before the new image is pulled,
// and never remove the old container before the new one is confirmed running —
// so a failure at any step leaves at least one of the two alive.
app.post('/api/containers/:id/update', async (req, res) => {
  const { id } = req.params;
  if (UPDATE_IN_PROGRESS.has(id)) {
    return res.status(409).json({ error: 'An update for this container is already in progress' });
  }
  UPDATE_IN_PROGRESS.add(id);

  const container = docker.getContainer(id);
  let old;
  try {
    old = await container.inspect();
  } catch (err) {
    UPDATE_IN_PROGRESS.delete(id);
    return res.status(404).json({ error: 'Container not found' });
  }

  if (isSelf(old.Id)) {
    UPDATE_IN_PROGRESS.delete(id);
    return res.status(400).json({ error: "Servedash can't update its own container: it would stop itself halfway. Update it from the host instead." });
  }

  const risk = classifyRisk(old);
  if (risk.risky && !(req.body && req.body.confirm)) {   // Express 5: req.body is undefined without a JSON body
    UPDATE_IN_PROGRESS.delete(id);
    return res.status(400).json({ error: 'This update is risky and requires confirmation', ...risk });
  }

  const origName = old.Name.replace(/^\//, '');
  const rollbackName = `${origName}_sd_rollback_${Date.now()}`;
  const wasRunning = old.State.Running;

  // Renames the old container back to its original name and, if it was
  // running before we touched it, restarts it. Guarded so it only ever
  // runs once, from whichever failure branch hits it first.
  let restored = false;
  async function restoreOriginal() {
    if (restored) return;
    restored = true;
    await container.rename({ name: origName }).catch(() => {});
    if (wasRunning) await container.start().catch(() => {});
  }

  let renamed = false;
  let newContainer = null;
  try {
    // 1. Pull first — if this fails, nothing about the running container changes.
    await pullImage(old.Config.Image);

    // 2. Rename the old container out of the way, then stop it, so the new
    //    container can take its original name.
    await container.rename({ name: rollbackName });
    renamed = true;
    await container.stop({ t: 10 }).catch((e) => {
      if (e.statusCode !== 304 /* already stopped */) throw e;
    });

    // 3. Create + start the replacement under the original name/config.
    //    Any failure here — including createContainer itself — restores
    //    the original rather than leaving it stopped under the rollback name.
    newContainer = await docker.createContainer({
      name: origName,
      Image: old.Config.Image,
      Cmd: old.Config.Cmd,
      Entrypoint: old.Config.Entrypoint,
      Env: old.Config.Env,
      Labels: old.Config.Labels,
      ExposedPorts: old.Config.ExposedPorts,
      WorkingDir: old.Config.WorkingDir,
      User: old.Config.User,
      HostConfig: old.HostConfig,
      NetworkingConfig: rebuildNetworkingConfig(old.NetworkSettings.Networks),
    });
    await newContainer.start();
    const running = await waitUntilRunning(newContainer);
    if (!running) throw new Error('New container did not reach Running state');

    // 4. Only now remove the renamed original.
    await container.remove({ force: true });
    audit(req, 'update', origName);
    res.json({ success: true });
  } catch (err) {
    if (newContainer) await newContainer.remove({ force: true }).catch(() => {});
    if (renamed) {
      await restoreOriginal();
      res.status(500).json({ error: `Update failed, original container restored: ${err.message}` });
    } else {
      res.status(500).json({ error: err.message });
    }
  } finally {
    UPDATE_IN_PROGRESS.delete(id);
  }
});

// Docker lists a published port once per bound address — on IPv6-capable
// hosts that's twice (0.0.0.0 and ::). The UI never uses the address (links
// use the browser's hostname), so keep one entry per port and protocol,
// sorted so the Open dropdown and port tags list ports in order.
function dedupePorts(ports) {
  const seen = new Set();
  return (ports || []).filter((p) => {
    const key = `${p.PublicPort || ''}:${p.PrivatePort}/${p.Type}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => (a.PublicPort || 0) - (b.PublicPort || 0) || a.PrivatePort - b.PrivatePort);
}

// A label URL is used only if it parses as an absolute http(s) URL. Anything
// else (javascript:, data:, text with quotes meant to break out of HTML) is
// dropped, and the container falls back to its published port.
// com.docker.compose.depends_on looks like
// "db:service_started:false,redis:service_healthy:true". Keep the service
// names only. Like any label, an image can set it, so the UI escapes them.
function parseDependsOn(v) {
  if (!v) return [];
  return [...new Set(String(v).split(',').map((p) => p.split(':')[0].trim()).filter(Boolean))].slice(0, 50);
}

function safeLabelUrl(v) {
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch { return null; }
}

// GET all containers with stats
app.get('/api/containers', async (req, res) => {
  try {
    const containers = await docker.listContainers({ all: true });

    const details = await Promise.all(containers.map(async (c) => {
      let stats = null;
      let url = null;
      let port = null;

      const labels = c.Labels || {};
      const ports = dedupePorts(c.Ports);

      // listContainers has no restart count or exit details, so inspect each
      // container too. A local inspect is cheap next to the stats call below,
      // and it runs in parallel with it.
      const inspected = docker.getContainer(c.Id).inspect().catch(() => null);

      // Custom URL from label, in priority order:
      // servedash.url (preferred) > dashboard.url (legacy) > homepage.href (Homepage compat)
      // Labels are untrusted: an image's Dockerfile LABEL is inherited by the
      // container, so only well-formed http(s) URLs get through.
      url = safeLabelUrl(labels['servedash.url'])
        || safeLabelUrl(labels['dashboard.url'])
        || safeLabelUrl(labels['homepage.href'])
        || null;

      // Otherwise grab a public TCP port — frontend will build the URL
      // (a browser can't open a UDP port, e.g. DNS on 53/udp)
      if (!url) {
        const pub = ports.find(p => p.PublicPort && p.Type !== 'udp');
        if (pub) port = pub.PublicPort;
      }

      // CPU / RAM stats for running containers only
      if (c.State === 'running') {
        try {
          const container = docker.getContainer(c.Id);
          const s = await container.stats({ stream: false });
          const cpuDelta = s.cpu_stats.cpu_usage.total_usage - s.precpu_stats.cpu_usage.total_usage;
          const sysDelta = s.cpu_stats.system_cpu_usage - s.precpu_stats.system_cpu_usage;
          const ncpu = s.cpu_stats.online_cpus || 1;
          const cpuPct = sysDelta > 0 ? (cpuDelta / sysDelta) * ncpu * 100 : 0;
          const memUsage = s.memory_stats.usage || 0;
          const memLimit = s.memory_stats.limit || 1;
          stats = {
            cpu: Math.round(cpuPct * 10) / 10,
            memUsage: Math.round(memUsage / 1024 / 1024),
            memLimit: Math.round(memLimit / 1024 / 1024),
            memPercent: Math.round((memUsage / memLimit) * 1000) / 10,
            // Cumulative bytes over all interfaces. The topology map turns
            // two samples into a rate, so the backend stays stateless.
            netRx: Object.values(s.networks || {}).reduce((a, n) => a + (n.rx_bytes || 0), 0),
            netTx: Object.values(s.networks || {}).reduce((a, n) => a + (n.tx_bytes || 0), 0),
          };
        } catch {
          stats = { cpu: 0, memUsage: 0, memLimit: 0, memPercent: 0 };
        }
      }

      // Parse healthcheck state from the Status string.
      // Docker reports health in parentheses, e.g. "Up 2 hours (unhealthy)".
      // A container can be running AND unhealthy at the same time — State alone
      // won't tell you, so we read it from Status here.
      let health = null; // 'healthy' | 'unhealthy' | 'starting' | null (no healthcheck)
      const st = c.Status || '';
      if (/\(healthy\)/i.test(st)) health = 'healthy';
      else if (/\(unhealthy\)/i.test(st)) health = 'unhealthy';
      else if (/\(health: starting\)/i.test(st)) health = 'starting';

      const info = await inspected;
      const state = (info && info.State) || {};

      return {
        id: c.Id.substring(0, 12),
        fullId: c.Id,
        name: c.Names[0].replace(/^\//, ''),
        image: c.Image,
        status: c.State,
        statusText: c.Status,
        health,
        url,
        port,
        ports,
        stats,
        created: c.Created,
        self: isSelf(c.Id),
        // Compose adds these labels. Like any label, an image can also set
        // them, so the frontend escapes them like every other Docker string.
        project: labels['com.docker.compose.project'] || null,
        service: labels['com.docker.compose.service'] || null,
        // servedash.hide=true keeps a container off the dashboard by default.
        // An image can set it too (a miner hiding itself), so the UI still
        // counts hidden containers in the status totals and shows "N hidden".
        hidden: /^(1|true|yes|on)$/i.test(labels['servedash.hide'] || ''),
        // Times the restart policy has restarted it since it was last started
        // by hand. A crash loop shows up here even between restarts.
        restartCount: (info && info.RestartCount) || 0,
        exitCode: typeof state.ExitCode === 'number' ? state.ExitCode : null,
        oomKilled: !!state.OOMKilled,
        // For the topology map
        networks: Object.keys((c.NetworkSettings && c.NetworkSettings.Networks) || {}),
        dependsOn: parseDependsOn(labels['com.docker.compose.depends_on']),
      };
    }));

    res.json(details);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET Docker host info
app.get('/api/info', async (req, res) => {
  try {
    const info = await docker.info();
    res.json({
      containers: info.Containers,
      running: info.ContainersRunning,
      stopped: info.ContainersStopped,
      images: info.Images,
      dockerVersion: info.ServerVersion,
      os: info.OperatingSystem,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/* ──────────────────────────────────────────────────────────
   LOGS
   Docker sends logs in one of two formats. Containers started with
   a TTY (tty: true / docker run -t) give plain text. All others
   give "multiplexed" frames: an 8-byte header (stream type + size)
   before each chunk. Reading a TTY log as frames turns it into
   garbage, so check Config.Tty first.
   ────────────────────────────────────────────────────────── */

// Capped: an unbounded tail would load a container's whole log into memory.
function parseTail(v, def = 200) {
  return Math.min(Math.max(parseInt(v, 10) || def, 1), 5000);
}

// Splits a text stream into lines, keeping a partial last line until the
// next chunk (or end) completes it.
function lineSplitter(onLine) {
  let rest = '';
  return {
    push(chunk) {
      const parts = (rest + chunk.toString('utf8')).split('\n');
      rest = parts.pop();
      for (const p of parts) onLine(p.replace(/\r$/, ''));
    },
    end() { if (rest) onLine(rest.replace(/\r$/, '')); rest = ''; },
  };
}

// Whole-buffer version for the non-follow request.
function parseLogBuffer(buf, tty) {
  const lines = [];
  const add = (stream) => lineSplitter((line) => { if (line) lines.push({ stream, line }); });
  if (tty) {
    const s = add('stdout'); s.push(buf); s.end();
    return lines;
  }
  const out = add('stdout'), err = add('stderr');
  let offset = 0;
  while (offset + 8 <= buf.length) {
    const type = buf[offset];
    const size = buf.readUInt32BE(offset + 4);
    offset += 8;
    if (offset + size > buf.length) break;
    (type === 2 ? err : out).push(buf.subarray(offset, offset + size));
    offset += size;
  }
  out.end(); err.end();
  return lines;
}

// Feeds a live Docker log stream to onLine(stream, line), demuxing if needed.
function readLogStream(container, stream, tty, onLine) {
  const out = lineSplitter((l) => onLine('stdout', l));
  const err = lineSplitter((l) => onLine('stderr', l));
  if (tty) stream.on('data', (c) => out.push(c));
  else container.modem.demuxStream(stream, { write: (c) => out.push(c) }, { write: (c) => err.push(c) });
  return () => { out.end(); err.end(); };
}

// GET container logs (last N lines)
app.get('/api/containers/:id/logs', async (req, res) => {
  try {
    const container = docker.getContainer(req.params.id);
    const info = await container.inspect();
    const logs = await container.logs({ stdout: true, stderr: true, tail: parseTail(req.query.tail), timestamps: true });
    const buf = Buffer.isBuffer(logs) ? logs : Buffer.from(logs);
    res.json({ logs: parseLogBuffer(buf, info.Config.Tty) });
  } catch (err) {
    res.status(err.statusCode === 404 ? 404 : 500).json({ error: err.message });
  }
});

// GET live logs as Server-Sent Events: the last N lines, then every new
// line until the client goes away or the container stops.
// - It's a GET, so the cross-site middleware doesn't look at it: check the
//   origin here (logs can hold secrets).
// - Each open stream holds a Docker connection, so their number is capped,
//   and the Docker stream is closed as soon as the browser disconnects.
// - Lines go out in batches every 200 ms, so a chatty container doesn't
//   send thousands of tiny events.
const FOLLOW_MAX = 20;
let followOpen = 0;

app.get('/api/containers/:id/logs/stream', async (req, res) => {
  if (!isSameOrigin(req)) return res.status(403).json({ error: 'Cross-site request blocked' });
  if (followOpen >= FOLLOW_MAX) return res.status(429).json({ error: 'Too many live log streams open' });
  followOpen++;
  let closed = false, logStream = null, flushTimer = null, pingTimer = null, finish = null;
  let batch = [];
  const cleanup = () => {
    if (closed) return;
    closed = true;
    followOpen--;
    clearInterval(flushTimer); clearInterval(pingTimer);
    if (logStream) logStream.destroy();
  };
  req.on('close', cleanup);
  try {
    const container = docker.getContainer(req.params.id);
    const info = await container.inspect();
    logStream = await container.logs({ follow: true, stdout: true, stderr: true, timestamps: true, tail: parseTail(req.query.tail) });
    if (closed) return logStream.destroy();

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',   // nginx: don't buffer the stream
    });
    const flush = () => {
      if (!batch.length || closed) return;
      res.write(`data: ${JSON.stringify(batch)}\n\n`);
      batch = [];
    };
    finish = readLogStream(container, logStream, info.Config.Tty, (stream, line) => { if (line) batch.push({ stream, line }); });
    flushTimer = setInterval(flush, 200);
    pingTimer = setInterval(() => { if (!closed) res.write(': ping\n\n'); }, 20000);
    logStream.on('end', () => {
      finish(); flush();
      if (!closed) res.end('event: end\ndata: {}\n\n');
      cleanup();
    });
    logStream.on('error', () => { if (!closed) res.end(); cleanup(); });
  } catch (err) {
    cleanup();
    if (!res.headersSent) res.status(err.statusCode === 404 ? 404 : 500).json({ error: err.message });
    else res.end();
  }
});

// The whole log as a stream that ends when Docker has sent everything.
// dockerode's logs() only streams with follow: true, and follow never ends
// on a quiet container: even with until=now, Docker waits for a line newer
// than "until" before it closes, so a download from a container that prints
// nothing more would hang forever. A plain (non-follow) request ends as soon
// as the existing log is sent; ask the modem for it as a stream so a big log
// still never sits in memory.
function logStreamOnce(container, id) {
  return new Promise((resolve, reject) => {
    container.modem.dial({
      path: `/containers/${encodeURIComponent(id)}/logs?`,
      method: 'GET',
      isStream: true,
      statusCodes: { 200: true, 404: 'no such container', 500: 'server error' },
      options: { stdout: true, stderr: true, timestamps: true },
    }, (err, stream) => (err ? reject(err) : resolve(stream)));
  });
}

// GET the whole log as a file, streamed.
app.get('/api/containers/:id/logs/download', async (req, res) => {
  if (!isSameOrigin(req)) return res.status(403).json({ error: 'Cross-site request blocked' });
  try {
    const container = docker.getContainer(req.params.id);
    const info = await container.inspect();
    // Container names are [a-zA-Z0-9_.-] already; clean anyway, it goes in a header.
    const name = info.Name.replace(/^\//, '').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 100) || 'container';
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const stream = await logStreamOnce(container, info.Id);
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="${name}-${stamp}.log"`,
      'Cache-Control': 'no-store',
    });
    req.on('close', () => stream.destroy());
    if (info.Config.Tty) stream.pipe(res);
    else {
      container.modem.demuxStream(stream, res, res);
      stream.on('end', () => res.end());
    }
    stream.on('error', () => res.end());
  } catch (err) {
    if (!res.headersSent) res.status(err.statusCode === 404 ? 404 : 500).json({ error: err.message });
    else res.end();
  }
});

// POST start / stop / restart / pause / unpause
app.post('/api/containers/:id/:action', async (req, res) => {
  const { id, action } = req.params;
  if (!['start', 'stop', 'restart', 'pause', 'unpause'].includes(action)) {
    return res.status(400).json({ error: 'Invalid action' });
  }
  try {
    const container = docker.getContainer(id);
    await container[action]();
    audit(req, action, id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fallback to frontend
// Express 5 (path-to-regexp v8) needs a named wildcard; a bare '*' throws.
app.get('/{*splat}', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/public/index.html'));
});

/* ──────────────────────────────────────────────────────────
   WEB TERMINAL (docker exec over WebSocket)
   Client connects to /ws/exec/:id, we detect a usable shell,
   attach an interactive exec, and pipe bytes both ways as
   base64 JSON frames. One exec process per WS connection.
   ────────────────────────────────────────────────────────── */

// Find a shell that actually exists in the container. Runs a throwaway
// non-interactive exec rather than assuming bash is present.
//
// Only a bare absolute path counts as a result. On scratch/distroless images
// (dozzle, portainer, ...) `sh` itself is missing, and Docker doesn't fail the
// exec call — it writes its own "executable file not found" error into the
// output stream instead, which must not be mistaken for a shell path.
async function detectShell(container) {
  const probe = await container.exec({
    Cmd: ['sh', '-c', 'command -v bash || command -v sh'],
    AttachStdout: true,
    AttachStderr: true,
  });
  const stream = await probe.start({ hijack: true, Tty: false });
  const chunks = [];
  await new Promise((resolve, reject) => {
    container.modem.demuxStream(stream, { write: (c) => chunks.push(c) }, { write: (c) => chunks.push(c) });
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  const out = Buffer.concat(chunks).toString('utf8').trim().split('\n').pop().trim();
  return /^\/\S+$/.test(out) ? out : null;
}

function wsSend(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

const EXEC_MAX = 10;                // open terminals at once
let openTerminals = 0;              // each keeps its slot until its shell is gone
const EARLY_INPUT_MAX = 64 * 1024;  // typed before the shell is up
const TERMINAL_PING_MS = 30000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Rejects if the promise takes longer than ms. Cleanup must always finish, or
// the terminal never gives its slot back.
function withTimeout(promise, ms, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms / 1000}s`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Docker has no "stop this exec", and closing its stream leaves the shell
// running in the container. So the shell starts through this wrapper, which
// prints its PID (as seen inside the container) and then becomes the shell:
// exec keeps the PID.
const SHELL_WRAPPER = 'echo "servedash-shell-pid=$$"; exec "$0"';
const SHELL_PID_RE = /servedash-shell-pid=(\d{1,10})\r?\n/;

// Takes the PID line out of the output, so it never shows in the terminal.
// It isn't always first: bash can print a warning (about the locale, say)
// before it. Holds the output back only until the line arrives.
function shellOutput(onPid, onData) {
  let held = Buffer.alloc(0);
  let found = false;
  const release = (pid, data) => {
    found = true;
    held = null;
    onPid(pid);
    if (data.length) onData(data);
  };
  return {
    write(chunk) {
      if (found) return onData(chunk);
      held = Buffer.concat([held, chunk]);
      const m = SHELL_PID_RE.exec(held.toString('latin1'));   // latin1: one char per byte
      if (m) {
        release(Number(m[1]), Buffer.concat([held.subarray(0, m.index), held.subarray(m.index + m[0].length)]));
      } else if (held.length > 4096) {
        release(null, held);
      }
    },
    // Ended without a PID line: show what there is, it's probably an error
    end() { if (!found) release(null, held); },
  };
}

// Ends the shell the way closing a terminal window does: a hangup, which the
// kernel also sends to the command running in it (nohup jobs keep going). A
// shell that ignores the hangup is killed. Only signals while this exec is
// still running, so the PID can't belong to another process by then. The PID
// comes from the container, so it's only ever used as a number, and only
// inside that container. Never 0 or 1 (kill's own group, the main process).
async function endShell(container, shell, exec, pid) {
  const running = async () => (await exec.inspect()).Running;
  if (!(await running())) return;
  if (!pid || pid < 2) throw new Error('its PID is unknown');
  for (const signal of ['HUP', 'KILL']) {
    const kill = await container.exec({ Cmd: [shell, '-c', `kill -${signal} ${pid}`] });
    const out = await kill.start({ Detach: true });
    if (out && out.resume) out.resume();
    for (let i = 0; i < 10; i++) {
      await sleep(100);
      if (!(await running())) return;
    }
  }
  throw new Error('it is still running after being killed');
}

// Resolves once the terminal is closed and its shell is gone; until then it
// holds one of the EXEC_MAX slots.
async function handleExecSocket(ws, containerId) {
  // Listen before the first await. The browser can disconnect at any point
  // below, and a close that nobody is listening for is missed for good.
  const isOpen = () => ws.readyState === ws.OPEN;
  const closed = new Promise((resolve) => ws.once('close', resolve));
  ws.on('error', () => {});   // a broken frame: ws closes the connection by itself

  let exec = null;
  let stream = null;
  let ready = false;          // the shell is running, so it can take input
  let size = null;
  let early = [];
  let earlyBytes = 0;
  const applySize = () => { if (size) exec.resize(size).catch(() => {}); };

  // What the page sends before the shell is up (its size, the first keys) is
  // kept until it is. Messages can be anything, so check them: an exception
  // thrown in here would take the whole server down.
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg) return;
    if (msg.type === 'data' && typeof msg.data === 'string') {
      const data = Buffer.from(msg.data, 'base64');
      if (ready) {
        if (stream.writable) stream.write(data);
      } else if (earlyBytes + data.length <= EARLY_INPUT_MAX) {
        early.push(data);
        earlyBytes += data.length;
      }
    } else if (msg.type === 'resize' && [msg.cols, msg.rows].every((n) => Number.isInteger(n) && n > 0 && n <= 1000)) {
      size = { h: msg.rows, w: msg.cols };
      if (ready) applySize();
    }
  });

  const container = docker.getContainer(containerId);
  let info;
  try {
    info = await container.inspect();
  } catch {
    wsSend(ws, { type: 'error', message: 'Container not found' });
    return ws.close(1008);
  }
  if (!info.State.Running) {
    wsSend(ws, { type: 'error', message: 'Container is not running' });
    return ws.close(1008);
  }
  if (!isOpen()) return;

  let shell;
  try {
    shell = await withTimeout(detectShell(container), 10000, 'Looking for a shell');
  } catch (e) {
    wsSend(ws, { type: 'error', message: `Could not probe container: ${e.message}` });
    return ws.close(1011);
  }
  if (!shell) {
    wsSend(ws, { type: 'error', message: "No shell available: this image doesn't include bash or sh (common for minimal images like dozzle or portainer)" });
    return ws.close(1008);
  }
  if (!isOpen()) return;

  exec = await container.exec({
    Cmd: [shell, '-c', SHELL_WRAPPER, shell],
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: true,
  });
  if (!isOpen()) return;   // created but not started, so nothing is running
  stream = await exec.start({ hijack: true, stdin: true, Tty: true });

  // From here on a shell is running: always wait for the close and end it,
  // even if the browser is already gone.
  const started = new Promise((resolve) => {
    const output = shellOutput((pid) => {
      ready = true;
      applySize();
      for (const data of early) stream.write(data);
      early = [];
      resolve(pid);
    }, (data) => wsSend(ws, { type: 'data', data: data.toString('base64') }));
    stream.on('data', (chunk) => output.write(chunk));
    stream.on('error', () => { output.end(); ws.close(1011); });
    stream.on('close', () => { output.end(); ws.close(1000); });
  });

  await closed;
  try {
    const pid = await withTimeout(started, 5000, 'Starting the shell');
    await withTimeout(endShell(container, shell, exec, pid), 10000, 'Ending the shell');
  } catch (e) {
    // Gone or stopped containers (404, 409) took the shell with them. A paused
    // one (also 409) keeps it, so say so.
    if (e.statusCode !== 404) console.warn(`Terminal closed, but its shell in ${info.Name.replace(/^\//, '')} may still be running: ${e.message}`);
  } finally {
    stream.destroy();
  }
}

const PORT = process.env.PORT || 3000;
const server = http.createServer(app);
// noServer: 'path' on WebSocketServer only exact-matches; we need the
// container id as a suffix, so route the upgrade manually instead.
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const match = /^\/ws\/exec\/([^/?]+)/.exec(req.url || '');
  if (!match || !CONTAINER_ID_RE.test(match[1])) return socket.destroy();
  // WebSockets aren't covered by CORS at all: any page can open one to any
  // address. Without this check, a page on another site could open a shell.
  if (!isSameOrigin(req)) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  // Express middleware never sees upgrades, so the login and read-only
  // checks have to be repeated here.
  if (!hasSession(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  if (READ_ONLY) {   // the terminal is a root shell in the container
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  // Each terminal runs an exec process in a container; don't let them pile up.
  if (openTerminals >= EXEC_MAX) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  audit(req, 'terminal', match[1]);
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, match[1]);
  });
});

// A connection can die without closing (laptop asleep, Wi-Fi gone), and would
// then hold its slot and its shell for good. Browsers answer pings by
// themselves, so one that hasn't answered the last ping is gone.
const unanswered = new WeakSet();
setInterval(() => {
  for (const ws of wss.clients) {
    if (unanswered.has(ws)) { ws.terminate(); continue; }
    unanswered.add(ws);
    ws.ping();
  }
}, TERMINAL_PING_MS).unref();

wss.on('connection', (ws, req, containerId) => {
  openTerminals++;
  ws.on('pong', () => unanswered.delete(ws));
  handleExecSocket(ws, containerId).catch((e) => {
    wsSend(ws, { type: 'error', message: e.message });
    ws.close(1011);
  }).finally(() => { openTerminals--; });
});

server.listen(PORT, () => {
  console.log('');
  console.log(`  Servedash v${VERSION}`);
  console.log(`  ────────────────────────────`);
  console.log(`  Port:                  ${PORT}`);
  console.log(`  Refresh interval:      ${REFRESH_INTERVAL > 0 ? REFRESH_INTERVAL + 's' : 'off (manual)'}`);
  console.log(`  Update check interval: ${UPDATE_CHECK_INTERVAL > 0 ? UPDATE_CHECK_INTERVAL + 'm' : 'off (manual)'}`);
  console.log(`  Data dir:              ${DATA_DIR}`);
  console.log(`  Docker:                ${DOCKER_ENDPOINT}`);
  console.log(`  Password:              ${AUTH_ENABLED ? 'on' : HIDE_PASSWORD_WARNING ? 'OFF (page warning hidden)' : 'OFF'}`);
  console.log(`  Read-only:             ${READ_ONLY ? 'on' : 'off'}`);
  console.log(`  ────────────────────────────`);
  console.log(`  Running on http://localhost:${PORT}`);
  console.log('');
  if (!AUTH_ENABLED) {
    console.warn('  WARNING: no password is set. Anyone who can reach this port can');
    console.warn('  control Docker, which means root on this host. Set SERVEDASH_PASSWORD.');
    console.warn('');
  }
});
