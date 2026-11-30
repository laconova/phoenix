'use strict';
// material-previews.js - the material preview cache (v1.10.2 B). Mirror of character-previews.js / brush-previews.js, but BLENDER renders the
// image itself (procedural node materials do not survive a glTF export): a background Blender builds a small scene (cube behind, sphere +
// cone in front, all three carrying the material), renders it with Eevee at 1024x1024 and writes a PNG into its OWN folder.
//   <previewDir>/<name>.png   the render (1024 x 1024)
//   <previewDir>/<name>.key   the key it was rendered for
//   <previewDir>/.render.lock {"pid","started"} while a preview Blender lives (orphan guard after a hard-killed Phoenix)
// Key: .blend material = 's<V>-<size>-<mtimeMs>' of the file; solid preset = 's<V>-p' + sha1(name|def)[0:16]. V = SCENE_VERSION (bump = all re-render).
// One Blender at a time across ALL preview queues (brush / character / material); waits while Phoenix is busy; a failed render leaves no PNG and
// no key and is not retried until its key changes or retry(name) is called. Never started by a GET - only kick().
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const characters = require('./characters');
const libraryTrash = require('./library-trash');

const previewDir = () => process.env.PHOENIX_MATERIAL_PREVIEW_DIR || path.join(__dirname, 'material-previews');
const brushesDir = () => process.env.PHOENIX_BRUSHES_DIR || path.join(__dirname, 'brushes');
const safeName = (n) => characters.safeCharName(n);
const LOCK_NAME = '.render.lock', LOCK_MAX_AGE_MS = 150000, RENDER_TIMEOUT_MS = 120000, KILL_WAIT_MS = 10000, OUT_CAP = 256 * 1024;

