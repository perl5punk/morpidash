#!/usr/bin/env node
/**
 * pi-dash — tiny zero-dependency Node server.
 *
 * Endpoints:
 *   GET  /api/health   per-service HTTP + docker status, host stats, per-service cpu/mem
 *   GET  /api/history  rolling 30-min cpu/mem history (15s samples) for the graph
 *   GET  /api/docker   running containers with live cpu/mem/net/io stats
 *   POST /api/hide     {"name":"...","hidden":true|false} — move a service to/from the hidden tab
 *   GET  /api/config   raw services.json
 *
 * Hidden services: manual (Hide button) or automatic when a service stays down for
 * auto_hide_after_days (default 3). State persists in state.json; the history ring
 * persists in history.json (flushed every 5 min and on exit).
 */
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const CONFIG_PATH = path.join(ROOT, 'services.json');
const STATE_PATH = path.join(ROOT, 'state.json');
const HISTORY_PATH = path.join(ROOT, 'history.json');

const SAMPLE_MS = 15_000;               // history sample interval
const HISTORY_WINDOW_MS = 30 * 60_000;  // keep the last 30 minutes
const HISTORY_FLUSH_MS = 5 * 60_000;    // persist history every 5 min
const CLK_TCK = 100;                    // Linux clock ticks per second
const PAGE_SIZE = 4096;

let config = loadConfig();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    console.error('Failed to load services.json:', err.message);
    process.exit(1);
  }
}

function execFileP(cmd, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1024 * 512 }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(String(stdout).trim());
    });
  });
}

/* ---------------- persistence (state + history) ---------------- */

let state = { hidden: {}, downSince: {} };
let history = []; // [{t: ms, cpu: pct|null, mem: pct|null}]

function writeFileAtomic(p, obj) {
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, p);
}

function loadFiles() {
  try {
    const j = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    state.hidden = j.hidden || {};
    state.downSince = j.downSince || {};
  } catch { /* first run */ }
  try {
    const arr = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8'));
    const cutoff = Date.now() - HISTORY_WINDOW_MS;
    if (Array.isArray(arr)) history = arr.filter((p) => p && typeof p.t === 'number' && p.t >= cutoff);
  } catch { /* first run */ }
}

let stateTimer = null;
function markState() {
  if (stateTimer) return;
  stateTimer = setTimeout(() => {
    stateTimer = null;
    try { writeFileAtomic(STATE_PATH, state); } catch (err) { console.error('state save failed:', err.message); }
  }, 2000);
}

function saveNow() {
  try {
    if (stateTimer) clearTimeout(stateTimer);
    writeFileAtomic(STATE_PATH, state);
    writeFileAtomic(HISTORY_PATH, history);
  } catch { /* best effort */ }
}

/* ---------------- cached helpers ---------------- */

const cache = new Map(); // key -> { at, value }
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  return value;
}

/** Tailscale IPv4 of this machine (queried through the tailscale container). */
async function tailscaleIp() {
  return cached('tsip', 60_000, async () => {
    const ip = await execFileP('docker', ['exec', 'tailscale', 'tailscale', 'ip', '-4']);
    return ip || null;
  });
}

/** Tailscale Magic DNS name (trailing dot stripped). */
async function tailscaleDnsName() {
  return cached('tsdns', 60_000, async () => {
    const out = await execFileP('docker', ['exec', 'tailscale', 'tailscale', 'status', '--json'], 5000);
    if (!out) return null;
    try {
      const status = JSON.parse(out);
      const name = status.Self?.DNSName;
      return name ? name.replace(/\.$/, '') : null;
    } catch { return null; }
  });
}

