      // <v1102-markbtn>
      // L2 / L3: which buttons the content-marking row shows, and its own hint. Pure: a view + "an install is running" in, booleans / text out.
      function markButtons(v, installing) {
        const none = { install: false, cancel: false, remove: false };
        if (!v || v.mode === 'rig') return none;
        if (installing) return { install: false, cancel: true, remove: false };
        const owned = v.owned === true;
        if (v.state === 'ready' && owned) return { install: false, cancel: false, remove: true };
        return { install: true, cancel: false, remove: owned };
      }
      function sectionHint(v) {
        if (!v || !v.hint || v.installing) return '';
        return v.mode === 'rig' ? 'Outputs are signed but not watermarked yet — the mark server has no ready engine.' : 'Outputs are signed but not watermarked yet — press Install below.';
      }
      // </v1102-markbtn>
      // ── Settings -> Content marking (Art. 50 M2b) ────────────────────────────────────────────────────────────────
      // makeMarkingSettings(deps) draws the "Content marking" pane from the /config `marking` view: the state line, Install / Cancel / Remove, the device
      // (CPU default, GPU after the GPU build is installed), where marking runs (this PC or a mark server) and the install folder. Nothing installs unless the
      // user presses Install. Mode / url / root / CPU save on change (text on Enter / leaving the field), like the voice pane. All text via textContent.
      // deps: { document, fetch, flash? } - no native dialog: Remove and the GPU question are inline rows.
      function makeMarkingSettings(deps) {
        const d = deps.document, $ = function (id) { return d.getElementById(id); };
        const STEPS = 6;
        let view = null, installing = false, gpuRow = null, rmRow = null, clRow = null, staleFile = null, staleSuspect = false, retryPending = false, logOpen = false;
        function showErr(msg) { const e = $('mk-err'); if (!e) return; e.textContent = msg || ''; e.hidden = !msg; }
        function setProgress(t) { const p = $('mk-progress'); if (!p) return; p.textContent = t || ''; p.hidden = !t; }
        function dropRow(row) { if (row && row.parentNode) row.parentNode.removeChild(row); }
        // an inline question row: <div data-inline=kind role=group> <p>text</p> [ok] [cancel] </div>
        function inlineRow(kind, label, text, okText, okClass, noText, noClass) {
          const row = d.createElement('div'); row.setAttribute('data-inline', kind); row.setAttribute('role', 'group'); row.setAttribute('aria-label', label);
          const t = d.createElement('p'); t.textContent = text; row.appendChild(t);
          const mk = function (act, txt, cls) { const b = d.createElement('button'); b.type = 'button'; b.setAttribute('type', 'button'); b.className = cls; b.setAttribute('data-inline-act', act); b.textContent = txt; row.appendChild(b); return b; };
          return { row: row, ok: mk('ok', okText, okClass), cancel: mk('cancel', noText, noClass) };
        }
        function sizeOf(v, dev) { const s = v && v.sizes ? v.sizes : {}; const n = dev === 'cuda' ? s.cuda : s.cpu; return typeof n === 'number' ? n : (dev === 'cuda' ? 6 : 2); }
        function diskLine(v) {
          const free = (typeof v.freeGb === 'number') ? (v.freeGb + ' GB') : 'unknown';
          return 'Needs about ' + sizeOf(v, v.device) + ' GB here. Free on this drive: ' + free + '. ' + (v.licence ? 'Licence: ' + v.licence + '.' : '');
        }
        function render(v) {
          if (!v) return;
          view = v; installing = v.installing === true;
          const rig = v.mode === 'rig';
          const st = $('mk-state'), hint = $('mk-hint'), mode = $('mk-mode'), url = $('mk-url'), dev = $('mk-device'), root = $('mk-root'), dk = $('mk-disk');
          const inst = $('mk-install'), can = $('mk-cancel'), rm = $('mk-remove');
          if (st) { st.textContent = v.text || ''; st.setAttribute('data-state', v.state || ''); }
          if (hint) { const ht = sectionHint(v); hint.textContent = ht; hint.hidden = !ht; }   // L3: the section's own text (the global HINT stays for chat / notices)
          if (mode) mode.value = rig ? 'rig' : 'local';
          if (url) { if (d.activeElement !== url) url.value = v.url || ''; }
          if (dev) dev.value = v.device === 'cuda' ? 'cuda' : 'cpu';
          if (root) { if (d.activeElement !== root) root.value = v.root || ''; }
          if (dk) dk.textContent = diskLine(v);
          const row = function (id, hide) { const r = $(id); if (r) r.hidden = hide; };
          row('mk-url-row', !rig); row('mk-device-row', rig); row('mk-root-row', rig); row('mk-actions-row', rig && !installing);
          const devNow = dev ? dev.value : v.device;
          const bt = markButtons(v, installing);   // L2: a ready engine offers Remove only
          if (inst) { inst.textContent = 'Install (≈ ' + sizeOf(v, devNow) + ' GB download)'; inst.disabled = installing; inst.hidden = !bt.install; }
          if (can) can.hidden = !bt.cancel;
          if (rm) rm.hidden = !bt.remove;
          { const cl = $('mk-clear-lock-row'), clt = $('mk-clear-lock-text');   // M3b: an interrupted install left a lock (or its reclaim mutex) behind
            const sl = v.staleLock && typeof v.staleLock.file === 'string' && !installing && !rig ? v.staleLock : null;
            staleFile = sl ? sl.file : null; staleSuspect = !!(sl && sl.suspect === true);
            if (cl) cl.hidden = !sl;
            if (clt) clt.textContent = sl ? (sl.suspect === true ? 'An install lock of a running process (pid ' + sl.pid + ') from before a restart blocks Install: ' + sl.file : 'An interrupted install left a lock file behind: ' + sl.file) : '';
            if (!sl) { dropRow(clRow); clRow = null; } }
          if (!installing) setProgress('');
          if (mode) mode.disabled = installing;
          if (dev) dev.disabled = installing;
          if (root) root.disabled = installing;
        }
        // the server measures free space off the request: an "unknown" figure is asked for once more shortly after
        function retryIfUnknown(v) {
          if (v && v.mode !== 'rig' && v.freeGb == null && !retryPending && typeof setTimeout === 'function') { retryPending = true; setTimeout(function () { retryPending = false; load(true); }, 700); }
        }
        // one read-only health check of the mark server (rig mode with a URL): render its answer; a failed / non-ok probe keeps the view as it is
        async function probeRig(m) {
          if (!(m && m.mode === 'rig' && m.url) || installing) return;
          try { const pr = await deps.fetch('/marking/status?probe=1'); if (pr && pr.ok !== false) { const pv = await pr.json(); if (pv) render(pv); } } catch (_) {}
        }
        async function post(body) {
          try {
            const r = await deps.fetch('/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ marking: body }) });
            let j = {}; try { j = await r.json(); } catch (_) {}
            if (r && r.ok === false) { showErr((j && j.error ? j.error : 'The server refused the content marking settings (' + r.status + ').') + ' — not saved.'); await load(true); return false; }
            showErr('');
            if (deps.flash) deps.flash();   // the Settings header's "Saved"
            if (j && j.marking) { render(j.marking); retryIfUnknown(j.marking); await probeRig(j.marking); }
            return true;
          } catch (_) { showErr('Could not reach Phoenix — not saved.'); return false; }
        }
        async function load(isRetry) {
          try {
            const r = await deps.fetch('/config'); if (r && r.ok === false) return; const c = await r.json();
            if (c && c.marking) {
              render(c.marking);
              if (!isRetry) retryIfUnknown(c.marking);
              await probeRig(c.marking);
            }
          } catch (_) {}
        }
        async function install(device) {
          showErr(''); dropRow(gpuRow); gpuRow = null;
          try {
            const r = await deps.fetch('/marking/install', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device: device }) });
            let j = {}; try { j = await r.json(); } catch (_) {}
            if (r && r.ok === false) {
              showErr((j && j.error) || ('The install could not start (' + r.status + ').'));
              if (j && j.code === 'NO_CUDA') { const dev = $('mk-device'); if (dev) dev.value = 'cpu'; }   // the server refused the GPU: nothing changed, the select goes back to CPU
              return false;
            }
            installing = true; setProgress('Starting…');
            const st = $('mk-state'); if (st) st.textContent = 'Installing…';
            const inst = $('mk-install'), can = $('mk-cancel'); if (inst) inst.disabled = true; if (can) can.hidden = false;
            await load(true);
            return true;
          } catch (_) { showErr('Could not reach Phoenix — the install did not start.'); return false; }
        }
        async function showLog() {
          const pre = $('mk-log'); if (!pre) return;
          try {
            const r = await deps.fetch('/workflows/acquire-log?id=mark-engine'); const j = await r.json();
            pre.textContent = (j && Array.isArray(j.lines) && j.lines.length) ? j.lines.join('\n') : 'No install log yet.';
          } catch (_) { pre.textContent = 'Could not read the log.'; }
        }
        // the SSE acquire-progress events of id "mark-engine" (js-70)
        function onAcquire(evt) {
          if (!evt) return;
          const nm = (evt.step && evt.step.name) || '';
          if (!evt.step && (evt.phase === 'complete' || evt.phase === 'failed' || evt.phase === 'cancelled')) {
            installing = false; setProgress('');
            if (evt.phase === 'failed') showErr('Install failed' + (evt.error ? ': ' + evt.error : '') + '. Install again to repair it.');
            else if (evt.phase === 'cancelled') showErr('Install cancelled. Install again to finish it.');
            else {
              showErr('');
              const w = evt.summary && evt.summary.warnings && evt.summary.warnings.length ? evt.summary.warnings.join(' · ') : '';
              if (w) showErr(w);
            }
            load(true);
            if (logOpen) showLog();
            return;
          }
          installing = true;
          const order = ['venv', 'torch', 'pip', 'checkout', 'warmup', 'offline'];
          const n = order.indexOf(nm) + 1;
          if (evt.phase === 'step-start') { setProgress((nm ? nm + (n ? ' (step ' + n + ' of ' + STEPS + ')' : '') : '') + '…'); const st = $('mk-state'); if (st && nm) st.textContent = 'Installing… (' + nm + (n ? ', step ' + n + ' of ' + STEPS : '') + ')'; }
          else if (evt.phase === 'line') setProgress((nm ? nm + ': ' : '') + String(evt.line || '').slice(0, 120));
          else if (evt.phase === 'warn') setProgress(String(evt.warning || '').slice(0, 160));
          else if (evt.phase === 'error') setProgress(nm + ' failed');
          const can = $('mk-cancel'); if (can) can.hidden = false;
          const inst = $('mk-install'); if (inst) inst.disabled = true;
          if (logOpen) showLog();
        }
        // M3b: "Check a file": the file is POSTed as the raw body; the answer's lines are shown one per row (textContent only)
        function showCheck(lines) {
          const out = $('mk-check-out'); if (!out) return;
          out.textContent = '';
          (Array.isArray(lines) ? lines : [lines]).forEach(function (t) { const r = d.createElement('div'); r.textContent = String(t); out.appendChild(r); });
        }
        async function checkFile(f) {
          if (!f) return;
          showCheck('Checking ' + f.name + '…');
          try {
            const r = await deps.fetch('/marking/check?name=' + encodeURIComponent(f.name), { method: 'POST', body: f });
            let j = null; try { j = await r.json(); } catch (_) {}
            if (r && r.ok === false) showCheck((j && j.error) ? j.error : 'Could not check the file (' + r.status + ').');
            else showCheck(j && Array.isArray(j.lines) && j.lines.length ? j.lines : 'No answer for this file.');
          } catch (_) { showCheck('Could not reach Phoenix — the file was not checked.'); }
        }
        function wire() {
          const mode = $('mk-mode'), url = $('mk-url'), dev = $('mk-device'), root = $('mk-root'), inst = $('mk-install'), can = $('mk-cancel'), rm = $('mk-remove'), lg = $('mk-log-btn');
          if (mode) mode.addEventListener('change', function () { post({ mode: mode.value }); });
          if (url) {
            const saveUrl = function () { if (view && url.value.trim() === (view.url || '')) return; post({ url: url.value }); };
            url.addEventListener('change', saveUrl);
            url.addEventListener('keydown', function (e) { if (e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); saveUrl(); } });
          }
          if (root) {
            const saveRoot = function () { if (view && root.value.trim() === (view.root || '')) return; post({ root: root.value }); };
            root.addEventListener('change', saveRoot);
            root.addEventListener('keydown', function (e) { if (e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); saveRoot(); } });
          }
          if (dev) dev.addEventListener('change', function () {
            dropRow(gpuRow); gpuRow = null; showErr('');
            if (dev.value === 'cpu') { post({ device: 'cpu' }); return; }   // CPU needs no reinstall: saves at once
            if (view && view.installedDevice === 'cuda') { post({ device: 'cuda' }); return; }
            // GPU while the installed build is CPU (or nothing is installed): NOT saved. Ask for the GPU build.
            const ir = inlineRow('marking-gpu', 'GPU build', 'GPU needs the GPU build (≈ ' + sizeOf(view, 'cuda') + ' GB download). Install it?', 'Install GPU build', 'btn btn-primary btn-sm', 'Keep CPU', 'btn btn-secondary btn-sm');
            const host = dev.parentNode;
            if (host && host.parentNode) host.parentNode.insertBefore(ir.row, host.nextSibling || null);
            gpuRow = ir.row;
            ir.cancel.addEventListener('click', function () { dropRow(ir.row); gpuRow = null; dev.value = 'cpu'; });
            ir.ok.addEventListener('click', function () { dropRow(ir.row); gpuRow = null; install('cuda'); });
          });
          if (inst) inst.addEventListener('click', function () { install(dev && dev.value === 'cuda' ? 'cuda' : 'cpu'); });
          if (can) can.addEventListener('click', async function () {
            try { await deps.fetch('/marking/install/cancel', { method: 'POST' }); } catch (_) {}   // the mark install has its own runner (not the generation slot)
          });
          if (rm) rm.addEventListener('click', function () {
            dropRow(rmRow); rmRow = null;
            const ir = inlineRow('marking-remove', 'Remove content marking', 'Phoenix moves the engine into a trash folder inside the install folder. Nothing is deleted — empty that folder to free the space. Outputs are then signed but not watermarked.', 'Remove', 'btn btn-danger btn-sm', 'Keep it', 'btn btn-secondary btn-sm');
            const host = rm.parentNode;
            if (host && host.parentNode) host.parentNode.insertBefore(ir.row, host.nextSibling || null);
            rmRow = ir.row;
            ir.cancel.addEventListener('click', function () { dropRow(ir.row); rmRow = null; });
            ir.ok.addEventListener('click', async function () {
              dropRow(ir.row); rmRow = null; showErr('');
              try {
                const r = await deps.fetch('/marking/uninstall', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }) });
                let j = {}; try { j = await r.json(); } catch (_) {}
                if (r && r.ok === false) showErr((j && j.error) || ('Remove failed (' + r.status + ').'));
                else if (j && j.trash) setProgress('Moved to ' + j.trash + '. Delete it there to free the space.');
              } catch (_) { showErr('Could not reach Phoenix — nothing was removed.'); }
              await load(true);
            });
          });
          { const cb = $('mk-check-btn'), cf = $('mk-check-file'), crow = $('mk-check-row');
            if (cb && cf) cb.addEventListener('click', function () { cf.click(); });
            if (cf) cf.addEventListener('change', function () { const f = cf.files && cf.files[0]; if (f) checkFile(f); try { cf.value = ''; } catch (_) {} });
            if (crow) {
              crow.addEventListener('dragover', function (e) { if (e && e.dataTransfer && Array.prototype.indexOf.call(e.dataTransfer.types || [], 'Files') >= 0) { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); } });
              crow.addEventListener('drop', function (e) {
                if (!e || !e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
                if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation();
                checkFile(e.dataTransfer.files[0]);
              });
            } }
          { const cl = $('mk-clear-lock');
            if (cl) cl.addEventListener('click', function () {
              dropRow(clRow); clRow = null;
              if (!staleFile) return;
              const file = staleFile, suspect = staleSuspect;
              const ir = inlineRow('marking-clear-lock', 'Clear install lock', 'Remove ' + file + '? Only do this when no install is running on any computer that uses this folder.' + (suspect ? ' Only remove it if no install is running.' : ''), 'Remove the lock', 'btn btn-danger btn-sm', 'Keep it', 'btn btn-secondary btn-sm');
              const host = $('mk-clear-lock-row');
              if (host && host.parentNode) host.parentNode.insertBefore(ir.row, host.nextSibling || null);
              clRow = ir.row;
              ir.cancel.addEventListener('click', function () { dropRow(ir.row); clRow = null; });
              ir.ok.addEventListener('click', async function () {
                dropRow(ir.row); clRow = null; showErr('');
                try {
                  const r = await deps.fetch('/marking/clear-lock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(suspect ? { confirm: true, file: file, force: true } : { confirm: true, file: file }) });
                  let j = {}; try { j = await r.json(); } catch (_) {}
                  if (r && r.ok === false) showErr((j && j.error) || ('Could not remove the lock (' + r.status + ').'));
                } catch (_) { showErr('Could not reach Phoenix — nothing was removed.'); }
                await load(true);
              });
            }); }
          if (lg) lg.addEventListener('click', function () {
            const pre = $('mk-log'); if (!pre) return;
            logOpen = pre.hidden; pre.hidden = !logOpen;
            lg.textContent = logOpen ? 'Hide log' : 'Show log';
            if (logOpen) showLog();
          });
        }
        return { render: render, load: load, wire: wire, onAcquire: onAcquire, install: install, post: post };
      }
      // M3b: the Library's "not marked" badge + Mark again. markState(rec): 'unknown' (an old output without a marked flag: never shown as not marked) | 'marked' | 'not-marked'
      // | 'audio-not-marked' (video: watermark + signature in place, the audio track could not carry its mark) | 'too-quiet' (audio file: signed, too quiet to watermark; Mark again would loop).
      // wmAudio 'silent' / 'audioseal' / absent all count as marked.
      function markState(rec) {
        const m = rec && typeof rec === 'object' ? rec.marked : null;
        if (!m || typeof m !== 'object') return 'unknown';
        if (m.c2pa === true && m.wm === 'none' && m.wmWeak === true) return 'too-quiet';
        const engine = m.wm === 'trustmark' || m.wm === 'videoseal' || m.wm === 'audioseal';
        if (m.c2pa === true && engine && m.wmAudio === 'none') return 'audio-not-marked';
        return m.c2pa === true && typeof m.wm === 'string' && m.wm !== 'none' ? 'marked' : 'not-marked';
      }
      // POST /marking/mark-again { path } -> { ok, status, json }; never throws. ok = the server marked it (HTTP 200 and json.ok === true).
      async function markAgain(p, fetchFn) {
        const f = typeof fetchFn === 'function' ? fetchFn : (typeof fetch === 'function' ? fetch : null);
        try {
          const r = await f('/marking/mark-again', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p }) });
          let j = null; try { j = await r.json(); } catch (_) { j = null; }
          return { ok: !!r && r.ok !== false && !!j && j.ok === true, status: r ? r.status : 0, json: j };
        } catch (_) { return { ok: false, status: 0, json: null }; }
      }
      // the text a failed Mark again shows: the server's own error, else the first marking error, else a plain sentence
      function markAgainError(r) {
        const j = r && r.json;
        if (j && typeof j.error === 'string' && j.error) return j.error;
        if (j && Array.isArray(j.errors) && j.errors[0] && j.errors[0].message) return String(j.errors[0].message);
        return r && r.status === 0 ? 'Could not reach Phoenix.' : 'Marking did not work.';
      }
      if (typeof window !== 'undefined') { window.markState = markState; window.markAgain = markAgain; window.markAgainError = markAgainError; }
      if (typeof module !== 'undefined' && module && module.exports) { module.exports.markState = markState; module.exports.markAgain = markAgain; module.exports.markAgainError = markAgainError; }
      if (typeof window !== 'undefined' && document.getElementById('mk-state')) {
        window.__markingUi = makeMarkingSettings({ document: document, fetch: function () { return fetch.apply(null, arguments); },
          flash: function () { if (typeof flashSettingsSaved === 'function') flashSettingsSaved(); } });
        window.__markingUi.wire();
      }
