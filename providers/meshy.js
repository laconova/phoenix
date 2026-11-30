'use strict';
// providers/meshy.js — v1.9 M9: remesh a GLB through Meshy (paid cloud, opt-in). Node stdlib + global fetch.
//
//   remesh(glbAbsPath, { topology, targetPolycount, key, ... }) -> { ok:true, glb:Buffer, credits, ms, taskId } | { ok:false, error, code }
//   balance({ key, baseUrl, fetchImpl })                        -> { ok:true, balance:<n> } | { ok:false, error }
//
// The key is only ever sent as `Authorization: Bearer` to the base URL. It — and the upload's data URI — never appear in
// a returned message. Every test points `baseUrl` at a local fake server (no real call in tests).
const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');

const DEFAULT_BASE = 'https://api.meshy.ai';
const DEFAULT_MAX_MB = 60;
const MIN_POLY = 100, MAX_POLY = 300000;
const CREATE_TIMEOUT_MS = 120000;       // the upload can be big
const REQUEST_TIMEOUT_MS = 15000;       // every poll / balance call
const DOWNLOAD_STALL_MS = 60000;       // E2: no bytes for this long = stalled
const CREATE_MAYBE_CHARGED = 'Meshy did not answer in time — the task may have been created and charged anyway. Check your Meshy dashboard (Tasks) before retrying.';
// N2: errors that prove the request never left the machine (nothing can have been charged)
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH']);
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024;   // refuse a result larger than 1 GB

const fail = (error, code) => ({ ok: false, error, code: code || 'error' });