// ── the real runner: timeout kills the child; the slot + lock stay until the child's `close` (= really gone) ──
const unclosed = new Set();   // every spawned child that has not emitted `close` yet (a hung Blender survives a kill)
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const lockPath = () => { try { return libraryTrash.guarded(previewDir(), LOCK_NAME); } catch (_) { return null; } };
function readLock() {
  const f = lockPath(); if (!f) return null;
  try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); return j && typeof j === 'object' ? j : null; } catch (_) { return null; }
}
function removeLock(onlyOurs) {
  const f = lockPath(); if (!f) return;
  try { if (onlyOurs) { const j = readLock(); if (!j || j.owner !== process.pid) return; } fs.unlinkSync(f); } catch (_) {}
}
// exclusive create: throws when the lock exists (live, a directory, a link) or cannot be written; the pid is filled in after the spawn.
// r3: the JSON goes to a temp file and is hard-linked onto the lock name (link fails with EEXIST when a lock exists), so a reader never sees a half-written lock;
// a file system without hard links (FAT/exFAT may report EPERM, ENOTSUP, ENOSYS or EISDIR) falls back to the exclusive open (wx); only EEXIST refuses.
function createLock() {
  let f; try { f = libraryTrash.guarded(previewDir(), LOCK_NAME); } catch (_) { throw new Error('Preview lock is a link — refused'); }
  const json = JSON.stringify({ owner: process.pid, pid: null, started: Date.now() });
  const tmpLock = f + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  let ok = false, noLinks = false, tfd = null;
  try {
    tfd = fs.openSync(tmpLock, 'wx'); fs.writeSync(tfd, json); fs.closeSync(tfd); tfd = null;
    try { fs.linkSync(tmpLock, f); ok = true; }
    catch (e) { if (e && e.code !== 'EEXIST') noLinks = true; }
  } catch (_) { /* refused below */ }
  finally {
    if (tfd !== null) { try { fs.closeSync(tfd); } catch (_) {} }
    try { fs.unlinkSync(tmpLock); } catch (_) {}
  }
  if (ok) return;
  if (!noLinks) throw new Error('Preview lock could not be created — refused');
  let fd = null;
  try { fd = fs.openSync(f, 'wx'); fs.writeSync(fd, json); }
  catch (_) { if (fd !== null) { try { fs.closeSync(fd); } catch (__) {} try { fs.unlinkSync(f); } catch (__) {} fd = null; } throw new Error('Preview lock could not be created — refused'); }
  try { fs.closeSync(fd); } catch (_) {}
}
function defaultProcCmd(pid) {   // null = the probe failed (identity unknown)
  try {
    const cp = require('child_process');
    if (process.platform === 'win32') {
      return String(cp.execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', "(Get-CimInstance Win32_Process -Filter 'ProcessId=" + Number(pid) + "').CommandLine"], { windowsHide: true, timeout: 5000, encoding: 'utf8' })).trim();
    }
    return String(cp.execFileSync('ps', ['-p', String(pid), '-o', 'args='], { timeout: 3000, encoding: 'utf8' })).trim();
  } catch (_) { return null; }
}
// live = its child pid is alive (< 150 s old: ours; older: identity re-checked before EVERY kill, unknown = stay busy, someone else's = drop the lock,
// never touch the process), or - no pid yet - its owner Phoenix is alive and the lock is < 150 s old (between create and spawn)
function lockLive() {
  if (unclosed.size) return true;
  const j = readLock(); if (!j) return false;
  const age = Date.now() - j.started;
  if (Number.isFinite(j.started)) {
    if (j.pid) {
      if (alive(j.pid)) {
        if (age > -5000 && age < LOCK_MAX_AGE_MS) return true;
        if (age >= LOCK_MAX_AGE_MS) {
          let cmd = null; try { cmd = deps.procCmd(j.pid); } catch (_) { cmd = null; }
          if (typeof cmd !== 'string') return true;   // unknown identity: fail closed, kill nothing
          if (/material_preview_render\.py/.test(cmd)) { try { process.kill(j.pid); } catch (_) {} return true; }   // OUR hung preview Blender: busy until it is dead
        }
      }
    } else if (alive(j.owner) && age > -5000 && age < LOCK_MAX_AGE_MS) return true;
  }
  removeLock(); return false;
}
const tail = (s, add) => { s += add; return s.length > OUT_CAP ? s.slice(s.length - OUT_CAP) : s; };
const defaultRun = (exe, args, opts) => new Promise((resolve, reject) => {
  const o = opts || {}, timeoutMs = o.timeoutMs || RENDER_TIMEOUT_MS, killWaitMs = o.killWaitMs || KILL_WAIT_MS;
  let child;
  const cur = readLock();
  if (cur && cur.owner !== process.pid && lockLive()) { reject(new Error('Preview lock held by another process')); return; }
  if (!cur || cur.owner !== process.pid) {   // a direct call (the queue creates the lock itself): create it exclusively, fail closed
    lockLive();   // drops a stale one
    try { createLock(); } catch (e) { reject(e); return; }
  }
  try { child = require('child_process').spawn(exe, args, { windowsHide: true, env: o.env || process.env }); } catch (e) { removeLock(true); if (typeof o.onGone === 'function') { try { o.onGone(); } catch (_) { /* cleanup is best-effort */ } } reject(e); return; }
  unclosed.add(child);
  let stdout = '', stderr = '', settled = false, timedOut = false, killTimer = null, closed = false;
  const settle = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(killTimer); fn(v); };
  const gone = () => { if (closed) return; closed = true; unclosed.delete(child); removeLock(true); if (typeof o.onGone === 'function') { try { o.onGone(); } catch (_) { /* cleanup is best-effort */ } } };
  const timeoutErr = () => new Error('Preview timed out after ' + Math.round(timeoutMs / 1000) + ' s');
  if (child.stdout) child.stdout.on('data', (b) => { stdout = tail(stdout, b); });
  if (child.stderr) child.stderr.on('data', (b) => { stderr = tail(stderr, b); });
  let childErr = null, exited = false, killWaited = false;
  const timer = setTimeout(() => {
    timedOut = true; try { child.kill(); } catch (_) {}
    // S12: settle ONLY on `close` (the child is really gone); a child that ignores the first kill gets a second, harder one
    killTimer = setTimeout(() => { killWaited = true; try { child.kill('SIGKILL'); } catch (_) {} if (exited) settle(reject, timeoutErr()); }, killWaitMs);
  }, timeoutMs);
  // S12: `error` settles only when the child never started (no pid); a live child's error is remembered and reported on `close`
  child.on('error', (e) => { if (!child.pid) { gone(); settle(reject, e); } else childErr = e; });
  // the child PROCESS is dead (`exit`) but a grandchild still holds its pipes (`close` waits): after the kill wait the run is reported, the guard stays until `close`
  child.on('exit', () => { exited = true; if (timedOut && killWaited) settle(reject, timeoutErr()); });
  child.on('close', (code) => { gone(); if (timedOut) settle(reject, timeoutErr()); else if (childErr) settle(reject, childErr); else settle(resolve, { code, stdout, stderr }); });
  if (child.pid) {
    // S11: the pid rewrite goes to a temp file next to the lock + rename, so a concurrent reader never sees a torn lock
    const lf = libraryTrash.guarded(previewDir(), LOCK_NAME);
    const lt = lf + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    try { fs.writeFileSync(lt, JSON.stringify({ owner: process.pid, pid: child.pid, started: Date.now() })); fs.renameSync(lt, lf); }
    catch (_) { try { fs.unlinkSync(lt); } catch (__) {} try { child.kill(); } catch (__) {} }   // no readable lock for a live child = no child
  }
});

