'use strict';
// install-cli.js — install (or remove) the content marking engine on a server / rig, headless (EU AI Act Art. 50, step M3a).
//
//   node marking-engines/install-cli.js --root <abs path> [--device cpu|cuda] [--remove]
//
// Runs the SAME chain as Settings -> Content marking -> Install: downloader.acquire with the shipped manifest entry (pinned packages, the VideoSeal commit,
// the build marker, the offline proof, the ownership rules) — against an in-memory config { markInstall:{root,via:'local'}, marking:{engine:{device}} }.
// No Phoenix server is needed and NO config is read or written: the only writes are under <root>. Run it ON the machine that will host the engine,
// then:  node marking-engines/mark-server.js --port <n> --root <same root>
//
// Output: one line per progress event on stdout, prefixed "[mark-install] ", redacted exactly like the Settings log; at the end "STATUS <ready|partial|missing|manual>".
// Exit codes: 0 = ready (or --remove done) · 1 = a step failed / not ready / remove refused · 2 = bad usage or no GPU for --device cuda · 130 = cancelled (SIGINT/SIGTERM/SIGHUP).
// A hard kill of the CLI itself cannot be caught: the run then leaves the build marker pending / absent, i.e. NOT ready (the install lock of a dead pid is ignored). It can orphan pip/git children: end them by hand, then run the CLI again.
// Node core only. Must not require server.js / assistant.js.

const path = require('path');
const downloader = require('../downloader.js');
const manifest = require('../marking/manifest.js');
const markSettings = require('../marking/settings.js');
const acquireLog = require('../acquire-log.js');

const USAGE = 'Usage: node marking-engines/install-cli.js --root <absolute path> [--device cpu|cuda] [--remove]\n'
  + '  --root     install folder (required, absolute); the engine lives in <root>/venv, <root>/videoseal, <root>/cache\n'
  + '  --device   cpu (default) or cuda (needs an NVIDIA GPU)\n'
  + '  --remove   move the engine Phoenix installed there into <root>/.phoenix-trash/<time>/ (nothing is deleted)\n'
  + 'Exit: 0 ready · 1 failed / not ready · 2 usage / no GPU · 130 cancelled';

function parseArgs(argv) {
  const a = { root: '', device: 'cpu', remove: false, help: false, error: '' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const val = (name) => { const eq = k.indexOf('='); if (eq > 0) return k.slice(eq + 1); i++; if (i >= argv.length) { a.error = name + ' needs a value'; return ''; } return argv[i]; };
    if (k === '--help' || k === '-h') a.help = true;
    else if (k === '--remove') a.remove = true;
    else if (k === '--root' || k.startsWith('--root=')) a.root = val('--root');
    else if (k === '--device' || k.startsWith('--device=')) a.device = val('--device');
    else { a.error = 'unknown argument "' + k + '"'; }
    if (a.error) break;
  }
  return a;
}

async function main(argv) {
  const out = (s) => process.stdout.write(s + '\n');
  const a = parseArgs(argv);
  if (a.help) { out(USAGE); return 0; }
  if (a.error) { out(a.error + '\n' + USAGE); return 2; }
  if (!a.root || !path.isAbsolute(a.root)) { out((a.root ? '--root must be an absolute path.' : '--root is required.') + '\n' + USAGE); return 2; }
  if (a.device !== 'cpu' && a.device !== 'cuda') { out('--device must be cpu or cuda.\n' + USAGE); return 2; }
  if (a.device === 'cuda') {
    const g = markSettings.gpuPresent();
    if (!g.ok) { out('No NVIDIA GPU with CUDA found — nothing changed.'); return 2; }
  }

  const device = a.device;
  const cfg = { markInstall: { root: a.root, via: 'local' }, marking: { engine: { device } } };   // in memory only
  const entry = Object.assign({}, manifest.ENTRY, { device });
  const redact0 = acquireLog.makeAcquireRedactor(cfg, []);   // no secrets store here, no config file: token patterns only
  const redact = (t) => acquireLog.markTilde(redact0(t));
  const say = (t) => { const s = redact(t); if (s) out('[mark-install] ' + s); };

  if (a.remove) {
    const plan = downloader.uninstallPlan(cfg, entry, { running: false, busy: false });
    if (!plan.ok) { say(plan.reason || 'nothing to remove'); return 1; }
    const mv = downloader.uninstallMove(cfg, entry, plan);
    for (const m of (mv.moved || [])) say('moved ' + m.from + ' -> ' + m.to);
    if (!mv.ok) { say(mv.error || 'remove failed'); return 1; }
    say('trash folder: ' + mv.trash + ' — delete it there to free the space');
    return 0;
  }

  const ac = new AbortController();
  let signalled = false;
  // never exits while the installer (and its children) may still run: every further signal only re-aborts (idempotent); exit 130 comes after acquire() settled
  const onSignal = () => { say(signalled ? 'still stopping — waiting for the installer to end' : 'stopping — waiting for the installer to end'); signalled = true; ac.abort(); };
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal); process.on('SIGHUP', onSignal);   // M-2: closing the terminal (SIGHUP) cancels like Ctrl+C; run it under tmux / screen / nohup on a server

  let r = null, crashed = false;
  try {
    r = await downloader.acquire(cfg, entry, {
      signal: ac.signal,
      onProgress: (p0) => { try { say(acquireLog.acquireLogText(acquireLog.deepRedact(p0, redact))); } catch (_) {} },
    });
  } catch (e) { crashed = true; say('acquire failed: ' + String((e && e.message) || e)); }

  let st = 'missing';
  try { st = await downloader.status(cfg, entry); } catch (_) { st = 'missing'; }
  out('STATUS ' + st);
  const cancelled = !!(r && r.failed && r.failed.some((f) => f.cancelled)) || signalled;   // a handled signal always ends 130, even if the run happened to finish ready
  if (cancelled) return 130;
  if (crashed || !r || r.failed.length || st !== 'ready') return 1;
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write('install-cli: ' + String((e && e.message) || e) + '\n'); process.exitCode = 1; });
}

module.exports = { main, parseArgs };
