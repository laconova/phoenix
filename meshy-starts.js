'use strict';
// meshy-starts.js — the Meshy image → 3D start ids that Phoenix accepted, kept ON DISK (sweep s2 S8). A repeated request id (the client re-uses it after an
// unknown answer, a double click, a replay after a Phoenix restart) must never reach the paid create call a second time.
//   file: <dir of the remesh store>/meshy-starts.json (override: PHOENIX_MESHY_STARTS_FILE - tests)
//   { "v": 1, "starts": [ { "id": "<requestId>", "at": <ms>, "taskId": <string|null>, "outcome": "accepted" | "done" | "refunded" | "failed" } ] }   oldest first
// Bound: entries older than 7 days are dropped, then only the newest 200 are kept. Written atomically (tmp + rename). It holds ids, times and task ids ONLY.
// A file that EXISTS but cannot be read / parsed is NOT an empty list: accept() refuses (nothing is written on top of it), so the caller sends nothing.
const fs = require('fs');
const path = require('path');

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 200;
const OUTCOMES = new Set(['accepted', 'done', 'refunded', 'failed']);

function file() {
  if (process.env.PHOENIX_MESHY_STARTS_FILE) return process.env.PHOENIX_MESHY_STARTS_FILE;
  return path.join(path.dirname(require('./remesh-store').file()), 'meshy-starts.json');
}

const mirror = new Map();   // id -> entry: this process's own accepted ids (also what a replay sees when the file could not be updated afterwards)

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
// a stored entry is well-formed or the whole file counts as damaged (never silently dropped)
function wellFormed(e) {
  return isObj(e) && typeof e.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(e.id) && typeof e.at === 'number' && Number.isFinite(e.at)
    && (e.taskId === null || (typeof e.taskId === 'string' && e.taskId.length <= 200)) && OUTCOMES.has(e.outcome);
}
function cleanList(list, now) {
  const out = [];
  for (const e of Array.isArray(list) ? list : []) {
    if (!isObj(e) || typeof e.id !== 'string' || !e.id || e.id.length > 64 || !Number.isFinite(e.at) || now - e.at >= KEEP_MS) continue;
    out.push({ id: e.id, at: e.at, taskId: typeof e.taskId === 'string' ? e.taskId.slice(0, 200) : null, outcome: OUTCOMES.has(e.outcome) ? e.outcome : 'accepted' });
  }
  out.sort((x, y) => x.at - y.at);
  return out.length > MAX_ENTRIES ? out.slice(out.length - MAX_ENTRIES) : out;
}

// -> { ok:true, starts } (ENOENT = an empty list) | { ok:false, error } (exists but cannot be read / parsed)
function readStarts() {
  let txt;
  try { txt = fs.readFileSync(file(), 'utf8'); }
  catch (e) { if (e && e.code === 'ENOENT') return { ok: true, starts: [] }; return { ok: false, error: 'the start list cannot be read (' + ((e && e.code) || 'error') + ')' }; }
  try {
    const j = JSON.parse(txt);
    if (!isObj(j) || j.v !== 1 || !Array.isArray(j.starts) || !j.starts.every(wellFormed)) return { ok: false, error: 'the start list is damaged' };
    return { ok: true, starts: cleanList(j.starts, Date.now()) };
  } catch (_) { return { ok: false, error: 'the start list is damaged' }; }
}

function writeStarts(starts) {
  const f = file();
  const tmp = f + '.tmp-' + process.pid;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, starts }));
    fs.renameSync(tmp, f);
    return null;
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* nothing to remove */ }
    return 'the start list cannot be written (' + ((e && e.code) || 'error') + ')';
  }
}

// the stored entry for this id (file first, then this process's mirror) or null
function has(id) {
  const k = String(id);
  const r = readStarts();
  if (r.ok) { const e = r.starts.find((x) => x.id === k); if (e) return e; }
  return mirror.get(k) || null;
}

// record the id as accepted. { ok:true } only after the entry reached the disk; { ok:false, error } otherwise (nothing is sent then)
function accept(id) {
  const k = String(id);
  const r = readStarts();
  if (!r.ok) return { ok: false, error: r.error, unreadable: true };
  const now = Date.now();
  let entry = r.starts.find((x) => x.id === k);
  if (!entry) {
    entry = { id: k, at: now, taskId: null, outcome: 'accepted' };
    r.starts.push(entry);
  }
  const list = cleanList(r.starts, now);
  const err = writeStarts(list);
  if (err) return { ok: false, error: err };
  mirror.set(k, entry);
  if (mirror.size > MAX_ENTRIES) mirror.delete(mirror.keys().next().value);
  return { ok: true };
}

// best-effort: the run ended - store its task id and outcome. Never throws, never writes on top of an unreadable file.
function settle(id, info) {
  try {
    const k = String(id), i = isObj(info) ? info : {};
    const outcome = OUTCOMES.has(i.outcome) ? i.outcome : 'failed';
    const m = mirror.get(k);
    const r = readStarts();
    const e = r.ok ? r.starts.find((x) => x.id === k) : null;
    // r3 (N1): a missing task id never erases one that is already known - the stored one first, then the one this process remembers
    const taskId = typeof i.taskId === 'string' ? i.taskId : ((e && e.taskId) || (m && m.taskId) || null);
    if (m) { m.outcome = outcome; m.taskId = taskId; }
    if (!r.ok || !e) return false;
    e.outcome = outcome; e.taskId = taskId;
    return writeStarts(cleanList(r.starts, Date.now())) === null;
  } catch (_) { return false; }
}

// best-effort (r2): the create call returned - store the paid task id at once, outcome stays "accepted". Never throws, never writes on top of an unreadable file.
function noteTask(id, taskId) {
  try {
    const k = String(id);
    if (typeof taskId !== 'string' || !taskId) return false;
    const m = mirror.get(k); if (m) m.taskId = taskId;
    const r = readStarts();
    if (!r.ok) return false;
    const e = r.starts.find((x) => x.id === k);
    if (!e) return false;
    e.taskId = taskId;
    return writeStarts(cleanList(r.starts, Date.now())) === null;
  } catch (_) { return false; }
}

function _reset() { mirror.clear(); }

module.exports = { has, accept, settle, noteTask, file, _reset, KEEP_MS, MAX_ENTRIES };
