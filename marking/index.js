'use strict';
// markOutput (EU AI Act Art. 50(2), step M2): the one call a write point makes after it finished an output file.
//   1. keep a byte-exact copy of an existing C2PA manifest (upstream ingredient: the watermark rewrite drops it)
//   2. watermark (TrustMark / VideoSeal / AudioSeal) through marking/engine.js
//   3. C2PA signing LAST (any later byte change breaks the manifest)
// Failure policy (Q5 keep + warn): never rejects, never deletes or truncates the file; every problem is reported.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const engine = require('./engine.js');
const manifest = require('./manifest.js');

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const KINDS = { image: true, video: true, audio: true };
const EXT_MIME = { '.png': 'image/png', '.mp4': 'video/mp4', '.wav': 'audio/wav' };
const WM_ENGINE = { image: 'trustmark', video: 'videoseal', audio: 'audioseal' };

function defaultReadConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'phoenix-config.json'), 'utf8')) || {}; } catch (_) { return {}; }
}

const HOME = (() => { try { return os.homedir(); } catch (_) { return ''; } })();
function msg(e) {
  let m = String((e && e.message) || e || 'error').replace(/[\u0000-\u001f\u007f]+/g, ' ');
  if (HOME) m = m.split(HOME).join('~');
  return m.trim().slice(0, 300);
}
const safeName = (p) => path.basename(String(p)).replace(/[\u0000-\u001f\u007f]+/g, '?');

async function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (i >= 5 || !e || !/^(EPERM|EBUSY|EACCES)$/.test(e.code)) throw e;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

