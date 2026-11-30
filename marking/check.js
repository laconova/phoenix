'use strict';
// "Check a file" (EU AI Act Art. 50(2), step M3b): what marking does a file carry? Content credentials (C2PA) + the Phoenix watermark.
// sniff(first bytes) decides the type from the BYTES, never from the name. check(absPath, { name }) only READS the file (and writes one
// temp WAV next to it for a non-WAV audio file, removed again): it never records, never marks, never touches output/. Node core only.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const DST = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia';
const WM_ENGINE = { image: 'trustmark', video: 'videoseal', audio: 'audioseal' };
const WM_LABEL = { trustmark: 'TrustMark', videoseal: 'VideoSeal', audioseal: 'AudioSeal' };
const C2PA_MIMES = { 'image/png': 1, 'image/jpeg': 1, 'image/webp': 1, 'video/mp4': 1, 'audio/wav': 1, 'audio/mpeg': 1 };   // what marking/c2pa.js can read
const CANT = "Can't check this type of file — Phoenix marks PNG images, MP4 videos and WAV audio.";

function msg(e) { return String((e && e.message) || e || 'error').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300); }

// first bytes -> { type: 'image'|'audio'|'video', mime, ext } | null
function sniff(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 3) return null;
  const at = (i, s) => buf.length >= i + s.length && buf.toString('latin1', i, i + s.length) === s;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { type: 'image', mime: 'image/png', ext: '.png' };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { type: 'image', mime: 'image/jpeg', ext: '.jpg' };
  if (at(0, 'RIFF') && at(8, 'WEBP')) return { type: 'image', mime: 'image/webp', ext: '.webp' };
  if (at(0, 'RIFF') && at(8, 'WAVE')) return { type: 'audio', mime: 'audio/wav', ext: '.wav' };
  if (at(0, 'ID3') || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return { type: 'audio', mime: 'audio/mpeg', ext: '.mp3' };
  if (at(4, 'ftyp') && (at(8, 'M4A ') || at(8, 'M4B '))) return { type: 'audio', mime: 'audio/mp4', ext: '.m4a' };
  if (at(4, 'ftyp')) return at(8, 'qt  ') ? { type: 'video', mime: 'video/quicktime', ext: '.mov' } : { type: 'video', mime: 'video/mp4', ext: '.mp4' };
  return null;
}

function defaultRigUrl() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'phoenix-config.json'), 'utf8'));
    const e = c && c.marking && c.marking.engine;
    return e && typeof e.url === 'string' ? e.url.trim() : '';
  } catch (_) { return ''; }
}

// The CHECK counts an audio mark as found when the detector says present (16 exact bits + prob), or when it is confident (prob >= 0.5) with at most 1 of the 16 bits wrong
// (re-encoded AAC measured prob 1.0 with 15/16). Probability alone with more wrong bits is never a mark. remark.js keeps the strict `present`.
function audioFound(a) {
  if (!a || typeof a !== 'object') return false;
  if (a.present === true) return true;
  return typeof a.prob === 'number' && a.prob >= 0.5 && typeof a.bitAcc === 'number' && a.bitAcc >= 15 / 16;
}
function toWav(ffmpeg, input, out) {
  return new Promise((resolve, reject) => {
    execFile(ffmpeg, ['-nostdin', '-y', '-protocol_whitelist', 'file', '-i', input, '-vn', '-c:a', 'pcm_s16le', out], { timeout: 5 * 60e3, windowsHide: true, maxBuffer: 1 << 20 }, (err) => {
      if (err) { reject(new Error('could not convert the audio for the watermark check (' + ((err && (err.code || err.signal)) || 'ffmpeg') + ')')); return; }
      resolve();
    });
  });
}

