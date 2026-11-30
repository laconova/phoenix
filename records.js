'use strict';

// ─── records.js — append-only record of every generated output (v1.10 C1) ──────────────────────────
// One JSON line per generated file (image / i2i / mesh / video / upload), written by the module that writes
// the file, so the in-process and the spawned-CLI paths record alike. The Library's Images/Videos
// tabs read it back. A failing record must NEVER fail a generation: both functions swallow errors.

const fs   = require('fs');
const path = require('path');

const ROOT = __dirname;
const RECORDS_FILE = process.env.PHOENIX_RECORDS_FILE || path.join(ROOT, 'output', 'records.jsonl');
const KINDS = ['image', 'i2i', 'mesh', 'video', 'upload', 'audio'];   // <l1-library> 'upload' = an image the user brought in (POST /upload)
const PROMPT_MAX = 2000;

// Inside the Phoenix root → relative with '/'; anywhere else → the absolute path as given.
function storedPath(p) {
  if (p == null || p === '') return null;
  const s = String(p);
  const abs = path.resolve(ROOT, s);
  const rel = path.relative(ROOT, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  return s;
}

// Art. 50(2): the flag object a record carries (own properties only): c2pa bool, wm one of the three engines else 'none', optional wmAudio.
function cleanMarked(m) {
  if (!m || typeof m !== 'object') return null;
  const own = (k) => (Object.prototype.hasOwnProperty.call(m, k) ? m[k] : undefined);
  const wm = own('wm');
  const out = { c2pa: own('c2pa') === true, wm: (wm === 'trustmark' || wm === 'videoseal' || wm === 'audioseal') ? wm : 'none' };
  const wa = own('wmAudio');
  if (wa === 'audioseal' || wa === 'none' || wa === 'silent') out.wmAudio = wa;
  if (own('wmWeak') === true) out.wmWeak = true;
  return out;
}

// Append one JSON line (half-written-line guard, mkdir); never throws; true when written.
function appendLine(line) {
  try {
    fs.mkdirSync(path.dirname(RECORDS_FILE), { recursive: true });
    // A half-written earlier line (no trailing newline) must not swallow this record.
    let lead = '';
    try {
      const st = fs.statSync(RECORDS_FILE);
      if (st.size > 0) {
        const fd = fs.openSync(RECORDS_FILE, 'r');
        try { const b = Buffer.alloc(1); fs.readSync(fd, b, 0, 1, st.size - 1); if (b[0] !== 10) lead = '\n'; } finally { fs.closeSync(fd); }
      }
    } catch (_) { /* no file yet */ }
    fs.appendFileSync(RECORDS_FILE, lead + JSON.stringify(line) + '\n', 'utf8');
    return true;
  } catch (e) {
    try { console.warn('records: could not append (' + ((e && e.message) || e) + ')'); } catch (_) {}
    return false;
  }
}

// M3b: "mark again" updates a record by appending a { kind:'mark' } line (the file stays append-only); readRecords folds it in.
function appendMarkUpdate(p, marked) {
  try {
    if (p == null || p === '') return false;
    const m = cleanMarked(marked);
    if (!m) return false;
    return appendLine({ at: new Date().toISOString(), kind: 'mark', path: storedPath(p), marked: m });
  } catch (_) { return false; }
}

function appendRecord(rec) {
  try {
    if (!rec || KINDS.indexOf(rec.kind) < 0 || rec.path == null || rec.path === '') return false;
    const line = {
      at:       new Date().toISOString(),
      kind:     rec.kind,
      path:     storedPath(rec.path),
      workflow: rec.workflow != null ? rec.workflow : null,
      prompt:   rec.prompt != null ? String(rec.prompt).slice(0, PROMPT_MAX) : null,
      seed:     rec.seed != null ? rec.seed : null,
      parent:   storedPath(rec.parent),
      category: rec.category != null ? rec.category : null,
    };
    if (typeof rec.backend === 'string' && rec.backend) line.backend = rec.backend.slice(0, 60);   // v1.10 V2: which video backend made a clip (only set when given)
    // v1.10.2 C: a Meshy image → 3D mesh keeps what was asked and what it cost (only when engine is 'meshy'; never a key or data URI)
    if (rec.engine === 'meshy') {
      line.engine = 'meshy';
      if (typeof rec.model === 'string' && rec.model) line.model = rec.model.slice(0, 60);
      if (rec.options && typeof rec.options === 'object' && !Array.isArray(rec.options)) {
        const o = {};
        for (const k of ['model', 'texture', 'pbr', 'remesh', 'topology', 'targetPolycount']) {
          if (Object.prototype.hasOwnProperty.call(rec.options, k)) {
            const v = rec.options[k];
            if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 60 && !/base64,|^data:/i.test(v))) o[k] = v;
          }
        }
        line.options = o;
      }
      line.credits = (typeof rec.credits === 'number' && Number.isFinite(rec.credits)) ? rec.credits : null;
      if (typeof rec.taskId === 'string' && rec.taskId) line.taskId = rec.taskId.slice(0, 80);
      if (typeof rec.balanceBefore === 'number' && Number.isFinite(rec.balanceBefore)) line.balanceBefore = rec.balanceBefore;
      if (typeof rec.balanceAfter === 'number' && Number.isFinite(rec.balanceAfter)) line.balanceAfter = rec.balanceAfter;
    }
    // Art. 50(2): what the marking step did to this file (own properties only; no field when the call site does not say)
    const cm = cleanMarked(rec.marked);
    if (cm) line.marked = cm;
    // v1.10 I1: a reference-image generation also keeps its mode and the reference list (nothing else is added).
    if (rec.mode === 'reference') {
      line.mode = 'reference';
      line.refs = Array.isArray(rec.refs) ? rec.refs.map(storedPath).filter(Boolean) : [];
    }
    return appendLine(line);
  } catch (e) {
    try { console.warn('records: could not append (' + ((e && e.message) || e) + ')'); } catch (_) {}
    return false;
  }
}

// Newest first. opts.kinds = array of kinds to keep (omitted/empty = all).
function readRecords(opts) {
  try {
    const kinds = opts && Array.isArray(opts.kinds) && opts.kinds.length ? opts.kinds : null;
    if (!fs.existsSync(RECORDS_FILE)) return [];
    const all = [];
    fs.readFileSync(RECORDS_FILE, 'utf8').split('\n').forEach(function (ln) {
      if (!ln.trim()) return;
      let r;
      try { r = JSON.parse(ln); } catch (_) { return; }
      if (!r || typeof r !== 'object' || Array.isArray(r)) return;
      if (r.kind === 'mark') {   // a mark update: never returned; folds into every EARLIER record of the same path
        if (typeof r.path !== 'string' || !r.path) return;
        const m = cleanMarked(r.marked);
        if (!m) return;
        all.forEach(function (e) { if (e.path === r.path) { e.marked = m; e.remarkedAt = r.at; } });
        return;
      }
      if (KINDS.indexOf(r.kind) < 0) return;
      all.push(r);
    });
    const out = kinds ? all.filter(function (r) { return kinds.indexOf(r.kind) >= 0; }) : all;
    return out.reverse();
  } catch (e) {
    try { console.warn('records: could not read (' + ((e && e.message) || e) + ')'); } catch (_) {}
    return [];
  }
}

module.exports = { appendRecord, appendMarkUpdate, readRecords, storedPath, RECORDS_FILE };