function createMarker(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const readConfig = hasOwn(d, 'readConfig') && typeof d.readConfig === 'function' ? d.readConfig : defaultReadConfig;
  const log = hasOwn(d, 'log') && d.log ? d.log : console;
  const getC2pa = () => (hasOwn(d, 'c2pa') && d.c2pa ? d.c2pa : require('./c2pa.js'));
  // the first unmarked output of a process tells the user once how to get the watermark (Settings -> Content marking)
  let hintFn = null, hinted = false;
  const setUnmarkedHint = (fn) => { hintFn = typeof fn === 'function' ? fn : null; };
  // the one rule: the watermark layer reported "engine missing" (and the engine is not switched off on purpose)
  const unmarkedDue = (res) => {
    try {
      if (engineOff() || !res || res.wm !== 'none' || !Array.isArray(res.errors)) return false;
      return res.errors.some((e) => e && e.layer === 'wm' && e.code === 'MARK_ENGINE_MISSING');
    } catch (_) { return false; }
  };
  // raise the once-per-process hint (shared state with maybeHint: the first unmarked output of a process hints, never twice)
  const hintUnmarked = () => {
    try {
      if (hinted || !hintFn || engineOff()) return;
      hinted = true;
      hintFn(manifest.HINT);
    } catch (_) { /* never throws */ }
  };
  const maybeHint = (res) => { if (unmarkedDue(res)) hintUnmarked(); };
  const say = (level, line) => { try { (log[level] || log.log).call(log, line); } catch (_) {} };

  // PHOENIX_MARK_ENGINE=off (read at call time) disables the watermark engine whatever the config says; see _comment_marking in phoenix-config.example.json
  const engineOff = () => String(process.env.PHOENIX_MARK_ENGINE || '').trim().toLowerCase() === 'off';

  function engineCfg() {
    if (engineOff()) return { mode: 'local' };   // no root = engine.run refuses with MARK_ENGINE_MISSING, nothing is started
    let c = null;
    try { c = readConfig(); } catch (_) { c = null; }
    const m = c && typeof c === 'object' && hasOwn(c, 'marking') && c.marking && typeof c.marking === 'object' ? c.marking : null;
    const e = m && hasOwn(m, 'engine') && m.engine && typeof m.engine === 'object' ? m.engine : {};
    // the engine root = marking.engine.root (legacy/dev override) || markInstall.root (what Settings -> Install writes); never a default
    const root = manifest.configuredRoot(c);
    return Object.assign({}, e, { root });
  }

  function engineStatus() {
    if (engineOff()) return { mode: 'local', installed: false, reason: 'disabled by PHOENIX_MARK_ENGINE=off', kinds: { image: false, audio: false, video: false } };
    return engine.status(engineCfg());
  }

  function checkArgs(absPath, kind, opts) {
    if (typeof absPath !== 'string' || !absPath || !path.isAbsolute(absPath)) return 'path must be an absolute path string';
    if (typeof kind !== 'string' || !hasOwn(KINDS, kind)) return 'kind must be image, video or audio';
    let st;
    try { st = fs.lstatSync(absPath); } catch (_) { return 'file does not exist'; }
    if (!st.isFile()) return 'not a regular file';
    const o = opts && typeof opts === 'object' ? opts : {};
    const mime = hasOwn(o, 'mime') && o.mime != null ? o.mime : EXT_MIME[path.extname(absPath).toLowerCase()];
    if (typeof mime !== 'string' || !mime) return 'mime cannot be derived (pass opts.mime)';
    if (hasOwn(o, 'title') && o.title !== undefined && typeof o.title !== 'string') return 'title must be a string';
    return null;
  }

  async function markInner(absPath, kind, opts) {
    const t0 = Date.now();
    const o = opts && typeof opts === 'object' ? opts : {};
    const res = { file: typeof absPath === 'string' ? absPath : null, kind: typeof kind === 'string' ? kind : null, ok: false, c2pa: false, wm: 'none', wmAudio: null, errors: [], c2paSummary: null, ms: 0 };
    const bad = (() => { try { return checkArgs(absPath, kind, opts); } catch (e) { return msg(e); } })();
    if (bad) {
      res.errors.push({ layer: 'args', code: 'MARK_BAD_ARGS', message: bad });
      res.ms = Date.now() - t0;
      say('warn', '[mark] ' + (typeof absPath === 'string' ? safeName(absPath) : '?') + ': c2pa skipped · wm MARK_BAD_ARGS');
      return res;
    }
    const file = path.resolve(absPath);
    const mime = (hasOwn(o, 'mime') && o.mime != null ? o.mime : EXT_MIME[path.extname(file).toLowerCase()]);
    const dir = path.dirname(file), base = path.basename(file), ext = path.extname(file);
    const tag = process.pid + '-' + crypto.randomBytes(6).toString('hex');
    const upTmp = path.join(dir, '.' + base + '.up-' + tag + ext);
    const wmTmp = path.join(dir, '.' + base + '.wm-' + tag + ext);
    const temps = [upTmp, wmTmp];
    let c2pa = null, wmCode = 'none', c2paCode = 'ok', replaced = false, haveUp = false, skipWm = false, extUp = null;
    try {
      try { c2pa = getC2pa(); } catch (e) { c2pa = null; res.errors.push({ layer: 'c2pa', code: (e && e.code) || 'C2PA_SIGN_FAILED', message: msg(e) }); c2paCode = (e && e.code) || 'C2PA_SIGN_FAILED'; }

      // 1. an existing manifest (CrispASR WAV) becomes the upstream ingredient — copy it before the rewrite
      if (c2pa) {
        let had = null;
        try { had = await c2pa.read(file, mime); } catch (_) { had = null; }
        if (!had) {   // advisory opts.upstream (e.g. the CrispASR _raw.wav under an effect take): only read, never written; the file's own manifest wins
          try {
            const up = hasOwn(o, 'upstream') ? o.upstream : null;
            if (typeof up === 'string' && path.isAbsolute(up) && fs.lstatSync(up).isFile()) {
              const um = EXT_MIME[path.extname(up).toLowerCase()];
              if (um && await c2pa.read(up, um)) extUp = { path: up, mime: um };
            }
          } catch (_) { extUp = null; }
        }
        if (had) {
          try { fs.copyFileSync(file, upTmp); haveUp = true; }
          catch (e) {   // the rewrite would drop the upstream manifest silently: leave the file as it is, sign it as it is
            skipWm = true; wmCode = 'MARK_UPSTREAM_COPY_FAILED';
            res.errors.push({ layer: 'wm', code: 'MARK_UPSTREAM_COPY_FAILED', message: msg(e) });
          }
        }
      }

      // 2. watermark
      if (!skipWm && o.watermark !== false) try {   // opts.watermark === false: sign only (mark again on a file that already carries the Phoenix watermark)
        const r = await engine.run(engineCfg(), 'embed', { kind, in: file, out: wmTmp });
        let size = 0; try { size = fs.statSync(wmTmp).size; } catch (_) {}
        if (!(size > 0)) throw Object.assign(new Error('engine produced no output'), { code: 'MARK_ENGINE_FAILED' });
        if (kind === 'audio' && r.weak === true) {   // r2: the read-back did not find the mark — the file stays as it is (wmTmp goes with the temp cleanup), signed only
          res.wm = 'none'; res.wmWeak = true; wmCode = 'MARK_AUDIO_WEAK';
          res.errors.push({ layer: 'wm', code: 'MARK_AUDIO_WEAK', message: 'the audio is too quiet or too sparse (mostly silence) to carry the watermark — the read-back did not find it; signed only' });
        } else {
          try { await renameRetry(wmTmp, file); replaced = true; }
          catch (e) { throw Object.assign(new Error('could not replace the file with the watermarked copy (' + ((e && e.code) || 'error') + ')'), { code: 'MARK_REPLACE_FAILED' }); }
          res.wm = typeof r.engine === 'string' ? r.engine : WM_ENGINE[kind];
          wmCode = res.wm;
          if (kind === 'video') {
            res.wmAudio = r.audio === 'audioseal' ? 'audioseal' : null;
            if (r.audioWeak === true) {
              if (r.audioSilent === true) res.wmAudio = 'silent';   // r3: a silent track has nothing to mark — honest, no warning, no permanent badge
              else {
                res.wmAudio = 'none';
                res.errors.push({ layer: 'wm', code: 'MARK_AUDIO_WEAK', message: 'the audio track is too quiet or too sparse (mostly silence) to carry the audio watermark — the video watermark is in place' });
              }
            }
          }
        }
      } catch (e) {
        const code = (e && e.code && /^MARK_/.test(e.code)) ? e.code : 'MARK_ENGINE_FAILED';
        res.errors.push({ layer: 'wm', code, message: msg(e) });
        wmCode = code;
      }

      // 3. C2PA last
      if (c2pa) {
        try {
          const so = { kind, mime };
          if (replaced && haveUp) so.upstream = { path: upTmp, mime };
          else if (extUp) so.upstream = extUp;
          if (hasOwn(o, 'title') && o.title !== undefined) so.title = o.title;
          const s = await c2pa.sign(file, so);
          res.c2pa = true; res.c2paSummary = s;
        } catch (e) {
          const code = (e && e.code && /^C2PA_/.test(e.code)) ? e.code : 'C2PA_SIGN_FAILED';
          res.errors.push({ layer: 'c2pa', code, message: msg(e) });
          c2paCode = code;
        }
      }
    } catch (e) {
      res.errors.push({ layer: 'wm', code: 'MARK_ENGINE_FAILED', message: msg(e) });
      if (wmCode === 'none') wmCode = 'MARK_ENGINE_FAILED';
    } finally {
      for (const t of temps) { try { fs.unlinkSync(t); } catch (_) {} }
    }
    res.ok = res.c2pa === true && res.wm !== 'none';
    res.ms = Date.now() - t0;
    maybeHint(res);
    say(res.ok ? 'log' : 'warn', '[mark] ' + safeName(file) + ': c2pa ' + (res.c2pa ? 'ok' : c2paCode) + ' · wm ' + wmCode);
    return res;
  }

  // never rejects, whatever throws
  async function markOutput(absPath, kind, opts) {
    try { return await markInner(absPath, kind, opts); } catch (e) {
      let m = 'unexpected error'; try { m = msg(e); } catch (_) {}
      try { say('warn', '[mark] ' + (typeof absPath === 'string' ? safeName(absPath) : '?') + ': c2pa unknown · wm MARK_ENGINE_FAILED'); } catch (_) {}
      return { file: typeof absPath === 'string' ? absPath : null, kind: typeof kind === 'string' ? kind : null, ok: false, c2pa: false, wm: 'none', wmAudio: null,
        errors: [{ layer: 'wm', code: 'MARK_ENGINE_FAILED', message: m }], c2paSummary: null, ms: 0 };
    }
  }

  async function detect(absPath, kind, opts) {
    const bad = checkArgs(absPath, kind, opts);
    if (bad) throw Object.assign(new Error(bad), { code: 'MARK_BAD_ARGS' });
    const file = path.resolve(absPath);
    const o = opts && typeof opts === 'object' ? opts : {};
    const mime = hasOwn(o, 'mime') && o.mime != null ? o.mime : EXT_MIME[path.extname(file).toLowerCase()];
    const wm = await engine.run(engineCfg(), 'detect', { kind, in: file });
    let c = null;
    try { c = await getC2pa().read(file, mime); } catch (_) { c = null; }
    return { kind, wm, c2pa: c };
  }

  return { markOutput, detect, engineStatus, setUnmarkedHint, unmarkedDue, hintUnmarked };
}