// A server-supplied body goes into a message only after the key, any data URI and long base64-ish runs are scrubbed, and cut short.
function shortBody(text, key) {
  let t = String(text == null ? '' : text);
  if (key) t = t.split(key).join('[key]');
  t = t.replace(/data:[^"'\s]*/gi, '[data]').replace(/base64,[A-Za-z0-9+/=]*/gi, '[data]')
       .replace(/[A-Za-z0-9+/=]{40,}/g, '…').replace(/\s+/g, ' ').trim();
  return Array.from(t).slice(0, 160).join('');
}

function httpError(status, text, key) {
  if (status === 401) return fail('Meshy rejected the API key — check it in Settings → Cloud & keys', 'auth');
  if (status === 402) return fail('Meshy: not enough credits', 'credits');
  if (status === 429) return fail('Meshy is rate-limiting — try again in a minute', 'rate');
  return fail('Meshy HTTP ' + status + ': ' + shortBody(text, key), 'http');
}

const defaultSleep = (ms) => new Promise(r => setTimeout(r, ms));

// One signal from the caller's abort + a per-request timeout.
function withTimeout(signal, ms) {
  if (typeof AbortSignal === 'undefined' || !AbortSignal.timeout) return signal;
  const t = AbortSignal.timeout(ms);
  if (!signal) return t;
  if (AbortSignal.any) return AbortSignal.any([signal, t]);
  return signal;
}

async function remesh(glbAbsPath, o) {
  o = o || {};
  const key = o.key;
  const fetchImpl = o.fetchImpl || ((typeof fetch === 'function') ? fetch : null);
  const sleep = o.sleep || defaultSleep;
  const now = o.now || Date.now;
  const pollMs = Number.isFinite(o.pollMs) ? o.pollMs : 5000;
  const timeoutMs = Number.isFinite(o.timeoutMs) ? o.timeoutMs : 600000;
  const fileMB = (() => { try { return fs.statSync(glbAbsPath).size / 1048576; } catch (_) { return 0; } })();
  // E1: the create timeout scales with the upload: max(120 s, 60 s + 10 s per MB)
  const createTimeoutMs = Number.isFinite(o.createTimeoutMs) ? o.createTimeoutMs : Math.ceil(Math.max(CREATE_TIMEOUT_MS, 60000 + 10000 * fileMB));
  const dlStallMs = Number.isFinite(o.downloadStallMs) ? o.downloadStallMs : DOWNLOAD_STALL_MS;
  const requestTimeoutMs = Number.isFinite(o.requestTimeoutMs) ? o.requestTimeoutMs : REQUEST_TIMEOUT_MS;
  const maxDownload = Number.isFinite(o.maxDownloadBytes) && o.maxDownloadBytes > 0 ? o.maxDownloadBytes : MAX_DOWNLOAD_BYTES;
  const base = String(o.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const topology = o.topology === undefined ? 'quad' : o.topology;
  const targetPolycount = o.targetPolycount === undefined ? 20000 : o.targetPolycount;
  const maxMB = Number.isFinite(o.maxUploadMB) && o.maxUploadMB > 0 ? o.maxUploadMB : DEFAULT_MAX_MB;
  const signal = o.signal;
  if (!fetchImpl) return fail('no fetch available in this Node version', 'env');
  if (!key || typeof key !== 'string') return fail('no Meshy API key — add it in Settings → Cloud & keys', 'nokey');

  // ── validation, before anything is uploaded ──
  if (topology !== 'quad' && topology !== 'triangle') return fail('topology must be "quad" or "triangle"', 'input');
  if (!Number.isInteger(targetPolycount) || targetPolycount < MIN_POLY || targetPolycount > MAX_POLY) {
    return fail('target_polycount must be an integer between ' + MIN_POLY + ' and ' + MAX_POLY, 'input');
  }
  if (typeof glbAbsPath !== 'string' || !glbAbsPath) return fail('no file given', 'input');
  const fname = path.basename(glbAbsPath);
  let st;
  try { st = fs.statSync(glbAbsPath); } catch (_) { return fail(fname + ' not found', 'input'); }
  if (!st.isFile()) return fail(fname + ' is not a file', 'input');
  if (!/\.glb$/i.test(fname)) return fail(fname + ' is not a .glb file', 'input');
  const mb = st.size / (1024 * 1024);
  if (mb > maxMB) {
    return fail(fname + ' is ' + Number(mb.toFixed(mb < 1 ? 3 : 1)) + ' MB — larger than the remesh upload limit (' + maxMB + ' MB, Settings → Cloud & keys)', 'size');
  }

  const t0 = now();
  const auth = { Authorization: 'Bearer ' + key };
  const resumeId = (typeof o.resumeTaskId === 'string' && o.resumeTaskId) ? o.resumeTaskId : null;
  // Sweep 3e: the caller may hand over the bytes it already hashed (o.bytes) - the upload then describes EXACTLY the content its record key was computed from
  let bytes;
  if (!resumeId) {
    // Sweep 3f: the tool always hands over the buffer it hashed; with requireBytes the path is NEVER read here (no submission without the hashed content)
    if (o.requireBytes && !Buffer.isBuffer(o.bytes)) return fail('Phoenix did not prepare the upload data, nothing was sent', 'input');
    if (Buffer.isBuffer(o.bytes)) {
      bytes = o.bytes;
      if (bytes.length > maxMB * 1024 * 1024) return fail(fname + ' is larger than the remesh upload limit (' + maxMB + ' MB, Settings → Cloud & keys)', 'size');
    } else { try { bytes = fs.readFileSync(glbAbsPath); } catch (e) { return fail('could not read ' + fname + ': ' + shortBody(e && e.message, key), 'input'); } }
  }

  // ── create (never repeated: a second create would be a second charge) ──
  // Sweep 3 C: with resumeTaskId (a task that already SUCCEEDED but whose download failed) nothing is created or uploaded: the task is read again
  // for a fresh download link.
  let created = resumeId ? { result: resumeId } : null;
  if (!resumeId && signal && signal.aborted) return fail('remesh cancelled', 'cancelled');   // aborted before anything was sent: nothing can have been charged
  // Sweep 3e: the caller persists its "submission intent" HERE, right before the request leaves; a callback that answers false refuses the submission
  if (!resumeId && typeof o.beforeCreate === 'function') {
    let go = true;
    try { go = o.beforeCreate(); } catch (_) { go = true; }
    if (go === false) return fail('Phoenix could not secure this paid submission, nothing was sent', 'refused');
  }
  if (!resumeId) try {
    const res = await fetchImpl(base + '/openapi/v1/remesh', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, auth),
      body: JSON.stringify({
        model_url: 'data:application/octet-stream;base64,' + bytes.toString('base64'),
        topology, target_polycount: targetPolycount, target_formats: ['glb'],
      }),
      signal: withTimeout(signal, createTimeoutMs),
    });
    bytes = null;
    delete o.bytes;   // sweep 3f: release the upload buffer as soon as the request is out (it can be tens of MB)
    const text = await res.text();
    // Sweep 3e: a 5xx on the CREATE may have created (and charged) a task before it failed - treated like a timeout, never a plain http error. A 4xx proves the request was refused.
    if (!res.ok) {
      if (res.status >= 500) return fail('Meshy HTTP ' + res.status + ': ' + shortBody(text, key) + ' — the task may have been created and charged anyway. Check your Meshy dashboard (Tasks) before retrying.', 'create_timeout');
      return httpError(res.status, text, key);
    }
    try { created = JSON.parse(text); } catch (_) { created = null; }
  } catch (e) {
    // Sweep 3 C: an abort AFTER the request went out may still have created (and charged) a task - same warning + retry block as a timeout
    if (signal && signal.aborted) return fail(CREATE_MAYBE_CHARGED, 'create_timeout');
    // E1: a create that timed out may still have made (and charged) a task — say so, never retry
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return fail(CREATE_MAYBE_CHARGED, 'create_timeout');
    // N2: a network error AFTER the body was sent is just as ambiguous (same wording); only connect-phase errors prove nothing was sent
    const code = e && ((e.cause && e.cause.code) || e.code);
    if (!NEVER_SENT.has(code)) return fail(CREATE_MAYBE_CHARGED, 'create_timeout');
    return fail('Meshy is unreachable: ' + shortBody(e && e.message, key), 'network');
  }
  const taskId = created && (created.result || created.id);
  // a 2xx without a usable task id: the task may well exist - possibly charged, not a plain error
  if (!taskId || typeof taskId !== 'string') return fail('Meshy answered without a task id — the task may have been created and charged anyway. Check your Meshy dashboard (Tasks) before retrying.', 'create_timeout');
  if (!resumeId && typeof o.onCreated === 'function') { try { o.onCreated(taskId); } catch (_) { /* a callback must never break the run */ } }
  const taskUrl = base + '/openapi/v1/remesh/' + encodeURIComponent(taskId);

  // D3: once a task id exists, EVERY exit other than SUCCEEDED / FAILED / CANCELED first asks Meshy to cancel the task
  // (best-effort refund of a pending task). Never throws, never a second create.
  // Sweep 3b: the result says whether Meshy CONFIRMED the cancel (2xx). An unconfirmed cancel leaves a task that may be charged - the caller keeps
  // the task id (and the maybe-charged block) and a later identical remesh reconciles that task instead of creating a new one. A resumed task is
  // never DELETEd (it is already paid and may be finished).
  const abandon = async (result) => {
    let confirmed = false;
    if (!resumeId) {
      try { const dr = await fetchImpl(taskUrl, { method: 'DELETE', headers: auth, signal: withTimeout(undefined, requestTimeoutMs) }); confirmed = !!(dr && dr.ok); } catch (_) { /* best effort */ }
    }
    return Object.assign(result, { taskId, cancelConfirmed: confirmed });
  };

  // ── poll ──
  let task = null, transient = 0;
  for (;;) {
    if (signal && signal.aborted) return abandon(fail('remesh cancelled', 'cancelled'));
    if (now() - t0 >= timeoutMs) return abandon(fail('Meshy remesh timed out after ' + Math.round(timeoutMs / 1000) + ' s — cancelled', 'timeout'));
    try {
      const res = await fetchImpl(taskUrl, { method: 'GET', headers: auth, signal: withTimeout(signal, requestTimeoutMs) });
      const text = await res.text();
      if (!res.ok) {
        if (res.status >= 500 && ++transient <= 3) { await sleep(pollMs); continue; }
        if (resumeId && (res.status === 404 || res.status === 410)) return Object.assign(fail('Meshy no longer has the earlier remesh task (its result link expires after a few days) — remesh again to start a new one (that costs credits again)', 'task_gone'), { taskId, terminal: true });
        return abandon(httpError(res.status, text, key));
      }
      transient = 0;
      try { task = JSON.parse(text); } catch (_) { task = null; }
    } catch (e) {
      if (signal && signal.aborted) return abandon(fail('remesh cancelled', 'cancelled'));
      if (++transient <= 3) { await sleep(pollMs); continue; }   // a timed-out poll counts as a network failure
      return abandon(fail('Meshy is unreachable: ' + shortBody(e && e.message, key), 'network'));
    }
    if (!task || typeof task !== 'object') return abandon(fail('Meshy answered with something unreadable', 'http'));
    if (typeof o.onProgress === 'function') { try { o.onProgress(Number(task.progress) || 0); } catch (_) { /* a callback must never break the run */ } }
    const status = String(task.status || '');
    if (status === 'SUCCEEDED') break;
    if (status === 'FAILED' || status === 'CANCELED') {
      const m = task.task_error && task.task_error.message;
      // terminal: Meshy itself ended the task - nothing is pending or recoverable any more (the caller clears its record)
      return Object.assign(fail('Meshy remesh ' + (status === 'FAILED' ? 'failed' : 'was cancelled') + (m ? ': ' + shortBody(m, key) : ''), status === 'FAILED' ? 'failed' : 'cancelled'), { taskId, terminal: true });
    }
    await sleep(pollMs);
  }

  // ── download at once (the link expires) ──
  // Sweep 3 C: from here on the task is PAID. Every failure carries the task id + downloadable:true so the caller can retry the DOWNLOAD (never a second create).
  const failDl = (error, code) => Object.assign(fail(error, code), { taskId, downloadable: true });
  const glbUrl = task.model_urls && task.model_urls.glb;
  if (!glbUrl || typeof glbUrl !== 'string') return failDl('Meshy finished but returned no GLB', 'http');
  const tooBig = () => failDl('Meshy result is larger than the ' + Math.round(maxDownload / 1048576) + ' MB download limit - raise it (config remesh.maxDownloadBytes) and press Remesh again', 'download');
  let glb;
  // E2: own timeouts — a stall (no bytes for 60 s) or the overall limit max(120 s, 10 s per expected MB) ends the download
  const dac = new AbortController();
  const dlSignal = (signal && AbortSignal.any) ? AbortSignal.any([signal, dac.signal]) : dac.signal;
  let overallTimer = null, stallTimer = null, dlTimedOut = false;
  const clearDl = () => { clearTimeout(overallTimer); clearTimeout(stallTimer); };
  const trip = () => { dlTimedOut = true; try { dac.abort(); } catch (_) { /* gone */ } };
  const armStall = () => { clearTimeout(stallTimer); stallTimer = setTimeout(trip, dlStallMs); };
  const dlTimeoutMsg = () => failDl('Meshy result download timed out — stalled or too slow', 'download');
  try {
    overallTimer = setTimeout(trip, Number.isFinite(o.downloadTimeoutMs) ? o.downloadTimeoutMs : 120000);
    armStall();
    const res = await fetchImpl(glbUrl, { method: 'GET', signal: dlSignal });   // a signed URL — the key is NOT sent
    if (!res.ok) { clearDl(); return failDl('Meshy result download failed (HTTP ' + res.status + ')', 'download'); }
    const cl = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
    if (Number.isFinite(cl) && cl > maxDownload) { clearDl(); try { await res.body.cancel(); } catch (_) { /* gone */ } return tooBig(); }
    if (Number.isFinite(cl) && !Number.isFinite(o.downloadTimeoutMs)) {   // the overall limit now knows the size
      clearTimeout(overallTimer); overallTimer = setTimeout(trip, Math.ceil(Math.max(120000, 10000 * (cl / 1048576))));
    }
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader(); const parts = []; let n = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armStall();
        n += value.length;
        if (n > maxDownload) { clearDl(); try { await reader.cancel(); } catch (_) { /* gone */ } return tooBig(); }
        parts.push(Buffer.from(value));
      }
      glb = Buffer.concat(parts);
    } else {
      glb = Buffer.from(await res.arrayBuffer());
      if (glb.length > maxDownload) { clearDl(); return tooBig(); }
    }
    clearDl();
  } catch (e) {
    clearDl();
    if (dlTimedOut) return dlTimeoutMsg();
    return failDl('Meshy result download failed: ' + shortBody(e && e.message, key), 'download');
  }
  if (glb.length < 12 || glb.toString('latin1', 0, 4) !== 'glTF') return failDl('Meshy result is not a GLB file (no glTF header)', 'download');
  const credits = Number.isFinite(Number(task.consumed_credits)) && task.consumed_credits !== null && task.consumed_credits !== undefined ? Number(task.consumed_credits) : null;
  return { ok: true, glb, credits, ms: now() - t0, taskId };
}

