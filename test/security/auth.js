// Regression check for the optional password and READ_ONLY mode.
//
// Run after check.js, with the dev instance up (its image is reused):
//   docker compose -f docker-compose.dev.yml up -d --build
//   cd test/security && npm ci && node auth.js
//
// Starts throwaway Servedash containers from the dev image:
//   sd-sec-auth     :3101  SERVEDASH_PASSWORD set
//   sd-sec-ro       :3102  READ_ONLY=true, password read from SERVEDASH_PASSWORD_FILE
//   sd-sec-badfile         SERVEDASH_PASSWORD_FILE points nowhere (must refuse to start)
//   sd-sec-nowarn   :3103  no password, HIDE_PASSWORD_WARNING=true
//   sd-sec-pxsd     :3104  READ_ONLY=true + password, no socket: DOCKER_HOST
//                          points at sd-sec-proxy, a read-only socket proxy
//                          (the README example)
// sd-sec-auth also joins sd-sec-net, where a throwaway container plays a
// compromised neighbour.
// The dev instance itself (:3000, no password) covers the default.
// plus an alpine container to restart and open a terminal in.
// Everything is removed at the end, pass or fail.

const { execFileSync } = require('child_process');
const fs = require('fs');
const WebSocket = require('ws');
const { chromium } = require('playwright-core');