const deps = { run: defaultRun, getCfg: () => ({}), busy: () => false, onStatus: () => {}, listMaterials: null, procCmd: defaultProcCmd };
let state, queue, failures, timer, epoch = 0;
function _reset() {
  epoch++; clearTimeout(timer); timer = null; queue = []; failures = Object.create(null);
  state = { running: false, done: 0, total: 0, current: null, unavailable: null, failed: Object.create(null) };
}
_reset();
function status() {
  const failed = {};   // own keys only, even for a material called __proto__
  for (const k of Object.keys(state.failed)) Object.defineProperty(failed, k, { value: state.failed[k], enumerable: true, writable: true, configurable: true });
  return { ...state, failed, queued: queue.map((x) => x.name) };
}
function emit() { try { deps.onStatus(status()); } catch (_) { /* a broken listener never stops the queue */ } }
function configure(o) { for (const k of ['getCfg', 'busy', 'onStatus', 'listMaterials', 'procCmd']) if (typeof o[k] === 'function') deps[k] = o[k]; }
function _setDeps(o) { for (const k of Object.keys(deps)) if (typeof o[k] === 'function') deps[k] = o[k]; }

// ONE background Blender across all preview queues (lazy require: circular is fine)
const otherRunning = () => {
  for (const m of ['./brush-previews', './character-previews']) { try { if (require(m).status().running) return true; } catch (_) {} }
  return false;
};
const guardActive = () => unclosed.size > 0 || lockLive();
const blenderActive = () => state.running || guardActive();
const isBusy = () => deps.busy() || otherRunning() || guardActive();

