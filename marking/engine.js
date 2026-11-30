'use strict';
// Watermark engine runner (EU AI Act Art. 50(2), step M2). Runs the SHIPPED adapter marking-engines/mark_adapter.py as
// one process per job (local mode), or talks to a marking-engines/mark-server.js over HTTP (rig mode).
// Codes: MARK_ENGINE_MISSING (not installed / no root / no url), MARK_ENGINE_FAILED, MARK_ENGINE_TIMEOUT.
// Node core only. Jobs run one at a time per process (promise queue) — a busy engine never rejects a job.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const { venvPython, killChild } = require('../voice-dispatcher.js');
const manifest = require('./manifest.js');

const ADAPTER = path.join(__dirname, '..', 'marking-engines', 'mark_adapter.py');   // fixed: never from env or config
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// The fixed Phoenix mark: 32-bit id = ASCII "PHX1". No user, install or host identity in any payload.
const ID32 = Buffer.from('PHX1').reduce((s, b) => s + b.toString(2).padStart(8, '0'), '');
const PAYLOAD = Object.freeze({ image: ID32 + '0'.repeat(29), video: ID32, audio: ID32.slice(0, 16) });

const TIMEOUT = { image: 10 * 60e3, audio: 10 * 60e3, video: 60 * 60e3, warmup: 60 * 60e3 };
const KINDS = { image: true, video: true, audio: true };

function fail(code, msg) { const e = new Error(msg); e.code = code; return e; }
const short = (s) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);

function engineCfg(cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  const mode = hasOwn(c, 'mode') && c.mode === 'rig' ? 'rig' : 'local';
  const dev = hasOwn(c, 'device') && ['auto', 'cpu', 'cuda'].includes(c.device) ? c.device : 'auto';
  return {
    mode, device: dev,
    root: hasOwn(c, 'root') && typeof c.root === 'string' ? c.root.trim() : '',
    url: hasOwn(c, 'url') && typeof c.url === 'string' ? c.url.trim() : '',
    ffmpeg: hasOwn(c, 'ffmpeg') && typeof c.ffmpeg === 'string' ? c.ffmpeg.trim() : '',
  };
}

// kinds = which of image / audio / video the engine can do. Local mode is MARKER-based (M2b): the installer writes <root>/.phoenix-acquired.json
// only after every step incl. the offline proof passed, so a bare venv never reads as installed.
const KINDS_ALL = () => ({ image: true, audio: true, video: true });
const KINDS_NONE = () => ({ image: false, audio: false, video: false });
const NOT_INSTALLED = 'not installed \u2014 Install in Settings \u2192 Content marking';

function readMarker(root) {
  try { const m = JSON.parse(fs.readFileSync(path.join(root, manifest.MARKER_NAME), 'utf8')); return m && typeof m === 'object' && !Array.isArray(m) ? m : null; } catch (_) { return null; }
}
// a weight path from the marker must stay inside the root
function weightPresent(root, rel) {
  try {
    if (typeof rel !== 'string' || !rel) return false;
    const p = path.resolve(root, rel), r = path.relative(path.resolve(root), p);
    if (!r || r.startsWith('..') || path.isAbsolute(r)) return false;
    return fs.statSync(p).isFile();
  } catch (_) { return false; }
}

