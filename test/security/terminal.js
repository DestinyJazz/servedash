// Regression check for the terminal's server side: slots are freed, shells
// end when the terminal closes, and bad messages can't take Servedash down.
//
// Run with the dev instance up (its image is reused):
//   docker compose -f docker-compose.dev.yml up -d --build
//   cd test/security && npm ci && node terminal.js
// To run it against another image: SERVEDASH_IMAGE=<image> node terminal.js
//
// Starts its own Servedash (sd-term-app, :3105) so a crash or a stuck slot
// doesn't touch the dev instance, plus two containers to open terminals in
// (busybox ash and bash). Everything is removed at the end, pass or fail.
// Takes about two minutes: one check waits for a dead connection to be noticed.

const { execFileSync } = require('child_process');
const WebSocket = require('ws');

const BASE = 'http://localhost:3105';
const C_APP = 'sd-term-app';
const C_ASH = 'sd-term-ash';
const C_BASH = 'sd-term-bash';
const ALL = [C_APP, C_ASH, C_BASH];
const CAP = 10;

let failures = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures++;
}
function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function cleanup() {
  for (const n of ALL) {
    try { execFileSync('docker', ['rm', '-f', n], { stdio: 'ignore' }); } catch { /* not there */ }
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return true;
    if (Date.now() > end) return false;
    await sleep(250);
  }
}
async function waitUp() {
  if (!(await until(async () => { try { return (await fetch(`${BASE}/api/session`)).ok; } catch { return false; } }))) {
    throw new Error(`${BASE} did not come up`);
  }
}

// Command lines running in a container, without its main process
function procs(name) {
  return docker('top', name, '-eo', 'pid,args').split('\n').slice(1)
    .map((l) => l.trim().replace(/^\d+\s+/, '')).filter((l) => l !== 'sleep 5000');
}