// ── the list + keys ──
const isFile = (f) => { try { return fs.statSync(f).isFile(); } catch (_) { return false; } };
function materialList(opts) {
  const strict = !!(opts && opts.strict);   // strict (cache cleanup): a list that cannot be read is an error, not "no materials"
  let raw = [];
  try { raw = deps.listMaterials ? deps.listMaterials() : require('./assistant').listMaterialsData({ strict }); } catch (e) { if (strict) throw e; raw = []; }
  return (raw || []).map((m) => {
    const e = { name: m.name, kind: m.kind || (m.color ? 'preset' : 'blend'), color: m.color == null ? null : m.color };
    if (m.def != null) e.def = m.def;
    if (m.helper != null) e.helper = m.helper;
    // the source path only for a name the safe-name rule keeps as it is, resolved through the link guard (a link -> no file -> no key)
    if (e.kind === 'blend' && typeof m.name === 'string' && safeName(m.name) === m.name) {
      try { e.file = libraryTrash.guarded(path.join(brushesDir(), 'palette_materials'), m.name + '.blend'); } catch (_) { /* no file */ }
    }
    return e;
  });
}
function materialKey(entry) {
  if (!entry) return null;
  const V = module.exports.SCENE_VERSION;
  if (entry.kind === 'blend') {
    if (!entry.file) return null;
    try { const st = fs.statSync(entry.file); return st.isFile() ? 's' + V + '-' + st.size + '-' + st.mtimeMs : null; } catch (_) { return null; }
  }
  return 's' + V + '-p' + crypto.createHash('sha1').update(entry.name + '|' + (entry.def || '') + (entry.helper ? '|' + entry.helper : '')).digest('hex').slice(0, 16);
}
// decided by list POSITION: a name the library safe-name rule changes, or a (case-insensitive) duplicate of an EARLIER entry
// (presets come first = the one _mat() resolves) never renders
function problemAt(list, i) {
  const e = list[i]; if (!e) return null;
  const name = e.name;
  if (typeof name !== 'string' || safeName(name) !== name) return 'Name not supported for a preview';
  const low = name.toLowerCase();
  for (let j = 0; j < i; j++) if (String(list[j].name).toLowerCase() === low) return 'Another material has the same name';
  return null;
}
const indexOfName = (list, name) => list.findIndex((m) => m.name === name);
const gpath = (name, ext) => libraryTrash.guarded(previewDir(), name + ext);

function freshAt(list, i) {
  try {
    if (problemAt(list, i)) return false;
    const name = list[i].name, key = materialKey(list[i]);
    if (!key) return false;
    const png = gpath(name, '.png'), kf = gpath(name, '.key');
    return fs.statSync(png).isFile() && fs.statSync(png).size > 0 && fs.statSync(kf).isFile() && fs.readFileSync(kf, 'utf8').trim() === key;
  } catch (_) { return false; }
}
// { key, state, error } for the entry at list position i (the route uses this; never the name alone)
function entryInfo(list, i) {
  const e = list[i], problem = problemAt(list, i);
  if (!e) return { key: null, state: 'not-rendered', error: null };
  if (problem) return { key: null, state: 'failed', error: problem };
  const name = e.name, key = materialKey(e);
  if (key === null) return { key: null, state: 'unavailable', error: 'Source file not readable' };   // no cache key (unstattable / linked .blend): kick() never renders it
  if (freshAt(list, i)) return { key, state: 'ready', error: null };
  if (state.current === name) return { key, state: 'rendering', error: null };
  if (queue.some((x) => x.name === name)) return { key, state: 'queued', error: null };
  if (key && failures[name] === key) return { key, state: 'failed', error: state.failed[name] || null };
  if (state.unavailable) return { key, state: 'no-blender', error: null };
  return { key, state: 'not-rendered', error: null };   // neither queued nor running: only kick() queues it (never a GET)
}
const fresh = (name) => { const list = materialList(); const i = indexOfName(list, name); return i >= 0 && freshAt(list, i); };
function previewState(name) { const list = materialList(), i = indexOfName(list, name); return i < 0 ? 'not-rendered' : entryInfo(list, i).state; }
function previewError(name) { const list = materialList(), i = indexOfName(list, name); return i < 0 ? null : entryInfo(list, i).error; }

