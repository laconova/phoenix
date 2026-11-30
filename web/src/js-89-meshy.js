      // ── Meshy image → 3D (v1.10.2 C) — paid cloud engine for the Mesh step + the Library image tile ─────────────────────────────
      // ONE shared dialog (openMeshyDialog): options, the server's price for exactly these options, the balance, Start / Cancel. Nothing is sent until Start;
      // Start posts POST /action {image_to_3d, engine:'meshy', confirmed:true, estimate}. The server re-checks everything (key, options, price, image, phone).
      // The engine choice is page state only: it never changes what the server, the agent or the auto-advance do (they stay Trellis).
      // <meshy-i2-3d-pure>
      const MESHY_REMOTE_TEXT = 'Only on the laptop: paid jobs (Meshy, fal.ai).';
      const MESHY_NOKEY_TEXT = 'Add a Meshy API key in Settings → Cloud & keys';
      const MESHY_MODELS = ['meshy-7.1', 'latest', 'meshy-7', 'meshy-6', 'meshy-6-lite'];
      function meshyEngineChoices(keyPresent, remote) {
        const trellis = { id: 'trellis', label: 'Trellis · local · free', disabled: false };
        const meshy = { id: 'meshy', label: 'Meshy · cloud · credits', disabled: false };
        if (remote) { meshy.disabled = true; meshy.title = MESHY_REMOTE_TEXT; }
        else if (!keyPresent) { meshy.disabled = true; meshy.title = MESHY_NOKEY_TEXT; }
        return [trellis, meshy];
      }
      // a remembered object -> normalized options (the same rules as providers/meshy.js normalizeImageTo3dOptions; an invalid field falls back to its default)
      function meshyDefaults(saved) {
        const src = (saved && typeof saved === 'object' && !Array.isArray(saved)) ? saved : {};
        const has = function (k) { return Object.prototype.hasOwnProperty.call(src, k) && src[k] !== undefined; };
        const model = (has('model') && typeof src.model === 'string' && /^[a-z0-9][a-z0-9.-]{0,31}$/.test(src.model)) ? src.model : 'meshy-7.1';
        const texture = (has('texture') && typeof src.texture === 'boolean') ? src.texture : true;
        const pbr = texture && has('pbr') && src.pbr === true;
        const remesh = (has('remesh') && typeof src.remesh === 'boolean') ? src.remesh : false;
        const out = { model: model, texture: texture, pbr: pbr, remesh: remesh };
        if (remesh) {
          out.topology = (has('topology') && (src.topology === 'quad' || src.topology === 'triangle')) ? src.topology : 'quad';
          out.targetPolycount = (has('targetPolycount') && typeof src.targetPolycount === 'number' && isFinite(src.targetPolycount)) ? Math.min(300000, Math.max(100, Math.round(src.targetPolycount))) : 30000;
        }
        return out;
      }
      function meshyOptsEqual(a, b) {
        if (!a || !b) return false;
        return ['model', 'texture', 'pbr', 'remesh', 'topology', 'targetPolycount'].every(function (k) { return a[k] === b[k]; });
      }
      // s = { options, estimate:{credits,known,line}|null, estimateFor:<options>|null, balance:<n>|null, keyPresent, remote, busy }
      function meshyDialogView(s) {
        s = s || {};
        const o = s.options || {};
        const est = s.estimate || null;
        const fresh = !!(est && s.estimateFor && meshyOptsEqual(o, s.estimateFor));
        let startLabel = 'Start';
        if (fresh) startLabel = (est.known === false || est.credits === null || !isFinite(est.credits)) ? 'Start · price unknown' : 'Start · ≈ ' + est.credits + ' credits';
        const balanceText = (typeof s.balance === 'number' && isFinite(s.balance)) ? 'Balance: ' + s.balance + ' credits' : 'Balance unavailable';
        let reason = '';
        if (s.remote) reason = MESHY_REMOTE_TEXT;
        else if (!s.keyPresent) reason = MESHY_NOKEY_TEXT;
        else if (s.busy) reason = 'A Meshy job is already running.';
        else if (!fresh) reason = 'Waiting for the price of these options.';
        return {
          showPbr: o.texture !== false,
          showRemeshFields: o.remesh === true,
          estimateText: fresh ? String(est.line || '') : 'Getting the price…',
          balanceText: balanceText,
          startLabel: startLabel,
          startEnabled: !reason,
          reason: reason,
        };
      }
      function meshyNewRequestId() {
        const b = new Uint8Array(16);
        crypto.getRandomValues(b);
        let s = '';
        for (let i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16);
        return s;
      }
      function meshyStartBody(image, options, estimate, requestId) {
        return { action: 'image_to_3d', input: { engine: 'meshy', image: image, options: options }, confirmed: true, estimate: { credits: estimate ? estimate.credits : null }, requestId: requestId };
      }
      // What a start answer means. A lost / unreadable answer is UNKNOWN: the server may have accepted the request and started the paid job.
      function meshyStartOutcome(httpStatus, json) {
        const isObj = !!json && typeof json === 'object' && !Array.isArray(json);
        if (httpStatus === 202 && isObj) return { kind: 'started' };
        if (httpStatus === 409 && isObj && (json.estimate_changed || json.options_changed)) return { kind: 'changed', estimate: json.estimate, options: json.options, text: typeof json.error === 'string' && json.error ? json.error : 'The price changed.' };
        if (typeof httpStatus === 'number' && httpStatus >= 400 && httpStatus < 500 && isObj && typeof json.error === 'string' && json.error) return { kind: 'refused', text: json.error };
        return { kind: 'unknown', text: 'No clear answer from Phoenix — the run may have started. Look at the progress line and the Meshy dashboard (Tasks) before you start again.' };
      }
      function meshyProgressText(pct, status) {
        const st = String(status || '').toLowerCase().replace(/_/g, ' ');
        return 'Meshy ' + Math.max(0, Math.min(100, Math.round(Number(pct) || 0))) + '% · ' + (st || 'starting');
      }
      function meshyCancellable(status) { return !status || status === 'STARTING' || status === 'PENDING'; }
      // </meshy-i2-3d-pure>
      // <meshy-i2-3d-ui>
      let meshyKeyPresent = null, meshyBalanceNow = null, meshyBusyNow = false, meshyProgressStatus = '';
      const MESHY_LAST_KEY = 'phoenix.meshyI2d.last', MESHY_ENGINE_KEY = 'phoenix.meshyI2d.engine';
      function meshyIsRemote() { return !!(window.__remoteUi && typeof window.__remoteUi.isRemote === 'function' && window.__remoteUi.isRemote()); }
      function meshyEl(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
      function meshyLoadLast() { try { return JSON.parse(localStorage.getItem(MESHY_LAST_KEY) || 'null'); } catch (_) { return null; } }
      function meshySaveLast(o) { try { localStorage.setItem(MESHY_LAST_KEY, JSON.stringify(o)); } catch (_) { /* private mode: no memory */ } }
      function meshyEngine() { try { return localStorage.getItem(MESHY_ENGINE_KEY) === 'meshy' ? 'meshy' : 'trellis'; } catch (_) { return 'trellis'; } }
      function meshyPost(url, body) {
        return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })
          .then(function (r) { return r.json().catch(function () { return null; }).then(function (j) { return { ok: r.ok, status: r.status, json: j || {}, hasJson: !!j && typeof j === 'object' }; }); });
      }
      // the image the Create view shows now (the same source the Make 3D button uses): /file?p=<rel>
      function meshyCurrentImage() {
        const im = document.getElementById('artImage');
        if (!im || !im.classList.contains('loaded') || !im.src) return '';
        try { return new URL(im.src, location.href).searchParams.get('p') || ''; } catch (_) { return ''; }
      }

      // ── the shared dialog ──
      function openMeshyDialog(o) {
        o = o || {};
        if (document.getElementById('meshy-dlg')) return;
        const image = typeof o.image === 'string' ? o.image : '';
        const remote = meshyIsRemote();
        let options = meshyDefaults(meshyLoadLast());
        let est = null, estFor = null, balance = meshyBalanceNow, imageError = '', seq = 0, starting = false, requestId = null;
        const back = meshyEl('div', 'lib-pick-backdrop');
        const box = meshyEl('div', 'meshy-dlg');
        box.id = 'meshy-dlg';
        box.setAttribute('role', 'dialog');
        box.setAttribute('aria-modal', 'true');
        box.setAttribute('aria-labelledby', 'meshy-dlg-title');
        box.setAttribute('tabindex', '-1');
        const title = meshyEl('div', 'meshy-dlg-title', 'Meshy · image → 3D'); title.id = 'meshy-dlg-title';
        box.appendChild(title);
        box.appendChild(meshyEl('div', 'meshy-dlg-sub', image ? image.split('/').pop() : 'no image'));
        if (image) box.appendChild(meshyEl('div', 'meshy-dlg-sub', 'Uploads ' + image.split('/').pop() + ' to Meshy'));
        function row(label, forId, ctl) {
          const r = meshyEl('div', 'meshy-dlg-row');
          const l = meshyEl('label', null, label); l.setAttribute('for', forId);
          r.appendChild(l); r.appendChild(ctl);
          box.appendChild(r);
          return r;
        }
        const selModel = meshyEl('select'); selModel.id = 'meshy-opt-model';
        (MESHY_MODELS.indexOf(options.model) < 0 ? [options.model].concat(MESHY_MODELS) : MESHY_MODELS).forEach(function (m) { const op = meshyEl('option', null, m); op.value = m; selModel.appendChild(op); });
        row('Model', 'meshy-opt-model', selModel);
        function toggle(id) { const t = meshyEl('input', 'toggle'); t.type = 'checkbox'; t.id = id; return t; }
        const tTex = toggle('meshy-opt-texture'), tPbr = toggle('meshy-opt-pbr'), tRem = toggle('meshy-opt-remesh');
        row('Texture', 'meshy-opt-texture', tTex);
        const rowPbr = row('PBR maps', 'meshy-opt-pbr', tPbr);
        row('Remesh', 'meshy-opt-remesh', tRem);
        const selTop = meshyEl('select'); selTop.id = 'meshy-opt-topology';
        ['quad', 'triangle'].forEach(function (v) { const op = meshyEl('option', null, v); op.value = v; selTop.appendChild(op); });
        const rowTop = row('Topology', 'meshy-opt-topology', selTop);
        const inPoly = meshyEl('input'); inPoly.type = 'number'; inPoly.id = 'meshy-opt-polycount'; inPoly.min = '100'; inPoly.max = '300000'; inPoly.step = '1000';
        const rowPoly = row('Target polycount', 'meshy-opt-polycount', inPoly);
        const estEl = meshyEl('div', 'meshy-dlg-line'); estEl.id = 'meshy-dlg-estimate'; estEl.setAttribute('role', 'status'); estEl.setAttribute('aria-live', 'polite');
        const balEl = meshyEl('div', 'meshy-dlg-line'); balEl.id = 'meshy-dlg-balance';
        const errEl = meshyEl('div', 'meshy-dlg-err'); errEl.id = 'meshy-dlg-error'; errEl.setAttribute('role', 'alert');
        box.appendChild(estEl); box.appendChild(balEl); box.appendChild(errEl);
        const bar = meshyEl('div', 'meshy-dlg-bar');
        const btnCancel = meshyEl('button', 'btn btn-secondary', 'Cancel'); btnCancel.type = 'button'; btnCancel.id = 'meshy-dlg-cancel';
        const btnStart = meshyEl('button', 'btn btn-primary', 'Start'); btnStart.type = 'button'; btnStart.id = 'meshy-dlg-start';
        bar.appendChild(btnCancel);
        if (!remote) bar.appendChild(btnStart);   // a phone sees no Start at all
        box.appendChild(bar);

        function writeControls() {
          selModel.value = options.model; tTex.checked = options.texture; tPbr.checked = options.pbr; tRem.checked = options.remesh;
          if (options.remesh) { selTop.value = options.topology; inPoly.value = options.targetPolycount; }
        }
        function readControls() {
          const raw = { model: selModel.value, texture: tTex.checked, pbr: tPbr.checked, remesh: tRem.checked };
          if (tRem.checked) { raw.topology = selTop.value; const n = parseInt(inPoly.value, 10); if (isFinite(n)) raw.targetPolycount = n; }
          options = meshyDefaults(raw);
        }
        function viewNow() { return meshyDialogView({ options: options, estimate: est, estimateFor: estFor, balance: balance, keyPresent: meshyKeyPresent === true, remote: remote, busy: meshyBusyNow }); }
        function paint() {
          const v = viewNow();
          rowPbr.hidden = !v.showPbr; rowTop.hidden = !v.showRemeshFields; rowPoly.hidden = !v.showRemeshFields;
          estEl.textContent = remote ? MESHY_REMOTE_TEXT : (imageError ? '' : v.estimateText);
          balEl.textContent = v.balanceText;
          btnStart.textContent = v.startLabel;
          const ok = v.startEnabled && !imageError && !starting && !!image;
          btnStart.disabled = !ok;
          btnStart.setAttribute('title', ok ? '' : (imageError || (!image ? 'No image to send.' : v.reason)));
          if (imageError) errEl.textContent = imageError;
        }
        function ask() {   // every change of an option asks again; an answer for older options is dropped (seq), Start waits for the current one
          const mine = ++seq;
          est = null; estFor = null; errEl.textContent = '';
          paint();
          meshyPost('/meshy-i2-3d/estimate', { options: options, image: image || undefined }).then(function (r) {
            if (mine !== seq) return;   // the options moved on: this answer is stale
            if (!r.ok) { errEl.textContent = r.json.error || 'Could not get the price — try again.'; paint(); return; }
            est = { credits: r.json.credits, known: r.json.known, line: r.json.line }; estFor = r.json.options;
            balance = typeof r.json.balance === 'number' ? r.json.balance : null; meshyKeyPresent = r.json.keyPresent === true; meshyBalanceNow = balance;
            imageError = r.json.imageError || '';
            meshyRenderEngine();
            paint();
          }, function () { if (mine === seq) { errEl.textContent = 'Could not reach Phoenix — try again.'; paint(); } });
        }
        function close() { seq++; back.remove(); box.remove(); document.removeEventListener('keydown', onKey, true); if (o.returnFocus && o.returnFocus.focus) { try { o.returnFocus.focus(); } catch (_) { /* gone */ } } }
        function onKey(e) {
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
          if (e.key !== 'Tab') return;
          const f = Array.from(box.querySelectorAll('select, input, button')).filter(function (x) { return !x.disabled && !x.closest('[hidden]'); });
          if (!f.length) return;
          const first = f[0], last = f[f.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
        [selModel, tTex, tPbr, tRem, selTop].forEach(function (c) { c.addEventListener('change', function () { readControls(); writeControls(); ask(); }); });
        inPoly.addEventListener('input', function () { readControls(); seq++; est = null; estFor = null; paint(); });   // typing: the old price is void at once, the new one is asked for when the field is left
        inPoly.addEventListener('change', function () { readControls(); writeControls(); ask(); });
        btnCancel.addEventListener('click', close);
        back.addEventListener('click', close);
        btnStart.addEventListener('click', function () {
          if (!viewNow().startEnabled || starting || !image) return;
          starting = true; paint();
          if (!requestId) requestId = meshyNewRequestId();
          function handle(oc, r) {
            if (oc.kind !== 'unknown') requestId = null;   // a new id only after a clear answer; after an unknown one the SAME id is reused
            if (oc.kind === 'started') {
              starting = false;
              meshySaveLast(estFor);
              meshyBusyNow = true;
              meshyShowProgress(0, 'STARTING');
              const line = est && est.line ? est.line : 'Meshy';
              close();
              if (typeof appendBubble === 'function') appendBubble('phoenix', 'Meshy is making a 3D model from ' + image.split('/').pop() + ' (' + line + '). You can keep working; the result lands in the Library.');
              return;
            }
            if (oc.kind === 'changed') {   // the server's price or options differ from what was shown: show them, confirm again
              starting = false;
              if (oc.options) { options = meshyDefaults(oc.options); writeControls(); }
              if (oc.estimate) { est = oc.estimate; estFor = oc.options || options; }
              errEl.textContent = oc.text + ' Check it and press Start again.';
              paint();
              return;
            }
            if (oc.kind === 'refused') {
              starting = false;
              errEl.textContent = oc.text;
              if (r && r.status === 409 && /BUSY/.test(oc.text)) meshyBusyNow = true;
              paint();
              return;
            }
            // kind === 'unknown': the answer got lost or is unreadable — the run MAY have started. Start stays disabled until Phoenix says whether a job runs.
            errEl.textContent = oc.text;
            paint();
            fetch('/meshy-i2-3d/status').then(function (x) { return x.json(); }).then(function (st) {
              starting = false;
              if (st && st.running) { meshyBusyNow = true; meshyShowProgress(st.pct, st.status); errEl.textContent = 'A Meshy run is in progress (see the progress line) — the start did go through.'; }
              paint();
            }, function () { errEl.textContent = 'Phoenix could not check — look at the progress line / Meshy dashboard before starting again; reopening the dialog is the way back.'; paint(); });   // Start stays disabled
          }
          meshyPost('/action', meshyStartBody(image, estFor, est, requestId)).then(function (r) { handle(meshyStartOutcome(r.status, r.hasJson ? r.json : null), r); }, function () { handle(meshyStartOutcome(null, null), null); });
        });
        document.body.appendChild(back); document.body.appendChild(box);
        document.addEventListener('keydown', onKey, true);
        writeControls(); paint(); ask();
        box.focus();
      }

      // ── the engine choice in the Mesh step (page state only) ──
      function meshyRenderEngine() {
        const host = document.getElementById('mesh-engine');
        if (!host) return;
        const remote = meshyIsRemote();
        const choices = meshyEngineChoices(meshyKeyPresent === true, remote);
        let cur = meshyEngine();
        const c = choices.find(function (x) { return x.id === cur; });
        if (!c || c.disabled) cur = 'trellis';
        host.textContent = '';
        choices.forEach(function (ch) {
          const b = meshyEl('button', 'btn btn-ghost btn-sm', ch.label);
          b.type = 'button'; b.setAttribute('data-engine', ch.id);
          b.setAttribute('aria-pressed', ch.id === cur ? 'true' : 'false');
          if (ch.disabled) { b.disabled = true; b.setAttribute('title', ch.title || ''); }
          else b.addEventListener('click', function () { try { localStorage.setItem(MESHY_ENGINE_KEY, ch.id); } catch (_) { /* no memory */ } meshyRenderEngine(); });
          host.appendChild(b);
        });
        const note = document.getElementById('mesh-engine-note');
        if (note) note.textContent = remote ? MESHY_REMOTE_TEXT : (cur === 'meshy' ? 'Meshy runs in the cloud and spends credits. You see the price and confirm it first.' : '');
      }
      // With Meshy chosen, Make 3D and Regenerate mesh open the dialog instead of posting image_to_3d (capture phase: this runs before the Trellis handlers and stops the click).
      function meshyIntercept(containerId, action) {
        const host = document.getElementById(containerId);
        if (!host) return;
        host.addEventListener('click', function (e) {
          const btn = e.target && e.target.closest ? e.target.closest('.art-btn') : null;
          if (!btn || btn.dataset.action !== action) return;
          if (meshyEngine() !== 'meshy' || meshyKeyPresent !== true || meshyIsRemote()) return;
          e.preventDefault(); e.stopPropagation();
          openMeshyDialog({ image: meshyCurrentImage(), origin: 'mesh', returnFocus: btn });
        }, true);
      }

      // ── progress line (one line, updated in place) + cancel ──
      function meshyShowProgress(pct, status) {
        const line = document.getElementById('meshy-progress');
        if (!line) return;
        meshyProgressStatus = String(status || '');
        line.hidden = false;
        document.getElementById('meshy-progress-text').textContent = meshyProgressText(pct, status);
        const cb = document.getElementById('meshy-progress-cancel');
        const can = meshyCancellable(meshyProgressStatus);
        cb.disabled = !can;
        cb.setAttribute('title', can ? 'Cancel — nothing is charged if Meshy has not started' : 'Meshy cannot stop a task that already started — it finishes and is charged.');
      }
      function meshyHideProgress() { const line = document.getElementById('meshy-progress'); if (line) line.hidden = true; meshyBusyNow = false; }
      function meshyOnEvent(obj) {
        if (!obj || obj.kind !== 'meshy-i2-3d') return;
        if (obj.phase === 'progress') { meshyBusyNow = true; meshyShowProgress(obj.pct, obj.status); return; }
        if (obj.phase === 'done') { meshyHideProgress(); meshyRefreshKey(); }
      }
      function meshyRefreshKey() {
        return meshyPost('/meshy-i2-3d/estimate', { options: {} }).then(function (r) {
          if (r.ok) { meshyKeyPresent = r.json.keyPresent === true; meshyBalanceNow = typeof r.json.balance === 'number' ? r.json.balance : null; }
          meshyRenderEngine();
        }, function () { /* offline: the choice stays as it was */ });
      }
      (function meshyInit() {
        if (!document.getElementById('mesh-engine')) return;   // not the Phoenix page (a test harness): nothing to wire, and no window.__meshyI2d (the Library tile action needs it)
        window.__meshyI2d = { onEvent: meshyOnEvent, open: openMeshyDialog, refresh: meshyRefreshKey };
        const cb = document.getElementById('meshy-progress-cancel');
        if (cb) cb.addEventListener('click', function () {
          meshyPost('/meshy-i2-3d/cancel', {}).then(function (r) {
            const t = document.getElementById('meshy-progress-text');
            if (t && r.json && r.json.text) t.textContent = r.json.text;
          }, function () { /* the status line stays */ });
        });
        meshyIntercept('image-actions', 'make-3d');
        meshyIntercept('mesh-actions', 'regen-mesh');
        meshyRenderEngine();
        Promise.resolve().then(function () {   // after the rest of the page script ran (the phone check lives in a later part)
          if (window.__remoteUi && typeof window.__remoteUi.identity === 'function') { try { window.__remoteUi.identity().then(meshyRenderEngine, function () {}); } catch (_) { /* no identity */ } }
          meshyRefreshKey();
          fetch('/meshy-i2-3d/status').then(function (r) { return r.json(); }).then(function (s) { if (s && s.running) { meshyBusyNow = true; meshyShowProgress(s.pct, s.status); } }, function () { /* offline */ });
        });
        window.addEventListener('focus', function () { meshyRefreshKey(); });
      })();
      // </meshy-i2-3d-ui>