const PASSWORD = 'sd-test-pw';
const A = 'http://localhost:3101';
const R = 'http://localhost:3102';
const N = 'http://localhost:3103';
const DEV = process.env.SERVEDASH_URL || 'http://localhost:3000';
const C_AUTH = 'sd-sec-auth';
const C_RO = 'sd-sec-ro';
const C_BADFILE = 'sd-sec-badfile';
const C_TARGET = 'sd-sec-target';
const C_NOWARN = 'sd-sec-nowarn';
const C_PROXY = 'sd-sec-proxy';
const C_PXSD = 'sd-sec-pxsd';
const P = 'http://localhost:3104';
const NET_SHARED = 'sd-sec-net';
const NET_API = 'sd-sec-api';
// Keep in step with the README's "Read-only with a socket proxy" example.
const PROXY_IMAGE = 'ghcr.io/tecnativa/docker-socket-proxy:v0.5.0';
const ALL = [C_AUTH, C_RO, C_BADFILE, C_TARGET, C_NOWARN, C_PROXY, C_PXSD];
const NETS = [NET_SHARED, NET_API];

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
}

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}
function cleanup() {
  for (const n of ALL) {
    try { execFileSync('docker', ['rm', '-f', n], { stdio: 'ignore' }); } catch { /* not there */ }
  }
  for (const n of NETS) {
    try { execFileSync('docker', ['network', 'rm', n], { stdio: 'ignore' }); } catch { /* not there */ }
  }
}
// Runs fetch() from a throwaway container on `network`, which is what any
// other container on that network can do. Node's fetch sends no Origin
// header, like curl. Returns one status (or "ERR ...") per request.
function fromContainer(network, image, requests) {
  const script = `(async () => { for (const [m, u] of ${JSON.stringify(requests)}) {
    try { console.log((await fetch(u, { method: m })).status); } catch (e) { console.log('ERR ' + e.message); }
  } })()`;
  return docker('run', '--rm', '--network', network, '--entrypoint', 'node', image, '-e', script).split(/\r?\n/);
}
function startedAt(name) {
  return docker('inspect', '-f', '{{.State.StartedAt}}', name);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUp(base) {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${base}/api/session`)).ok) return; } catch { /* not yet */ }
    await sleep(250);
  }
  throw new Error(`${base} did not come up`);
}

async function login(base, password = PASSWORD, headers = {}) {
  const r = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ password }),
  });
  const setCookie = r.headers.get('set-cookie') || '';
  const m = /sd_session=([^;]*)/.exec(setCookie);
  return { status: r.status, setCookie, cookie: m && m[1] ? `sd_session=${m[1]}` : null };
}

function ws(base, container, cookie) {
  return new Promise((resolve) => {
    const sock = new WebSocket(`${base.replace(/^http/, 'ws')}/ws/exec/${container}`,
      cookie ? { headers: { Cookie: cookie } } : {});
    const done = (r) => { try { sock.terminate(); } catch {} resolve(r); };
    sock.on('message', () => done('data'));
    sock.on('unexpected-response', (req, res) => done(`http ${res.statusCode}`));
    sock.on('error', () => done('rejected'));
    sock.on('close', () => done('rejected'));
    setTimeout(() => done('timeout'), 5000);
  });
}

(async () => {
  const chromePath = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
  if (!chromePath) throw new Error('No Chrome/Edge found. Set CHROME_PATH.');
  const image = process.env.SERVEDASH_IMAGE || docker('inspect', '-f', '{{.Config.Image}}', 'servedash-dev');

  cleanup();
  const sock = ['-v', '/var/run/docker.sock:/var/run/docker.sock'];
  docker('run', '-d', '--name', C_TARGET, 'alpine', 'sleep', '600');
  docker('run', '-d', '--name', C_AUTH, '-p', '3101:3000', ...sock,
    '-e', `SERVEDASH_PASSWORD=${PASSWORD}`, image);
  // Password from a file, with the trailing newline most editors and
  // "echo" add; it must be stripped.
  docker('run', '-d', '--name', C_RO, '-p', '3102:3000', ...sock,
    '-e', 'READ_ONLY=true', '-e', 'SERVEDASH_PASSWORD_FILE=/tmp/pw',
    '--entrypoint', 'sh', image, '-c', `printf '${PASSWORD}\\n' > /tmp/pw && exec node backend/server.js`);
  docker('run', '-d', '--name', C_BADFILE, '-e', 'SERVEDASH_PASSWORD_FILE=/does/not/exist', image);
  docker('run', '-d', '--name', C_NOWARN, '-p', '3103:3000', ...sock, '-e', 'HIDE_PASSWORD_WARNING=true', image);
  docker('network', 'create', NET_SHARED);
  docker('network', 'connect', NET_SHARED, C_AUTH);
  // The README example: only the proxy has the socket, on an internal
  // network; Servedash has no socket and reaches Docker only through it.
  docker('network', 'create', '--internal', NET_API);
  docker('run', '-d', '--name', C_PROXY, '--network', NET_API, '-v', '/var/run/docker.sock:/var/run/docker.sock:ro',
    '-e', 'CONTAINERS=1', '-e', 'IMAGES=1', '-e', 'INFO=1', PROXY_IMAGE);
  docker('create', '--name', C_PXSD, '-p', '3104:3000', '-e', `DOCKER_HOST=tcp://${C_PROXY}:2375`,
    '-e', 'READ_ONLY=true', '-e', `SERVEDASH_PASSWORD=${PASSWORD}`, image);
  docker('network', 'connect', NET_API, C_PXSD);
  docker('start', C_PXSD);
  await Promise.all([waitUp(A), waitUp(R), waitUp(N), waitUp(P)]);

  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  try {
    // ── Password on, no session ──────────────────────────────
    let r = await fetch(`${A}/api/containers`);
    check('API without a session is 401', r.status === 401, `status ${r.status}`);
    r = await fetch(`${A}/`, { redirect: 'manual' });
    check('page without a session redirects to /login', r.status === 302 && r.headers.get('location') === '/login',
      `${r.status} ${r.headers.get('location')}`);
    r = await fetch(`${A}/app.js`, { redirect: 'manual' });
    check('app.js is not served without a session', r.status === 302, `status ${r.status}`);
    r = await fetch(`${A}/login`);
    check('login page is served', r.status === 200 && (r.headers.get('content-type') || '').includes('text/html'));
    const sess = await (await fetch(`${A}/api/session`)).json();
    check('/api/session reports auth on, not logged in', sess.auth === true && sess.loggedIn === false, JSON.stringify(sess));

    const before = startedAt(C_TARGET);
    r = await fetch(`${A}/api/containers/${C_TARGET}/restart`, { method: 'POST' });
    check('POST without a session is 401 (curl-style, no Origin)', r.status === 401, `status ${r.status}`);
    check('...and nothing restarted', startedAt(C_TARGET) === before);
    check('terminal WebSocket without a session is rejected', (await ws(A, C_TARGET)) !== 'data');
    r = await fetch(`${A}/api/containers/${C_TARGET}/logs/stream`);
    check('live log stream without a session is 401', r.status === 401, `status ${r.status}`);
    r = await fetch(`${A}/api/containers/${C_TARGET}/logs/download`, { redirect: 'manual' });
    check('log download without a session is 401', r.status === 401, `status ${r.status}`);

    // DNS rebinding: the attacker's page reaches this port under the
    // attacker's host name, so the browser sends no session cookie.
    r = await fetch(`${A}/api/containers`, { headers: { Host: 'rebind.attacker.example:3101' } });
    check('request under a foreign Host name gets nothing without the cookie', r.status === 401, `status ${r.status}`);

    // ── Logging in ───────────────────────────────────────────
    let l = await login(A, 'wrong');
    check('wrong password is 401', l.status === 401 && !l.cookie, `status ${l.status}`);
    l = await login(A, PASSWORD, { 'Sec-Fetch-Site': 'cross-site' });
    check('login POST from another site is 403', l.status === 403, `status ${l.status}`);
    l = await login(A);
    check('right password logs in', l.status === 200 && !!l.cookie, `status ${l.status}`);
    check('session cookie is HttpOnly', /;\s*HttpOnly/i.test(l.setCookie), l.setCookie);
    check('session cookie is SameSite=Strict', /;\s*SameSite=Strict/i.test(l.setCookie));
    const cookie = l.cookie;

    r = await fetch(`${A}/api/containers`, { headers: { Cookie: cookie } });
    check('API with the session works', r.status === 200, `status ${r.status}`);
    r = await fetch(`${A}/api/containers/${C_TARGET}/restart`, { method: 'POST', headers: { Cookie: cookie } });
    check('restart with the session works', r.status === 200 && startedAt(C_TARGET) !== before, `status ${r.status}`);
    check('terminal with the session works', (await ws(A, C_TARGET, cookie)) === 'data');
    r = await fetch(`${A}/api/containers`, { headers: { Cookie: 'sd_session=made-up-token' } });
    check('a made-up session token is 401', r.status === 401, `status ${r.status}`);

    r = await fetch(`${A}/api/logout`, { method: 'POST', headers: { Cookie: cookie } });
    r = await fetch(`${A}/api/containers`, { headers: { Cookie: cookie } });
    check('after logout the old cookie is 401', r.status === 401, `status ${r.status}`);

    // ── A compromised container on the same network ─────────
    // It skips any reverse proxy and sets whatever headers it likes, so
    // only the password stops it.
    const beforeLat = startedAt(C_TARGET);
    const lat = fromContainer(NET_SHARED, image, [
      ['GET', `http://${C_AUTH}:3000/api/containers`],
      ['POST', `http://${C_AUTH}:3000/api/containers/${C_TARGET}/restart`],
    ]);
    check('container on the same network, no session: listing is 401', lat[0] === '401', lat[0]);
    check('container on the same network, no session: restart is 401', lat[1] === '401', lat[1]);
    check('...and nothing restarted', startedAt(C_TARGET) === beforeLat);

    // ── In a real browser ────────────────────────────────────
    const page = await browser.newPage();
    const errors = [];
    page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    await page.goto(A, { waitUntil: 'networkidle' });
    check('browser lands on the login page', new URL(page.url()).pathname === '/login', page.url());
    await page.fill('#password', 'wrong');
    await page.click('#loginBtn');
    await page.waitForFunction(() => document.getElementById('err').textContent.length > 0, null, { timeout: 5000 }).catch(() => {});
    check('wrong password shows an error', (await page.textContent('#err')) === 'Wrong password');
    await page.fill('#password', PASSWORD);
    await Promise.all([page.waitForURL(`${A}/`, { timeout: 5000 }).catch(() => {}), page.click('#loginBtn')]);
    await page.waitForSelector(`[data-name="${C_TARGET}"]`, { timeout: 10000 }).catch(() => {});
    check('after login the dashboard shows containers', !!(await page.$(`[data-name="${C_TARGET}"]`)));
    check('logout button shown, no-password warning hidden',
      await page.evaluate(() => !document.getElementById('logoutBtn').hidden && document.getElementById('noAuthChip').hidden));
    check('session cookie is not readable from page JS', !(await page.evaluate(() => document.cookie)).includes('sd_session'));
    await Promise.all([page.waitForURL(`${A}/login`, { timeout: 5000 }).catch(() => {}), page.click('#logoutBtn')]);
    check('logout button goes back to the login page', new URL(page.url()).pathname === '/login', page.url());
    check('no CSP violations or script errors (login and dashboard)', errors.length === 0, errors.join(' | '));

    // ── READ_ONLY (password from a file) ─────────────────────
    const ro = await login(R);
    check('password from SERVEDASH_PASSWORD_FILE works (newline stripped)', ro.status === 200 && !!ro.cookie, `status ${ro.status}`);
    const rc = { Cookie: ro.cookie };
    const cfg = await (await fetch(`${R}/api/config`, { headers: rc })).json();
    check('/api/config reports readOnly', cfg.readOnly === true && cfg.auth === true, JSON.stringify(cfg));
    r = await fetch(`${R}/api/containers`, { headers: rc });
    check('read-only: listing works', r.status === 200, `status ${r.status}`);
    const beforeRo = startedAt(C_TARGET);
    r = await fetch(`${R}/api/containers/${C_TARGET}/restart`, { method: 'POST', headers: rc });
    check('read-only: restart is 403', r.status === 403, `status ${r.status}`);
    check('...and nothing restarted', startedAt(C_TARGET) === beforeRo);
    r = await fetch(`${R}/api/containers/${C_TARGET}/update`, { method: 'POST', headers: rc });
    check('read-only: update is 403', r.status === 403, `status ${r.status}`);
    r = await fetch(`${R}/api/containers/${C_TARGET}/stop`, { method: 'POST', headers: rc });
    check('read-only: stop is 403', r.status === 403, `status ${r.status}`);
    check('read-only: terminal WebSocket is rejected', (await ws(R, C_TARGET, ro.cookie)) !== 'data');
    r = await fetch(`${R}/api/order`, { method: 'POST', headers: { ...rc, 'Content-Type': 'application/json' }, body: '{"order":[]}' });
    check('read-only: saving the card order still works', r.status === 200, `status ${r.status}`);
    const ac = new AbortController();
    r = await fetch(`${R}/api/containers/${C_TARGET}/logs/stream?tail=1`, { headers: rc, signal: ac.signal });
    check('read-only: live logs still work (reading only)', r.status === 200 && /event-stream/.test(r.headers.get('content-type') || ''), `status ${r.status}`);
    ac.abort();

    const rp = await browser.newPage();
    await rp.goto(`${R}/login`, { waitUntil: 'networkidle' });
    await rp.fill('#password', PASSWORD);
    await Promise.all([rp.waitForURL(`${R}/`, { timeout: 5000 }).catch(() => {}), rp.click('#loginBtn')]);
    await rp.waitForSelector(`[data-name="${C_TARGET}"]`, { timeout: 10000 }).catch(() => {});
    const roUi = await rp.evaluate((n) => {
      const card = document.querySelector(`[data-name="${n}"]`);
      const visible = (sel) => [...card.querySelectorAll(sel)].some((e) => e.offsetParent !== null);
      return { chip: !document.getElementById('readOnlyChip').hidden, term: visible('.term'), actions: visible('.actions-menu-wrap') };
    }, C_TARGET);
    check('read-only UI: chip shown, no Term or Actions buttons', roUi.chip && !roUi.term && !roUi.actions, JSON.stringify(roUi));

    // Same in the topology map's side panel
    await rp.click('#mapBtn');
    await rp.waitForSelector(`[data-tid="c:${C_TARGET}"]`, { timeout: 10000 });
    await rp.waitForTimeout(2500);
    const tb = await (await rp.$(`[data-tid="c:${C_TARGET}"] .tn-body`)).boundingBox();
    await rp.mouse.click(tb.x + tb.width / 2, tb.y + tb.height / 2);
    await rp.waitForTimeout(300);
    const roMap = await rp.evaluate(() => {
      const panel = document.querySelector('.topo-panel');
      const visible = [...panel.querySelectorAll('.tp-btn')].filter((b) => b.offsetParent !== null).map((b) => b.textContent);
      return { open: panel.classList.contains('open'), visible };
    });
    check('read-only map panel: only Open and Logs', roMap.open && roMap.visible.join() === 'Open,Logs', JSON.stringify(roMap));

    // ── DOCKER_HOST + read-only socket proxy ─────────────────
    check('DOCKER_HOST: startup log names the proxy', new RegExp(`Docker:\\s+tcp://${C_PROXY}:2375`).test(docker('logs', C_PXSD)));
    check('DOCKER_HOST: no Docker socket inside Servedash',
      !docker('inspect', '-f', '{{range .Mounts}}{{.Destination}} {{end}}', C_PXSD).includes('docker.sock'));
    const px = await login(P);
    const pc = { Cookie: px.cookie };
    r = await fetch(`${P}/api/containers`, { headers: pc });
    const pxList = r.status === 200 ? await r.json() : [];
    const pxTarget = pxList.find((c) => c.name === C_TARGET);
    check('through the proxy: containers listed', r.status === 200 && !!pxTarget, `status ${r.status}`);
    // Not memUsage: a sleeping container uses about 0.5 MB, which can round to 0.
    // memLimit is only 0 when the stats could not be read.
    check('through the proxy: stats come through', !!pxTarget && !!pxTarget.stats && pxTarget.stats.memLimit > 0,
      JSON.stringify(pxTarget && pxTarget.stats));
    r = await fetch(`${P}/api/info`, { headers: pc });
    check('through the proxy: host info', r.status === 200 && !!(await r.json()).dockerVersion, `status ${r.status}`);
    r = await fetch(`${P}/api/containers/${C_TARGET}/logs?tail=10`, { headers: pc });
    check('through the proxy: logs', r.status === 200 && Array.isArray((await r.json()).logs), `status ${r.status}`);
    const pac = new AbortController();
    r = await fetch(`${P}/api/containers/${C_TARGET}/logs/stream?tail=1`, { headers: pc, signal: pac.signal });
    check('through the proxy: live logs', r.status === 200 && /event-stream/.test(r.headers.get('content-type') || ''), `status ${r.status}`);
    pac.abort();
    r = await fetch(`${P}/api/updates`, { headers: pc });
    const pxUpd = r.status === 200 ? ((await r.json()).updates || {})[C_TARGET] : null;
    check('through the proxy: image update check reads the local image', !!pxUpd && ['current', 'update'].includes(pxUpd.status),
      JSON.stringify(pxUpd));
    // The point of the example: even code running inside Servedash can't
    // create, exec or restart through this proxy. It is not fully read-only:
    // GET still reaches other containers' env, files and attach (see README).
    const pxWrite = fromContainer(NET_API, image, [
      ['POST', `http://${C_PROXY}:2375/containers/create`],
      ['POST', `http://${C_PROXY}:2375/containers/${C_TARGET}/exec`],
      ['POST', `http://${C_PROXY}:2375/containers/${C_TARGET}/restart`],
    ]);
    check('the proxy refuses create, exec and restart', pxWrite.slice(0, 3).every((x) => x === '403'), pxWrite.join(','));

    // ── No password (the default) ────────────────────────────
    // Must keep working exactly as before: no login, everything allowed.
    const devCfg = await (await fetch(`${DEV}/api/config`)).json();
    check('no password: auth off, warning on by default', devCfg.auth === false && devCfg.passwordWarning === true, JSON.stringify(devCfg));
    r = await fetch(`${DEV}/api/containers`);
    check('no password: API works without logging in', r.status === 200, `status ${r.status}`);
    r = await fetch(`${DEV}/`, { redirect: 'manual' });
    check('no password: page is served, no redirect to /login', r.status === 200, `status ${r.status}`);
    const beforeNp = startedAt(C_TARGET);
    r = await fetch(`${DEV}/api/containers/${C_TARGET}/restart`, { method: 'POST' });
    check('no password: restart works without logging in', r.status === 200 && startedAt(C_TARGET) !== beforeNp, `status ${r.status}`);
    check('no password: terminal works without logging in', (await ws(DEV, C_TARGET)) === 'data');
    const np = await browser.newPage();
    await np.goto(DEV, { waitUntil: 'networkidle' });
    check('no password: badge shown, no logout button',
      await np.evaluate(() => !document.getElementById('noAuthChip').hidden && document.getElementById('logoutBtn').hidden));

    const nwCfg = await (await fetch(`${N}/api/config`)).json();
    check('HIDE_PASSWORD_WARNING: config says no warning', nwCfg.auth === false && nwCfg.passwordWarning === false, JSON.stringify(nwCfg));
    await np.goto(N, { waitUntil: 'networkidle' });
    check('HIDE_PASSWORD_WARNING: badge hidden in the page', await np.evaluate(() => document.getElementById('noAuthChip').hidden));
    check('HIDE_PASSWORD_WARNING: startup log still warns', /Password:\s+OFF \(page warning hidden\)/.test(docker('logs', C_NOWARN)));

    // ── Bad password file: refuse to start ───────────────────
    let state = '';
    for (let i = 0; i < 20 && !state.startsWith('exited'); i++) {
      state = docker('inspect', '-f', '{{.State.Status}} {{.State.ExitCode}}', C_BADFILE);
      await sleep(250);
    }
    check('unreadable SERVEDASH_PASSWORD_FILE: refuses to start', /^exited [1-9]/.test(state), state);

    // ── Rate limit (last: it locks this address out) ─────────
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await login(A, `wrong-${i}`)).status);
    check('10 wrong passwords, then 429', statuses.slice(0, 10).every((s) => s === 401) && statuses[10] === 429, statuses.join(','));
    l = await login(A);
    check('while locked out, even the right password gets 429', l.status === 429 && !l.cookie, `status ${l.status}`);
  } finally {
    await browser.close();
    cleanup();
  }

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll auth checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('ERROR', e.message);
  cleanup();
  process.exit(2);
});