// ─────────────────────────── v1.10.2 C: image → 3D ───────────────────────────
// Price table: docs.meshy.ai/api/pricing, read 2026-11-21 (credits per image-to-3d request, 2K texture; PBR and remesh add nothing — measured 21.11.).
const PRICE_SOURCE = 'docs.meshy.ai/api/pricing, read 2026-11-21';
const IMAGE_TO_3D_PRICES = {
  'meshy-7.1': { mesh: 20, textured: 30 },
  latest: { mesh: 20, textured: 30 },
  'meshy-7': { mesh: 20, textured: 30 },
  'meshy-6': { mesh: 20, textured: 30 },
  'meshy-6-lite': { mesh: 5, textured: 15 },
};
const I2D_DEFAULT_MODEL = 'meshy-7.1';
const I2D_MODEL_RE = /^[a-z0-9][a-z0-9.-]{0,31}$/;
const I2D_MIN_POLY = 100, I2D_MAX_POLY = 300000, I2D_DEFAULT_POLY = 30000;
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// Pure. Own properties only; anything that is not a plain object means "all defaults".
function normalizeImageTo3dOptions(o) {
  const src = (o && typeof o === 'object' && !Array.isArray(o)) ? o : {};
  const has = (k) => own(src, k) && src[k] !== undefined;
  let model = I2D_DEFAULT_MODEL;
  if (has('model')) {
    if (typeof src.model !== 'string' || !I2D_MODEL_RE.test(src.model)) return { ok: false, error: 'model must be a Meshy model name like "meshy-7.1"' };
    model = src.model;
  }
  const flag = (k, dflt) => {
    if (!has(k)) return dflt;
    if (typeof src[k] !== 'boolean') return undefined;
    return src[k];
  };
  const texture = flag('texture', true); if (texture === undefined) return { ok: false, error: 'texture must be true or false' };
  let pbr = flag('pbr', false); if (pbr === undefined) return { ok: false, error: 'pbr must be true or false' };
  const remesh = flag('remesh', false); if (remesh === undefined) return { ok: false, error: 'remesh must be true or false' };
  if (!texture) pbr = false;   // enable_pbr without texture is a 400 at Meshy — never sent
  const options = { model, texture, pbr, remesh };
  if (remesh) {
    let topology = 'quad';
    if (has('topology')) { if (src.topology !== 'quad' && src.topology !== 'triangle') return { ok: false, error: 'topology must be "quad" or "triangle"' }; topology = src.topology; }
    let poly = I2D_DEFAULT_POLY;
    if (has('targetPolycount')) {
      const p = src.targetPolycount;
      if (typeof p !== 'number' || !Number.isFinite(p)) return { ok: false, error: 'targetPolycount must be a number between ' + I2D_MIN_POLY + ' and ' + I2D_MAX_POLY };
      poly = Math.min(I2D_MAX_POLY, Math.max(I2D_MIN_POLY, Math.round(p)));
    }
    options.topology = topology; options.targetPolycount = poly;
  }
  return { ok: true, options };
}