// A terminal: collects the output, and resolves `ready` on the first of it.
// state: 'connecting' | 'open' | 'http <status>' | 'error' | 'closed'
function terminal(container, { onOpen, options } = {}) {
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws/exec/${container}`, options);
  const t = { ws, out: '', state: 'connecting', code: null };
  t.type = (text) => ws.send(JSON.stringify({ type: 'data', data: Buffer.from(text).toString('base64') }));
  t.closed = new Promise((resolve) => ws.on('close', (code) => {
    t.code = code;
    if (t.state === 'open' || t.state === 'connecting') t.state = 'closed';
    resolve();
  }));
  t.ready = new Promise((resolve) => {
    ws.on('open', () => { t.state = 'open'; if (onOpen) onOpen(t); });
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.type === 'data') t.out += Buffer.from(m.data, 'base64').toString('utf8');
      if (m.type === 'error') t.out += `[error] ${m.message}`;
      resolve(t);
    });
    ws.on('unexpected-response', (q, res) => { t.state = `http ${res.statusCode}`; ws.terminate(); resolve(t); });
    ws.on('error', () => { if (t.state === 'connecting') t.state = 'error'; resolve(t); });
    ws.on('close', () => resolve(t));
    setTimeout(() => resolve(t), 10000);
  });
  t.shows = (re, ms) => until(() => re.test(t.out), ms || 6000);
  t.close = () => { ws.close(); return t.closed; };
  return t;
}
// Opens one normal terminal, says whether it worked, and closes it again
async function canOpen(container) {
  const t = await terminal(container).ready;
  const ok = t.state === 'open' && /[#$] /.test(t.out);
  if (t.state === 'open') await t.close();
  return { ok, state: t.state };
}

(async () => {
  const image = process.env.SERVEDASH_IMAGE || docker('inspect', '-f', '{{.Config.Image}}', 'servedash-dev');
  cleanup();
  docker('run', '-d', '--name', C_ASH, 'alpine', 'sleep', '5000');
  docker('run', '-d', '--name', C_BASH, 'bash:5.2', 'sleep', '5000');
  docker('run', '-d', '--name', C_APP, '-p', '127.0.0.1:3105:3000',
    '-v', '/var/run/docker.sock:/var/run/docker.sock', image);
  await waitUp();
  // A clean Servedash for the next section, so a slot stuck in one section
  // can't make every later check fail with 429 and hide what it tests.
  let startedAt;
  const freshApp = async () => {
    docker('restart', '-t', '0', C_APP);
    await waitUp();
    startedAt = docker('inspect', '-f', '{{.State.StartedAt}}', C_APP);
  };

  try {
    // ── Shells end with the terminal ─────────────────────────
    for (const [c, what] of [[C_ASH, 'ash'], [C_BASH, 'bash']]) {
      let t = await terminal(c).ready;
      await t.shows(/[#$] /);
      check(`${what}: terminal works, and the PID line stays hidden`,
        t.state === 'open' && /[#$] /.test(t.out) && !/servedash-shell-pid/.test(t.out), JSON.stringify(t.out.slice(0, 60)));
      await t.close();
      check(`${what}: closing the terminal ends the shell`, await until(() => procs(c).length === 0), procs(c).join(' | '));

      t = await terminal(c).ready;
      await t.shows(/[#$] /);
      t.type('sleep 4001\n');
      const ran = await until(() => procs(c).includes('sleep 4001'));
      await t.close();
      check(`${what}: a command still running in it ends too`, ran && await until(() => procs(c).length === 0), procs(c).join(' | '));

      t = await terminal(c).ready;
      await t.shows(/[#$] /);
      t.type("trap '' HUP; echo ignoring-$((40+2))\n");
      const trapped = await t.shows(/ignoring-42/);
      await t.close();
      check(`${what}: a shell that ignores the hangup is ended anyway`, trapped && await until(() => procs(c).length === 0), procs(c).join(' | '));
    }

    let t = await terminal(C_ASH).ready;
    await t.shows(/[#$] /);
    t.type('nohup sleep 4002 >/dev/null 2>&1 &\n');
    const bg = await until(() => procs(C_ASH).includes('sleep 4002'));
    await t.close();
    const shellGone = await until(() => procs(C_ASH).every((p) => p === 'sleep 4002'));
    check('a nohup job keeps running, like after closing any terminal',
      bg && shellGone && procs(C_ASH).join() === 'sleep 4002', procs(C_ASH).join(' | '));
    docker('exec', C_ASH, 'pkill', '-f', 'sleep 4002');

    t = await terminal(C_ASH).ready;
    await t.shows(/[#$] /);
    t.type('exit\n');
    await Promise.race([t.closed, sleep(5000)]);
    check('typing exit closes the terminal normally', t.code === 1000, `code ${t.code}`);

    // ── Slots ────────────────────────────────────────────────
    // Closed before the shell is up. The server used to start listening for
    // the close only after that, so it never gave these slots back.
    for (let i = 0; i < CAP + 2; i++) {
      const e = terminal(C_ASH, { onOpen: (x) => x.ws.close() });
      await Promise.race([e.closed, sleep(5000)]);
      await sleep(400);
    }
    await sleep(2000);
    let r = await canOpen(C_ASH);
    check(`${CAP + 2} terminals closed before the shell was up: the next one still opens`, r.ok, r.state);
    check('...and none of their shells is left', await until(() => procs(C_ASH).length === 0), procs(C_ASH).join(' | '));

    // The same at different moments, to hit each step of starting a shell
    for (let ms = 0; ms < 400; ms += 25) {
      const e = terminal(C_ASH, { onOpen: (x) => setTimeout(() => x.ws.terminate(), ms) });
      await Promise.race([e.closed, sleep(5000)]);
    }
    check('dropped at any moment while starting: no shell is left', await until(() => procs(C_ASH).length === 0), procs(C_ASH).join(' | '));
    // A slot comes back a moment after its shell ends. One that leaked never does.
    await sleep(1500);
    const many = await Promise.all(Array.from({ length: CAP + 1 }, () => terminal(C_ASH).ready));
    check(`...and all ${CAP} slots are free again, the next gets 429`,
      many.filter((x) => x.state === 'open').length === CAP && many.some((x) => x.state === 'http 429'), many.map((x) => x.state).join());
    many.forEach((x) => x.ws.terminate());
    check('dropping all of them ends every shell', await until(() => procs(C_ASH).length === 0), procs(C_ASH).join(' | '));
    await sleep(1500);   // as above
    const again = await Promise.all(Array.from({ length: CAP }, () => terminal(C_ASH).ready));
    check('...and frees every slot', again.every((x) => x.state === 'open'), again.map((x) => x.state).join());
    again.forEach((x) => x.ws.terminate());
    await until(() => procs(C_ASH).length === 0);
    await sleep(1500);

    // The container goes away, or can't be reached, while terminals are open
    for (const [what, act, undo] of [['killed', 'kill', 'start'], ['paused', 'pause', 'unpause']]) {
      await freshApp();
      const open = await Promise.all(Array.from({ length: CAP }, () => terminal(C_BASH).ready));
      const nOpen = open.filter((x) => x.state === 'open').length;
      docker(act, C_BASH);
      open.forEach((x) => x.ws.close());
      await sleep(1000);
      const freed = await until(async () => (await canOpen(C_ASH)).ok, 25000);
      check(`container ${what} with ${CAP} terminals open: the slots come back`, nOpen === CAP && freed, `${nOpen} were open`);
      docker(undo, C_BASH);
    }

    // ── What the browser sends ───────────────────────────────
    await freshApp();
    // Sent as soon as it connects, before the shell is up: must not be lost
    t = terminal(C_ASH, {
      onOpen: (x) => {
        x.ws.send(JSON.stringify({ type: 'resize', cols: 123, rows: 45 }));
        x.type('sleep 1; echo size:$(stty size)\n');
      },
    });
    const sized = await t.shows(/size:45 123/, 8000);
    check('size and typing sent before the shell is up both arrive', sized, JSON.stringify(t.out.slice(-60)));
    if (t.state === 'open') await t.close();

    const alive = async () => {
      await sleep(700);
      try { return (await fetch(`${BASE}/api/config`)).ok && docker('inspect', '-f', '{{.State.StartedAt}}', C_APP) === startedAt; } catch { return false; }
    };
    for (const bad of ['not json', 'null', '5', '{"type":"data"}', '{"type":"data","data":5}',
      '{"type":"resize"}', '{"type":"resize","cols":"x","rows":-1}']) {
      const b = await terminal(C_ASH).ready;
      if (b.state === 'open') b.ws.send(bad);
      check(`bad message ${bad}: Servedash keeps running`, b.state === 'open' && await alive(), b.state);
      b.ws.terminate();
      await freshApp();   // it may have crashed
    }
    const b = await terminal(C_ASH).ready;
    if (b.state === 'open') b.ws._socket.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));   // not a valid WebSocket frame
    check('broken WebSocket frame: Servedash keeps running', b.state === 'open' && await alive(), b.state);
    b.ws.terminate();

    // ── A connection that died without closing ───────────────
    // (laptop asleep, Wi-Fi gone): it never answers pings. A normal one does.
    await freshApp();
    docker('restart', '-t', '0', C_ASH);
    const dead = await terminal(C_ASH, { options: { autoPong: false } }).ready;
    const healthy = await terminal(C_ASH).ready;
    await Promise.race([dead.closed, sleep(75000)]);
    check('a connection that stops answering is closed', dead.state === 'closed', dead.state);
    check('...while one that answers stays open', healthy.state === 'open', healthy.state);
    dead.ws.terminate();
    healthy.ws.terminate();
    check('...and both shells end', await until(() => procs(C_ASH).length === 0), procs(C_ASH).join(' | '));
  } finally {
    cleanup();
  }

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll terminal checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => {
  console.error('ERROR', e.message);
  cleanup();
  process.exit(2);
});