// M3a: a root whose engine is being installed RIGHT NOW is reported as not installed (+ installing:true): an output made meanwhile is signed only + flagged, never run
// through a half-built (or just-changing) venv. Images are marked in a CHILD process (phoenix.js --stage image), so the guard is cross-process:
// in-memory Set (this process) + a lock file <root>/.phoenix-installing.json = { pid, boot, at, token } (any process). A lock whose owner is dead (pid gone, or the machine rebooted since: boot time differs) / garbage is stale and ignored.
// The lock is not an ownership item and is never listed in the marker or moved by Remove. Root keys: path.resolve, lower-cased on win32.
// Lock protocol invariants:
//  - a lock file is published ATOMICALLY (full body in a unique temp file, then linkSync = atomic + exclusive, then the temp is unlinked): it is never visible half-written;
//  - only a holder of the reclaim mutex (<lock>.reclaim, published the same way) ever unlinks the lock file, and only after re-reading it under the mutex and finding it
//    byte-equal to the stale text it judged stale: a live lock is never renamed or removed, so it is never invisible to readers;
//  - the only lock file Phoenix ever unlinks that it did not write in this process is a stale install lock, and only while holding the (never auto-recovered) reclaim mutex
//    with a byte re-check; a stale mutex (a crash inside the milliseconds of a reclaim) needs one manual delete of <lock>.reclaim;
//  - a lock is taken away from its owner only if the owner is dead; holdsLock() (checked by the installer right before it publishes the ok marker) is the last defence.
// A drive without hard links (exFAT / FAT) cannot publish the lock atomically: setInstalling refuses there (the install fails as step `folder`) - there is NO non-atomic fallback.
// (The engine's venv would not belong on such a drive anyway.)
const installingRoots = new Set();
const LOCK_NAME = '.phoenix-installing.json';
const rootKey = (r) => { const k = path.resolve(String(r)); return process.platform === 'win32' ? k.toLowerCase() : k; };
function parseLock(raw) {
  try { const j = JSON.parse(raw); return j && typeof j === 'object' && !Array.isArray(j) ? j : null; } catch (_) { return null; }
}
function readFileRaw(p) { try { return fs.readFileSync(p, 'utf8'); } catch (_) { return null; } }
function readLockRaw(root) { return readFileRaw(path.join(root, LOCK_NAME)); }
function readLock(root) { return parseLock(readLockRaw(root)); }
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); }
}
// M3b M-1: a pid alone is recycled after a reboot (a dead install's pid can belong to an unrelated process again). A lock/mutex body also carries the machine's boot
// time; an owner is alive only if its pid is alive AND the boot time still matches (+/- 2 min of clock noise). A lock without a boot field (an M3a lock) = pid only.
// r5: the boot TIME is not reliable (Windows Fast Startup keeps it across a restart; an NTP jump moves it). Linux bodies also carry bootId = /proc/sys/kernel/random/boot_id.
// AUTOMATIC decisions (ownerAlive) trust a live pid unless both boot ids exist and differ; on Windows/macOS a lock of a live pid is never treated as stale automatically.
// bootSuspect() (pid alive, no comparable boot ids, boot time off by > 2 min) only decides what the user's Clear button offers.
const BOOT_SLACK_MS = 120000;
const currentBoot = () => Math.round(Date.now() - os.uptime() * 1000);
let bootIdCache;
function bootIdNow() {
  if (bootIdCache === undefined) { try { bootIdCache = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; } catch (_) { bootIdCache = null; } }
  return bootIdCache;
}
function lockBody(token) {
  const b = { pid: process.pid, boot: currentBoot(), at: new Date().toISOString(), token };
  const id = bootIdNow(); if (id) b.bootId = id;
  return b;
}
const comparableIds = (l) => typeof l.bootId === 'string' && !!l.bootId && !!bootIdNow();
function ownerAlive(l) {
  if (!l || typeof l !== 'object' || !pidAlive(l.pid)) return false;
  if (comparableIds(l)) return l.bootId === bootIdNow();
  return true;
}
function bootSuspect(l) {
  if (!l || typeof l !== 'object' || !pidAlive(l.pid) || comparableIds(l)) return false;
  return typeof l.boot === 'number' && Number.isFinite(l.boot) && Math.abs(l.boot - currentBoot()) > BOOT_SLACK_MS;
}
// Atomic + exclusive publish of a JSON file: throws EEXIST when p exists. The temp file is always removed.
function publish(p, bodyObj) {
  const body = JSON.stringify(bodyObj);
  const tmp = p + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try {
    fs.writeFileSync(tmp, body);
    try { fs.linkSync(tmp, p); }
    catch (e) {
      if (e && ['EPERM', 'ENOSYS', 'EOPNOTSUPP', 'ENOTSUP', 'EXDEV'].includes(e.code)) { const x = new Error('no hard links'); x.code = 'NOLINK'; x.cause = e.code; throw x; }
      throw e;
    }
  } finally { try { fs.unlinkSync(tmp); } catch (_) {} }
}
// -> { ok:true } | { ok:false, error }. Never throws.
// on: publish the lock (above). EEXIST: a live lock (another install, or this very process) refuses; a stale one (dead pid / garbage / unreadable) is reclaimed ONLY under the
// reclaim mutex (see the invariants). Only after a successful publish + read-back of our token is the in-memory Set entry added.
// off: the Set entry goes either way; the file only when it carries OUR token (never another install's lock).
const lockTokens = new Map();   // rootKey -> our token
function refused(root, l, file) { return { ok: false, error: 'another content marking install is running in ' + root + (l && Number.isInteger(l.pid) ? ' (pid ' + l.pid + ')' : '') + ' \u2014 lock file ' + (file || path.join(root, LOCK_NAME)) }; }
function setInstalling(root, on) {
  if (typeof root !== 'string' || !root.trim()) return { ok: false, error: 'no install folder' };
  const lp = path.join(root, LOCK_NAME);
  const key = rootKey(root);
  if (on) {
    try {
      fs.mkdirSync(root, { recursive: true });
      const token = crypto.randomBytes(8).toString('hex');
      const body = lockBody(token);
      try { publish(lp, body); }
      catch (e) {
        if (!e || e.code !== 'EEXIST') throw e;
        const raw = readFileRaw(lp), l = parseLock(raw);
        if (ownerAlive(l)) return refused(root, l);   // somebody (or this very process) is installing here
        // stale: reclaim under the mutex
        const rp = lp + '.reclaim';
        try { publish(rp, body); }
        catch (e2) {
          if (!e2 || e2.code !== 'EEXIST') throw e2;
          const rl = parseLock(readFileRaw(rp));
          if (ownerAlive(rl)) return refused(root, rl, rp);   // another installer is reclaiming right now
          // a stale mutex is NEVER removed automatically (a replacement could be live): one manual delete
          return { ok: false, error: 'a previous install was interrupted while it recovered its lock — delete ' + rp + ', then press Install again' };
        }
        try {
          const cur = readFileRaw(lp);
          if (cur !== null && cur === raw) { try { fs.unlinkSync(lp); } catch (e3) { if (!e3 || e3.code !== 'ENOENT') throw e3; } }   // still the stale text: only now it goes
          try { publish(lp, body); }
          catch (e4) { if (e4 && e4.code === 'EEXIST') return refused(root, readLock(root)); throw e4; }   // someone else won fairly
        } finally {
          const mine = parseLock(readFileRaw(rp));
          if (mine && mine.token === token) { try { fs.unlinkSync(rp); } catch (_) {} }
        }
      }
      const back = readLock(root);
      if (!back || back.token !== token) return refused(root, back);
      lockTokens.set(key, token);
      installingRoots.add(key);
      return { ok: true };
    } catch (e) {
      if (e && e.code === 'NOLINK') return { ok: false, error: 'this drive cannot hold the install lock safely (no hard links: ' + e.cause + ') \u2014 choose a folder on an NTFS / ext4 drive' };
      return { ok: false, error: 'could not write the install lock in ' + root + ' (' + ((e && e.code) || (e && e.message) || e) + ')' }; }
  }
  installingRoots.delete(key);
  const mine = lockTokens.get(key);
  lockTokens.delete(key);
  try { const l = readLock(root); if (l && mine && l.token === mine) fs.unlinkSync(lp); } catch (e) { if (!e || e.code !== 'ENOENT') return { ok: false, error: 'could not remove the install lock' }; }
  return { ok: true };
}
// true only while <root>/.phoenix-installing.json exists and carries THIS process's token for that root (defence in depth: a run that lost its lock must not publish a build)
function holdsLock(root) {
  if (typeof root !== 'string' || !root.trim()) return false;
  const mine = lockTokens.get(rootKey(root));
  const l = readLock(root);
  return !!mine && !!l && l.token === mine;
}
function installing(root) {
  if (typeof root !== 'string' || !root.trim()) return false;
  if (installingRoots.has(rootKey(root))) return true;
  const l = readLock(root);   // read-only: a stale lock is ignored, never deleted here
  return ownerAlive(l);
}
// M3b: read-only look at the lock file and the reclaim mutex of a root (never throws). file missing = null; garbage / unreadable = { pid: null, alive: false }.
function lockState(root) {
  const one = (file) => {
    try {
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return e && e.code === 'ENOENT' ? null : { file, pid: null, alive: false }; }
      const l = parseLock(raw);
      return { file, pid: l && Number.isInteger(l.pid) ? l.pid : null, alive: ownerAlive(l), suspect: bootSuspect(l) };
    } catch (_) { return null; }
  };
  try {
    if (typeof root !== 'string' || !root.trim()) return { lock: null, reclaim: null };
    const lp = path.join(root, LOCK_NAME);
    return { lock: one(lp), reclaim: one(lp + '.reclaim') };
  } catch (_) { return { lock: null, reclaim: null }; }
}
// M3b: the user's "Clear install lock" click. The ONLY code path that removes a stale reclaim mutex (setInstalling never does). -> { ok:true, removed } | { ok:false, code, error }
function clearStaleLock(root, file, opts) {
  const force = !!(opts && opts.force === true);   // the user confirmed removing a "suspect" lock (live pid, boot time from before a restart)
  const liveOwner = (l) => ownerAlive(l) && !(force && bootSuspect(l));
  try {
    if (typeof root !== 'string' || !root.trim() || typeof file !== 'string') return { ok: false, code: 'BAD_FILE', error: 'not an install lock file of this folder' };
    const lp = path.join(root, LOCK_NAME);
    if (file !== lp && file !== lp + '.reclaim') return { ok: false, code: 'BAD_FILE', error: 'not an install lock file of this folder' };
    const key = rootKey(root);
    if (installingRoots.has(key) || lockTokens.has(key)) return { ok: false, code: 'LIVE', error: 'an install of content marking is running in this app \u2014 the lock is in use, not removed' };
    const raw = readFileRaw(file);
    if (raw === null) return { ok: false, code: 'GONE', error: 'the lock file is already gone' };
    const l = parseLock(raw);
    if (liveOwner(l)) return { ok: false, code: 'LIVE', error: file + ' belongs to a running install (pid ' + l.pid + ') \u2014 not removed' };
    const unlinkChecked = () => {   // byte re-check, then unlink
      const raw2 = readFileRaw(file);
      if (raw2 === null) return { ok: false, code: 'GONE', error: 'the lock file is already gone' };
      if (raw2 !== raw) return { ok: false, code: 'CHANGED', error: 'the lock changed meanwhile \u2014 not removed' };
      if (liveOwner(parseLock(raw2))) return { ok: false, code: 'LIVE', error: file + ' belongs to a running install \u2014 not removed' };
      try { fs.unlinkSync(file); } catch (e) {
        if (e && e.code === 'ENOENT') return { ok: false, code: 'GONE', error: 'the lock file is already gone' };
        return { ok: false, code: 'FAILED', error: 'could not remove the lock file (' + ((e && e.code) || 'error') + ')' };
      }
      return { ok: true, removed: file };
    };
    // The stale reclaim mutex itself: installers never unlink a mutex they did not publish, so only CLEARERS race each other. They are serialized by a clear guard
    // <lock>.clear (published atomically + exclusively like the mutex, removed only with our token, NEVER auto-removed when stale: that would reopen the race one level up).
    if (file !== lp) {
      const gp = lp + '.clear', gtoken = crypto.randomBytes(8).toString('hex');
      try { publish(gp, lockBody(gtoken)); }
      catch (e) {
        if (e && e.code === 'EEXIST') {
          if (ownerAlive(parseLock(readFileRaw(gp)))) return { ok: false, code: 'LIVE', error: 'another Clear install lock is running right now \u2014 try again' };
          return { ok: false, code: 'BLOCKED', error: 'an interrupted Clear left ' + gp + ' behind \u2014 delete it by hand, then try again' };
        }
        if (e && e.code === 'NOLINK') return { ok: false, code: 'FAILED', error: 'this drive cannot hold the install lock safely (no hard links: ' + e.cause + ')' };
        return { ok: false, code: 'FAILED', error: 'could not take the clear guard (' + ((e && e.code) || 'error') + ')' };
      }
      try { return unlinkChecked(); }
      finally {
        const mineG = parseLock(readFileRaw(gp));
        if (mineG && mineG.token === gtoken) { try { fs.unlinkSync(gp); } catch (_) {} }
      }
    }
    // The install lock: same protocol as setInstalling's reclaim - hold the reclaim mutex while re-checking and unlinking, so a concurrent installer cannot publish a live lock in between.
    const rp = lp + '.reclaim';
    const token = crypto.randomBytes(8).toString('hex');
    try { publish(rp, lockBody(token)); }
    catch (e) {
      if (e && e.code === 'EEXIST') {
        if (ownerAlive(parseLock(readFileRaw(rp)))) return { ok: false, code: 'LIVE', error: 'another install is recovering this lock right now \u2014 not removed' };
        return { ok: false, code: 'BLOCKED', error: 'a stale reclaim mutex blocks this lock \u2014 clear ' + rp + ' first' };
      }
      if (e && e.code === 'NOLINK') return { ok: false, code: 'FAILED', error: 'this drive cannot hold the install lock safely (no hard links: ' + e.cause + ')' };
      return { ok: false, code: 'FAILED', error: 'could not take the reclaim mutex (' + ((e && e.code) || 'error') + ')' };
    }
    try { return unlinkChecked(); }
    finally {
      const mine = parseLock(readFileRaw(rp));
      if (mine && mine.token === token) { try { fs.unlinkSync(rp); } catch (_) {} }
    }
  } catch (e) { return { ok: false, code: 'FAILED', error: 'could not remove the lock file' }; }
}
const INSTALLING_REASON = 'content marking is being installed \u2014 outputs are signed only until it is ready';