function estimateImageTo3d(o) {
  const n = normalizeImageTo3dOptions(o);
  if (!n.ok) return n;
  const op = n.options;
  const row = own(IMAGE_TO_3D_PRICES, op.model) ? IMAGE_TO_3D_PRICES[op.model] : null;
  const credits = row ? (op.texture ? row.textured : row.mesh) : null;
  const parts = ['Meshy', op.model, op.texture ? (op.pbr ? 'mesh + texture + PBR' : 'mesh + texture') : 'mesh only'];
  if (op.remesh) parts.push('remesh ' + op.topology + ' ' + op.targetPolycount);
  parts.push(credits === null ? 'price unknown (see docs.meshy.ai/api/pricing)' : '≈ ' + credits + ' credits');
  return { ok: true, credits, known: credits !== null, line: parts.join(' · '), options: op, source: PRICE_SOURCE };
}

// The request body — exactly these keys, nothing else.
function imageTo3dBody(dataUri, options) {
  const body = { image_url: dataUri, ai_model: options.model, should_texture: !!options.texture, should_remesh: !!options.remesh, target_formats: ['glb'] };
  if (options.texture && options.pbr) body.enable_pbr = true;
  if (options.remesh) { body.topology = options.topology; body.target_polycount = options.targetPolycount; }
  return body;
}

