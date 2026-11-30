'use strict';
// C2PA signing layer (EU AI Act Art. 50(2), step M1). Signs a finished output file in place with a Content
// Credentials manifest (c2pa.created + trainedAlgorithmicMedia) through the vendored c2pa-rs native addon.
// Zero npm dependencies: the addon is loaded directly (sha256-pinned), the per-install signer is built with node:crypto.
// Signing must be the LAST byte change of a file: any edit afterwards breaks the manifest.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { generateSignerChain } = require('./x509-lite.js');
const VERSION = require('../version.js');

const DST = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia';
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

const MIME_KIND = { 'image/png': 'image', 'image/jpeg': 'image', 'image/webp': 'image', 'video/mp4': 'video', 'audio/wav': 'audio', 'audio/mpeg': 'audio' };
const MIME_ALIAS = { 'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav', 'audio/vnd.wave': 'audio/wav' };
const EXT_MIME = { '.wav': 'audio/wav', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg' };

function fail(code, msg) { const e = new Error(msg); e.code = code; return e; }

function normMime(m) {
  if (typeof m !== 'string') throw fail('C2PA_BAD_ARGS', 'mime must be a string');
  const k = m.trim().toLowerCase();
  const n = hasOwn(MIME_ALIAS, k) ? MIME_ALIAS[k] : k;
  if (!hasOwn(MIME_KIND, n)) throw fail('C2PA_BAD_ARGS', 'unsupported mime: ' + String(m).slice(0, 60));
  return n;
}

function checkFile(p, what) {
  if (typeof p !== 'string' || !p || !path.isAbsolute(p)) throw fail('C2PA_BAD_ARGS', what + ' must be an absolute path string');
  const r = path.resolve(p);
  let st;
  try { st = fs.lstatSync(r); } catch (_) { throw fail('C2PA_BAD_ARGS', what + ' does not exist'); }
  if (!st.isFile()) throw fail('C2PA_BAD_ARGS', what + ' is not a regular file');
  return r;
}

// ── native binary: pinned, lazy, never from env ──────────────────────────────────────────────────────────
let _native = null, _nativeErr = null;
function native() {
  if (_native) return _native;
  if (_nativeErr) throw _nativeErr;
  try {
    const plat = process.platform + '-' + process.arch;
    let pins = null;
    try { pins = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vendor', 'c2pa', 'PINNED.json'), 'utf8')); } catch (_) {}
    if (!pins || !pins.files || !hasOwn(pins.files, plat)) throw fail('C2PA_UNSUPPORTED_PLATFORM', 'no vendored C2PA binary for ' + plat);
    const bin = path.join(__dirname, '..', 'vendor', 'c2pa', plat, 'index.node');
    let buf;
    try { buf = fs.readFileSync(bin); } catch (_) { throw fail('C2PA_UNSUPPORTED_PLATFORM', 'vendored C2PA binary missing for ' + plat); }
    const pin = pins.files[plat];
    if (buf.length !== pin.bytes || crypto.createHash('sha256').update(buf).digest('hex') !== pin.sha256) {
      throw fail('C2PA_BINARY_MISMATCH', 'vendored C2PA binary does not match vendor/c2pa/PINNED.json');
    }
    buf = null;
    _native = require(bin);
    return _native;
  } catch (e) {
    if (e && (e.code === 'C2PA_UNSUPPORTED_PLATFORM' || e.code === 'C2PA_BINARY_MISMATCH')) _nativeErr = e;
    throw e;
  }
}

// ── per-install signer ───────────────────────────────────────────────────────────────────────────────────
const LEAF_SUBJECT = 'CN=Phoenix local signer\nO=Phoenix', CA_SUBJECT = 'CN=Phoenix local signer CA\nO=Phoenix';
const PEM_CERT =/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
const PEM_KEY = /-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/g;

function loadSigner(file) {
  try {
    const txt = fs.readFileSync(file, 'utf8');
    const certs = txt.match(PEM_CERT) || [], keys = txt.match(PEM_KEY) || [];
    if (certs.length !== 2 || keys.length !== 1) return null;
    const leaf = new crypto.X509Certificate(certs[0]), ca = new crypto.X509Certificate(certs[1]);
    const key = crypto.createPrivateKey(keys[0]);
    if (!leaf.verify(ca.publicKey) || !leaf.checkPrivateKey(key)) return null;
    for (const c of [leaf, ca]) {
      const d = c.publicKey.asymmetricKeyDetails;
      if (c.publicKey.asymmetricKeyType !== 'ec' || !d || d.namedCurve !== 'prime256v1') return null;
    }
    if (!Array.isArray(leaf.keyUsage) || !leaf.keyUsage.includes('1.3.6.1.5.5.7.3.4')) return null;
    if (leaf.subject !== LEAF_SUBJECT || ca.subject !== CA_SUBJECT || ca.issuer !== CA_SUBJECT) return null;
    if (ca.ca !== true || leaf.ca !== false || !ca.verify(ca.publicKey)) return null;
    const now = Date.now(), min = now + 30 * 864e5;
    for (const c of [leaf, ca]) {
      if (new Date(c.validFrom).getTime() > now || new Date(c.validTo).getTime() < min) return null;
    }
    return { chainPem: certs[0] + '\n' + certs[1] + '\n', keyPem: keys[0] + '\n', leaf };
  } catch (_) { return null; }
}

function createSigner(dir, file) {
  const g = generateSignerChain();
  const txt = g.certPem + g.caPem + g.keyPem;
  const tmp = path.join(dir, '.signer.pem.' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + '.tmp');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, txt, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw fail('C2PA_SIGN_FAILED', 'could not create the local C2PA signer (' + ((e && e.code) || 'error') + ')');
  }
  const s = loadSigner(file);
  if (!s) throw fail('C2PA_SIGN_FAILED', 'could not create the local C2PA signer');
  console.log('[c2pa] created local signer ' + s.leaf.fingerprint256);
  return s;
}

const _signerInflight = new Map();
function getSigner() {
  const dir = path.join(process.env.PHOENIX_SECRETS_DIR || path.join(__dirname, '..', '.secrets'), 'c2pa');
  if (_signerInflight.has(dir)) return _signerInflight.get(dir);
  const p = (async () => {
    const file = path.join(dir, 'signer.pem');
    try { return loadSigner(file) || createSigner(dir, file); } catch (e) {
      if (e && e.code === 'C2PA_SIGN_FAILED') throw e;
      throw fail('C2PA_SIGN_FAILED', 'could not create the local C2PA signer (' + ((e && e.code) || 'error') + ')');
    }
  })();
  _signerInflight.set(dir, p);
  const done = () => { if (_signerInflight.get(dir) === p) _signerInflight.delete(dir); };
  p.then(done, done);
  return p;
}

// ── reading ──────────────────────────────────────────────────────────────────────────────────────────────
async function readJson(n, file, mime) {
  const r = await n.readerFromAsset({ path: file, mimeType: mime }, '{}');
  if (!r) return null;
  return JSON.parse(n.readerJson.call(r));
}
const activeOf = (j) => (j && j.manifests && j.manifests[j.active_manifest]) || null;
const actionsOf = (m) => ((m && m.assertions) || []).filter((a) => /^c2pa\.actions/.test(a.label)).flatMap((a) => (a.data && a.data.actions) || []);
const ingredientsOf = (m) => ((m && m.ingredients) || []).map((i) => ({ title: i.title, relationship: i.relationship, hasManifest: !!i.active_manifest }));
const codesOf = (j) => ((j.validation_status || []).map((s) => s.code));

function describe(j) {
  const m = activeOf(j), a = actionsOf(m)[0] || {};
  const gi = (m && m.claim_generator_info && m.claim_generator_info[0]) || null;
  return {
    state: j.validation_state, codes: codesOf(j), manifest: j.active_manifest, manifests: Object.keys(j.manifests || {}).length,
    claimGenerator: gi ? (gi.name + (gi.version ? ' ' + gi.version : '')) : null,
    action: a.action || null, digitalSourceType: a.digitalSourceType || null, ingredients: ingredientsOf(m),
    actions: actionsOf(m).map((x) => x && x.action).filter((x) => typeof x === 'string'),   // M3b: the names of ALL actions of the active manifest
  };
}

async function read(file, mime) {
  const f = checkFile(file, 'file');
  const mt = normMime(mime);
  const n = native();
  let j;
  try { j = await readJson(n, f, mt); } catch (e) { throw fail('C2PA_VERIFY_FAILED', 'could not read C2PA data: ' + (e && e.message)); }
  return j ? describe(j) : null;
}

// ── signing ──────────────────────────────────────────────────────────────────────────────────────────────
async function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (i >= 5 || !e || !/^(EPERM|EBUSY|EACCES)$/.test(e.code)) throw e;
      await new Promise((r) => setTimeout(r, 50));   // Windows file lock: wait without blocking the event loop
    }
  }
}

