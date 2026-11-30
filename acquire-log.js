'use strict';
// The one redaction + one-line formatting of an acquire's progress log. server.js (the in-memory acquire log + SSE) and
// marking-engines/install-cli.js (stdout) both use it, so the CLI never prints more than the Settings log would show.
// Pure: no disk, no network. Node core only.

// Secret-named string fields (key / token / secret / password, >= 6 chars) anywhere in a config object (depth <= 8) -> pushed to out.
function collectConfigSecrets(node, out, depth) {
  if (!node || typeof node !== 'object' || depth > 8) return;
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (typeof v === 'string') { if (/key|token|secret|password/i.test(k) && v.length >= 6) out.push(v); }
    else if (v && typeof v === 'object') collectConfigSecrets(v, out, depth + 1);
  }
}

// Redactor for one acquire: the given secret values (secrets-store values; the CLI has none) + secret-named config fields
// (non-empty, >= 6 chars) + token patterns.
function makeAcquireRedactor(cfg, secretValues) {
  const vals = [];
  for (const v of (Array.isArray(secretValues) ? secretValues : [])) if (typeof v === 'string' && v.length >= 6) vals.push(v);
  try { collectConfigSecrets(cfg, vals, 0); } catch (_) {}
  const uniq = Array.from(new Set(vals)).sort((x, y) => y.length - x.length);
  return function redact(text) {
    let t = String(text == null ? '' : text);
    for (const v of uniq) t = t.split(v).join('[redacted]');
    return t
      .replace(/Bearer\s+\S+/g, '[redacted]')
      .replace(/hf_[A-Za-z0-9]{20,}/g, '[redacted]')
      .replace(/sk-[A-Za-z0-9_-]{20,}/g, '[redacted]')
      .replace(/(token|key|password)=\S+/gi, '$1=[redacted]');
  };
}

function deepRedact(v, redact) {
  if (typeof v === 'string') return redact(v);
  if (Array.isArray(v)) return v.map(x => deepRedact(x, redact));
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = deepRedact(v[k], redact); return o; }
  return v;
}

// One progress event -> one log line (already-redacted event in): 'line' -> the line; others -> '[<phase>] <step> <error|warning>'.
function acquireLogText(p) {
  if (p.phase === 'line') return String(p.line == null ? '' : p.line);
  const nm = (p.step && p.step.name) || '';
  const extra = p.error || p.warning || '';
  return ('[' + p.phase + '] ' + nm + (extra ? ' ' + extra : '')).trim();
}

// The user's home folder never shows in the mark-engine log: replaced by '~'.
function markTilde(text) {
  let t = String(text == null ? '' : text);
  let home = ''; try { home = require('os').homedir(); } catch (_) { home = ''; }
  if (!home) return t;
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const fwd = home.replace(/\\/g, '/'), back = home.replace(/\//g, '\\');
  const flags = process.platform === 'win32' ? 'gi' : 'g';
  for (const v of Array.from(new Set([home, fwd, back])).sort((x, y) => y.length - x.length)) t = t.replace(new RegExp(esc(v), flags), '~');
  return t;
}

module.exports = { collectConfigSecrets, makeAcquireRedactor, deepRedact, acquireLogText, markTilde };
