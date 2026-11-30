'use strict';
// "Mark again" (EU AI Act Art. 50(2), step M3b): detection first, then only what is missing.
//   - the Phoenix watermark AND a Phoenix C2PA manifest are both there  -> nothing is written to the file (already:true)
//   - the Phoenix watermark only                                        -> sign only (markOutput with watermark:false): NEVER a second watermark
//   - otherwise                                                         -> markOutput as usual (watermark + sign; an existing manifest is kept as the ingredient)
// The record always gets the truth afterwards (an appended { kind:'mark' } update line, see records.js).
// remark() never rejects. Node core only.

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const WM_ENGINE = { image: 'trustmark', video: 'videoseal', audio: 'audioseal' };
const DST = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia';

function msg(e) { return String((e && e.message) || e || 'error').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300); }

function createRemarker(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const marker = hasOwn(d, 'marker') && d.marker ? d.marker : require('./index.js');
  const appendMarkUpdate = hasOwn(d, 'appendMarkUpdate') && typeof d.appendMarkUpdate === 'function' ? d.appendMarkUpdate : (p, m) => require('../records.js').appendMarkUpdate(p, m);
  const flagOf = typeof marker.flagOf === 'function' ? marker.flagOf : require('./index.js').flagOf;   // an injected marker without flagOf still gets the real one
  const currentMarked = hasOwn(d, 'currentMarked') && typeof d.currentMarked === 'function' ? d.currentMarked : (p) => {
    const records = require('../records.js');
    const sp = records.storedPath(p);
    const hit = records.readRecords({}).find((r) => r && r.path === sp);
    return hit && hit.marked && typeof hit.marked === 'object' ? hit.marked : null;
  };
  const sameFlag = (a, b) => !!a && !!b && (a.c2pa === true) === (b.c2pa === true) && (a.wm || 'none') === (b.wm || 'none')
    && (a.wmAudio || null) === (b.wmAudio || null) && (a.wmWeak === true) === (b.wmWeak === true);
  const log = hasOwn(d, 'log') && d.log ? d.log : console;
  const say = (level, line) => { try { (log[level] || log.log).call(log, line); } catch (_) {} };

  const isPhoenixWm = (wm, kind) => {
    if (!wm || typeof wm !== 'object' || wm.present !== true) return false;
    if (kind === 'image') return wm.payloadExact === true;
    if (kind === 'video') return wm.payloadExact === true;   // r5: video needs the exact payload like images
    return true;   // audio: present (the adapter's audio `present` = 16 bits exact AND prob >= threshold, never prob alone)
  };
  const isPhoenixC2pa = (c) => !!c && typeof c === 'object' && (c.state === 'Valid' || c.state === 'Trusted')
    && typeof c.claimGenerator === 'string' && c.claimGenerator.indexOf('Phoenix ') === 0
    && c.action === 'c2pa.created' && c.digitalSourceType === DST;

  async function remark(absPath, kind, opts) {
    try {
      const o = opts && typeof opts === 'object' ? opts : {};
      let det;
      try { det = await marker.detect(absPath, kind); }
      catch (e) {
        return { ok: false, already: false, marked: null, errors: [{ layer: 'wm', code: (e && e.code) || 'MARK_ENGINE_FAILED', message: msg(e) }] };
      }
      const wm = det && det.wm, c2pa = det && det.c2pa;
      const phoenixWm = isPhoenixWm(wm, kind), phoenixC2pa = isPhoenixC2pa(c2pa);
      const wmAudio = kind === 'video' && wm && wm.audio && typeof wm.audio === 'object' ? (wm.audio.present === true ? 'audioseal' : (wm.audio.silent === true ? 'silent' : 'none')) : null;
      let marked, errors = [], already = false;
      const audioWeak = { layer: 'wm', code: 'MARK_AUDIO_WEAK', message: 'the audio track could not carry the watermark (too quiet or too sparse) — the video watermark is in place' };
      if (phoenixWm && phoenixC2pa && (kind !== 'video' || wmAudio !== 'none')) {
        already = true;
        marked = { c2pa: true, wm: WM_ENGINE[kind] };
        if (wmAudio) marked.wmAudio = wmAudio;
      } else if (phoenixWm && phoenixC2pa) {   // video, Phoenix watermark + manifest, but the audio track carries no mark: nothing to write (never a second video watermark)
        marked = { c2pa: true, wm: WM_ENGINE[kind], wmAudio: 'none' };
        errors = [audioWeak];
      } else if (phoenixWm) {
        const r = await marker.markOutput(absPath, kind, Object.assign({}, o, { watermark: false }));
        marked = flagOf(r);
        marked.wm = WM_ENGINE[kind];
        if (wmAudio) marked.wmAudio = wmAudio;
        errors = r && Array.isArray(r.errors) ? r.errors.slice() : [];
        if (wmAudio === 'none' && !errors.some((e) => e && e.code === 'MARK_AUDIO_WEAK')) errors.push(audioWeak);
      } else if (kind === 'audio' && !phoenixWm && phoenixC2pa && (() => {
        // r4: a valid Phoenix manifest means these are the signed bytes; a new attempt would be too weak again — and the record already says so
        let cur = null; try { cur = currentMarked(absPath); } catch (_) { cur = null; }
        return !!cur && cur.c2pa === true && cur.wm === 'none' && cur.wmWeak === true;
      })()) {
        marked = { c2pa: true, wm: 'none', wmWeak: true };
        errors = [{ layer: 'wm', code: 'MARK_AUDIO_WEAK', message: 'the audio is too quiet or too sparse (mostly silence) to carry the watermark — it is signed; nothing was written' }];
      } else {
        const r = await marker.markOutput(absPath, kind, o);
        marked = flagOf(r);
        errors = r && Array.isArray(r.errors) ? r.errors : [];
      }
      const ok = marked.c2pa === true && marked.wm !== 'none' && marked.wmAudio !== 'none';
      if (!already) {   // L4: an already marked file adds no record line; r3: neither does an unchanged flag (no growing log on every Mark again)
        let cur = null; try { cur = currentMarked(absPath); } catch (_) { cur = null; }
        if (!sameFlag(marked, cur)) { try { appendMarkUpdate(absPath, marked); } catch (_) { /* a failing record never fails the call */ } }
      }
      say(ok ? 'log' : 'warn', '[mark-again] ' + require('path').basename(String(absPath)).replace(/[\u0000-\u001f\u007f]+/g, '?') + ': ' + (already ? 'already marked' : (ok ? 'marked' : 'not fully marked')));
      return { ok, already, marked, errors };
    } catch (e) {
      return { ok: false, already: false, marked: null, errors: [{ layer: 'wm', code: 'MARK_ENGINE_FAILED', message: msg(e) }] };
    }
  }
  return { remark };
}

const def = createRemarker();
module.exports = { createRemarker, remark: def.remark };
