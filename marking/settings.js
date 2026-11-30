'use strict';
// Settings -> Content marking (Art. 50 step M2b): the view the pane draws, validated writes, the GPU check and the rig health probe.
// server.js calls view() (GET/POST /config, GET /marking/status), validate()+apply() (POST /config {marking:{…}}), applyInstalled() (after an
// install), gpuPresent() (POST /marking/install with device cuda) and rigHealth() (GET /marking/status?probe=1). Nothing here writes to disk.
// Node core only.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const manifest = require('./manifest.js');
const engine = require('./engine.js');
const ownership = require('./ownership.js');

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const plainObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const APP_DIR = path.join(__dirname, '..');
const KEYS = ['mode', 'url', 'root', 'device'];
const GPU_FIRST = 'Install the GPU build first — choose GPU and press Install.';

// ── free disk space, measured like voice.js: never on the request path (a miss returns the old figure / null and measures once, deferred) ──
const freeCache = new Map();
const freeBusy = new Set();
async function freeGbUncached(p) {
  try {
    let q = path.resolve(p);
    for (let i = 0; i < 64; i++) {   // nearest existing ancestor
      try { await fs.promises.stat(q); break; } catch (_) { const up = path.dirname(q); if (up === q) break; q = up; }
    }
    const s = await fs.promises.statfs(q);
    const gb = Number(s.bavail) * Number(s.bsize) / 1e9;
    return Number.isFinite(gb) ? Math.round(gb * 10) / 10 : null;
  } catch (_) { return null; }
}
function freeGbAt(p) {
  const key = path.resolve(p), hit = freeCache.get(key);
  if (hit && Date.now() - hit.at < 30000) return hit.gb;
  if (!freeBusy.has(key)) {
    freeBusy.add(key);
    freeGbUncached(key).catch(() => null).then((gb) => { freeCache.set(key, { at: Date.now(), gb }); freeBusy.delete(key); });
  }
  return hit ? hit.gb : null;
}
function invalidateFreeSpace() { freeCache.clear(); }

function engineSection(cfg) {
  const m = plainObj(cfg) && plainObj(cfg.marking) ? cfg.marking : {};
  return plainObj(m.engine) ? m.engine : {};
}
const engineOff = () => String(process.env.PHOENIX_MARK_ENGINE || '').trim().toLowerCase() === 'off';
const deviceLabel = (d) => (d === 'cuda' ? 'GPU' : 'CPU');