function status(cfg) {
  const c = engineCfg(cfg);
  if (c.mode === 'rig') {
    return c.url ? { mode: 'rig', installed: true, reason: 'rig mark-server configured', kinds: KINDS_ALL() } : { mode: 'rig', installed: false, reason: 'no marking.engine.url configured', kinds: KINDS_NONE() };
  }
  if (!c.root) return { mode: 'local', installed: false, reason: NOT_INSTALLED, kinds: KINDS_NONE() };
  if (!path.isAbsolute(c.root)) return { mode: 'local', installed: false, reason: 'marking.engine.root must be an absolute path', kinds: KINDS_NONE() };
  if (installing(c.root)) return { mode: 'local', installed: false, installing: true, reason: INSTALLING_REASON, kinds: KINDS_NONE() };
  const py = venvPython(path.join(c.root, 'venv'));
  if (!fs.existsSync(py)) return { mode: 'local', installed: false, reason: 'engine venv python missing', kinds: KINDS_NONE() };
  if (!fs.existsSync(ADAPTER)) return { mode: 'local', installed: false, reason: 'shipped adapter missing', kinds: KINDS_NONE() };
  const mk = readMarker(c.root);
  if (!mk || mk.target !== 'mark-build') return { mode: 'local', installed: false, reason: NOT_INSTALLED, kinds: KINDS_NONE() };
  if (mk.state !== 'ok') return { mode: 'local', installed: false, reason: 'install did not finish \u2014 Install again', kinds: KINDS_NONE() };
  if (mk.pinsId !== manifest.pinsId()) return { mode: 'local', installed: false, outdated: true, reason: 'installed build is outdated \u2014 Install again', kinds: KINDS_NONE() };
  for (const k of ['image', 'audio', 'video']) {   // M3a: an empty weight list is not a build (the warmup found nothing for that kind)
    if (!mk.weights || typeof mk.weights !== 'object' || !Array.isArray(mk.weights[k]) || !mk.weights[k].length) return { mode: 'local', installed: false, reason: 'installed build lists no ' + k + ' weights — Install again', kinds: KINDS_NONE() };
  }
  if (!manifest.markerReady(mk)) return { mode: 'local', installed: false, outdated: true, reason: 'installed build is outdated \u2014 Install again', kinds: KINDS_NONE() };
  const kinds = KINDS_ALL(), why = [];
  const w = mk.weights && typeof mk.weights === 'object' ? mk.weights : {};
  for (const k of ['image', 'audio', 'video']) {
    const list = Array.isArray(w[k]) ? w[k] : [];
    if (!list.every((rel) => weightPresent(c.root, rel))) { kinds[k] = false; why.push(k + ' off: ' + k + ' weights missing (Install repairs it)'); }
  }
  if (!fs.existsSync(path.join(c.root, 'videoseal'))) { kinds.video = false; why.push('video off: VideoSeal source missing (' + path.join(c.root, 'videoseal') + ')'); }
  return { mode: 'local', installed: true, reason: why.length ? 'ok (' + why.join('; ') + ')' : 'ok', kinds, installedDevice: manifest.normDevice(mk.device), buildId: typeof mk.buildId === 'string' ? mk.buildId : null };
}

