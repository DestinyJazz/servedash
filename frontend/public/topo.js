// Topology map: "bubble islands".
//
// Each compose project is a soft bubble around its containers, networks are
// small hubs that tie the islands together, depends_on is a dashed arrow, and
// published ports hang off a globe on the left. Everything moves on a small
// force simulation, and every animation stands for real data:
//   breathing = running (faster with more CPU), red glow + shake = unhealthy,
//   spinning ring = restarting, grey and sinking = stopped,
//   dots on a network line = the container's own traffic (out / in).
//
// Security: names, projects, services, networks and depends_on can all come
// from an image's LABEL. This file never uses innerHTML: every string goes in
// with textContent, setAttribute or dataset. Buttons in the side panel use
// the same data-action delegation as the cards, so read-only mode, the login
// and the origin checks all apply unchanged.
//
// Loaded before app.js; it only reads app.js globals (containers, filtered(),
// sClass(), updates, ...) when the map is drawn.

(function () {
  const NS = 'http://www.w3.org/2000/svg';
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const ALPHA_MIN = 0.004;
  const LINK = {            // spring length and strength per link kind
    net:  { len: 55,  k: 0.08 },
    dep:  { len: 65,  k: 0.10 },
    port: { len: 120, k: 0.012 },   // weak: the globe shouldn't drag islands around
  };

  // ── persisted UI state ─────────────────────────────────────
  function load(key, def) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v == null ? def : v; } catch { return def; }
  }
  function save(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* private mode */ } }

  const store = {
    pos: load('sd-topo-pos', {}),                      // node id -> { x, y, p (pinned) }
    collapsed: new Set(load('sd-topo-collapsed', [])), // compose projects folded into one node
    collapsedSet: load('sd-topo-collapsed', null) !== null,
    legend: Object.assign({ net: true, dep: true, port: true, bridge: false }, load('sd-topo-legend', {})),
  };

  // ── runtime state ──────────────────────────────────────────
  let root = null, svg, world, L = {}, tip, panel, emptyMsg;
  let nodes = new Map();          // id -> node
  let links = [];
  let hulls = new Map();          // project -> { g, path, name, sum }
  let adj = new Map();            // id -> Set(neighbour ids)
  let view = { x: 0, y: 0, k: 1 };
  let alpha = 0, raf = 0, lastT = 0, settledSaved = true, movingCls = false;
  let autoFit = true;
  let selected = null, hovered = null, focusNet = null;
  let pointers = new Map(), drag = null, pinch = null;
  const netPrev = new Map();      // container name -> { rx, tx, t }
  const rates = new Map();        // container name -> { rx, tx } bytes/s
  let listeners = [];

  // ── small helpers ──────────────────────────────────────────
  function el(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs || {}) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }
  function div(cls, parent, text) {
    const e = document.createElement('div');
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    if (parent) parent.appendChild(e);
    return e;
  }
  function on(target, type, fn, opts) { target.addEventListener(type, fn, opts); listeners.push([target, type, fn, opts]); }
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  function hue(s) { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h % 360; }
  function short(s, n) { s = String(s); return s.length > n ? s.slice(0, n - 1) + '…' : s; }
  function fmtRate(b) {
    if (b < 1024) return `${Math.round(b)} B/s`;
    if (b < 1048576) return `${(b / 1024).toFixed(1)} KB/s`;
    return `${(b / 1048576).toFixed(1)} MB/s`;
  }
  // 0 = no dots; 1..4 grows with order of magnitude (100 B/s .. 1 MB/s+)
  function level(b) { return !b || b < 64 ? 0 : clamp(Math.floor(Math.log10(b)) - 1, 1, 4); }
  function arc(r, frac) {
    frac = clamp(frac, 0, 0.9999);
    if (frac <= 0) return '';
    const a = frac * Math.PI * 2 - Math.PI / 2;
    const x = r * Math.cos(a), y = r * Math.sin(a);
    return `M 0 ${-r} A ${r} ${r} 0 ${frac > 0.5 ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)}`;
  }
  function radiusOf(c) {
    if (c.status !== 'running') return 12;
    const mb = c.stats ? c.stats.memUsage : 0;
    return 14 + Math.min(16, Math.sqrt(mb) * 1.1);
  }
  function isRunningish(c) { return c.status === 'running'; }
  // A container's project; a network hub that only one project uses belongs
  // to that project too, so it sits inside the bubble instead of on its edge.
  function projectOf(n) {
    if (n.spec.kind === 'container') return n.spec.c.project || null;
    if (n.spec.kind === 'net') return n.spec.project || null;
    return null;
  }
  // Box around a node and its name label, for collisions (labels are ~5.6px
  // per character at 10px). Without this, names of neighbours overlap.
  function box(n) {
    const lw = n.labelW || 0;
    return { hw: Math.max(n.r + 5, lw / 2 + 4), top: n.r + 6, bottom: n.r + (lw ? 24 : 6) };
  }

  // ── traffic rates from two polls ───────────────────────────
  function sampleRates(list) {
    const now = Date.now();
    for (const c of list) {
      if (!c.stats || c.stats.netRx == null) { netPrev.delete(c.name); rates.delete(c.name); continue; }
      const prev = netPrev.get(c.name);
      if (prev && now > prev.t) {
        const dt = (now - prev.t) / 1000;
        const rx = c.stats.netRx - prev.rx, tx = c.stats.netTx - prev.tx;
        if (rx >= 0 && tx >= 0 && dt > 0.5) rates.set(c.name, { rx: rx / dt, tx: tx / dt });
      }
      netPrev.set(c.name, { rx: c.stats.netRx, tx: c.stats.netTx, t: now });
    }
  }

  // ── mount / unmount ────────────────────────────────────────
  function mount(wrap) {
    wrap.replaceChildren();
    root = div('topo', wrap);
    svg = el('svg', { class: 'topo-svg', role: 'img', 'aria-label': 'Container topology map' }, root);
    const defs = el('defs', {}, svg);
    const m = el('marker', { id: 'tarrow', viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' }, defs);
    el('path', { d: 'M0,0 L10,5 L0,10 z', class: 'tarrow' }, m);
    world = el('g', { class: 'topo-world' }, svg);
    L.hull = el('g', {}, world);
    L.link = el('g', {}, world);
    L.part = el('g', { class: 'topo-parts' }, world);
    L.label = el('g', {}, world);
    L.node = el('g', {}, world);

    tip = div('topo-tip', root);
    panel = div('topo-panel', root);
    emptyMsg = div('topo-empty', root, 'No containers to show');

    // Controls (top left)
    const ctrl = div('topo-ctrl', root);
    const mk = (label, title, fn) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'topo-cbtn'; b.textContent = label; b.title = title;
      b.addEventListener('click', fn);
      ctrl.appendChild(b);
    };
    mk('Fit', 'Zoom to show everything (F)', () => { autoFit = false; fitView(1); });
    mk('Collapse all', 'Fold every compose project into one node', () => { setAllCollapsed(true); });
    mk('Expand all', 'Show every container', () => { setAllCollapsed(false); });
    mk('Reset layout', 'Forget dragged and pinned positions', resetLayout);

    // Legend (bottom left)
    const leg = div('topo-legend', root);
    const toggle = (key, label, title) => {
      const lab = document.createElement('label');
      lab.title = title;
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = !!store.legend[key];
      cb.addEventListener('change', () => { store.legend[key] = cb.checked; save('sd-topo-legend', store.legend); renderTopo(); });
      const sw = document.createElement('span'); sw.className = `lg-sw lg-${key}`;
      lab.append(cb, sw, document.createTextNode(label));
      leg.appendChild(lab);
    };
    toggle('net', 'Networks', 'Lines from containers to the Docker networks they are on');
    toggle('dep', 'depends_on', 'Dashed arrows from a compose service to the services it depends on');
    toggle('port', 'Published ports', 'Lines from the globe to containers with published TCP ports');
    toggle('bridge', 'Default bridge', 'The default "bridge" network. Most standalone containers are on it, so it is off by default');
    const note = div('lg-note', leg);
    const dOut = document.createElement('span'); dOut.className = 'lg-dot tx';
    const dIn = document.createElement('span'); dIn.className = 'lg-dot rx';
    note.append(dOut, document.createTextNode(' out '), dIn, document.createTextNode(" in: each container's total network traffic, not traffic between two containers"));

    // Interaction
    on(svg, 'pointerdown', onDown);
    on(svg, 'pointermove', onMove);
    on(svg, 'pointerup', onUp);
    on(svg, 'pointercancel', onUp);
    on(svg, 'pointerleave', () => { if (!drag) setHover(null); });
    on(svg, 'wheel', onWheel, { passive: false });
    on(svg, 'dblclick', onDbl);
    on(svg, 'keydown', (e) => {
      const t = e.target.closest && e.target.closest('[data-tid]');
      if (t && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); clickNode(nodes.get(t.dataset.tid)); }
    });
    on(panel, 'click', (e) => { if (e.target.closest('.tp-close')) select(null); });
    on(document, 'keydown', onKey);
    on(document, 'visibilitychange', () => {
      if (document.hidden) { if (raf) cancelAnimationFrame(raf); raf = 0; lastT = 0; } else kick(0);
    });
    on(window, 'resize', () => { if (autoFit) fitView(1); });
  }

  function unmount() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0; lastT = 0;
    if (root) savePositions();
    for (const [t, type, fn, opts] of listeners) t.removeEventListener(type, fn, opts);
    listeners = [];
    root = null; nodes = new Map(); links = []; hulls = new Map(); adj = new Map(); movingCls = false;
    selected = hovered = focusNet = null; drag = pinch = null; pointers.clear();
    autoFit = true; alpha = 0;
  }

  // ── build the graph from the container list ────────────────
  function build(list, match) {
    const want = new Map();           // id -> spec
    const nodeOf = new Map();         // container name -> node id
    const members = new Map();        // project -> [containers]
    list.forEach((c) => { if (c.project) { if (!members.has(c.project)) members.set(c.project, []); members.get(c.project).push(c); } });

    for (const c of list) {
      if (c.project && store.collapsed.has(c.project)) {
        const id = `s:${c.project}`;
        nodeOf.set(c.name, id);
        if (!want.has(id)) want.set(id, { kind: 'stack', key: c.project, members: members.get(c.project) });
      } else {
        const id = `c:${c.name}`;
        nodeOf.set(c.name, id);
        want.set(id, { kind: 'container', c });
      }
    }

    const linkMap = new Map();
    const addLink = (kind, s, t, extra) => {
      if (!s || !t || s === t) return;
      const key = `${kind}|${s}|${t}`;
      const cur = linkMap.get(key);
      if (cur) { if (extra && extra.ports) cur.ports.push(...extra.ports); return; }
      linkMap.set(key, Object.assign({ kind, s, t, ports: [] }, extra || {}));
    };

    if (store.legend.net) {
      for (const c of list) {
        for (const n of c.networks || []) {
          if (n === 'none' || (n === 'bridge' && !store.legend.bridge)) continue;
          const hid = `n:${n}`;
          if (!want.has(hid)) want.set(hid, { kind: 'net', key: n, members: [] });
          want.get(hid).members.push(c);
          const src = nodeOf.get(c.name);
          addLink('net', src, hid, { cname: src.startsWith('c:') ? c.name : null });
        }
      }
    }
    if (store.legend.dep) {
      const bySvc = new Map();
      list.forEach((c) => { if (c.project && c.service) {
        const k = `${c.project}\u0000${c.service}`;
        if (!bySvc.has(k)) bySvc.set(k, []);
        bySvc.get(k).push(c);
      } });
      for (const c of list) {
        if (!c.project) continue;
        for (const svc of c.dependsOn || []) {
          for (const t of bySvc.get(`${c.project}\u0000${svc}`) || []) addLink('dep', nodeOf.get(c.name), nodeOf.get(t.name));
        }
      }
    }
    if (store.legend.port) {
      for (const c of list) {
        const pubs = (c.ports || []).filter((p) => p.PublicPort && p.Type !== 'udp');
        if (!pubs.length) continue;
        if (!want.has('w')) want.set('w', { kind: 'world' });
        addLink('port', 'w', nodeOf.get(c.name), { ports: pubs.map((p) => p.PublicPort) });
      }
    }

    for (const spec of want.values()) {
      if (spec.kind !== 'net') continue;
      const ps = new Set(spec.members.map((c) => c.project || ''));
      spec.project = ps.size === 1 && !ps.has('') && !store.collapsed.has([...ps][0]) ? [...ps][0] : null;
    }

    // Nodes: remove, add, update
    let structural = false;
    for (const [id, n] of nodes) if (!want.has(id)) { removeNode(n); structural = true; }
    for (const [id, spec] of want) {
      let n = nodes.get(id);
      if (!n) { n = createNode(id, spec); nodes.set(id, n); structural = true; }
      n.spec = spec;
    }
    for (const n of nodes.values()) if (!n.leaving) applyNode(n, match);

    // Links: rebuilt every time (cheap), particles with them
    L.link.replaceChildren(); L.part.replaceChildren(); L.label.replaceChildren();
    links = [];
    adj = new Map();
    const link = (a, b) => { if (!adj.has(a)) adj.set(a, new Set()); adj.get(a).add(b); };
    for (const l of linkMap.values()) {
      if (!nodes.has(l.s) || !nodes.has(l.t)) continue;
      l.el = el('line', { class: `tl ${l.kind}` }, L.link);
      if (l.kind === 'port') {
        l.label = el('text', { class: 'tl-label' }, L.label);
        const ps = [...new Set(l.ports)].sort((a, b) => a - b);
        l.label.textContent = ps.slice(0, 3).map((p) => `:${p}`).join(' ') + (ps.length > 3 ? ' …' : '');
      }
      l.parts = [];
      if (l.kind === 'net' && l.cname && !reduceMotion.matches) {
        const c = nodes.get(l.s).spec.c;
        const r = rates.get(l.cname);
        if (c && isRunningish(c) && r) {
          for (const [dir, bytes] of [['tx', r.tx], ['rx', r.rx]]) {
            const lv = level(bytes);
            for (let i = 0; i < lv; i++) {
              l.parts.push({ el: el('circle', { class: `tp ${dir}`, r: '2.2' }, L.part), t: i / lv, dir, speed: 0.25 + 0.12 * lv });
            }
          }
        }
      }
      links.push(l);
      link(l.s, l.t); link(l.t, l.s);
    }

    // Hulls around expanded projects
    const projects = new Set();
    for (const n of nodes.values()) if (!n.leaving && n.spec.kind === 'container' && n.spec.c.project) projects.add(n.spec.c.project);
    for (const [p, h] of hulls) if (!projects.has(p)) { h.g.remove(); hulls.delete(p); }
    for (const p of projects) {
      let h = hulls.get(p);
      if (!h) {
        h = { g: el('g', { class: 'hull' }, L.hull) };
        h.g.dataset.hull = p;
        h.path = el('path', { class: 'hull-path' }, h.g);   // neutral dashed outline, styled in CSS
        h.name = el('text', { class: 'hull-name' }, h.g);
        h.sum = el('text', { class: 'hull-sum' }, h.g);
        const t = el('title', {}, h.g); t.textContent = 'Click the name to fold this project into one node';
        hulls.set(p, h);
      }
      const ms = members.get(p) || [];
      const run = ms.filter((c) => c.status === 'running').length;
      const bad = ms.filter((c) => sClass(c) !== 'running' && c.status !== 'paused').length;
      h.name.textContent = short(p, 28);
      h.sum.textContent = `${ms.length} · ${run} running${bad ? ` · ${bad} need attention` : ''}`;
      h.sum.classList.toggle('bad', bad > 0);
      h.g.classList.toggle('faded', !ms.some((c) => match.has(c.name)));
    }

    emptyMsg.style.display = nodes.size ? 'none' : '';
    if (selected && !nodes.has(selected)) select(null); else if (selected) renderPanel();
    applyFocus();
    return structural;
  }

  // ── nodes ──────────────────────────────────────────────────
  function createNode(id, spec) {
    const n = { id, x: 0, y: 0, vx: 0, vy: 0, fx: null, fy: null, r: 14, spec, prevState: null };
    const g = el('g', { class: 'tn enter' }, L.node);
    g.dataset.tid = id;
    n.el = g;
    if (spec.kind === 'container') {
      g.setAttribute('tabindex', '0');
      n.halo = el('circle', { class: 'tn-halo' }, g);
      n.core = el('g', { class: 'tn-core' }, g);
      n.body = el('circle', { class: 'tn-body' }, n.core);
      n.init = el('text', { class: 'tn-init', dy: '.35em' }, n.core);
      n.ringBg = el('circle', { class: 'tn-ringbg' }, g);
      n.cpu = el('path', { class: 'tn-cpu' }, g);
      n.spin = el('circle', { class: 'tn-spin' }, g);
      n.name = el('text', { class: 'tn-name' }, g);
      n.badge = el('text', { class: 'tn-up' }, g);
      n.rc = el('text', { class: 'tn-rc' }, g);
      n.pause = el('text', { class: 'tn-pause', 'text-anchor': 'middle', dy: '.35em' }, g);
      n.pin = el('text', { class: 'tn-pin' }, g);
      n.sock = el('text', { class: 'tn-sock' }, g);
      n.pause.textContent = '❚❚'; n.pin.textContent = '📌'; n.sock.textContent = '🔑';
    } else if (spec.kind === 'net') {
      g.classList.add('th');
      n.r = 9;
      n.body = el('rect', { class: 'th-body', x: '-7', y: '-7', width: '14', height: '14', rx: '2', transform: 'rotate(45)' }, g);
      n.name = el('text', { class: 'tn-name th-name', y: '22' }, g);
      n.pin = el('text', { class: 'tn-pin' }, g); n.pin.textContent = '📌';
    } else if (spec.kind === 'world') {
      g.classList.add('tw');
      n.r = 20;
      el('circle', { class: 'tw-body', r: '20' }, g);
      const t = el('text', { class: 'tw-icon', 'text-anchor': 'middle', dy: '.35em' }, g); t.textContent = '🌐';
      n.name = el('text', { class: 'tn-name', y: '34' }, g); n.name.textContent = 'Published ports';
      n.pin = el('text', { class: 'tn-pin' }, g); n.pin.textContent = '📌';
    } else if (spec.kind === 'stack') {
      g.classList.add('ts');
      n.body = el('circle', { class: 'ts-body' }, g);
      n.pie = el('g', { class: 'ts-pie' }, g);
      n.count = el('text', { class: 'ts-count', 'text-anchor': 'middle', dy: '.35em' }, g);
      n.name = el('text', { class: 'tn-name ts-name' }, g);
      n.pin = el('text', { class: 'tn-pin' }, g); n.pin.textContent = '📌';
    }
    placeNew(n);
    setTimeout(() => g.classList.remove('enter'), 600);
    return n;
  }

  function placeNew(n) {
    const saved = store.pos[n.id];
    if (saved) {
      n.x = saved.x; n.y = saved.y;
      if (saved.p) { n.fx = saved.x; n.fy = saved.y; }
      return;
    }
    // Next to a sibling from the same project, else around the middle
    const proj = n.spec.kind === 'container' ? n.spec.c.project : null;
    let ax = 0, ay = 0, found = false;
    if (proj) {
      for (const m of nodes.values()) {
        if (m.spec.kind === 'container' && m.spec.c.project === proj) { ax = m.x; ay = m.y; found = true; break; }
      }
      if (!found) { const a = hue(proj) / 360 * Math.PI * 2; ax = Math.cos(a) * 220; ay = Math.sin(a) * 160; }
    }
    if (n.spec.kind === 'world') { ax = -420; ay = 0; }
    const spread = found ? 30 : 120;
    n.x = ax + (Math.random() - 0.5) * spread;
    n.y = ay + (Math.random() - 0.5) * spread;
  }

  function removeNode(n) {
    n.leaving = true;
    n.el.classList.add('leave');
    nodes.delete(n.id);
    setTimeout(() => n.el.remove(), 350);
  }

  function applyNode(n, match) {
    const s = n.spec;
    const pinned = n.fx != null;
    if (s.kind === 'container') {
      const c = s.c;
      const sc = sClass(c);
      if (n.prevState && n.prevState !== sc) {
        // state changed: one ripple (remove, force a reflow, add, so it restarts)
        n.el.classList.remove('ripple');
        void n.el.getBoundingClientRect();
        n.el.classList.add('ripple');
        setTimeout(() => n.el.classList.remove('ripple'), 1000);
      }
      n.prevState = sc;
      n.el.setAttribute('class', `tn tc ${sc}${match.has(c.name) ? '' : ' faded'}${pinned ? ' pinned' : ''}${c.self ? ' self' : ''}${n.el.classList.contains('enter') ? ' enter' : ''}${n.el.classList.contains('ripple') ? ' ripple' : ''}`);
      n.el.setAttribute('aria-label', `${c.name}, ${sLabel(c)}`);
      const r = radiusOf(c);
      n.r = r;
      n.halo.setAttribute('r', r + 7);
      n.body.setAttribute('r', r);
      n.init.textContent = c.name.slice(0, 2).toUpperCase();
      n.ringBg.setAttribute('r', r + 4);
      n.spin.setAttribute('r', r + 4);
      const cpu = c.stats ? c.stats.cpu : 0;
      n.cpu.setAttribute('d', c.status === 'running' ? arc(r + 4, Math.min(cpu, 100) / 100) : '');
      n.cpu.setAttribute('class', `tn-cpu ${cpu >= 90 ? 'hot' : cpu >= 80 ? 'warn' : ''}`);
      // Breathing: 3.2s when idle, down to 1s at full CPU
      n.el.style.setProperty('--bp', `${(3.2 - Math.min(cpu, 100) / 100 * 2.2).toFixed(2)}s`);
      n.name.setAttribute('y', r + 17);
      n.name.textContent = short(c.name, 22);
      n.labelW = n.name.textContent.length * 5.6;
      const up = updates[c.name] && updates[c.name].status === 'update';
      n.badge.textContent = up ? '↑' : '';
      n.badge.setAttribute('x', r - 2); n.badge.setAttribute('y', -r + 4);
      n.rc.textContent = c.restartCount ? `↻${c.restartCount}` : '';
      n.rc.setAttribute('x', r + 2); n.rc.setAttribute('y', r);
      n.pin.setAttribute('x', -r - 12); n.pin.setAttribute('y', -r + 4);
      n.sock.setAttribute('x', -r - 12); n.sock.setAttribute('y', r);
    } else if (s.kind === 'net') {
      n.el.setAttribute('class', `tn th${s.members.some((c) => match.has(c.name)) ? '' : ' faded'}${pinned ? ' pinned' : ''}${focusNet === n.id ? ' focus' : ''}`);
      n.name.textContent = short(s.key, 24);
      n.labelW = n.name.textContent.length * 5.4;
      n.pin.setAttribute('x', -22); n.pin.setAttribute('y', -6);
    } else if (s.kind === 'world') {
      n.el.setAttribute('class', `tn tw${pinned ? ' pinned' : ''}`);
      n.pin.setAttribute('x', -34); n.pin.setAttribute('y', -12);
    } else if (s.kind === 'stack') {
      const ms = s.members || [];
      const r = 20 + Math.sqrt(ms.length) * 5;
      n.r = r;
      n.body.setAttribute('r', r);
      n.count.textContent = String(ms.length);
      n.name.setAttribute('y', r + 18);
      n.name.textContent = short(s.key, 24);
      n.pin.setAttribute('x', -r - 12); n.pin.setAttribute('y', -r + 4);
      // status ring: one arc per status, in order
      n.pie.replaceChildren();
      const order = [['running', 'running'], ['unhealthy', 'unhealthy'], ['restarting', 'restarting'], ['paused', 'paused'], ['exited', 'exited'], ['dead', 'exited']];
      let start = 0;
      for (const [cls, colorCls] of order) {
        const k = ms.filter((c) => sClass(c) === cls).length;
        if (!k) continue;
        const a0 = start / ms.length, a1 = (start + k) / ms.length;
        start += k;
        el('path', { class: `ts-arc ${colorCls}`, d: arcBetween(r + 5, a0, a1) }, n.pie);
      }
      const anyMatch = ms.some((c) => match.has(c.name));
      const bad = ms.some((c) => !['running', 'paused'].includes(sClass(c)));
      n.el.setAttribute('class', `tn ts${anyMatch ? '' : ' faded'}${pinned ? ' pinned' : ''}${bad ? ' bad' : ''}`);
    }
  }

  function arcBetween(r, f0, f1) {
    if (f1 - f0 >= 0.9999) return `M 0 ${-r} A ${r} ${r} 0 1 1 -0.01 ${-r}`;
    const p = (f) => { const a = f * Math.PI * 2 - Math.PI / 2; return `${(r * Math.cos(a)).toFixed(2)} ${(r * Math.sin(a)).toFixed(2)}`; };
    return `M ${p(f0)} A ${r} ${r} 0 ${f1 - f0 > 0.5 ? 1 : 0} 1 ${p(f1)}`;
  }

  // ── simulation ─────────────────────────────────────────────
  function tick() {
    const arr = [...nodes.values()];
    const n = arr.length;
    // Repulsion + collision (O(n²) is fine for a few hundred nodes)
    for (let i = 0; i < n; i++) {
      const a = arr[i];
      for (let j = i + 1; j < n; j++) {
        const b = arr[j];
        let dx = b.x - a.x, dy = b.y - a.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 0.01) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = dx * dx + dy * dy; }
        const d = Math.sqrt(d2);
        if (d < 420) {
          const strength = 200 * (projectOf(a) !== projectOf(b) ? 1.5 : 1);
          const f = strength * alpha / d2;
          a.vx -= dx * f; a.vy -= dy * f;
          b.vx += dx * f; b.vy += dy * f;
        }
        // Collision on the node + label boxes: push apart along the axis
        // that overlaps least (half each, unless one of them is pinned).
        const ba = box(a), bb = box(b);
        const ox = ba.hw + bb.hw - Math.abs(dx);
        const oy = dy >= 0 ? ba.bottom + bb.top - dy : bb.bottom + ba.top + dy;
        if (ox > 0 && oy > 0) {
          const share = a.fx != null || b.fx != null ? 1 : 0.5;
          if (ox < oy) {
            const m = ox * share * Math.sign(dx || 1);
            if (a.fx == null) a.x -= m;
            if (b.fx == null) b.x += m;
          } else {
            const m = oy * share * Math.sign(dy || 1);
            if (a.fx == null) a.y -= m;
            if (b.fx == null) b.y += m;
          }
        }
      }
    }
    // Springs
    for (const l of links) {
      const s = nodes.get(l.s), t = nodes.get(l.t);
      if (!s || !t) continue;
      const dx = t.x - s.x, dy = t.y - s.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const cfg = LINK[l.kind];
      const f = (d - cfg.len - s.r - t.r) / d * cfg.k * alpha;
      s.vx += dx * f; s.vy += dy * f;
      t.vx -= dx * f; t.vy -= dy * f;
    }
    // Keep each project together
    const cent = new Map();
    for (const a of arr) {
      const p = projectOf(a);
      if (!p) continue;
      const c = cent.get(p) || { x: 0, y: 0, n: 0 };
      c.x += a.x; c.y += a.y; c.n++;
      cent.set(p, c);
    }
    let minX = Infinity;
    for (const a of arr) {
      const p = projectOf(a);
      if (p) { const c = cent.get(p); a.vx += (c.x / c.n - a.x) * 0.09 * alpha; a.vy += (c.y / c.n - a.y) * 0.09 * alpha; }
      if (a.spec.kind === 'container') {
        // stopped containers sink a little
        if (!['running', 'paused', 'restarting'].includes(a.spec.c.status)) a.vy += 0.9 * alpha;
      }
      a.vx -= a.x * 0.018 * alpha;
      a.vy -= a.y * 0.024 * alpha;   // a bit stronger vertically: screens are wide
      if (a.spec.kind !== 'world') minX = Math.min(minX, a.x - a.r);
    }
    // Islands must not overlap: treat each project as a circle around its
    // members, push overlapping circles apart, and push outsiders (other
    // projects' hubs, standalone containers) out of bubbles they don't belong to.
    const isl = [];
    for (const [p, c] of cent) {
      const cx = c.x / c.n, cy = c.y / c.n;
      let R = 0;
      let maxR = 0;
      for (const a of arr) if (projectOf(a) === p) { R = Math.max(R, Math.hypot(a.x - cx, a.y - cy)); maxR = Math.max(maxR, a.r); }
      R += maxR + 30;   // same padding as the drawn bubble
      isl.push({ p, cx, cy, R });
    }
    const gain = 0.3 * Math.min(1, alpha * 8);
    const shift = (p, x, y) => { for (const a of arr) if (projectOf(a) === p && a.fx == null) { a.x += x; a.y += y; } };
    for (let i = 0; i < isl.length; i++) {
      for (let j = i + 1; j < isl.length; j++) {
        const A = isl[i], B = isl[j];
        const dx = B.cx - A.cx, dy = B.cy - A.cy, d = Math.hypot(dx, dy) || 1;
        const ov = A.R + B.R + 24 - d;
        if (ov > 0) { const m = ov * 0.5 * gain; shift(A.p, -dx / d * m, -dy / d * m); shift(B.p, dx / d * m, dy / d * m); }
      }
    }
    for (const a of arr) {
      if (a.fx != null || a.spec.kind === 'world') continue;
      const mine = projectOf(a);
      for (const I of isl) {
        if (I.p === mine) continue;
        const dx = a.x - I.cx, dy = a.y - I.cy, d = Math.hypot(dx, dy) || 1;
        const ov = I.R + a.r + 14 - d;
        if (ov > 0) { a.x += dx / d * ov * gain; a.y += dy / d * ov * gain; }
      }
    }

    // The globe stays to the left of everything
    const w = nodes.get('w');
    if (w && w.fx == null && isFinite(minX)) {
      let ys = 0, k = 0;
      for (const id of adj.get('w') || []) { const m = nodes.get(id); if (m) { ys += m.y; k++; } }
      w.x += (minX - 120 - w.x) * 0.25;
      w.y += ((k ? ys / k : 0) - w.y) * 0.1;
      w.vx = w.vy = 0;
    }
    // Integrate
    for (const a of arr) {
      if (a.fx != null) { a.x = a.fx; a.y = a.fy; a.vx = a.vy = 0; continue; }
      a.vx *= 0.58; a.vy *= 0.58;
      a.x += clamp(a.vx, -40, 40); a.y += clamp(a.vy, -40, 40);
    }
    alpha += (0 - alpha) * 0.022;
  }

  // ── drawing ────────────────────────────────────────────────
  function draw() {
    for (const n of nodes.values()) n.el.setAttribute('transform', `translate(${n.x.toFixed(1)},${n.y.toFixed(1)})`);
    for (const l of links) {
      const s = nodes.get(l.s), t = nodes.get(l.t);
      if (!s || !t) continue;
      const dx = t.x - s.x, dy = t.y - s.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const ux = dx / d, uy = dy / d;
      const sr = s.r + (l.kind === 'net' ? 2 : 4), tr = t.r + (l.kind === 'dep' ? 7 : 4);
      l.x1 = s.x + ux * sr; l.y1 = s.y + uy * sr;
      l.x2 = t.x - ux * tr; l.y2 = t.y - uy * tr;
      l.el.setAttribute('x1', l.x1.toFixed(1)); l.el.setAttribute('y1', l.y1.toFixed(1));
      l.el.setAttribute('x2', l.x2.toFixed(1)); l.el.setAttribute('y2', l.y2.toFixed(1));
      if (l.label) {
        l.label.setAttribute('x', ((l.x1 + l.x2) / 2).toFixed(1));
        l.label.setAttribute('y', ((l.y1 + l.y2) / 2 - 4).toFixed(1));
      }
    }
    drawHulls();
  }

  // Project bubbles: a rounded hull at the same distance R from every member
  // (one node: a circle, two: a capsule, more: a rounded polygon). R covers
  // the biggest node plus its name label, so labels stay inside.
  function drawHulls() {
    const groups = new Map();
    for (const n of nodes.values()) {
      const p = projectOf(n);
      if (!p || !hulls.has(p)) continue;
      if (!groups.has(p)) groups.set(p, { pts: [], maxR: 0 });
      const g = groups.get(p);
      g.pts.push([n.x, n.y]);
      g.maxR = Math.max(g.maxR, n.r);
    }
    for (const [p, h] of hulls) {
      const g = groups.get(p);
      if (!g) continue;
      const R = g.maxR + 30;
      const hull = convexHull(g.pts);
      h.path.setAttribute('d', roundedHull(hull, R));
      let minY = Infinity, x0 = Infinity, x1 = -Infinity;
      for (const q of hull) { minY = Math.min(minY, q[1]); x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0]); }
      const cx = (x0 + x1) / 2, top = minY - R;
      h.name.setAttribute('x', cx.toFixed(1)); h.name.setAttribute('y', (top - 16).toFixed(1));
      h.sum.setAttribute('x', cx.toFixed(1)); h.sum.setAttribute('y', (top - 4).toFixed(1));
    }
  }

  // Outline of a convex polygon grown by R: each edge moved out by R, joined
  // by arcs of radius R around the corners.
  function roundedHull(h, R) {
    const f = (v) => v.toFixed(1);
    const n = h.length;
    if (!n) return '';
    if (n === 1) {
      const [x, y] = h[0];
      return `M ${f(x - R)} ${f(y)} a ${R} ${R} 0 1 0 ${f(2 * R)} 0 a ${R} ${R} 0 1 0 ${f(-2 * R)} 0 Z`;
    }
    // outward normal of each edge i (h[i] -> h[i+1])
    const N = [];
    for (let i = 0; i < n; i++) {
      const a = h[i], b = h[(i + 1) % n];
      const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
      N.push([dy / len, -dx / len]);
    }
    if (n >= 3) {
      let cx = 0, cy = 0;
      for (const q of h) { cx += q[0]; cy += q[1]; }
      cx /= n; cy /= n;
      const mx = (h[0][0] + h[1][0]) / 2 - cx, my = (h[0][1] + h[1][1]) / 2 - cy;
      if (N[0][0] * mx + N[0][1] * my < 0) for (const v of N) { v[0] = -v[0]; v[1] = -v[1]; }
    }
    const pt = (q, v) => `${f(q[0] + v[0] * R)} ${f(q[1] + v[1] * R)}`;
    let d = `M ${pt(h[0], N[n - 1])}`;
    for (let i = 0; i < n; i++) {
      const prev = N[(i - 1 + n) % n], cur = N[i];
      // which way round the corner: towards the outward bisector (for two
      // points the normals cancel out, so use the direction away from the other one)
      let mx = prev[0] + cur[0], my = prev[1] + cur[1];
      if (Math.hypot(mx, my) < 1e-6) {
        const o = h[(i + 1) % n];
        mx = h[i][0] - o[0]; my = h[i][1] - o[1];
      }
      const sweep = prev[0] * my - prev[1] * mx > 0 ? 1 : 0;
      d += ` A ${R} ${R} 0 0 ${sweep} ${pt(h[i], cur)}`;
      d += ` L ${pt(h[(i + 1) % n], cur)}`;
    }
    return d + ' Z';
  }

  function convexHull(points) {
    const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1])
      .filter((q, i, arr) => i === 0 || Math.abs(q[0] - arr[i - 1][0]) > 0.01 || Math.abs(q[1] - arr[i - 1][1]) > 0.01);
    if (p.length < 3) return p;
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lower = [], upper = [];
    for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
    for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
    upper.pop(); lower.pop();
    return lower.concat(upper);
  }


  function drawParticles(dt) {
    for (const l of links) {
      if (!l.parts || !l.parts.length || l.x1 == null) continue;
      for (const p of l.parts) {
        p.t = (p.t + dt * p.speed) % 1;
        const f = p.dir === 'tx' ? p.t : 1 - p.t;   // tx: container -> network, rx: back
        p.el.setAttribute('cx', (l.x1 + (l.x2 - l.x1) * f).toFixed(1));
        p.el.setAttribute('cy', (l.y1 + (l.y2 - l.y1) * f).toFixed(1));
      }
    }
  }

  function hasParticles() { return links.some((l) => l.parts && l.parts.length); }

  function frame(now) {
    raf = 0;
    if (!root) return;
    const dt = lastT ? Math.min(0.05, (now - lastT) / 1000) : 0.016;
    lastT = now;
    const moving = alpha > ALPHA_MIN || !!drag;
    // While the layout moves, the per-node CSS animations (breathing, glow,
    // spin) are switched off: with ~100 nodes they cost more than the whole
    // simulation (measured 42 -> 125 fps). The motion is lively enough then,
    // and they come back once it settles.
    if (moving !== movingCls) { movingCls = moving; root.classList.toggle('moving', moving); }
    if (moving) { tick(); draw(); settledSaved = false; if (autoFit) fitView(0.12); }
    else if (!settledSaved) { savePositions(); settledSaved = true; }
    const anim = !reduceMotion.matches && hasParticles();
    if (anim) drawParticles(dt);
    if (moving || anim) raf = requestAnimationFrame(frame);
    else lastT = 0;
  }

  function kick(a) {
    alpha = Math.max(alpha, a);
    if (!raf && root && !document.hidden) raf = requestAnimationFrame(frame);
  }

  // ── view ───────────────────────────────────────────────────
  function applyView() { world.setAttribute('transform', `translate(${view.x.toFixed(1)},${view.y.toFixed(1)}) scale(${view.k.toFixed(4)})`); }

  function fitView(lerp) {
    if (!nodes.size || !svg) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of nodes.values()) {
      // node + its bubble padding, plus room for the bubble's name above
      x0 = Math.min(x0, n.x - n.r - 36); x1 = Math.max(x1, n.x + n.r + 36);
      y0 = Math.min(y0, n.y - n.r - 66); y1 = Math.max(y1, n.y + n.r + 40);
    }
    // Leave room for the buttons on top and the legend at the bottom
    const w = svg.clientWidth || 800, h = svg.clientHeight || 500;
    const top = 46, bottom = 70, side = 24;
    const k = clamp(Math.min((w - 2 * side) / (x1 - x0), (h - top - bottom) / (y1 - y0)), 0.2, 1.25);
    const tx = w / 2 - (x0 + x1) / 2 * k, ty = top + (h - top - bottom) / 2 - (y0 + y1) / 2 * k;
    view.k += (k - view.k) * lerp; view.x += (tx - view.x) * lerp; view.y += (ty - view.y) * lerp;
    applyView();
  }

  function toWorld(e) {
    const r = svg.getBoundingClientRect();
    return { x: (e.clientX - r.left - view.x) / view.k, y: (e.clientY - r.top - view.y) / view.k };
  }

  // ── pointer interaction ────────────────────────────────────
  function onDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // No pointer capture yet: while a pointer is captured, the browser sends
    // click / dblclick to the svg instead of the node under the pointer.
    // Capture only once the pointer really starts dragging (onMove).
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      for (const id of pointers.keys()) { try { svg.setPointerCapture(id); } catch { /* gone */ } }
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), k: view.k, vx: view.x, vy: view.y, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
      drag = null;
      return;
    }
    const t = e.target.closest('[data-tid]');
    const h = e.target.closest('[data-hull]');
    drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, lx: e.clientX, ly: e.clientY, node: t ? nodes.get(t.dataset.tid) : null,
      hull: h ? h.dataset.hull : null, onLabel: !!e.target.closest('.hull-name, .hull-sum'), moved: false };
    if (!drag.node) svg.classList.add('panning');
  }

  function onMove(e) {
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const k = clamp(pinch.k * Math.hypot(a.x - b.x, a.y - b.y) / (pinch.d || 1), 0.2, 3);
      const r = svg.getBoundingClientRect();
      const mx = pinch.mx - r.left, my = pinch.my - r.top;
      view.x = mx - (mx - pinch.vx) * (k / pinch.k); view.y = my - (my - pinch.vy) * (k / pinch.k); view.k = k;
      autoFit = false; applyView();
      return;
    }
    if (drag && drag.id === e.pointerId) {
      if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) {
        drag.moved = true; setHover(null); hideTip();
        try { svg.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
      }
      if (!drag.moved) return;
      if (drag.node) {
        const p = toWorld(e);
        drag.node.fx = p.x; drag.node.fy = p.y;
        kick(0.25);
      } else {
        view.x += e.clientX - drag.lx; view.y += e.clientY - drag.ly;
        autoFit = false; applyView();
      }
      drag.lx = e.clientX; drag.ly = e.clientY;
      return;
    }
    if (!drag) {
      const t = e.target.closest('[data-tid]');
      setHover(t ? t.dataset.tid : null);
      if (t) showTip(nodes.get(t.dataset.tid), e); else hideTip();
    }
  }

  function onUp(e) {
    pointers.delete(e.pointerId);
    if (pinch) { if (pointers.size < 2) pinch = null; return; }
    if (!drag || drag.id !== e.pointerId) return;
    const d = drag;
    drag = null;
    svg.classList.remove('panning');
    if (!d.moved) {
      if (d.node) clickNode(d.node);
      else if (d.hull && d.onLabel) setCollapsed(d.hull, true);
      else { select(null); focusNet = null; applyFocus(); }
      return;
    }
    if (d.node) {
      // Dropped: it stays where you put it (double-click to let go)
      d.node.el.classList.add('pinned');
      savePositions();
    }
  }

  function onDbl(e) {
    const t = e.target.closest('[data-tid]');
    if (!t) return;
    const n = nodes.get(t.dataset.tid);
    if (!n || n.fx == null) return;
    n.fx = n.fy = null;
    n.el.classList.remove('pinned');
    savePositions();
    kick(0.3);
  }

  function onWheel(e) {
    e.preventDefault();
    const r = svg.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const k = clamp(view.k * Math.exp(-e.deltaY * 0.0015), 0.2, 3);
    view.x = mx - (mx - view.x) * (k / view.k);
    view.y = my - (my - view.y) * (k / view.k);
    view.k = k;
    autoFit = false;
    applyView();
  }

  function onKey(e) {
    if (!root || e.target.closest && e.target.closest('input, textarea, select, [contenteditable]')) return;
    if (document.querySelector('.overlay.open')) return;   // logs / terminal / update dialogs
    if (e.key === 'Escape') { select(null); focusNet = null; setHover(null); hideTip(); }
    else if (e.key === 'f' || e.key === 'F') { autoFit = false; fitView(1); }
  }

  function clickNode(n) {
    if (!n) return;
    const k = n.spec.kind;
    if (k === 'container') select(n.id === selected ? null : n.id);
    else if (k === 'stack') setCollapsed(n.spec.key, false);
    else if (k === 'net' || k === 'world') { focusNet = focusNet === n.id ? null : n.id; applyFocus(); }
  }

  // ── focus / hover highlighting ─────────────────────────────
  function setHover(id) {
    if (hovered === id) return;
    hovered = id;
    applyFocus();
  }
  function applyFocus() {
    if (!root) return;
    const f = hovered || focusNet || selected;
    root.classList.toggle('has-focus', !!f);
    const near = new Set(f ? [f, ...(adj.get(f) || [])] : []);
    for (const n of nodes.values()) n.el.classList.toggle('hl', near.has(n.id));
    for (const l of links) l.el.classList.toggle('hl', !!f && (l.s === f || l.t === f));
    for (const n of nodes.values()) if (n.spec.kind === 'net') n.el.classList.toggle('focus', focusNet === n.id);
  }

  // ── tooltip ────────────────────────────────────────────────
  function showTip(n, e) {
    if (!n) return hideTip();
    const lines = [];
    const s = n.spec;
    let title = '';
    if (s.kind === 'container') {
      const c = s.c;
      title = c.name;
      lines.push(c.image);
      lines.push(sLabel(c) + (c.restartCount ? ` · restarted ${c.restartCount}×` : ''));
      if (c.stats) lines.push(`CPU ${c.stats.cpu}% · ${c.stats.memUsage} MB`);
      const r = rates.get(c.name);
      if (r && c.status === 'running') lines.push(`Traffic out ${fmtRate(r.tx)} · in ${fmtRate(r.rx)}`);
      if ((c.networks || []).length) lines.push(`Networks: ${c.networks.join(', ')}`);
      if (c.self) lines.push('Servedash itself. Has the Docker socket: root on this host');
      if (n.fx != null) lines.push('Pinned. Double-click to let go');
    } else if (s.kind === 'net') {
      title = `Network ${s.key}`;
      lines.push(`${s.members.length} container${s.members.length === 1 ? '' : 's'} · click to highlight`);
    } else if (s.kind === 'world') {
      title = 'Published ports';
      lines.push('Containers you can reach from outside, with their ports');
    } else if (s.kind === 'stack') {
      title = s.key;
      const ms = s.members || [];
      lines.push(`${ms.length} containers · ${ms.filter((c) => c.status === 'running').length} running`);
      lines.push('Click to expand');
    }
    const t = div('tt-title', null, title);
    tip.replaceChildren(t, ...lines.map((x) => div('tt-line', null, x)));
    const r = root.getBoundingClientRect();
    let x = e.clientX - r.left + 14, y = e.clientY - r.top + 14;
    tip.style.display = 'block';
    if (x + tip.offsetWidth > r.width - 8) x = e.clientX - r.left - tip.offsetWidth - 14;
    if (y + tip.offsetHeight > r.height - 8) y = e.clientY - r.top - tip.offsetHeight - 14;
    tip.style.left = `${x}px`; tip.style.top = `${y}px`;
  }
  function hideTip() { if (tip) tip.style.display = 'none'; }

  // ── side panel (actions) ───────────────────────────────────
  function select(id) {
    selected = id;
    applyFocus();
    if (!id) { panel.classList.remove('open'); panel.replaceChildren(); return; }
    renderPanel();
  }

  function btn(label, cls, data, title) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `tp-btn ${cls || ''}`;
    b.textContent = label;
    if (title) b.title = title;
    for (const k in data) b.dataset[k] = data[k];
    return b;
  }

  function renderPanel() {
    const n = nodes.get(selected);
    if (!n || n.spec.kind !== 'container') return select(null);
    const c = n.spec.c;
    const head = div('tp-head');
    const name = div('tp-name', head, c.name);
    name.title = c.name;
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'tp-close'; x.textContent = '✕'; x.title = 'Close (Esc)';
    head.appendChild(x);

    const sub = div('tp-sub', null, c.image);
    const st = div('tp-status');
    const badge = div(`sbadge ${sClass(c)}`, st);
    badge.title = sTitle(c);
    badge.append(div('sdot'), document.createTextNode(sLabel(c)));
    if (c.restartCount) { const rb = document.createElement('span'); rb.className = 'rbadge'; rb.textContent = `↻ ${c.restartCount}`; rb.title = restartTitle(c.restartCount); st.appendChild(rb); }

    const info = div('tp-info');
    if (c.stats) div('tp-line', info, `CPU ${c.stats.cpu}% · Memory ${c.stats.memUsage} MB`);
    const r = rates.get(c.name);
    if (r && c.status === 'running') div('tp-line', info, `Traffic out ${fmtRate(r.tx)} · in ${fmtRate(r.rx)}`);
    if (c.project) div('tp-line', info, `Project ${c.project}${c.service ? ` · service ${c.service}` : ''}`);
    if ((c.networks || []).length) div('tp-line', info, `Networks ${c.networks.join(', ')}`);
    if ((c.dependsOn || []).length) div('tp-line', info, `Depends on ${c.dependsOn.join(', ')}`);

    const acts = div('tp-actions');
    const isRun = c.status === 'running';
    const url = isRun ? buildUrl(c) : null;
    const open = btn('Open', 'open', { action: 'open', url: url || '' }, url || (isRun ? 'No URL' : 'Container not running'));
    open.disabled = !url;
    acts.appendChild(open);
    acts.appendChild(btn('Logs', `logs ${logsCls(c)}`, { action: 'logs', id: c.fullId, name: c.name }, logsTitle(c)));
    if (isRun) acts.appendChild(btn('Term', 'term', { action: 'term', id: c.fullId, name: c.name }));
    let actions = [];
    if (c.status === 'restarting') actions = ['stop'];
    else if (c.status === 'paused') actions = ['unpause', 'stop'];
    else if (c.status === 'running') actions = ['restart', 'pause', 'stop'];
    else if (c.status !== 'dead') actions = ['start'];
    for (const a of actions) acts.appendChild(btn(a.charAt(0).toUpperCase() + a.slice(1), `tp-act ${a}`, { action: 'act', act: a, id: c.fullId, name: c.name }));
    const u = updates[c.name];
    if (u && u.status === 'update') acts.appendChild(btn(u.latestVersion ? `↑ ${u.latestVersion}` : '↑ Update', 'tp-up', { action: 'update', id: c.fullId, name: c.name }));

    const pin = div('tp-hint', null, n.fx != null ? 'Pinned here. Double-click the node to let it float again.' : 'Drag the node to pin it in place.');
    panel.replaceChildren(head, sub, st, info, acts, pin);
    panel.classList.add('open');
  }

  // ── collapse / layout ──────────────────────────────────────
  function setCollapsed(project, yes) {
    if (yes) store.collapsed.add(project); else store.collapsed.delete(project);
    store.collapsedSet = true;
    save('sd-topo-collapsed', [...store.collapsed]);
    // Start the new node(s) where the old ones were
    const pos = [...nodes.values()].filter((n) => (n.spec.kind === 'container' && n.spec.c.project === project) || n.id === `s:${project}`);
    if (pos.length) {
      const cx = pos.reduce((a, n) => a + n.x, 0) / pos.length, cy = pos.reduce((a, n) => a + n.y, 0) / pos.length;
      if (yes) store.pos[`s:${project}`] = { x: cx, y: cy, p: 0 };
      else for (const c of containers.filter((c) => c.project === project)) if (!store.pos[`c:${c.name}`]) store.pos[`c:${c.name}`] = { x: cx + (Math.random() - 0.5) * 40, y: cy + (Math.random() - 0.5) * 40, p: 0 };
    }
    renderTopo();
  }
  function setAllCollapsed(yes) {
    const ps = new Set(containers.map((c) => c.project).filter(Boolean));
    store.collapsed = yes ? ps : new Set();
    store.collapsedSet = true;
    save('sd-topo-collapsed', [...store.collapsed]);
    autoFit = true;
    renderTopo();
  }
  function resetLayout() {
    store.pos = {};
    save('sd-topo-pos', {});
    for (const n of nodes.values()) { n.fx = n.fy = null; n.el.classList.remove('pinned'); placeNew(n); }
    autoFit = true;
    kick(1);
  }

  function savePositions() {
    for (const n of nodes.values()) store.pos[n.id] = { x: Math.round(n.x), y: Math.round(n.y), p: n.fx != null ? 1 : 0 };
    const keys = Object.keys(store.pos);
    if (keys.length > 2000) for (const k of keys.slice(0, keys.length - 2000)) delete store.pos[k];
    save('sd-topo-pos', store.pos);
  }

  // ── public entry points (called from app.js) ───────────────
  window.renderTopo = function renderTopo() {
    const wrap = document.getElementById('container');
    const fresh = !root || !wrap.contains(root);
    if (fresh) { unmount(); mount(wrap); }
    const list = containers.filter((c) => showHidden || !c.hidden);
    const match = new Set(filtered().map((c) => c.name));
    if (!store.collapsedSet && list.length > 150) {
      store.collapsed = new Set(list.map((c) => c.project).filter(Boolean));
      store.collapsedSet = true;
    }
    sampleRates(list);
    const structural = build(list, match);
    if (fresh) {
      const known = [...nodes.values()].every((n) => store.pos[n.id]);
      if (reduceMotion.matches) {
        alpha = 1;
        for (let i = 0; i < 300 && alpha > ALPHA_MIN; i++) tick();
        alpha = 0; draw(); fitView(1); savePositions();
        return;
      }
      draw();
      fitView(1);
      kick(known ? 0.12 : 1);
    } else {
      if (reduceMotion.matches && structural) {
        alpha = 0.6;
        for (let i = 0; i < 200 && alpha > ALPHA_MIN; i++) tick();
        alpha = 0; draw(); savePositions();
        return;
      }
      draw();
      kick(structural ? 0.5 : 0.05);
    }
  };

  window.stopTopo = function stopTopo() { unmount(); };
})();
