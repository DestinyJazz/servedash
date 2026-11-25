// Security regression check for Servedash.
//
// Run against a local dev instance before every release:
//   docker compose -f docker-compose.dev.yml up -d --build
//   cd test/security && npm ci && node check.js
//
// It creates two throwaway containers with hostile labels, drives a real
// Chrome against Servedash, and checks that:
//   1. label values can't inject HTML/JS into the page
//   2. the API doesn't allow other sites to read it (no CORS)
//   3. other sites can't send POSTs or open the terminal WebSocket
//   4. the CSP blocks inline script even if escaping is ever missed
//   5. Servedash's own page can still do all of the above (no regressions)
// The payloads only set a marker variable; nothing else runs.
// Containers and the helper server are removed at the end, pass or fail.

const { execFileSync } = require('child_process');
const http = require('http');
const fs = require('fs');
const WebSocket = require('ws');
const { chromium } = require('playwright-core');

const BASE = process.env.SERVEDASH_URL || 'http://localhost:3000';
const OTHER_SITE_PORT = 3999; // a different origin, standing in for "some other website"
const C_BREAKOUT = 'sd-sec-breakout';
const C_JSURL = 'sd-sec-jsurl';
const C_PROJECT = 'sd-sec-project';
const C_LOGS = 'sd-sec-logs';   // prints markup into its own log
// Compose project label that tries to inject markup into the group header
const PROJECT_PAYLOAD = 'sdx"><img src=x onerror="window.__sd_marker=3">';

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
  for (const n of [C_BREAKOUT, C_JSURL, C_PROJECT, C_LOGS]) {
    try { execFileSync('docker', ['rm', '-f', n], { stdio: 'ignore' }); } catch { /* not there */ }
  }
}

function startedAt(name) {
  return docker('inspect', '-f', '{{.State.StartedAt}}', name);
}

// Opens a WebSocket from Node with a chosen Origin header.
// Resolves 'data' if the server sent an exec frame, 'rejected' otherwise.
function wsFromOrigin(origin, container) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws/exec/${container}`, { origin });
    const done = (r) => { try { ws.terminate(); } catch {} resolve(r); };
    ws.on('message', () => done('data'));
    ws.on('error', () => done('rejected'));
    ws.on('close', () => done('rejected'));
    setTimeout(() => done('timeout'), 5000);
  });
}

// A page on another origin that tries to drive Servedash.
const OTHER_SITE_PAGE = `<!doctype html><script>
  window.results = {};
  fetch(${JSON.stringify(BASE)} + '/api/containers/${C_BREAKOUT}/restart', { method: 'POST', mode: 'no-cors' })
    .then(() => { window.results.post = 'sent'; }, () => { window.results.post = 'error'; });
  const ws = new WebSocket(${JSON.stringify(BASE.replace(/^http/, 'ws'))} + '/ws/exec/${C_BREAKOUT}');
  ws.onmessage = () => { window.results.ws = 'data'; ws.close(); };
  ws.onerror = () => { if (!window.results.ws) window.results.ws = 'rejected'; };
  ws.onclose = () => { if (!window.results.ws) window.results.ws = 'rejected'; };