// 'cuda' only when the config asks for cuda/auto AND the installed build is a cuda build; a CPU build never tries CUDA.
function effectiveDevice(c, marker) {
  return (c.device === 'cuda' || c.device === 'auto') && marker && marker.device === 'cuda' ? 'cuda' : 'cpu';
}

function ffmpegOf(c) {
  if (c && c.ffmpeg) return c.ffmpeg;
  try { return require('../voice').ffmpegPath(); } catch (_) { return 'ffmpeg'; }   // lazy: voice.js requires marking in cycle B
}

function checkJob(op, job) {
  if (!['embed', 'detect', 'warmup'].includes(op)) throw fail('MARK_ENGINE_FAILED', 'unknown op');
  if (op === 'warmup') return;
  if (!job || typeof job.kind !== 'string' || !hasOwn(KINDS, job.kind)) throw fail('MARK_ENGINE_FAILED', 'bad kind');
  if (typeof job.in !== 'string' || !path.isAbsolute(job.in)) throw fail('MARK_ENGINE_FAILED', 'bad input path');
  if (op === 'embed' && (typeof job.out !== 'string' || !path.isAbsolute(job.out))) throw fail('MARK_ENGINE_FAILED', 'bad output path');
}

// ── local: one adapter process per job ────────────────────────────────────────────────────────────────
let running = 0;   // adapter processes of queued jobs in flight (busy())
// The ONE spawn path (runLocal and warmupAt). o = { ffmpeg, device, offline, onLine, signal, timeoutMs }
function spawnAdapter(root, op, job, o) {
  return new Promise((resolve, reject) => {
    const kind = op === 'warmup' ? 'warmup' : job.kind;
    const jobDir = (() => { try { return fs.mkdtempSync(path.join(os.tmpdir(), 'phoenix-mark-')); } catch (_) { return null; } })();
    if (!jobDir) { reject(fail('MARK_ENGINE_FAILED', 'could not create a temp dir')); return; }
    const specPath = path.join(os.tmpdir(), 'phoenix-mark-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.json');
    const cleanup = () => { try { fs.unlinkSync(specPath); } catch (_) {} try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch (_) {} };
    const spec = { op, kind: op === 'warmup' ? undefined : job.kind, in: op === 'warmup' ? undefined : job.in,
      out: op === 'embed' ? job.out : undefined, ffmpeg: ffmpegOf(o), device: o.device, payload: PAYLOAD, tmp: jobDir };
    if (o.offline) spec.noNetwork = true;
    try { fs.writeFileSync(specPath, JSON.stringify(spec), { encoding: 'utf8', mode: 0o600 }); } catch (e) { cleanup(); reject(fail('MARK_ENGINE_FAILED', 'could not write the job spec')); return; }
    const cache = path.join(root, 'cache');
    const env = Object.assign({}, process.env, { TORCH_HOME: cache, HF_HOME: cache, XDG_CACHE_HOME: cache, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', NO_TORCH_COMPILE: '1' });
    if (o.offline) { env.HF_HUB_OFFLINE = '1'; env.TRANSFORMERS_OFFLINE = '1'; }
    const signal = o.signal || null;
    let child;
    try { child = spawn(venvPython(path.join(root, 'venv')), [ADAPTER, specPath], { cwd: fs.existsSync(path.join(root, 'videoseal')) ? path.join(root, 'videoseal') : root, env, windowsHide: true }); }
    catch (e) { cleanup(); reject(fail('MARK_ENGINE_FAILED', 'could not start the engine: ' + short(e && e.message))); return; }
    let outbuf = '', errbuf = '', timedOut = false, settled = false, cancelled = false;
    const ms = o.timeoutMs || TIMEOUT[kind] || TIMEOUT.image;
    const timer = setTimeout(() => { timedOut = true; killChild(child); }, ms);
    const onAbort = () => { cancelled = true; killChild(child); };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const finish = (fn, arg) => { if (settled) return; settled = true; clearTimeout(timer); if (signal) { try { signal.removeEventListener('abort', onAbort); } catch (_) {} } cleanup(); fn(arg); };
    const lineFeed = (() => {
      if (typeof o.onLine !== 'function') return () => {};
      const rest = { out: '', err: '' };
      return (which, text) => {
        const parts = (rest[which] + text).split(/\r\n|\r|\n/);
        rest[which] = parts.pop();
        for (const ln of parts) { const t = ln.trim(); if (t && !/^RESULT /.test(t)) { try { o.onLine(t); } catch (_) {} } }
      };
    })();
    child.stdout.on('data', (d) => { outbuf += String(d); if (outbuf.length > 65536) outbuf = outbuf.slice(-65536); lineFeed('out', String(d)); });
    child.stderr.on('data', (d) => { errbuf += String(d); if (errbuf.length > 8000) errbuf = errbuf.slice(-8000); lineFeed('err', String(d)); });
    child.on('error', (e) => finish(reject, fail('MARK_ENGINE_FAILED', 'could not start the engine: ' + short(e && e.message))));
    child.on('close', () => {
      if (cancelled) { const x = fail('MARK_ENGINE_FAILED', 'mark engine run cancelled'); x.cancelled = true; finish(reject, x); return; }
      if (timedOut) { finish(reject, fail('MARK_ENGINE_TIMEOUT', 'mark engine timed out after ' + Math.round(ms / 1000) + ' s and was stopped')); return; }
      const lines = outbuf.split(/\r?\n/).filter((l) => /^RESULT /.test(l));
      let res = null;
      if (lines.length) { try { res = JSON.parse(lines[lines.length - 1].slice(7)); } catch (_) { res = null; } }
      if (!res || typeof res !== 'object') { finish(reject, fail('MARK_ENGINE_FAILED', 'mark engine gave no result' + (errbuf.trim() ? ': ' + short(errbuf.trim().slice(-200)) : ''))); return; }
      if (res.ok !== true) { finish(reject, fail('MARK_ENGINE_FAILED', 'mark engine failed: ' + short((res.code || '') + ' ' + (res.message || '')))); return; }
      if (op === 'embed') {
        let size = 0; try { size = fs.statSync(job.out).size; } catch (_) {}
        if (!(size > 0)) { finish(reject, fail('MARK_ENGINE_FAILED', 'mark engine produced no output file')); return; }
      }
      if (o.offline && res.netAttempts !== 0) { finish(reject, fail('MARK_ENGINE_FAILED', 'mark engine tried to reach the network (netAttempts ' + (res.netAttempts === undefined ? 'missing' : res.netAttempts) + ')')); return; }
      finish(resolve, res);
    });
  });
}

function runLocal(c, op, job) {
  const st = status(c);
  if (!st.installed) return Promise.reject(fail('MARK_ENGINE_MISSING', 'mark engine not installed: ' + st.reason));
  const need = op === 'warmup' ? ['image', 'audio', 'video'] : [job.kind];
  if (need.some((k) => !st.kinds[k])) return Promise.reject(fail('MARK_ENGINE_MISSING', 'mark engine cannot do ' + (op === 'warmup' ? 'warmup' : job.kind) + ': ' + st.reason));
  const mk = readMarker(c.root);
  running++;
  return spawnAdapter(c.root, op, job, { ffmpeg: c.ffmpeg, device: effectiveDevice(c, mk), offline: true }).then((r) => { running--; return r; }, (e) => { running--; throw e; });
}

// The installer's door: warmup WITHOUT the marker check (no marker exists yet while it runs), but venv python + adapter + the VideoSeal checkout must be there.
// offline:true = the offline proof (offline env vars + the adapter's socket guard). Not queued; signal abort kills the child (e.cancelled = true).
function warmupAt(o) {
  const a = o && typeof o === 'object' ? o : {};
  const root = typeof a.root === 'string' ? a.root.trim() : '';
  if (!root || !path.isAbsolute(root)) return Promise.reject(fail('MARK_ENGINE_MISSING', 'engine root must be an absolute path'));
  if (!fs.existsSync(venvPython(path.join(root, 'venv')))) return Promise.reject(fail('MARK_ENGINE_MISSING', 'engine venv python missing'));
  if (!fs.existsSync(ADAPTER)) return Promise.reject(fail('MARK_ENGINE_MISSING', 'shipped adapter missing'));
  if (!fs.existsSync(path.join(root, 'videoseal'))) return Promise.reject(fail('MARK_ENGINE_MISSING', 'VideoSeal source missing (' + path.join(root, 'videoseal') + ')'));
  return spawnAdapter(root, 'warmup', null, { ffmpeg: a.ffmpeg, device: manifest.normDevice(a.device), offline: a.offline === true, onLine: a.onLine, signal: a.signal, timeoutMs: a.timeoutMs });
}

// ── rig: HTTP to marking-engines/mark-server.js ───────────────────────────────────────────────────────
const EXT = { image: '.png', video: '.mp4', audio: '.wav' };
function runRig(c, op, job) {
  return new Promise((resolve, reject) => {
    if (!c.url) { reject(fail('MARK_ENGINE_MISSING', 'no marking.engine.url configured')); return; }
    if (op === 'warmup') { reject(fail('MARK_ENGINE_FAILED', 'warmup runs on the rig itself (mark-server), not through a client')); return; }
    let u;
    try { u = new URL(c.url); if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme'); } catch (_) { reject(fail('MARK_ENGINE_MISSING', 'marking.engine.url is not an http(s) URL')); return; }
    let size;
    try { size = fs.statSync(job.in).size; } catch (_) { reject(fail('MARK_ENGINE_FAILED', 'input file missing')); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const base = u.pathname.replace(/\/+$/, '');
    const q = '?op=' + op + '&kind=' + job.kind + '&ext=' + encodeURIComponent(EXT[job.kind]);
    let settled = false, req = null, ws = null, rs = null, timedOut = false;
    const ms = TIMEOUT[job.kind] || TIMEOUT.image;
    const timer = setTimeout(() => { timedOut = true; try { req && req.destroy(); } catch (_) {} }, ms);
    const finish = (fn, arg) => {
      if (settled) return; settled = true; clearTimeout(timer);
      try { rs && rs.destroy(); } catch (_) {}   // release the input file (Windows lock)
      if (fn === reject && op === 'embed') { try { ws && ws.destroy(); } catch (_) {} try { fs.unlinkSync(job.out); } catch (_) {} }
      fn(arg);
    };
    const bad = (m) => finish(reject, timedOut ? fail('MARK_ENGINE_TIMEOUT', 'mark server timed out') : fail('MARK_ENGINE_FAILED', m));
    req = lib.request({ protocol: u.protocol, hostname: u.hostname, port: u.port || undefined, method: 'POST', path: base + '/mark' + q,
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': size } }, (res) => {
      if (res.statusCode !== 200) {
        const ch = []; res.on('data', (d) => { if (ch.length < 64) ch.push(d); });
        res.on('end', () => {
          let m = 'HTTP ' + res.statusCode, j = null;
          try { j = JSON.parse(Buffer.concat(ch).toString('utf8')); m += ' ' + short((j.code || '') + ' ' + (j.error || j.message || '')); } catch (_) { j = null; }
          // M3b: a server that cannot do this kind answers code MARK_ENGINE_MISSING: flagged like a missing local engine (Q5 + the first-output hint)
          if (j && typeof j === 'object' && j.code === 'MARK_ENGINE_MISSING') { finish(reject, fail('MARK_ENGINE_MISSING', 'mark server cannot do ' + job.kind + ': ' + short(j.error || j.message || ''))); return; }
          bad('mark server answered ' + m);
        });
        res.on('error', () => bad('mark server connection lost'));
        return;
      }
      if (op === 'detect') {
        const ch = []; res.on('data', (d) => ch.push(d));
        res.on('end', () => { try { const j = JSON.parse(Buffer.concat(ch).toString('utf8')); finish(resolve, j); } catch (_) { bad('mark server sent an unreadable answer'); } });
        res.on('error', () => bad('mark server connection lost'));
        return;
      }
      let meta = null;
      try { meta = JSON.parse(String(res.headers['x-mark-result'] || '')); } catch (_) {}
      if (!meta || meta.ok !== true) { res.resume(); bad('mark server sent no valid X-Mark-Result'); return; }
      ws = fs.createWriteStream(job.out);
      ws.on('error', () => bad('could not write the marked file'));
      res.on('error', () => bad('mark server connection lost'));
      res.on('aborted', () => bad('mark server connection lost'));
      ws.on('finish', () => {
        let sz = 0; try { sz = fs.statSync(job.out).size; } catch (_) {}
        if (!(sz > 0) || (res.headers['content-length'] && Number(res.headers['content-length']) !== sz)) bad('mark server sent an incomplete file');
        else finish(resolve, meta);
      });
      res.pipe(ws);
    });
    req.on('error', (e) => bad('mark server unreachable (' + ((e && e.code) || 'error') + ')'));
    rs = fs.createReadStream(job.in);
    rs.on('error', () => { try { req.destroy(); } catch (_) {} bad('input file unreadable'); });
    rs.pipe(req);
  });
}

// ── queue + public API ────────────────────────────────────────────────────────────────────────────────
let tail = Promise.resolve();
function run(cfg, op, job) {
  let c;
  try { c = engineCfg(cfg); checkJob(op, job); } catch (e) { return Promise.reject(e); }
  const p = tail.then(() => (c.mode === 'rig' ? runRig(c, op, job) : runLocal(c, op, job)));
  tail = p.then(() => {}, () => {});
  return p;
}

function busy() { return running > 0; }

module.exports = { status, run, warmupAt, busy, setInstalling, installing, holdsLock, lockState, clearStaleLock, PAYLOAD, ADAPTER };