// ctx = { installing, jobId, step: { name, index, total }, probe: { ok, kinds? } | null }
function view(cfg, ctx) {
  const c = plainObj(cfg) ? cfg : {};
  const x = plainObj(ctx) ? ctx : {};
  const e = engineSection(c);
  const mode = hasOwn(e, 'mode') && e.mode === 'rig' ? 'rig' : 'local';
  const url = hasOwn(e, 'url') && typeof e.url === 'string' ? e.url.trim() : '';
  const root = manifest.configuredRoot(c) || manifest.defaultRoot();
  const sz = manifest.ENTRY.install.engine.size_gb;
  const out = {
    mode, url, root, defaultRoot: manifest.defaultRoot(), device: manifest.normDevice(e.device), installedDevice: null,
    state: 'not-installed', text: 'Not installed', kinds: { image: false, audio: false, video: false }, reason: '',
    sizes: { cpu: sz.cpu, cuda: sz.cuda }, freeGb: freeGbAt(root), installing: x.installing === true, jobId: x.jobId || null,
    owned: false, hint: null, staleLock: null, licence: manifest.ENTRY.install.license, trash: path.join(root, '.phoenix-trash'),
  };
  try {   // M3a: Remove is offered only when the ownership module says Phoenix owns at least one item here (listed, a real folder, same identity; or a legacy root with a ready build)
    const mk = (() => { try { return JSON.parse(fs.readFileSync(path.join(root, manifest.MARKER_NAME), 'utf8')); } catch (_) { return null; } })();
    const list = ownership.ownedItems(root, mk);
    out.owned = Array.isArray(list) && list.length > 0;
  } catch (_) { out.owned = false; }
  if (engineOff()) { out.state = 'off'; out.text = 'Off (PHOENIX_MARK_ENGINE=off)'; out.reason = 'disabled by PHOENIX_MARK_ENGINE=off'; return out; }
  if (mode === 'rig') {
    const st = engine.status({ mode: 'rig', url });
    out.kinds = st.kinds; out.reason = st.reason;
    const p = plainObj(x.probe) ? x.probe : null;
    if (!url) { out.state = 'rig-unchecked'; out.text = 'Mark server: no address set'; }
    else if (p) {
      out.state = p.ok === true ? 'rig-ok' : 'rig-unreachable';
      out.text = 'Mark server: ' + url + (p.ok === true ? ' ok' : ' unreachable');
      if (p.ok === true && plainObj(p.kinds)) out.kinds = { image: p.kinds.image === true, audio: p.kinds.audio === true, video: p.kinds.video === true };
      if (p.ok === true && p.installed === false) {   // M3b: the server is up but has no engine (health: installed:false)
        out.state = 'rig-not-installed';
        out.text = 'Mark server: ' + url + ' reachable \u2014 engine not installed (' + (typeof p.reason === 'string' && p.reason ? p.reason : 'not installed') + ')';
        if (!plainObj(p.kinds)) out.kinds = { image: false, audio: false, video: false };
      } else if (p.ok === true && plainObj(p.kinds)) {
        const off = ['image', 'audio', 'video'].filter((k) => p.kinds[k] !== true);
        if (off.length) { out.state = 'rig-partial'; out.text = 'Mark server: ' + url + ' ok \u2014 partial (' + off.map((k) => k + ' off').join(', ') + ')'; }
      }
      if (out.state === 'rig-not-installed' || out.state === 'rig-partial' || out.state === 'rig-unreachable') out.hint = manifest.HINT;
    } else { out.state = 'rig-unchecked'; out.text = 'Mark server: ' + url; }
    return out;
  }
  // local
  const st = engine.status({ mode: 'local', root: manifest.configuredRoot(c), device: e.device });
  out.kinds = st.kinds; out.reason = st.reason || ''; out.installedDevice = st.installedDevice || null;
  if (out.installing) {
    out.state = 'installing';
    const s = plainObj(x.step) ? x.step : null;
    out.text = 'Installing…' + (s && s.name ? ' (' + s.name + (s.index && s.total ? ', step ' + s.index + ' of ' + s.total : '') + ')' : '');
  } else if (st.installed) {
    const names = ['image', 'audio', 'video'].filter((k) => st.kinds[k]);
    const allOn = names.length === 3;
    out.state = allOn ? 'ready' : 'partial';
    if (allOn) out.text = 'Ready (' + names.join(' · ') + ') — ' + deviceLabel(st.installedDevice);
    else { const m = /^ok \((.*)\)$/.exec(st.reason || ''); out.text = 'Partial (' + (m ? m[1] : st.reason) + ')'; }
  } else if (st.outdated) { out.state = 'outdated'; out.text = 'Outdated build — Install again'; }
  else { out.state = 'not-installed'; out.text = /did not finish/.test(st.reason || '') ? 'Install did not finish — Install again' : 'Not installed'; }
  if (out.state !== 'ready') out.hint = manifest.HINT;
  if (!out.installing) {   // M3b: an interrupted install left a lock (or a reclaim mutex, which blocks Install) behind: the pane offers "Clear install lock"
    try {
      const ls = engine.lockState(root);
      const off = (e) => !!e && (!e.alive || e.suspect === true);   // r5: a "suspect" entry (live pid, boot time from before a restart) is offered too, never removed without the user's force
      const mk = (e, kind) => { const o = { file: e.file, kind, pid: e.pid }; if (e.alive && e.suspect) o.suspect = true; return o; };
      const pick = off(ls.reclaim) ? mk(ls.reclaim, 'reclaim') : (off(ls.lock) ? mk(ls.lock, 'lock') : null);
      out.staleLock = pick;
    } catch (_) { out.staleLock = null; }
  }
  return out;
}

// ── validation ──
function normForCompare(p) {
  let s = String(p).replace(/^\\\\[?.]\\UNC\\/i, '\\\\').replace(/^\\\\[?.]\\/, '');
  s = path.resolve(s).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}
