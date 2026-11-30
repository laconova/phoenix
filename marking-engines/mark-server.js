'use strict';
// mark-server.js — rig mode for the Phoenix watermark engine (EU AI Act Art. 50(2), step M2).
//
//   node marking-engines/mark-server.js --port <n> --root <engine root> [--host 127.0.0.1] [--ffmpeg <path>] [--device auto]
//
//   GET  /health                                  -> {status:'ok', installed, reason, kinds:{image,audio,video}}
//   POST /mark?op=embed|detect&kind=image|video|audio&ext=.png|.mp4|.wav     body = the file bytes (max 1 GiB, else 413)
//        embed  -> 200 + the marked bytes + header X-Mark-Result: <json>
//        detect -> 200 JSON
//        errors -> JSON {code, error} with 400 / 413 / 500 (503 for MARK_ENGINE_MISSING: this server cannot do that kind)
// The server only watermarks; C2PA signing happens on the client afterwards (signing must be the last byte change).
// Prints `LISTENING <port>` once bound. Jobs are serialized by engine.js. Node core only.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const engine = require('../marking/engine.js');

const MAX_BODY = 1024 * 1024 * 1024;
const KIND_EXT = { image: '.png', video: '.mp4', audio: '.wav' };
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

function parseArgs(argv) {
  const a = { port: 0, host: '127.0.0.1', root: '', ffmpeg: '', device: 'auto' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--port') { a.port = Number(v); i++; } else if (k === '--host') { a.host = v; i++; } else if (k === '--root') { a.root = v; i++; }
    else if (k === '--ffmpeg') { a.ffmpeg = v; i++; } else if (k === '--device') { a.device = v; i++; }
  }
  return a;
}

function send(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': b.length, Connection: 'close' });
  res.end(b);
}

function createServer(conf) {
  const cfg = { mode: 'local', root: conf.root, device: conf.device, ffmpeg: conf.ffmpeg || undefined };
  return http.createServer((req, res) => {
    let u;
    try { u = new URL(req.url, 'http://x'); } catch (_) { send(res, 400, { code: 'MARK_BAD_REQUEST', error: 'bad url' }); return; }
    if (req.method === 'GET' && u.pathname === '/health') {
      const st = engine.status(cfg);
      send(res, 200, { status: 'ok', installed: st.installed, reason: st.reason, kinds: st.kinds });
      return;
    }
    if (req.method !== 'POST' || u.pathname !== '/mark') { send(res, 404, { code: 'MARK_NOT_FOUND', error: 'not found' }); return; }
    const op = u.searchParams.get('op'), kind = u.searchParams.get('kind'), ext = u.searchParams.get('ext');
    if (op !== 'embed' && op !== 'detect') { send(res, 400, { code: 'MARK_BAD_REQUEST', error: 'op must be embed or detect' }); req.resume(); return; }
    if (typeof kind !== 'string' || !hasOwn(KIND_EXT, kind)) { send(res, 400, { code: 'MARK_BAD_REQUEST', error: 'kind must be image, video or audio' }); req.resume(); return; }
    if (ext !== KIND_EXT[kind]) { send(res, 400, { code: 'MARK_BAD_REQUEST', error: 'ext must be ' + KIND_EXT[kind] + ' for kind ' + kind }); req.resume(); return; }
    const len = Number(req.headers['content-length']);
    if (len > MAX_BODY) { send(res, 413, { code: 'MARK_TOO_LARGE', error: 'body exceeds 1 GiB' }); req.destroy(); return; }

    let dir;
    try { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phoenix-mark-srv-')); } catch (_) { send(res, 500, { code: 'MARK_ENGINE_FAILED', error: 'no temp dir' }); req.resume(); return; }
    const inF = path.join(dir, 'in' + ext), outF = path.join(dir, 'out' + ext);
    const cleanup = () => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {
        const t = setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (__) {} }, 300);   // Windows: a handle may linger a moment
        if (t.unref) t.unref();
      }
    };
    // the job dir goes only after the engine run settled and the upload/download streams emitted `close`
    let busy = false, closed = false, wsDone = false, rsOpen = false, cleaned = false, rs = null;
    const tryClean = () => { if (cleaned || busy || !closed || !wsDone || rsOpen) return; cleaned = true; cleanup(); };
    res.on('close', () => { closed = true; if (rs) { try { rs.destroy(); } catch (_) {} } tryClean(); });
    let got = 0, dead = false;
    const ws = fs.createWriteStream(inF);
    ws.on('close', () => { wsDone = true; tryClean(); });
    const abort = (code, status, msg) => { if (dead) return; dead = true; try { ws.destroy(); } catch (_) {} if (!res.headersSent) send(res, status, { code, error: msg }); else { closed = true; tryClean(); } };
    req.on('data', (d) => { got += d.length; if (got > MAX_BODY) { abort('MARK_TOO_LARGE', 413, 'body exceeds 1 GiB'); req.destroy(); } });
    req.on('aborted', () => { dead = true; try { ws.destroy(); } catch (_) {} closed = true; tryClean(); });
    req.on('error', () => { dead = true; closed = true; tryClean(); });
    ws.on('error', () => abort('MARK_ENGINE_FAILED', 500, 'could not store the upload'));
    ws.on('finish', async () => {
      if (dead) { tryClean(); return; }
      if (got === 0) { abort('MARK_BAD_REQUEST', 400, 'empty body'); return; }
      busy = true;
      try {
        const r = await engine.run(cfg, op, { kind, in: inF, out: outF });
        if (dead || res.destroyed) return;
        if (op === 'detect') { send(res, 200, r); return; }
        const st = fs.statSync(outF);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'X-Mark-Result': JSON.stringify(r).replace(/[^\x20-\x7e]/g, '?'), Connection: 'close' });
        rs = fs.createReadStream(outF); rsOpen = true;
        rs.on('close', () => { rsOpen = false; tryClean(); });
        rs.on('error', () => { try { res.destroy(); } catch (_) {} });
        if (res.destroyed) { rs.destroy(); }
        rs.pipe(res);
      } catch (e) {
        if (!dead && !res.headersSent) send(res, (e && e.code) === 'MARK_ENGINE_MISSING' ? 503 : 500, { code: (e && e.code) || 'MARK_ENGINE_FAILED', error: String((e && e.message) || 'error').slice(0, 300) });
      } finally { busy = false; tryClean(); }
    });
    req.pipe(ws);
  });
}

if (require.main === module) {
  const a = parseArgs(process.argv.slice(2));
  if (!a.root || !Number.isInteger(a.port) || a.port < 0 || a.port > 65535) { console.error('usage: node mark-server.js --port <n> --root <engine root> [--host 127.0.0.1] [--ffmpeg <path>] [--device auto]'); process.exit(2); }
  const srv = createServer(a);
  srv.on('error', (e) => { console.error('mark-server: ' + (e.code === 'EADDRINUSE' ? 'port in use' : e.message)); process.exit(1); });
  srv.listen(a.port, a.host, () => console.log('LISTENING ' + srv.address().port));
}

module.exports = { createServer, parseArgs };