// ── housekeeping ──
function sweepTemps() {
  try {
    const dir = previewDir();
    if (fs.lstatSync(dir).isSymbolicLink()) return;
    for (const f of fs.readdirSync(dir)) if (/\.tmp\.png$/.test(f) || /\.key\.tmp$/.test(f)) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) {} }
  } catch (_) {}
}
function dirIsLink() {
  const dir = previewDir();
  try { if (fs.lstatSync(dir).isSymbolicLink()) return true; } catch (_) { return false; }
  try {
    const real = fs.realpathSync(dir), expect = path.join(fs.realpathSync(path.dirname(dir)), path.basename(dir));
    return real.toLowerCase() !== expect.toLowerCase();
  } catch (_) { return false; }
}
const rm = (p) => { try { fs.unlinkSync(p); } catch (_) {} };
const rmDir = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) {} };

function kick(reason) {
  const cfg = deps.getCfg() || {}, exe = cfg.apps && cfg.apps.blender;
  state.unavailable = !exe ? 'Blender path not set (Settings > Connections)' : !isFile(exe) ? 'Blender executable not found' : null;
  if (state.unavailable) { emit(); return status(); }
  if (!state.running && !lockLive()) sweepTemps();
  const list = materialList(), names = new Set(list.map((m) => m.name));
  for (const n of Object.keys(state.failed)) if (!names.has(n) || !(n in failures)) delete state.failed[n];   // name problems are re-derived below
  for (const n of Object.keys(failures)) if (!names.has(n)) delete failures[n];
  for (let i = 0; i < list.length; i++) {
    const m = list[i], name = m.name, problem = problemAt(list, i);
    if (problem) { if (indexOfName(list, name) === i) state.failed[name] = problem; continue; }   // an exact duplicate never touches its twin's state
    const key = materialKey(m);
    if (!key) continue;
    if (failures[name] && failures[name] !== key) { delete failures[name]; delete state.failed[name]; }
    if (!freshAt(list, i) && !queue.some((x) => x.name === name) && state.current !== name && failures[name] !== key) {
      if (!state.running && !queue.length) { state.done = 0; state.total = 0; }
      queue.push({ name, key }); state.total++;
    }
  }
  emit(); pump(exe); return status();
}

function failReason(r) {
  const text = String((r && r.stdout) || '') + '\n' + String((r && r.stderr) || '');
  const lines = text.split(/\r?\n/);
  let hit = null;
  for (const l of lines) { const i = l.lastIndexOf('PHOENIX_MATPREV_ERROR:'); if (i >= 0) hit = l.slice(i + 'PHOENIX_MATPREV_ERROR:'.length).trim(); }
  if (hit) return hit;
  const last = lines.map((l) => l.trim()).filter(Boolean).pop();
  return last || 'Preview render failed';
}
const currentKey = (name) => { const l = materialList(), i = indexOfName(l, name); return i >= 0 && !problemAt(l, i) ? materialKey(l[i]) : null; };
function pngOk(file) {
  const b = fs.readFileSync(file);
  return b.length >= 4096 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a && b.toString('latin1', 12, 16) === 'IHDR' && b.readUInt32BE(16) === 1024 && b.readUInt32BE(20) === 1024;
}