</script>`;

(async () => {
  const chromePath = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
  if (!chromePath) throw new Error('No Chrome/Edge found. Set CHROME_PATH.');

  cleanup();
  // A label value that tries to break out of an HTML attribute
  docker('run', '-d', '--name', C_BREAKOUT,
    '--label', 'servedash.url=http://x" onmouseover="window.__sd_marker=1" data-z="',
    'alpine', 'sleep', '600');
  // A javascript: URL
  docker('run', '-d', '--name', C_JSURL,
    '--label', 'servedash.url=javascript:window.__sd_marker=2',
    'alpine', 'sleep', '600');
  docker('run', '-d', '--name', C_PROJECT,
    '--label', `com.docker.compose.project=${PROJECT_PAYLOAD}`,
    '--label', `com.docker.compose.service=${PROJECT_PAYLOAD}`,
    '--label', `com.docker.compose.depends_on=${PROJECT_PAYLOAD}:service_started:false`,
    'alpine', 'sleep', '600');
  docker('run', '-d', '--name', C_LOGS, 'alpine', 'sh', '-c',
    `while true; do echo '<img src=x onerror="window.__sd_marker=4">'; sleep 1; done`);

  const otherSite = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(OTHER_SITE_PAGE);
  }).listen(OTHER_SITE_PORT);

  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  try {
    // ── API and headers (no browser) ─────────────────────────
    const r = await fetch(`${BASE}/api/containers`, { headers: { Origin: 'https://other.example' } });
    check('API sends no Access-Control-Allow-Origin', !r.headers.get('access-control-allow-origin'),
      `got ${r.headers.get('access-control-allow-origin')}`);
    const csp = r.headers.get('content-security-policy') || '';
    check("CSP present with script-src 'self'", /script-src 'self'(;|$)/.test(csp), csp ? '' : 'missing');
    check('CSP forbids framing', /frame-ancestors 'none'/.test(csp));
    check('X-Frame-Options DENY', r.headers.get('x-frame-options') === 'DENY');
    check('no X-Powered-By header', !r.headers.get('x-powered-by'), r.headers.get('x-powered-by') || '');
    check('Permissions-Policy turns off unused browser features', /camera=\(\)/.test(r.headers.get('permissions-policy') || ''));

    // Container ids go into Docker API paths unescaped, so "../" must never
    // get through (it would point the request at another Docker endpoint).
    for (const [how, url, method] of [
      ['GET', `${BASE}/api/containers/..%2F..%2Fversion%3F/logs`, 'GET'],
      ['GET (live logs)', `${BASE}/api/containers/x%2F..%2F..%2Finfo%3F/logs/stream`, 'GET'],
      ['POST', `${BASE}/api/containers/..%2F..%2Fimages%2Fprune%3F/start`, 'POST'],
    ]) {
      const rr = await fetch(url, { method });
      check(`container id with ../ is refused (${how})`, rr.status === 400, `status ${rr.status}`);
    }
    check('container id with ../ is refused (terminal WebSocket)',
      (await wsFromOrigin(undefined, '..%2F..%2Fversion%3F')) === 'rejected');

    // At most 10 terminals at once: the 11th is refused, closing frees them.
    {
      const socks = [];
      const opened = await Promise.all(Array.from({ length: 11 }, () => new Promise((resolve) => {
        const sk = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws/exec/${C_BREAKOUT}`);
        socks.push(sk);
        sk.on('message', () => resolve('open'));
        sk.on('unexpected-response', (q, res2) => resolve(`http ${res2.statusCode}`));
        sk.on('error', () => resolve('error'));
        setTimeout(() => resolve('timeout'), 8000);
      })));
      socks.forEach((sk) => { try { sk.terminate(); } catch {} });
      const nOpen = opened.filter((x) => x === 'open').length;
      check('at most 10 terminals at once (the 11th gets 429)', nOpen === 10 && opened.includes('http 429'), opened.join(','));
      await new Promise((res2) => setTimeout(res2, 1500));
      check('...and closing them frees the slots', (await wsFromOrigin(undefined, C_BREAKOUT)) === 'data');
    }

    const list = await r.json();
    const byName = Object.fromEntries(list.map((c) => [c.name, c]));
    check('quote-breakout label URL is dropped by the API', byName[C_BREAKOUT] && byName[C_BREAKOUT].url === null,
      JSON.stringify(byName[C_BREAKOUT] && byName[C_BREAKOUT].url));
    check('javascript: label URL is dropped by the API', byName[C_JSURL] && byName[C_JSURL].url === null,
      JSON.stringify(byName[C_JSURL] && byName[C_JSURL].url));

    const post = await fetch(`${BASE}/api/containers/${C_BREAKOUT}/restart`, {
      method: 'POST', headers: { Origin: 'https://other.example' },
    });
    check('POST with a foreign Origin is rejected', post.status === 403, `status ${post.status}`);
    const postSite = await fetch(`${BASE}/api/containers/${C_BREAKOUT}/restart`, {
      method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    check('POST with Sec-Fetch-Site: cross-site is rejected', postSite.status === 403, `status ${postSite.status}`);

    // Live logs and download are GETs, so they check the origin themselves
    for (const [what, path] of [['live log stream', 'logs/stream'], ['log download', 'logs/download']]) {
      const rr = await fetch(`${BASE}/api/containers/${C_LOGS}/${path}`, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
      check(`${what} from another site is rejected`, rr.status === 403, `status ${rr.status}`);
      if (rr.body) await rr.body.cancel().catch(() => {});
    }

    check('WebSocket with a foreign Origin is rejected',
      (await wsFromOrigin('https://other.example', C_BREAKOUT)) === 'rejected');

    // ── Servedash's own page ─────────────────────────────────
    const page = await browser.newPage();
    const cspErrors = [];
    page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) cspErrors.push(m.text()); });
    page.on('pageerror', (e) => cspErrors.push(`pageerror: ${e.message}`));
    await page.goto(BASE, { waitUntil: 'networkidle' });
    await page.waitForSelector(`[data-name="${C_BREAKOUT}"]`, { timeout: 10000 });

    const injected = await page.evaluate(() =>
      [...document.querySelectorAll('#container *')].some((el) =>
        [...el.attributes].some((a) => /^on/i.test(a.name))));
    check('no inline on* attributes anywhere in the rendered cards', !injected);

    await page.hover(`[data-name="${C_BREAKOUT}"] .ca.open`).catch(() => {});
    await page.click(`[data-name="${C_JSURL}"] .ca.open`, { force: true, timeout: 2000 }).catch(() => {});
    check('label payloads did not run', (await page.evaluate(() => window.__sd_marker)) === undefined);

    // Group mode renders the compose project label in a header.
    const gp = await browser.newPage();
    gp.on('pageerror', (e) => cspErrors.push(`group page: ${e.message}`));
    await gp.addInitScript(() => localStorage.setItem('sd-group', '1'));
    await gp.goto(BASE, { waitUntil: 'networkidle' });
    await gp.waitForSelector(`[data-name="${C_PROJECT}"]`, { timeout: 10000 });
    const grp = await gp.evaluate((payload) => {
      const sec = [...document.querySelectorAll('#container .group')].find((g) => g.dataset.group === payload);
      return {
        found: !!sec,
        text: sec && sec.querySelector('.group-name').textContent,
        imgs: document.querySelectorAll('#container .group-head img').length,
        onAttrs: [...document.querySelectorAll('#container *')].some((el) => [...el.attributes].some((a) => /^on/i.test(a.name))),
        marker: window.__sd_marker,
      };
    }, PROJECT_PAYLOAD);
    check('compose project label shows as plain text in the group header',
      grp.found && grp.text === PROJECT_PAYLOAD && grp.imgs === 0 && !grp.onAttrs && grp.marker === undefined, JSON.stringify(grp));
    await gp.close();

    // Topology map: the same labels end up in bubble names, tooltips and the
    // side panel. Hover and click the node, then look for injected markup.
    const mp = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    mp.on('pageerror', (e) => cspErrors.push(`map page: ${e.message}`));
    mp.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) cspErrors.push(`map page: ${m.text()}`); });
    await mp.addInitScript(() => localStorage.setItem('sd-view', 'map'));
    await mp.goto(BASE, { waitUntil: 'networkidle' });
    await mp.waitForSelector(`[data-tid="c:${C_PROJECT}"]`, { timeout: 10000 });
    await mp.waitForTimeout(2500);
    const nb = await (await mp.$(`[data-tid="c:${C_PROJECT}"] .tn-body`)).boundingBox();
    await mp.mouse.move(nb.x + nb.width / 2, nb.y + nb.height / 2);
    await mp.waitForTimeout(200);
    await mp.mouse.click(nb.x + nb.width / 2, nb.y + nb.height / 2);
    await mp.waitForTimeout(300);
    const topo = await mp.evaluate(() => ({
      panel: document.querySelector('.topo-panel').classList.contains('open'),
      panelText: document.querySelector('.topo-panel').textContent,
      imgs: document.querySelectorAll('.topo img').length,
      onAttrs: [...document.querySelectorAll('.topo *')].some((el) => [...el.attributes].some((a) => /^on/i.test(a.name))),
      marker: window.__sd_marker,
    }));
    check('topology map: project / service / depends_on labels stay plain text',
      topo.panel && topo.panelText.includes(PROJECT_PAYLOAD) && topo.imgs === 0 && !topo.onAttrs && topo.marker === undefined,
      JSON.stringify({ ...topo, panelText: topo.panelText.slice(0, 60) }));
    await mp.close();

    // The map is drawn with DOM calls only; keep it that way.
    const topoSrc = fs.readFileSync(require('path').join(__dirname, '../../frontend/public/topo.js'), 'utf8');
    check('topo.js never parses strings as HTML', !/\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write/.test(topoSrc));

    // Log lines are a container's own output: they must stay text, in the
    // normal view and while following.
    const lp = await browser.newPage();
    lp.on('pageerror', (e) => cspErrors.push(`logs page: ${e.message}`));
    await lp.addInitScript(() => { localStorage.setItem('sd-view', 'grid'); localStorage.setItem('sd-log-follow', '0'); });
    await lp.goto(BASE, { waitUntil: 'networkidle' });
    await lp.waitForSelector(`.card[data-name="${C_LOGS}"]`, { timeout: 10000 });
    await lp.click(`.card[data-name="${C_LOGS}"] .ca.logs`);
    await lp.waitForSelector('#logBody .log-line', { timeout: 10000 });
    await lp.click('#followBtn');
    await lp.waitForTimeout(2500);
    const lg = await lp.evaluate(() => ({
      lines: document.querySelectorAll('#logBody .log-line').length,
      text: (document.querySelector('#logBody .log-txt') || {}).textContent,
      imgs: document.querySelectorAll('#logBody img').length,
      marker: window.__sd_marker,
    }));
    check('log lines with markup show as text (tail and follow)',
      lg.lines > 1 && /<img/.test(lg.text || '') && lg.imgs === 0 && lg.marker === undefined, JSON.stringify(lg));
    await lp.close();

    // CSP as a second line of defense: an inline handler added at runtime must
    // not run. Done in a separate page, because the browser logs the blocked
    // attempt as a CSP violation, and the real UI page must have none.
    const probe = await browser.newPage();
    await probe.goto(BASE, { waitUntil: 'networkidle' });
    const cspHeld = await probe.evaluate(() => {
      const b = document.createElement('button');
      b.setAttribute('onclick', 'window.__sd_csp=1');
      document.body.appendChild(b); b.click(); b.remove();
      return window.__sd_csp === undefined;
    });
    check('CSP blocks inline event handlers', cspHeld);

    // Positive checks: the real UI still works
    const before = startedAt(C_BREAKOUT);
    const ownPost = await page.evaluate(async (n) =>
      (await fetch(`/api/containers/${n}/restart`, { method: 'POST' })).status, C_BREAKOUT);
    check('own page can still restart a container', ownPost === 200, `status ${ownPost}`);
    check('...and it actually restarted', startedAt(C_BREAKOUT) !== before);

    const ownWs = await page.evaluate((n) => new Promise((resolve) => {
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/exec/${n}`);
      ws.onmessage = () => { ws.close(); resolve('data'); };
      ws.onerror = () => resolve('error');
      setTimeout(() => resolve('timeout'), 5000);
    }), C_BREAKOUT);
    check('own page can still open the terminal', ownWs === 'data', ownWs);
    check('no CSP violations or script errors on the page', cspErrors.length === 0, cspErrors.join(' | '));

    // ── A page on another site, in the same browser ──────────
    const beforeCross = startedAt(C_BREAKOUT);
    const evil = await browser.newPage();
    await evil.goto(`http://localhost:${OTHER_SITE_PORT}/`);
    await evil.waitForFunction(() => window.results && window.results.ws, null, { timeout: 8000 }).catch(() => {});
    await new Promise((res) => setTimeout(res, 1500)); // give a restart time to show up, if it happened
    const res = await evil.evaluate(() => window.results);
    check('other site cannot restart a container', startedAt(C_BREAKOUT) === beforeCross);
    check('other site cannot open the terminal', res && res.ws === 'rejected', JSON.stringify(res));
  } finally {
    await browser.close();
    otherSite.close();
    cleanup();
  }

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll security checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('ERROR', e.message);
  cleanup();
  process.exit(2);
});