// PNG / JPEG / WebP by magic bytes (the file name means nothing)
function sniffImage(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

const NOT_CHARGED = ' — nothing was charged.';
const dashboardNote = (taskId) => 'Its result stays on the Meshy dashboard (Tasks) for 3 days (task ' + taskId + ').';

// imageTo3d(imageAbsPath, opts) -> { ok:true, glb, credits, ms, taskId } | { ok:false, error, code, taskId?, charged:'no'|'maybe'|'yes' }
// Money rules: ONE create, never repeated; a task that is IN_PROGRESS or finished is never DELETEd (that would destroy a paid result).
async function imageTo3d(imageAbsPath, o) {
  o = o || {};
  const key = o.key;
  const fetchImpl = o.fetchImpl || ((typeof fetch === 'function') ? fetch : null);
  const sleepFn = o.sleep || defaultSleep;
  const now = o.now || Date.now;
  const pollMs = Number.isFinite(o.pollMs) ? o.pollMs : 5000;
  const maxPollMs = Number.isFinite(o.maxPollMs) ? o.maxPollMs : 15000;
  const timeoutMs = Number.isFinite(o.timeoutMs) ? o.timeoutMs : 1200000;
  const requestTimeoutMs = Number.isFinite(o.requestTimeoutMs) ? o.requestTimeoutMs : REQUEST_TIMEOUT_MS;
  const dlStallMs = Number.isFinite(o.downloadStallMs) ? o.downloadStallMs : DOWNLOAD_STALL_MS;
  const maxDownload = Number.isFinite(o.maxDownloadBytes) && o.maxDownloadBytes > 0 ? o.maxDownloadBytes : MAX_DOWNLOAD_BYTES;
  const maxImageMB = Number.isFinite(o.maxImageMB) && o.maxImageMB > 0 ? o.maxImageMB : 20;
  const base = String(o.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const signal = o.signal;
  const refuse = (why, code) => Object.assign(fail(why + ' — nothing was sent.', code || 'input'), { charged: 'no' });
  if (!fetchImpl) return refuse('no fetch available in this Node version', 'env');
  if (!key || typeof key !== 'string') return refuse('no Meshy API key — add it in Settings → Cloud & keys', 'nokey');

  // ── validation, before anything is sent ──
  const norm = normalizeImageTo3dOptions(o.options);
  if (!norm.ok || !isDeepStrictEqual(norm.options, o.options)) return refuse('the options are not in their confirmed, normalized form');
  const options = norm.options;
  if (typeof imageAbsPath !== 'string' || !imageAbsPath) return refuse('no image given');
  const iname = path.basename(imageAbsPath);
  let st;
  try { st = fs.statSync(imageAbsPath); } catch (_) { return refuse(iname + ' not found'); }
  if (!st.isFile()) return refuse(iname + ' is not a file');
  const imb = st.size / 1048576;
  if (imb > maxImageMB) return refuse(iname + ' is ' + Number(imb.toFixed(imb < 1 ? 3 : 1)) + ' MB — larger than the ' + maxImageMB + ' MB image limit');
  let bytes;
  try { bytes = fs.readFileSync(imageAbsPath); } catch (e) { return refuse('could not read ' + iname + ': ' + shortBody(e && e.message, key)); }
  const mime = sniffImage(bytes);
  if (!mime) return refuse(iname + ' is not a PNG, JPEG or WebP image');
  if (bytes.length > maxImageMB * 1048576) return refuse(iname + ' is larger than the ' + maxImageMB + ' MB image limit');
  if (signal && signal.aborted) return Object.assign(fail('Meshy image → 3D cancelled — nothing was sent.', 'cancelled'), { charged: 'no' });
  const createTimeoutMs = Number.isFinite(o.createTimeoutMs) ? o.createTimeoutMs : Math.ceil(Math.max(CREATE_TIMEOUT_MS, 60000 + 10000 * (bytes.length * 4 / 3 / 1048576)));

  const t0 = now();
  const auth = { Authorization: 'Bearer ' + key };
  const maybe = (text, code) => Object.assign(fail(text, code || 'create_timeout'), { charged: 'maybe' });

  // ── create: ONE request, never repeated ──
  let created = null;
  try {
    const body = JSON.stringify(imageTo3dBody('data:' + mime + ';base64,' + bytes.toString('base64'), options));
    bytes = null;
    const res = await fetchImpl(base + '/openapi/v1/image-to-3d', {
      method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, auth), body,
      signal: withTimeout(undefined, createTimeoutMs),   // a cancel never aborts the create in flight (money)
    });
    const text = await res.text();
    if (!res.ok) {
      if (res.status >= 500) return maybe('Meshy HTTP ' + res.status + ': ' + shortBody(text, key) + ' — the task may have been created and charged anyway. Check your Meshy dashboard (Tasks) before retrying.');
      if (res.status === 401 || res.status === 402 || res.status === 429) { const h = httpError(res.status, text, key); return Object.assign(h, { error: h.error + NOT_CHARGED, charged: 'no' }); }
      if (res.status === 403) return Object.assign(fail('Meshy refused the image (content moderation, HTTP 403)' + NOT_CHARGED, 'moderation'), { charged: 'no' });
      let msg = text; try { const j = JSON.parse(text); if (j && typeof j.message === 'string') msg = j.message; } catch (_) { /* raw text */ }
      return Object.assign(fail('Meshy refused the request (HTTP ' + res.status + '): ' + shortBody(msg, key) + NOT_CHARGED, 'refused'), { charged: 'no' });
    }
    try { created = JSON.parse(text); } catch (_) { created = null; }
  } catch (e) {
    if (signal && signal.aborted) return maybe(CREATE_MAYBE_CHARGED);
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) return maybe(CREATE_MAYBE_CHARGED);
    const code = e && ((e.cause && e.cause.code) || e.code);
    if (!NEVER_SENT.has(code)) return maybe(CREATE_MAYBE_CHARGED);
    return Object.assign(fail('Meshy is unreachable: ' + shortBody(e && e.message, key) + NOT_CHARGED, 'network'), { charged: 'no' });
  }
  const taskId = created && (created.result || created.id);
  if (!taskId || typeof taskId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(taskId) || taskId.includes(key)) return maybe('Meshy answered without a task id — the task may have been created and charged anyway. Check your Meshy dashboard (Tasks) before retrying.');
  if (typeof o.onCreated === 'function') { try { o.onCreated(taskId); } catch (_) { /* a callback must never break the run */ } }
  const taskUrl = base + '/openapi/v1/image-to-3d/' + encodeURIComponent(taskId);

  // ── giving up (abort / timeout / poll failure): DELETE only a task Meshy has not started (a refund); a started task is paid and keeps running ──
  const KNOWN_STATUS = ['PENDING', 'IN_PROGRESS', 'SUCCEEDED', 'FAILED', 'CANCELED'];
  let resumed = false;     // a refused DELETE found the task started: the result is paid, so abort / timeout no longer end the run
  let lastStatus = null;   // last status Meshy told us (null = no poll answer yet)
  const giveUp = async (what, code) => {
    const intro = 'Meshy image → 3D ' + what;
    if (!resumed && (lastStatus === null || lastStatus === 'PENDING')) {   // after a refused DELETE never a second one
      // a stale PENDING proves nothing: ask Meshy ONCE more; only a fresh PENDING is deleted
      let fresh = null;
      try {
        const gr = await fetchImpl(taskUrl, { method: 'GET', headers: auth, signal: withTimeout(undefined, requestTimeoutMs) });
        const gt = await gr.text();
        if (gr && gr.ok) { const gj = JSON.parse(gt); if (gj && typeof gj === 'object' && typeof gj.status === 'string') fresh = gj.status; }
      } catch (_) { fresh = null; }
      if (fresh === null) return Object.assign(fail(intro + ' — Meshy could not be asked for the task state, so the task may still run and be charged. Check your Meshy dashboard (Tasks) (task ' + taskId + ').', code), { taskId, charged: 'maybe' });
      if (KNOWN_STATUS.includes(fresh) && fresh !== 'PENDING' && (code === 'http' || code === 'network')) { lastStatus = fresh; resumed = true; return { resume: true }; }   // r4b: a poll outage whose confirm GET proves the task started keeps the paid result
      if (fresh !== 'PENDING' && code === 'cancelled') { lastStatus = KNOWN_STATUS.includes(fresh) ? fresh : 'UNKNOWN'; resumed = true; return { resume: true }; }   // a cancel that finds a started / finished task keeps the paid result
      if (fresh === 'PENDING') {
        let confirmed = false;
        try { const dr = await fetchImpl(taskUrl, { method: 'DELETE', headers: auth, signal: withTimeout(undefined, requestTimeoutMs) }); confirmed = !!(dr && dr.ok); } catch (_) { /* best effort */ }
        if (confirmed) return Object.assign(fail(intro + ' before Meshy started — nothing was charged.', code), { taskId, charged: 'no' });
        // a refused DELETE (e.g. 409: the task started meanwhile): read ONCE more; a started task is paid, so its result is downloaded as normal — never a second DELETE
        try {
          const rr = await fetchImpl(taskUrl, { method: 'GET', headers: auth, signal: withTimeout(undefined, requestTimeoutMs) });
          const rt = await rr.text();
          if (rr && rr.ok) {
            const rj = JSON.parse(rt);
            if (rj && typeof rj === 'object') {
              const rs = KNOWN_STATUS.includes(rj.status) ? rj.status : 'UNKNOWN';
              if (rs !== 'PENDING') { lastStatus = rs; resumed = true; return { resume: true }; }
            }
          }
        } catch (_) { /* unreadable: the maybe text below */ }
        return Object.assign(fail(intro + ' — Meshy did not confirm deleting the task, so it may have been charged. Check your Meshy dashboard (Tasks) (task ' + taskId + ').', code), { taskId, charged: 'maybe' });
      }
    }
    return Object.assign(fail(intro + ' — the task keeps running on Meshy and is charged. ' + dashboardNote(taskId), code), { taskId, charged: 'yes' });
  };
  const wait = (ms) => {
    if (!signal) return Promise.resolve(sleepFn(ms));
    return new Promise((resolve) => {
      let done = false;
      const fin = () => { if (done) return; done = true; signal.removeEventListener('abort', fin); resolve(); };
      signal.addEventListener('abort', fin);
      if (signal.aborted) return fin();
      Promise.resolve(sleepFn(ms)).then(fin, fin);
    });
  };

  // ── poll with backoff ──
  let task = null, transient = 0, delay = pollMs;
  const end = async (what, code) => { const g = await giveUp(what, code); return (g && g.resume) ? null : g; };   // null = keep polling (the paid result is still coming)
  for (;;) {
    let g;
    if (!resumed && signal && signal.aborted && (g = await end('cancelled', 'cancelled'))) return g;
    if (now() - t0 >= timeoutMs && (g = await end('stopped waiting (timed out after ' + Math.round(timeoutMs / 1000) + ' s)', 'timeout'))) return g;
    await (resumed ? sleepFn(delay) : wait(delay));
    delay = Math.min(maxPollMs, Math.ceil(delay * 1.5));
    if (!resumed && signal && signal.aborted && (g = await end('cancelled', 'cancelled'))) return g;
    try {
      const res = await fetchImpl(taskUrl, { method: 'GET', headers: auth, signal: withTimeout(resumed ? undefined : signal, requestTimeoutMs) });
      const text = await res.text();
      if (!res.ok) {
        if (res.status === 429 || res.status >= 500) {
          if (resumed || (lastStatus !== null && lastStatus !== 'PENDING')) continue;   // r4: a started (paid) task is never given up on a transient poll failure; the overall timeout ends it
          if (++transient <= 3) continue;
        }
        if ((g = await end('stopped (Meshy answered HTTP ' + res.status + ' while polling)', 'http'))) return g;
        continue;
      }
      transient = 0;
      try { task = JSON.parse(text); } catch (_) { task = null; }
    } catch (e) {
      if (!resumed && signal && signal.aborted && (g = await end('cancelled', 'cancelled'))) return g;
      if (resumed || (lastStatus !== null && lastStatus !== 'PENDING')) continue;   // r4: see above
      if (++transient <= 3) continue;
      if ((g = await end('stopped (Meshy is unreachable: ' + shortBody(e && e.message, key) + ')', 'network'))) return g;
      continue;
    }
    if (!task || typeof task !== 'object') { if ((g = await end('stopped (Meshy answered with something unreadable)', 'http'))) return g; continue; }
    const status = KNOWN_STATUS.includes(task.status) ? task.status : 'UNKNOWN';   // only the known enum leaves here; missing / empty / null / anything else = UNKNOWN (never PENDING, never deleted)
    lastStatus = status;
    if (typeof o.onProgress === 'function') { try { o.onProgress({ pct: Number(task.progress) || 0, status }); } catch (_) { /* a callback must never break the run */ } }
    if (status === 'SUCCEEDED') break;
    if (status === 'FAILED') {
      const m = task.task_error && task.task_error.message;
      return Object.assign(fail('Meshy image → 3D failed' + (m ? ': ' + shortBody(m, key) : '') + ' — Meshy refunds failed tasks.', 'failed'), { taskId, charged: 'no' });
    }
    if (status === 'CANCELED') return Object.assign(fail('Meshy image → 3D was cancelled on Meshy' + NOT_CHARGED, 'cancelled'), { taskId, charged: 'no' });
  }

  // ── download at once (the link expires after 3 days): from here on the task is PAID ──
  const failDl = (why, code) => Object.assign(fail(why + ' — the task is paid; its result stays on the Meshy dashboard (Tasks) for 3 days (task ' + taskId + ').', code || 'download'), { taskId, charged: 'yes' });
  const glbUrl = task.model_urls && task.model_urls.glb;
  if (!glbUrl || typeof glbUrl !== 'string') return failDl('Meshy finished but returned no GLB');
  const tooBig = () => failDl('Meshy result is larger than the ' + Math.max(1, Math.round(maxDownload / 1048576)) + ' MB download limit');
  let glb;
  const dac = new AbortController();
  const dlSignal = (!resumed && signal && AbortSignal.any) ? AbortSignal.any([signal, dac.signal]) : dac.signal;   // after a refused DELETE the result is paid: a cancel no longer stops the download
  let overallTimer = null, stallTimer = null, dlTimedOut = false;
  const clearDl = () => { clearTimeout(overallTimer); clearTimeout(stallTimer); };
  const trip = () => { dlTimedOut = true; try { dac.abort(); } catch (_) { /* gone */ } };
  const armStall = () => { clearTimeout(stallTimer); stallTimer = setTimeout(trip, dlStallMs); };
  try {
    overallTimer = setTimeout(trip, Number.isFinite(o.downloadTimeoutMs) ? o.downloadTimeoutMs : 120000);
    armStall();
    const res = await fetchImpl(glbUrl, { method: 'GET', signal: dlSignal });   // a signed URL — the key is NOT sent
    if (!res.ok) { clearDl(); return failDl('Meshy result download failed (HTTP ' + res.status + ')'); }
    const cl = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
    if (Number.isFinite(cl) && cl > maxDownload) { clearDl(); try { await res.body.cancel(); } catch (_) { /* gone */ } return tooBig(); }
    if (Number.isFinite(cl) && !Number.isFinite(o.downloadTimeoutMs)) { clearTimeout(overallTimer); overallTimer = setTimeout(trip, Math.ceil(Math.max(120000, 10000 * (cl / 1048576)))); }
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader(); const parts = []; let n = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armStall();
        n += value.length;
        if (n > maxDownload) { clearDl(); try { await reader.cancel(); } catch (_) { /* gone */ } return tooBig(); }
        parts.push(Buffer.from(value));
      }
      glb = Buffer.concat(parts);
    } else {
      glb = Buffer.from(await res.arrayBuffer());
      if (glb.length > maxDownload) { clearDl(); return tooBig(); }
    }
    clearDl();
  } catch (e) {
    clearDl();
    if (dlTimedOut) return failDl('Meshy result download timed out — stalled or too slow');
    return failDl('Meshy result download failed: ' + shortBody(e && e.message, key));
  }
  if (glb.length < 12 || glb.toString('latin1', 0, 4) !== 'glTF') return failDl('Meshy result is not a GLB file (no glTF header)');
  const cc = task.consumed_credits;
  const credits = (typeof cc === 'number' && Number.isFinite(cc)) ? cc : (typeof cc === 'string' && cc.trim() !== '' && Number.isFinite(Number(cc)) ? Number(cc) : null);
  return { ok: true, glb, credits, ms: now() - t0, taskId };
}