/** Map of ALL container names -> "status|health" (docker inspect of every container, one call). */
async function dockerStateMap() {
  return cached('dockers', 15_000, async () => {
    const map = {};
    const ids = await execFileP('docker', ['ps', '-a', '-q'], 8000);
    if (!ids) return map;
    const fmt = '{{.Name}}\t{{.State.Status}}{{if .State.Health}}|{{.State.Health.Status}}{{end}}';
    const out = await execFileP('docker', ['inspect', '--format', fmt, ...ids.split('\n').filter(Boolean)], 10_000);
    if (out) {
      for (const line of out.split('\n')) {
        const [name, st] = line.split('\t');
        if (name) map[name.replace(/^\//, '')] = st || null;
      }
    }
    return map;
  });
}

/** "12.34MiB / 1GiB" -> MB (number) of the first token. */
function parseMemMb(raw) {
  const first = String(raw || '').split('/')[0].trim();
  const m = first.match(/^([\d.]+)\s*(B|KiB|MiB|GiB|TiB)$/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = m[2].toLowerCase();
  const mb = { b: n / 1048576, kib: n / 1024, mib: n, gib: n * 1024, tib: n * 1048576 }[unit];
  return mb == null ? null : Math.round(mb * 10) / 10;
}

/** Sum of process RSS inside a container scope (fallback when the memory cgroup controller is disabled). */
function containerRssMb(fullId) {
  try {
    const procs = fs.readFileSync(`/sys/fs/cgroup/system.slice/docker-${fullId}.scope/cgroup.procs`, 'utf8')
      .trim().split('\n').filter(Boolean);
    let bytes = 0;
    for (const pid of procs) {
      const info = procInfo(pid);
      if (info) bytes += info.memBytes;
    }
    return procs.length ? Math.round((bytes / 1048576) * 10) / 10 : null;
  } catch { return null; }
}

/** Map of container name -> live stats (docker stats --no-stream). */
async function dockerStatsMap() {
  return cached('dstats', 12_000, async () => {
    const map = {};
    const memTotalMb = Math.round(os.totalmem() / 1048576);
    const out = await execFileP('docker', ['stats', '--no-stream', '--format', '{{json .}}'], 15_000);
    if (!out) return map;
    for (const line of out.split('\n')) {
      try {
        const j = JSON.parse(line);
        let memMb = parseMemMb(j.MemUsage);
        let memPct = parseFloat(j.MemPerc) || 0;
        if (!memMb) {
          // cgroup_disable=memory hosts report "0B / 0B" — sum process RSS instead
          memMb = containerRssMb(j.Container);
          if (memMb != null && memTotalMb) memPct = Math.round((1000 * memMb) / memTotalMb) / 10;
        }
        map[j.Name] = {
          cpuPct: parseFloat(j.CPUPerc) || 0,
          memPct,
          memMb,
          memRaw: j.MemUsage,
          netIO: j.NetIO,
          blockIO: j.BlockIO,
        };
      } catch { /* skip bad line */ }
    }
    return map;
  });
}

/** Running containers list (docker ps). */
async function dockerPsList() {
  return cached('dps', 12_000, async () => {
    const out = await execFileP('docker', ['ps', '--format', '{{json .}}'], 10_000);
    const list = [];
    if (!out) return list;
    for (const line of out.split('\n')) {
      try {
        const j = JSON.parse(line);
        list.push({ name: j.Names, image: j.Image, status: j.Status, state: j.State, ports: j.Ports || '' });
      } catch { /* skip bad line */ }
    }
    return list;
  });
}

/* ---------------- sampling (cpu history + host-service procs) ---------------- */

let lastCpuSnap = null;
function sampleCpuPct() {
  try {
    const line = fs.readFileSync('/proc/stat', 'utf8').split('\n', 1)[0];
    const f = line.trim().split(/\s+/).slice(1).map(Number);
    const idle = f[3] + (f[4] || 0); // idle + iowait
    const total = f.reduce((a, b) => a + b, 0);
    let pct = null;
    if (lastCpuSnap && total > lastCpuSnap.total) {
      const busy = (total - idle) - (lastCpuSnap.total - lastCpuSnap.idle);
      pct = Math.max(0, Math.min(100, (100 * busy) / (total - lastCpuSnap.total)));
    }
    lastCpuSnap = { idle, total };
    return pct == null ? null : Math.round(pct * 10) / 10;
  } catch { return null; }
}

function procInfo(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(rest[11]) + Number(rest[12]); // utime + stime
    const resident = Number(fs.readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1]);
    return { ticks, memBytes: resident * PAGE_SIZE };
  } catch { return null; }
}

let hostProc = {};      // svcName -> { cpuPct, memMb, pids }
let lastProcSnap = {};  // svcName -> { ticks, at }

/** For services with procPattern, sum matching /proc processes (host-visible, incl. container procs). */
function sampleHostProcs() {
  const now = Date.now();
  const targets = config.services.filter((s) => s.procPattern);
  if (!targets.length) { hostProc = {}; return; }
  const patsByName = targets.map((s) => ({
    name: s.name,
    pats: (Array.isArray(s.procPattern) ? s.procPattern : [s.procPattern]).map((p) => String(p).toLowerCase()),
  }));
  const cur = {};
  for (const t of patsByName) cur[t.name] = { ticks: 0, memBytes: 0, pids: 0 };
  let dirs = [];
  try { dirs = fs.readdirSync('/proc'); } catch { return; }
  for (const d of dirs) {
    if (!/^\d+$/.test(d) || Number(d) === process.pid) continue;
    let cmd = '';
    try { cmd = fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').replace(/\0/g, ' ').toLowerCase(); } catch { continue; }
    if (!cmd.trim()) continue;
    for (const t of patsByName) {
      if (!t.pats.some((p) => cmd.includes(p))) continue;
      const info = procInfo(d);
      if (!info) continue;
      cur[t.name].ticks += info.ticks;
      cur[t.name].memBytes += info.memBytes;
      cur[t.name].pids += 1;
    }
  }
  for (const t of patsByName) {
    const prev = lastProcSnap[t.name];
    let cpuPct = null;
    if (prev && now > prev.at) {
      const deltaTicks = Math.max(0, cur[t.name].ticks - prev.ticks);
      cpuPct = Math.round(((100 * deltaTicks) / CLK_TCK / ((now - prev.at) / 1000)) * 10) / 10;
    }
    hostProc[t.name] = {
      cpuPct,
      memMb: Math.round((cur[t.name].memBytes / 1048576) * 10) / 10,
      pids: cur[t.name].pids,
    };
    lastProcSnap[t.name] = { ticks: cur[t.name].ticks, at: now };
  }
}

function tick() {
  try {
    const cpu = sampleCpuPct();
    const total = os.totalmem();
    const free = os.freemem();
    const mem = total ? Math.round((100 * (total - free)) / total * 10) / 10 : null;
    history.push({ t: Date.now(), cpu, mem });
    const cutoff = Date.now() - HISTORY_WINDOW_MS;
    while (history.length && history[0].t < cutoff) history.shift();
    sampleHostProcs();
  } catch (err) {
    console.error('sample tick failed:', err.message);
  }
}

/* ---------------- health checks ---------------- */

async function httpCheck(port, checkPath, backendHost = '127.0.0.1') {
  const started = process.hrtime.bigint();
  const target = `http://${backendHost}:${port}${checkPath}`;
  try {
    const res = await fetch(target, {
      redirect: 'follow',
      signal: AbortSignal.timeout(5000),
      headers: { Accept: 'text/html,*/*' },
    });
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    // Drain a little so we don't hold the socket open.
    try { await res.arrayBuffer(); } catch { /* ignore */ }
    return { ok: res.status < 400, status: res.status, ms, error: null };
  } catch (err) {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    return { ok: false, status: null, ms, error: err.message || String(err) };
  }
}

async function hostStats() {
  const total = os.totalmem();
  const free = os.freemem();
  const df = await execFileP('df', ['-P', '-k', '/'], 3000);
  let disk = null;
  if (df) {
    const parts = df.split('\n').pop().split(/\s+/);
    if (parts.length >= 5) disk = { usedPct: parseInt(parts[4], 10) };
  }
  return {
    hostname: os.hostname(),
    platform: `${os.type()} ${os.release()} (${os.arch()})`,
    uptimeSec: Math.round(os.uptime()),
    load: os.loadavg().map((n) => Math.round(n * 100) / 100),
    cpuCores: os.cpus().length,
    memTotalMb: Math.round(total / 1048576),
    memUsedMb: Math.round((total - free) / 1048576),
    disk,
    tsIp: await tailscaleIp(),
    tsDns: await tailscaleDnsName(),
  };
}

async function buildHealth() {
  const [host, dstates, dstats] = await Promise.all([hostStats(), dockerStateMap(), dockerStatsMap()]);
  const now = Date.now();
  const autoHideMs = (config.auto_hide_after_days ?? 3) * 86_400_000;
  const services = await Promise.all(
    config.services.map(async (svc) => {
      const [http, stateStr] = await Promise.all([
        httpCheck(svc.port, svc.path, svc.backendHost),
        Promise.resolve(svc.source === 'docker' && svc.container ? (dstates[svc.container] || null) : null),
      ]);
      let level = 'up';
      if (!http.ok) level = 'down';
      else if (stateStr) {
        const [status, health] = stateStr.split('|');
        if (status !== 'running') level = 'down';
        else if (health && health !== 'healthy') level = 'degraded';
      } else if (http.status >= 400) level = 'degraded';

      // per-service cpu/mem: docker stats by container name, else host /proc pattern match
      let proc = null;
      const ds = svc.container ? dstats[svc.container] : null;
      if (ds) {
        proc = { source: 'docker', cpuPct: ds.cpuPct, memMb: ds.memMb, memPct: ds.memPct };
      } else if (svc.procPattern && hostProc[svc.name]) {
        const hp = hostProc[svc.name];
        proc = { source: 'host', cpuPct: hp.cpuPct, memMb: hp.memMb, pids: hp.pids };
      }

      // outage tracking + auto-hide after N days down
      if (level === 'down') {
        if (!state.downSince[svc.name]) { state.downSince[svc.name] = new Date(now).toISOString(); markState(); }
      } else if (state.downSince[svc.name]) {
        delete state.downSince[svc.name]; markState();
      }
      const rec = state.hidden[svc.name];
      let hidden = !!(rec && rec.hidden);
      let hiddenReason = rec ? rec.reason : null;
      if (!hidden && autoHideMs > 0 && state.downSince[svc.name] &&
          now - Date.parse(state.downSince[svc.name]) >= autoHideMs) {
        state.hidden[svc.name] = { hidden: true, reason: 'offline', at: new Date(now).toISOString() };
        hidden = true;
        hiddenReason = 'offline';
        markState();
      }

      return {
        name: svc.name,
        description: svc.description || null,
        source: svc.source,
        container: svc.container || null,
        port: svc.port,
        path: svc.path,
        url: `https://${host.tsDns || host.tsIp || '127.0.0.1'}:${svc.tailnetPort || svc.port}${svc.path}`,
        level,
        http: { status: http.status, ms: Math.round(http.ms), error: http.error, backendHost: svc.backendHost || '127.0.0.1' },
        containerState: stateStr || null,
        proc,
        hidden,
        hiddenReason,
        downSince: state.downSince[svc.name] || null,
      };
    })
  );

  const visible = services.filter((s) => !s.hidden);
  const cpuPoints = history.filter((p) => p.cpu != null);
  host.cpuPct = cpuPoints.length ? cpuPoints[cpuPoints.length - 1].cpu : null;
  host.cpuAvg30 = cpuPoints.length
    ? Math.round((cpuPoints.reduce((a, p) => a + p.cpu, 0) / cpuPoints.length) * 10) / 10
    : null;
  host.dockerRunning = Object.values(dstates).filter((st) => st && st.split('|')[0] === 'running').length;

  return {
    generatedAt: new Date().toISOString(),
    refreshSeconds: config.refresh_seconds || config.refreshSec || 20,
    autoHideDays: config.auto_hide_after_days ?? 3,
    host,
    summary: {
      total: services.length,
      up: visible.filter((s) => s.level === 'up').length,
      degraded: visible.filter((s) => s.level === 'degraded').length,
      down: visible.filter((s) => s.level === 'down').length,
      hidden: services.length - visible.length,
    },
    services,
  };
}

/* ---------------- http server ---------------- */

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 10_240) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveStatic(res, urlPath) {
  let rel = decodeURIComponent(urlPath);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, await buildHealth());
    }
    if (req.method === 'GET' && url.pathname === '/api/history') {
      return sendJson(res, 200, {
        intervalSec: SAMPLE_MS / 1000,
        windowMin: HISTORY_WINDOW_MS / 60_000,
        points: history,
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/docker') {
      const [ps, stats] = await Promise.all([dockerPsList(), dockerStatsMap()]);
      const containers = ps.map((c) => {
        const st = stats[c.name] || {};
        return {
          ...c,
          cpuPct: st.cpuPct ?? null,
          memPct: st.memPct ?? null,
          memMb: st.memMb ?? null,
          memRaw: st.memRaw || null,
          netIO: st.netIO || null,
          blockIO: st.blockIO || null,
        };
      });
      containers.sort((a, b) => (b.cpuPct ?? -1) - (a.cpuPct ?? -1));
      return sendJson(res, 200, { generatedAt: new Date().toISOString(), containers });
    }
    if (req.method === 'POST' && url.pathname === '/api/hide') {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch { return sendJson(res, 400, { error: 'invalid json' }); }
      const name = String(body.name || '');
      if (!config.services.some((s) => s.name === name)) {
        return sendJson(res, 404, { error: 'unknown service' });
      }
      if (body.hidden) {
        state.hidden[name] = { hidden: true, reason: 'manual', at: new Date().toISOString() };
      } else {
        delete state.hidden[name];
        // Restart the auto-hide timer so a still-down service isn't re-hidden instantly.
        state.downSince[name] = new Date().toISOString();
      }
      markState();
      return sendJson(res, 200, { ok: true, name, hidden: !!body.hidden });
    }
    if (req.method === 'GET' && url.pathname === '/api/config') {
      return sendJson(res, 200, config);
    }
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
  serveStatic(res, url.pathname);
});

/* ---------------- startup ---------------- */

loadFiles();
tick();                    // first sample immediately (cpu pct arrives from the second tick)
setInterval(tick, SAMPLE_MS);
setInterval(() => { try { writeFileAtomic(HISTORY_PATH, history); } catch {} }, HISTORY_FLUSH_MS);
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { saveNow(); process.exit(0); });
}

const host = process.env.HOST || config.host || '0.0.0.0';
const port = parseInt(process.env.PORT || config.port || '9090', 10);
server.listen(port, host, () => {
  console.log(`pi-dash listening on http://${host}:${port}`);
});