async function pump(exe) {
  if (state.running || !queue.length) return;
  if (isBusy()) { clearTimeout(timer); timer = setTimeout(() => kick('idle'), 1000); if (timer.unref) timer.unref(); return; }
  const generation = epoch;
  state.running = true; emit();   // synchronous: the other preview queues see it in this very tick
  while (queue.length && generation === epoch) {
    if (isBusy()) break;
    const item = queue.shift(); state.current = item.name; emit();
    const name = item.name; let tmp = null, ipc = null, requeue = null, lockMade = false, goneRan = false;
    try {
      const list = materialList(), idx = indexOfName(list, name), entry = list[idx], keyNow = idx >= 0 && !problemAt(list, idx) ? materialKey(entry) : null;
      if (!entry || !keyNow) { state.done++; state.current = null; emit(); continue; }   // gone / renamed while it waited
      if (keyNow !== item.key) item.key = keyNow;
      try {
        if (dirIsLink()) throw new Error('Preview folder is a link — refused');
        const dir = previewDir();
        fs.mkdirSync(dir, { recursive: true });
        rm(gpath(name, '.key')); rm(gpath(name, '.png'));
        tmp = gpath(name, '.' + crypto.randomBytes(4).toString('hex') + '.tmp.png');
        ipc = fs.mkdtempSync(path.join(os.tmpdir(), 'phoenix-matprev-ipc-')); const ipcDir = ipc;
        const bd = brushesDir();
        const args = ['--background', '--python-exit-code', '1', '--python', path.join(__dirname, 'material_preview_render.py'), '--',
          path.join(bd, 'phoenix_brushes.py'), path.join(bd, 'lib'), name, tmp];
        lockLive();   // drops a stale lock
        createLock(); lockMade = true;   // no lock = no spawn
        let r = null, runErr = null;
        try { r = await deps.run(exe, args, { timeoutMs: RENDER_TIMEOUT_MS, env: { ...process.env, PHOENIX_BLENDER_IPC_DIR: ipc }, onGone: () => { goneRan = true; rmDir(ipcDir); } }); } catch (e) { runErr = e || new Error('Preview render failed'); }
        if (generation !== epoch) { rm(tmp); return; }   // Phoenix restarted / shut down: this run records nothing
        const after = currentKey(name);
        if (after !== item.key) { rm(tmp); requeue = after; }   // changed while it rendered (also when the run failed): drop the output, render the new key, record nothing
        else {
          if (runErr) throw runErr;
          if (r.code !== 0) throw new Error(failReason(r));
          let ok = false; try { ok = pngOk(tmp); } catch (_) { ok = false; }
          if (!ok) throw new Error('Blender wrote no usable PNG');
          fs.renameSync(tmp, gpath(name, '.png')); tmp = null;
          const kt = gpath(name, '.key.tmp'); fs.writeFileSync(kt, item.key); fs.renameSync(kt, gpath(name, '.key'));
          delete failures[name]; delete state.failed[name];
        }
      } catch (e) {
        if (generation !== epoch) { if (tmp) rm(tmp); return; }
        if (tmp) rm(tmp);
        const after = currentKey(name);
        if (after !== item.key) { requeue = after; }   // the source changed during the failed run: record nothing, render the new key
        else {
          failures[name] = item.key; state.failed[name] = String((e && e.message) || e);
          try { rm(gpath(name, '.png')); rm(gpath(name, '.key')); } catch (_) {}
        }
      }
    } catch (e) {
      if (generation !== epoch) return;
      failures[name] = item.key; state.failed[name] = String((e && e.message) || e);
    } finally {
      // r3: a timed-out render's Blender may still be running and writing here: the dir goes when the child has really closed (onGone); a run that never spawned / has no live child cleans up now
      if (ipc && (goneRan || !unclosed.size)) rmDir(ipc);
      if (lockMade && !unclosed.size) removeLock(true);   // a still-unclosed child keeps it until its `close`
    }
    if (generation !== epoch) return;
    if (requeue && !queue.some((x) => x.name === name)) { queue.push({ name, key: requeue }); state.total++; }
    state.done++; state.current = null; emit();
  }
  if (generation !== epoch) return;
  state.running = false; emit();
  if (queue.length) { timer = setTimeout(() => kick('idle'), 1000); if (timer.unref) timer.unref(); }
}

function retry(name) { delete failures[name]; delete state.failed[name]; return kick('retry'); }
// Phoenix is going down: kill the live Blender NOW (sync), drop the queue, make the in-flight item record nothing
function shutdown() {
  epoch++; clearTimeout(timer); timer = null; queue = [];
  state.running = false; state.current = null;
  for (const c of unclosed) { try { c.kill(); } catch (_) {} }   // the slot is freed by the `close` event, not here
}

module.exports = { configure, _setDeps, _reset, kick, retry, status, shutdown, blenderActive, previewDir, materialKey, materialList, fresh, previewState, previewError, entryInfo, safeName, SCENE_VERSION: 1, _defaultRun: defaultRun };