function insideDir(p, dir) {
  const rel = path.relative(normForCompare(dir), normForCompare(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
function stripTrailingSep(p) {
  const r = path.parse(p).root;
  const s = String(p).replace(/[\\/]+$/, '');
  return s.length < r.length ? r : s;
}
// -> { error, field } | { staged }
function validate(b) {
  if (!plainObj(b)) return { error: 'Content marking settings must be an object.', field: 'marking' };
  for (const k of Object.keys(b)) if (!KEYS.includes(k)) return { error: 'Unknown content marking setting "' + k + '".', field: k };
  const st = {};
  if ('mode' in b) {
    if (b.mode !== 'local' && b.mode !== 'rig') return { error: 'Marking runs on this PC or on a mark server.', field: 'mode' };
    st.mode = b.mode;
  }
  if ('url' in b) {
    if (typeof b.url !== 'string') return { error: 'The mark server address must be an http(s) URL.', field: 'url' };
    const u = b.url.trim();
    if (u) {
      let ok = false;
      try { const p = new URL(u); ok = (p.protocol === 'http:' || p.protocol === 'https:') && !!p.hostname && u.length <= 2048; } catch (_) { ok = false; }
      if (!ok) return { error: 'The mark server address must be an http(s) URL.', field: 'url' };
    }
    st.url = u;
  }
  if ('root' in b) {
    const r = b.root;
    if (typeof r !== 'string' || !r.trim()) return { error: 'Install folder must be a folder path.', field: 'root' };
    if (!path.isAbsolute(r.trim())) return { error: 'Install folder must be an absolute path.', field: 'root' };
    const abs = path.resolve(r.trim().replace(/^\\\\[?.]\\(?!UNC\\)/i, ''));
    for (const bad of ['output', 'sounds', 'session']) {
      if (insideDir(abs, path.join(APP_DIR, bad))) return { error: 'Install folder must not be inside ' + bad + '/.', field: 'root' };
    }
    st.root = stripTrailingSep(abs);
  }
  if ('device' in b) {
    if (b.device !== 'cpu' && b.device !== 'cuda') return { error: 'Device must be CPU or GPU.', field: 'device' };
    st.device = b.device;
  }
  if (!Object.keys(st).length) return { error: 'No content marking settings provided.', field: 'marking' };
  return { staged: st };
}

// Applies validated settings to `fresh` (the whole config object). ctx = { installedDevice }. -> { error, field } | {}
function apply(fresh, st, ctx) {
  const x = plainObj(ctx) ? ctx : {};
  if ('device' in st && st.device === 'cuda' && x.installedDevice !== 'cuda') return { error: GPU_FIRST, field: 'device' };
  if (!plainObj(fresh.marking)) fresh.marking = {};
  if (!plainObj(fresh.marking.engine)) fresh.marking.engine = {};
  const e = fresh.marking.engine;
  if ('mode' in st) e.mode = st.mode;
  if ('url' in st) e.url = st.url;
  if ('device' in st) e.device = st.device;
  if ('root' in st) {
    fresh.markInstall = Object.assign({}, plainObj(fresh.markInstall) ? fresh.markInstall : {}, { root: st.root });
    if (hasOwn(e, 'root')) e.root = st.root;   // the legacy override would otherwise keep pointing at the old folder
    invalidateFreeSpace();
  }
  return {};
}

// After an install: remember where it went and what it is. markInstall.root only when unset; mode 'local' only when unset.
function applyInstalled(fresh, o) {
  if (!plainObj(fresh.markInstall)) fresh.markInstall = {};
  if (!(typeof fresh.markInstall.root === 'string' && fresh.markInstall.root.trim())) fresh.markInstall.root = o.root;
  if (!plainObj(fresh.marking)) fresh.marking = {};
  if (!plainObj(fresh.marking.engine)) fresh.marking.engine = {};
  fresh.marking.engine.device = manifest.normDevice(o.device);
  if (!hasOwn(fresh.marking.engine, 'mode')) fresh.marking.engine.mode = 'local';
  invalidateFreeSpace();
}

// ── probes ──
// { ok, name?, reason? } — nvidia-smi -L; PHOENIX_NVIDIA_SMI is the seam the suites use to fake the binary.
function gpuPresent() {
  try {
    const r = spawnSync(process.env.PHOENIX_NVIDIA_SMI || 'nvidia-smi', ['-L'], { timeout: 8000, encoding: 'utf8', windowsHide: true });
    if (r.error) return { ok: false, reason: (r.error.code === 'ENOENT' ? 'nvidia-smi not found' : 'nvidia-smi could not run (' + (r.error.code || 'error') + ')') };
    if (r.status !== 0) return { ok: false, reason: 'nvidia-smi exited with ' + r.status };
    const line = String(r.stdout || '').split(/\r?\n/).find((l) => /^GPU /.test(l));
    if (!line) return { ok: false, reason: 'nvidia-smi lists no GPU' };
    return { ok: true, name: line.replace(/^GPU \d+:\s*/, '').replace(/\s*\(UUID:.*$/, '').trim() };
  } catch (_) { return { ok: false, reason: 'nvidia-smi could not run' }; }
}

// Rig mode, read-only: ONE GET <url>/health (4 s). -> { ok, installed?, reason?, kinds? }
async function rigHealth(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false };
    const r = await fetch(u.origin + u.pathname.replace(/\/+$/, '') + '/health', { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return { ok: false };
    let j = null; try { j = await r.json(); } catch (_) { j = null; }
    const out = { ok: true };
    if (plainObj(j) && typeof j.installed === 'boolean') out.installed = j.installed;
    if (plainObj(j) && typeof j.reason === 'string') out.reason = j.reason.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 200);
    if (plainObj(j) && plainObj(j.kinds)) out.kinds = j.kinds;
    return out;
  } catch (_) { return { ok: false }; }
}

module.exports = { view, validate, apply, applyInstalled, gpuPresent, rigHealth, invalidateFreeSpace, GPU_FIRST };