// the small flag object a write point stores/passes onward; a missing/garbage result = not marked
function flagOf(r) {
  const out = { c2pa: false, wm: 'none' };
  if (!r || typeof r !== 'object') return out;
  out.c2pa = hasOwn(r, 'c2pa') && r.c2pa === true;
  if (hasOwn(r, 'wm') && (r.wm === 'trustmark' || r.wm === 'videoseal' || r.wm === 'audioseal')) out.wm = r.wm;
  if (hasOwn(r, 'wmAudio') && (r.wmAudio === 'audioseal' || r.wmAudio === 'none' || r.wmAudio === 'silent')) out.wmAudio = r.wmAudio;
  if (hasOwn(r, 'wmWeak') && r.wmWeak === true) out.wmWeak = true;
  return out;
}

// Startup housekeeping: remove markOutput / c2pa temps a killed run left behind (direct children only, regular files only, never this process's own).
const TEMP_RE = /^\..+\.(up|wm|c2pa)-(\d+)-[0-9a-f]{12}\.[A-Za-z0-9]+$/;
function sweepStaleTemps(dirs) {
  const removed = [];
  try {
    if (!Array.isArray(dirs)) return removed;
    for (const dir of dirs) {
      try {
        if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) continue;
        for (const name of fs.readdirSync(dir)) {
          try {
            const m = TEMP_RE.exec(name);
            if (!m || Number(m[2]) === process.pid) continue;
            const p = path.join(dir, name);
            if (!fs.lstatSync(p).isFile()) continue;
            let alive = true;
            try { process.kill(Number(m[2]), 0); } catch (e) { if (e && e.code === 'ESRCH') alive = false; }
            if (alive) continue;
            fs.unlinkSync(p);
            removed.push(name);
          } catch (_) { /* a failure is ignored */ }
        }
      } catch (_) { /* missing / unreadable dir */ }
    }
  } catch (_) { /* never throws */ }
  return removed;
}

const def = createMarker();
module.exports = { sweepStaleTemps, markOutput: def.markOutput, flagOf, detect: def.detect, engineStatus: def.engineStatus, setUnmarkedHint: def.setUnmarkedHint, unmarkedDue: def.unmarkedDue, hintUnmarked: def.hintUnmarked, createMarker, PAYLOAD: engine.PAYLOAD };