function cleanTitle(t, dflt) {
  if (t === undefined) return dflt;
  if (typeof t !== 'string') throw fail('C2PA_BAD_ARGS', 'title must be a string');
  const s = t.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 200);
  return s || dflt;
}
const sameFile = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

async function sign(file, opts) {
  const t0 = Date.now();
  const f = checkFile(file, 'file');
  if (!opts || typeof opts !== 'object') throw fail('C2PA_BAD_ARGS', 'opts required');
  if (!hasOwn(opts, 'kind') || !hasOwn(opts, 'mime')) throw fail('C2PA_BAD_ARGS', 'opts.kind and opts.mime are required');
  const mime = normMime(opts.mime);
  if (opts.kind !== MIME_KIND[mime]) throw fail('C2PA_BAD_ARGS', 'kind ' + String(opts.kind).slice(0, 20) + ' does not match mime ' + mime);
  let up = null;
  if (hasOwn(opts, 'upstream') && opts.upstream != null) {
    const u = opts.upstream;
    let upPath, upMime;
    if (typeof u === 'string') upPath = u;
    else if (typeof u === 'object' && hasOwn(u, 'path')) { upPath = u.path; if (hasOwn(u, 'mime') && u.mime != null) upMime = u.mime; }
    else throw fail('C2PA_BAD_ARGS', 'upstream must be a path or {path, mime}');
    const r = checkFile(upPath, 'upstream');
    if (upMime == null) {
      const e = path.extname(r).toLowerCase();
      if (!hasOwn(EXT_MIME, e)) throw fail('C2PA_BAD_ARGS', 'upstream mime cannot be derived from the extension');
      upMime = EXT_MIME[e];
    }
    up = { path: r, mime: normMime(upMime) };
  }

  const base = path.basename(f), ext = path.extname(f), dir = path.dirname(f);
  const title = cleanTitle(hasOwn(opts, 'title') ? opts.title : undefined, base);
  const n = native();
  const bytesIn = fs.statSync(f).size;

  let existing;   // read/parse the input BEFORE a signer exists: an unparsable file never creates .secrets/
  try { existing = await readJson(n, f, mime); } catch (e) { throw fail('C2PA_SIGN_FAILED', 'input file could not be read as ' + mime); }
  const signer = await getSigner();

  const manifest = {
    claim_generator_info: [{ name: 'Phoenix', version: VERSION }],
    title,
    assertions: [{ label: 'c2pa.actions.v2', data: { actions: [{ action: 'c2pa.created', softwareAgent: { name: 'Phoenix', version: VERSION }, digitalSourceType: DST }] } }],
  };
  const settings = JSON.stringify({ builder: { generate_c2pa_archive: true, thumbnail: { enabled: false } } });
  const tmp = path.join(dir, '.' + base + '.c2pa-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + ext);
  let summary;
  try {
    let sg, builder;
    try {
      sg = n.localSignerNew(Buffer.from(signer.chainPem), Buffer.from(signer.keyPem), 'es256', undefined);
      builder = n.builderWithJson(JSON.stringify(manifest), settings);
      const ings = [];
      if (up && !sameFile(up.path, f)) ings.push({ title: path.basename(up.path), asset: { path: up.path, mimeType: up.mime } });
      if (existing) ings.push({ title, asset: { path: f, mimeType: mime } });
      for (const i of ings) {
        await n.builderAddIngredientFromAsset.call(builder, JSON.stringify({ title: i.title, relationship: 'inputTo' }), i.asset);
      }
    } catch (e) { throw fail('C2PA_SIGN_FAILED', 'C2PA signing setup failed: ' + String((e && e.message) || 'error').replace(/-----BEGIN[\s\S]*/, '').slice(0, 200)); }
    try {
      n.builderSign.call(builder, sg, { path: f, mimeType: mime }, { path: tmp });
    } catch (e) { throw fail('C2PA_SIGN_FAILED', 'C2PA signing failed: ' + (e && e.message)); }

    let j;
    try { j = await readJson(n, tmp, mime); } catch (e) { throw fail('C2PA_VERIFY_FAILED', 'read-back failed: ' + (e && e.message)); }
    const m = activeOf(j), first = actionsOf(m)[0], gi = m && m.claim_generator_info && m.claim_generator_info[0];
    if (!j || (j.validation_state !== 'Valid' && j.validation_state !== 'Trusted')
      || !gi || gi.name !== 'Phoenix' || !first || first.action !== 'c2pa.created') {
      throw fail('C2PA_VERIFY_FAILED', 'signed file did not verify (' + (j ? j.validation_state + ' ' + codesOf(j).join(',') : 'no manifest') + ')');
    }
    // everything fallible happens before the rename; afterwards we only return the prepared object
    const d = describe(j);
    summary = {
      file: f, kind: opts.kind, mime, manifest: d.manifest, state: d.state,
      untrusted: d.codes.includes('signingCredential.untrusted'),
      claimGenerator: 'Phoenix ' + VERSION, action: 'c2pa.created', digitalSourceType: DST,
      ingredients: d.ingredients,
      signer: { subject: signer.leaf.subject, fingerprint256: signer.leaf.fingerprint256 },
      bytesIn, bytesOut: fs.statSync(tmp).size, ms: 0,
    };
    try { await renameRetry(tmp, f); } catch (e) { throw fail('C2PA_REPLACE_FAILED', 'could not replace the file with the signed copy (' + ((e && e.code) || 'error') + ')'); }
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
  summary.ms = Date.now() - t0;
  return summary;
}

module.exports = { sign, read };