// GET <base>/openapi/v1/balance -> {"balance":<n>}. Never throws, never echoes the key. 15 s timeout.
async function balance(o) {
  o = o || {};
  const fetchImpl = o.fetchImpl || ((typeof fetch === 'function') ? fetch : null);
  const base = String(o.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  if (!fetchImpl) return { ok: false, error: 'balance unavailable' };
  if (!o.key) return { ok: false, error: 'no Meshy API key' };
  try {
    const res = await fetchImpl(base + '/openapi/v1/balance', {
      method: 'GET', headers: { Authorization: 'Bearer ' + o.key },
      signal: withTimeout(undefined, o.timeoutMs || REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: res.status === 401 ? 'Meshy rejected the API key' : 'balance unavailable' };
    let j = null;
    try { j = JSON.parse(text); } catch (_) { /* below */ }
    const n = j && Number(j.balance);
    if (!j || j.balance === null || j.balance === undefined || !Number.isFinite(n)) return { ok: false, error: 'balance unavailable' };
    return { ok: true, balance: n };
  } catch (_) {
    return { ok: false, error: 'balance unavailable' };
  }
}

module.exports = { remesh, balance, DEFAULT_BASE, DEFAULT_MAX_MB, PRICE_SOURCE, IMAGE_TO_3D_PRICES, normalizeImageTo3dOptions, estimateImageTo3d, imageTo3dBody, imageTo3d, sniffImage };