function createChecker(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const getMarker = () => (hasOwn(d, 'marker') && d.marker ? d.marker : require('./index.js'));
  const getC2pa = () => (hasOwn(d, 'c2pa') && d.c2pa ? d.c2pa : require('./c2pa.js'));
  const ffmpegPath = () => (hasOwn(d, 'ffmpegPath') && typeof d.ffmpegPath === 'function' ? d.ffmpegPath() : require('../voice.js').ffmpegPath());
  const rigUrl = () => (hasOwn(d, 'rigUrl') && typeof d.rigUrl === 'function' ? d.rigUrl() : defaultRigUrl());

  const actionWord = (a) => String(a || '').replace(/^c2pa\./, '');
  const dstWord = (u) => (u === DST ? 'trained algorithmic media' : String(u || '').split('/').pop().replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase());

  async function checkC2pa(file, mime) {
    const out = { verdict: 'none', state: null, claimGenerator: null, actions: [], digitalSourceType: null, phoenix: false, ingredients: 0 };
    if (!hasOwn(C2PA_MIMES, mime)) { out.verdict = 'cant-check'; return out; }
    let c;
    try { c = await getC2pa().read(file, mime); }
    catch (e) {
      out.message = msg(e);
      out.verdict = e && (e.code === 'C2PA_UNSUPPORTED_PLATFORM' || e.code === 'C2PA_BINARY_MISMATCH') ? 'cant-check' : 'invalid';   // no reader on this platform is not the file's fault
      return out;
    }
    if (!c) return out;
    out.state = c.state || null;
    out.claimGenerator = c.claimGenerator || null;
    out.actions = Array.isArray(c.actions) ? c.actions.slice() : (c.action ? [c.action] : []);
    out.digitalSourceType = c.digitalSourceType || null;
    out.phoenix = typeof c.claimGenerator === 'string' && c.claimGenerator.indexOf('Phoenix ') === 0;
    out.ingredients = Array.isArray(c.ingredients) ? c.ingredients.length : 0;
    const codes = Array.isArray(c.codes) ? c.codes : [];
    if (c.state === 'Trusted') out.verdict = 'valid';
    else if (c.state === 'Valid') out.verdict = codes.indexOf('signingCredential.untrusted') >= 0 ? 'untrusted' : 'valid';
    else out.verdict = 'invalid';
    return out;
  }

  async function checkWm(file, type, mime) {
    const out = { verdict: 'not-found', engine: WM_ENGINE[type], where: 'this PC', detail: null };
    let st;
    try { st = getMarker().engineStatus(); } catch (e) { st = { installed: false, reason: msg(e), kinds: {} }; }
    if (st && st.mode === 'rig') out.where = rigUrl() || 'your mark server';
    if (!st || st.installed !== true || !st.kinds || st.kinds[type] !== true) {
      out.verdict = 'cant-check';
      out.reason = (st && typeof st.reason === 'string' && st.reason) ? st.reason : 'not installed';
      return out;
    }
    let input = file, conv = null;
    try {
      if (type === 'audio' && mime !== 'audio/wav') {
        conv = path.join(path.dirname(file), 'conv-' + process.pid + '.wav');
        await toWav(ffmpegPath(), file, conv);
        input = conv;
      }
      const r = await getMarker().detect(input, type, { mime: input === conv ? 'audio/wav' : mime });
      const w = r && r.wm && typeof r.wm === 'object' ? r.wm : {};
      const keep = {};
      for (const k of ['present', 'payloadExact', 'bitsExact', 'prob', 'bitAcc', 'frames']) if (hasOwn(w, k)) keep[k] = w[k];
      out.detail = keep;
      if (type === 'image' || type === 'video') out.verdict = w.present === true ? (w.payloadExact === true ? 'found' : 'other') : 'not-found';
      else out.verdict = audioFound(w) ? 'found' : 'not-found';
      if (type === 'video') {
        out.payloadExact = w.payloadExact === true;
        if (w.audio && typeof w.audio === 'object') {
          const ka = {};
          for (const k of ['present', 'bitsExact', 'prob', 'bitAcc']) if (hasOwn(w.audio, k)) ka[k] = w.audio[k];
          out.audio = { verdict: audioFound(w.audio) ? 'found' : 'not-found', detail: ka };
        }
      }
    } catch (e) {
      out.verdict = 'error'; out.message = msg(e);
    } finally {
      if (conv) { try { fs.unlinkSync(conv); } catch (_) {} }
    }
    return out;
  }

  function lines(type, c, w) {
    const L = [];
    if (c.verdict === 'cant-check') L.push('Content credentials: cannot be checked for this file' + (c.message ? ' (' + c.message + ')' : ' type') + '.');
    else if (c.verdict === 'none') L.push('Content credentials: none (re-encoding or editing removes them).');
    else if (c.verdict === 'invalid') L.push(c.state ? 'Content credentials: present but not valid (' + c.state + ') — the file was changed after it was signed.' : 'Content credentials: could not be read (' + (c.message || 'error') + ').');
    else {
      let s = 'Content credentials: valid';
      if (c.claimGenerator) s += ', signed by ' + c.claimGenerator;
      if (c.verdict === 'untrusted') s += c.phoenix ? ' (untrusted signer — Phoenix signs with a key made on your PC)' : ' (untrusted signer)';
      s += '.';
      const acts = c.actions && c.actions.length ? c.actions : [];
      if (acts.length) s += ' Action: ' + actionWord(acts[0]) + (c.digitalSourceType ? ', digital source: ' + dstWord(c.digitalSourceType) : '') + '.';
      L.push(s);
    }
    const eng = WM_LABEL[w.engine] || w.engine;
    if (w.verdict === 'cant-check') L.push('Watermark not checked: content marking is not installed here (' + (w.reason || 'not installed') + ').');
    else if (w.verdict === 'error') L.push('Watermark check failed: ' + (w.message || 'error') + '.');
    else if (w.verdict === 'other' && type === 'video') {
      L.push('Phoenix watermark: not confirmed — a VideoSeal pattern is there, but its payload does not match Phoenix\'s exactly' +
        (w.audio ? ' · audio track: ' + (w.audio.verdict === 'found' ? 'found (AudioSeal)' : 'not found') : '') + '.');
    }
    else if (w.verdict === 'other') L.push('Phoenix watermark: not found — there is a ' + eng + ' watermark, but not Phoenix\'s.');
    else if (w.verdict === 'found') {
      let s = 'Phoenix watermark: found (' + eng + (type === 'video' && w.payloadExact ? ', payload exact' : '') + ')';
      if (w.audio) s += ' · audio track: ' + (w.audio.verdict === 'found' ? 'found (AudioSeal)' : 'not found');
      L.push(s + '.');
    } else {
      let s = 'Phoenix watermark: not found';
      if (w.audio && w.audio.verdict === 'found') s += ' in the picture · audio track: found (AudioSeal)';
      L.push(s + '.');
    }
    return L;
  }

  async function check(absPath, opts) {
    const name = opts && typeof opts === 'object' && typeof opts.name === 'string' && opts.name ? opts.name : path.basename(String(absPath || ''));
    try {
      let head = Buffer.alloc(0);
      const fd = fs.openSync(absPath, 'r');
      try { const b = Buffer.alloc(64); const n = fs.readSync(fd, b, 0, 64, 0); head = b.slice(0, n); } finally { fs.closeSync(fd); }
      const t = sniff(head);
      if (!t) {
        return { name, type: null, mime: null, c2pa: { verdict: 'cant-check' }, wm: { verdict: 'cant-check' }, lines: [CANT] };
      }
      const c = await checkC2pa(absPath, t.mime);
      const w = await checkWm(absPath, t.type, t.mime);
      return { name, type: t.type, mime: t.mime, c2pa: c, wm: w, lines: lines(t.type, c, w) };
    } catch (e) {
      return { name, type: null, mime: null, c2pa: { verdict: 'cant-check' }, wm: { verdict: 'error', message: msg(e) }, lines: ['Could not check this file (' + msg(e) + ').'] };
    }
  }
  return { check };
}

const def = createChecker();
module.exports = { sniff, createChecker, check: def.check };
