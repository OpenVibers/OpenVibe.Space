/* The space editor (server/spaces/render.js editorPage): files in tabs (CodeMirror when it loaded, a textarea when not),
   a live preview in a sandboxed frame (an opaque origin: the space's code never touches openvibe.space), the preview's
   SDK calls run through this page as the signed-in maker (POST /spaces/:slug/preview), AI changes (POST, then poll
   GET /spaces/:slug/ai), settings, publishing and deleting. Every call carries the form token in X-CSRF-Token.
   A guest draft (openvibe.website) is edited the same way: its calls go to the draft's own address and carry the
   secret from the link (X-Space-Key); it has no Publish button. */
(function () {
  'use strict';
  var boot = JSON.parse(document.getElementById('sp-boot').textContent);
  var space = boot.space;
  var guest = boot.guest || null;
  var files = boot.files.map(function (f) { return { path: f.path, content: f.content }; });
  var current = files.some(function (f) { return f.path === 'index.html'; }) ? 'index.html' : (files[0] && files[0].path);
  var dirty = false;
  var $ = function (id) { return document.getElementById(id); };
  var statusEl = $('ed-status'), frame = $('ed-frame'), tabs = $('ed-tabs'), area = $('ed-code');
  var base = boot.base || ('/spaces/' + encodeURIComponent(space.slug));

  function status(text, kind) { statusEl.textContent = text || ''; statusEl.dataset.kind = kind || ''; }
  function call(method, path, body) {
    // A guest draft is edited with its secret: the link's key rides along with every call.
    var headers = { 'Content-Type': 'application/json', 'X-CSRF-Token': boot.csrf };
    if (guest) headers['X-Space-Key'] = guest.key;
    return fetch(base + path, { method: method, credentials: 'same-origin', headers: headers, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error((j.error && j.error.message) || ('Request failed (' + r.status + ')')); e.code = j.error && j.error.code; e.status = r.status; throw e; }
        return j;
      }); });
  }

  // ── Memory (what the space keeps): forget one fact, or everything ──
  var memory = $('ed-memory');
  if (memory) memory.addEventListener('click', function (e) {
    var one = e.target.closest('[data-forget]'), all = e.target.closest('[data-forget-all]');
    if (!one && !all) return;
    var btn = one || all;
    btn.disabled = true;
    call('POST', '/memory/forget', all ? { all: true } : { key: one.getAttribute('data-forget') }).then(function () {
      if (all) memory.querySelectorAll('li').forEach(function (li) { li.remove(); });
      else one.closest('li').remove();
      status(all ? 'Forgot everything the space kept.' : 'Forgot it.', 'ok');
    }).catch(function (err) { btn.disabled = false; status(err.message, 'error'); });
  });

  // ── Your agent's change waiting for your OK: Apply (the editor reloads with it) or Discard ──
  var props = $('ed-proposals');
  if (props) props.addEventListener('click', function (e) {
    var apply = e.target.closest('[data-apply]'), discard = e.target.closest('[data-discard]');
    if (!apply && !discard) return;
    if (apply && dirty && !window.confirm('You have unsaved changes; applying replaces them. Apply anyway?')) return;
    var btn = apply || discard, id = btn.getAttribute(apply ? 'data-apply' : 'data-discard');
    btn.disabled = true;
    call('POST', '/proposals/' + encodeURIComponent(id) + (apply ? '/apply' : '/discard')).then(function () {
      if (apply) { dirty = false; window.location.reload(); return; }
      var li = btn.closest('li'); if (li) li.remove();
      if (!props.querySelector('li')) props.remove();
      status('Discarded your agent\'s change', 'ok');
    }).catch(function (err) { btn.disabled = false; status(err.message, 'error'); });
  });

  // ── Versions: Restore undoes to one (the undo is a version too), then the editor reloads with those files ──
  var versionsEl = $('ed-versions');
  if (versionsEl) versionsEl.addEventListener('click', function (e) {
    var view = e.target.closest('[data-view]');
    if (view) { travel(Number(view.getAttribute('data-view'))); return; }
    var btn = e.target.closest('[data-restore]');
    if (!btn) return;
    if (dirty && !window.confirm('You have unsaved changes; restoring replaces them. Restore anyway?')) return;
    btn.disabled = true;
    call('POST', '/versions/' + encodeURIComponent(btn.getAttribute('data-restore')) + '/restore').then(function () {
      dirty = false;
      window.location.reload();
    }).catch(function (err) { btn.disabled = false; status(err.message, 'error'); });
  });

  // ── The code editor ──
  var cm = null;
  function modeOf(path) { return /\.css$/i.test(path) ? 'css' : /\.(m?js|json)$/i.test(path) ? 'javascript' : 'htmlmixed'; }
  if (window.CodeMirror) {
    cm = window.CodeMirror.fromTextArea(area, { lineNumbers: true, lineWrapping: true, tabSize: 2, indentUnit: 2, mode: 'htmlmixed', extraKeys: { 'Ctrl-S': function () { save(); }, 'Cmd-S': function () { save(); } } });
    cm.on('change', function (_, ch) { if (ch.origin !== 'setValue') edited(); });
  } else {
    area.addEventListener('input', edited);
  }
  function getText() { return cm ? cm.getValue() : area.value; }
  function setText(t, path) { if (cm) { cm.setOption('mode', modeOf(path)); cm.setValue(t); cm.clearHistory(); } else area.value = t; }
  function fileOf(path) { return files.find(function (f) { return f.path === path; }); }
  function stash() { var f = fileOf(current); if (f) f.content = getText(); }

  // Tabs: index.html, then the other top-level files, then folders (functions/…), each by name.
  function tabRank(p) { return p === 'index.html' ? 0 : p.indexOf('/') < 0 ? 1 : 2; }
  function renderTabs() {
    tabs.replaceChildren();
    files.slice().sort(function (a, b) { return tabRank(a.path) - tabRank(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0); }).forEach(function (f) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'sp-ed-tab'; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', f.path === current ? 'true' : 'false');
      b.append(f.path);
      if (f.path !== 'index.html') {
        var x = document.createElement('span'); x.className = 'sp-ed-x'; x.textContent = '×'; x.title = 'Delete ' + f.path; x.setAttribute('role', 'button'); x.setAttribute('aria-label', 'Delete ' + f.path);
        x.addEventListener('click', function (e) { e.stopPropagation(); if (!confirm('Delete ' + f.path + '?')) return; stash(); files = files.filter(function (o) { return o !== f; }); if (current === f.path) open('index.html'); else renderTabs(); edited(); });
        b.append(x);
      }
      b.addEventListener('click', function () { open(f.path); });
      tabs.append(b);
    });
    var add = document.createElement('button');
    add.type = 'button'; add.className = 'sp-ed-tab'; add.textContent = '+ File'; add.title = 'Add a file';
    add.addEventListener('click', function () {
      var name = (prompt('File name (for example style.css or game.js)') || '').trim().replace(/^\/+/, '');
      if (!name) return;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*){0,3}$/.test(name)) { alert('Use letters, digits, ".", "-" and "_" (up to four folders).'); return; }
      if (fileOf(name)) { open(name); return; }
      stash(); files.push({ path: name, content: '' }); open(name); edited();
    });
    tabs.append(add);
  }
  function open(path) { stash(); current = path; var f = fileOf(path); setText(f ? f.content : '', path); renderTabs(); if (cm) cm.focus(); }

  // ── The preview ──
  var runTimer = null;
  function edited() { dirty = true; status('Unsaved changes'); clearTimeout(runTimer); runTimer = setTimeout(run, 1200); }
  /** index.html with the space's own scripts and stylesheets inlined (a srcdoc frame has no address to load them from). */
  function previewDoc() { stash(); return docOf(files); }
  function docOf(list) {
    var fileOf = function (p) { for (var i = 0; i < list.length; i++) if (list[i].path === p) return list[i]; return null; };
    var index = (fileOf('index.html') || { content: '' }).content;
    var esc = function (s) { return s.replace(/<\/(script)/gi, '<\\/$1'); };
    return index
      .replace(/<script([^>]*?)\ssrc=["']\.?\/?([^"':]+)["']([^>]*)>\s*<\/script>/gi, function (m, a, src, b) {
        var f = fileOf(src); return f ? '<script' + a + b + '>' + esc(f.content) + '</script>' : m;
      })
      .replace(/<link([^>]*?)\shref=["']\.?\/?([^"':]+\.css)["']([^>]*)>/gi, function (m, a, href, b) {
        var f = fileOf(href); return f && /stylesheet/i.test(a + b) ? '<style>' + f.content + '</style>' : m;
      });
  }
  function run() { endTravel(); frame.srcdoc = previewDoc(); }

  // ── Time travel (plan §AD.15: "scrub a space back to any day and see what it said then") ──
  // A version's files in the preview, nothing changed: older and newer step through the versions, Back to now returns,
  // Restore this makes it the space's files (a version too).
  var travelBar = null, travelN = 0;
  function versionNs() { return versionsEl ? Array.prototype.map.call(versionsEl.querySelectorAll('li[data-n]'), function (li) { return Number(li.getAttribute('data-n')); }) : []; }
  function endTravel() { if (travelBar) { travelBar.remove(); travelBar = null; } travelN = 0; }
  function travel(n) {
    var ns = versionNs(); if (!ns.length) return;
    if (n === ns[0]) { endTravel(); frame.srcdoc = previewDoc(); status('Back to now'); return; }
    status('Opening version ' + n + '…');
    call('POST', '/versions/' + encodeURIComponent(String(n)) + '/view').then(function (v) {
      travelN = v.n;
      frame.srcdoc = docOf(Array.isArray(v.files) ? v.files : []);
      if (!travelBar) {
        travelBar = document.createElement('div'); travelBar.className = 'sp-ed-travel'; travelBar.setAttribute('role', 'status');
        frame.parentNode.insertBefore(travelBar, frame);
        travelBar.addEventListener('click', function (e) {
          var b = e.target.closest('button'); if (!b) return;
          var list = versionNs(), at = list.indexOf(travelN);
          if (b.hasAttribute('data-older') && at >= 0 && at < list.length - 1) travel(list[at + 1]);
          else if (b.hasAttribute('data-newer') && at > 0) travel(list[at - 1]);
          else if (b.hasAttribute('data-now')) travel(list[0]);
          else if (b.hasAttribute('data-this')) { var r = versionsEl.querySelector('[data-restore="' + travelN + '"]'); if (r) r.click(); }
        });
      }
      var list = versionNs(), at = list.indexOf(v.n);
      var li = versionsEl.querySelector('li[data-n="' + v.n + '"]');
      var when = String(v.at || '').slice(0, 16).replace('T', ' ') + ' UTC';
      travelBar.textContent = '';
      var mk = function (attr, label, text, off) { var b = document.createElement('button'); b.type = 'button'; b.className = 'sp-btn sp-btn-quiet sp-btn-sm'; b.setAttribute(attr, ''); b.setAttribute('aria-label', label); b.textContent = text; b.disabled = !!off; return b; };
      var label = document.createElement('span'); label.className = 'sp-ed-travel-l';
      label.textContent = 'As it was: #' + v.n + ' · ' + (li ? li.getAttribute('data-who') : v.source) + ' · ' + when;
      travelBar.append(mk('data-older', 'Older version', '‹', at < 0 || at >= list.length - 1), label, mk('data-newer', 'Newer version', '›', at <= 0), mk('data-now', 'Back to now', 'Now'), mk('data-this', 'Restore this version', 'Restore this'));
      status('Viewing version ' + v.n + ': nothing is changed');
    }).catch(function (err) { status(err.message, 'error'); });
  }
  $('ed-run').addEventListener('click', run);

  // The preview's SDK calls: only from our frame, answered to it.
  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (ev.source !== frame.contentWindow || !d || d.ovSpacePreview !== 1 || typeof d.op !== 'string') return;
    var reply = function (msg) { try { frame.contentWindow.postMessage(Object.assign({ ovSpacePreview: 1, id: d.id }, msg), '*'); } catch (e) { /* the frame reloaded */ } };
    var args = d.args || {};
    if (d.op === 'fn.call' && typeof args.name === 'string') {
      // The function as it is in the editor now, saved or not.
      stash();
      var src = fileOf('functions/' + args.name + '.js');
      if (src) args = Object.assign({}, args, { source: src.content });
    }
    var started = Date.now();
    call('POST', '/preview', { op: d.op, args: args })
      .then(function (j) {
        if (d.op === 'fn.call') fnLog(args.name, j.result, Date.now() - started);
        reply({ ok: true, result: j.result });
      }, function (e) {
        if (d.op === 'fn.call') fnLog(args.name, { status: e.status || 0, body: e.message, logs: [] }, Date.now() - started);
        reply({ ok: false, code: e.code || 'error', message: e.message });
      });
  });

  // ── The function log: each OV.fn call in the preview, newest first, with what it logged ──
  var fnLogBox = $('ed-fnlog'), fnLogList = $('ed-fnlog-list');
  function fnLog(name, r, ms) {
    if (!fnLogBox || !r) return;
    var lines = [];
    var head = document.createElement('li');
    head.className = 'is-call' + (r.status >= 400 || !r.status ? ' is-error' : '');
    head.textContent = 'functions/' + name + '.js returned ' + (r.status || 'error') + ' · ' + ms + ' ms' + (r.status >= 400 || !r.status ? ' · ' + String(r.body || '').slice(0, 300) : '');
    lines.push(head);
    (r.logs || []).forEach(function (l) {
      var li = document.createElement('li');
      li.className = l[0] === 'warn' ? 'is-warn' : l[0] === 'error' ? 'is-error' : '';
      li.textContent = l[1];
      lines.push(li);
    });
    for (var i = lines.length - 1; i >= 0; i--) fnLogList.insertBefore(lines[i], fnLogList.firstChild);
    while (fnLogList.children.length > 200) fnLogList.removeChild(fnLogList.lastChild);
    $('ed-fnlog-last').textContent = '· ' + name + ' returned ' + (r.status || 'error');
    fnLogBox.hidden = false;
  }

  // ── Saving ──
  function save() {
    stash();
    status('Saving…');
    return call('PUT', '/files', { files: files }).then(function () { dirty = false; status('Saved'); run(); }, function (e) { status(e.message, 'bad'); throw e; });
  }
  $('ed-save').addEventListener('click', function () { save().catch(function () {}); });
  document.addEventListener('keydown', function (e) { if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save().catch(function () {}); } });
  window.addEventListener('beforeunload', function (e) { if (dirty) { e.preventDefault(); e.returnValue = ''; } });

  // ── AI changes ──
  var overlay = $('ed-building');
  function building(on, text) { overlay.hidden = !on; $('ed-building-text').textContent = text ? '“' + text + '”' : ''; }
  function poll() {    call('GET', '/ai').then(function (j) {
      if (j.status === 'running') return setTimeout(poll, 3000);
      building(false);
      if (j.status === 'done') {
        files = j.files.map(function (f) { return { path: f.path, content: f.content }; });
        space = Object.assign(space, j.space);
        $('ed-name').textContent = space.name; document.title = 'Edit ' + space.name;
        current = 'index.html'; setText(fileOf('index.html').content, 'index.html'); renderTabs();
        dirty = false; status('The AI changed your space'); run();
      } else if (j.status === 'failed') status(j.message || 'The AI could not do that', 'bad');
    }, function () { setTimeout(poll, 5000); });
  }
  $('ed-ai-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var input = $('ed-ai'), prompt = input.value.trim();
    if (!prompt) return;
    var go = function () {
      return call('POST', '/ai', { prompt: prompt }).then(function (j) {
        input.value = '';
        // The answer names a task of the person's own agent (plan 2026-10-22 §Z stage Z1): follow it in the bar, with
        // the preview left in view so the person watches the space change as the agent writes it.
        if (j && j.task) { agent = { task: j.task, state: 'running' }; agentBar('running', prompt); openDock(); follow(1500); return; }
        building(true, prompt);
        setTimeout(poll, 3000);
      }, function (err) { status(err.message, 'bad'); });
    };
    if (dirty) save().then(go, function () {}); else go();
  });
  if (space.building && !boot.agent) { building(true, space.building_prompt); setTimeout(poll, 1500); }

  // ── The person's own agent (plan 2026-10-22 §Z, stage Z1) ──
  // The space is a task of the agent: the Dock opens at it, the page follows it, and the preview shows the
  // space as the agent writes it. Nothing new is drawn here: the Dock and the editor's own preview do the work.
  var agent = boot.agent || null;
  function openDock() {
    try { if (window.OpenVibeNavbar && agent && agent.task) window.OpenVibeNavbar.openDock('agent', { task: agent.task }); } catch (e) { /* the Dock is optional */ }
  }
  /** The files the agent wrote: they replace the editor's, unless the person has unsaved edits of their own. */
  function agentFiles(list) {
    if (!list || !list.length || dirty) return false;
    var next = list.map(function (f) { return { path: f.path, content: f.content }; });
    var same = next.length === files.length && next.every(function (f, i) { return f.path === files[i].path && f.content === files[i].content; });
    if (same) return false;
    files = next;
    current = 'index.html';
    setText((fileOf('index.html') || { content: '' }).content, 'index.html');
    renderTabs();
    run();
    return true;
  }
  /**
   * The agent's line above the editor: one sentence for where the task is, and the Dock for its steps. Building
   * (a live dot), asking (amber: it wants to publish, nothing goes live until the person answers), done, or stuck.
   */
  var AGENT_WORDS = {
    running: ['Your agent is building this', 'Watch in your Dock'],
    waiting: ['Your agent asks to publish this space', 'Answer in your Dock'],
    done: ['Your agent is done', 'See its steps'],
    failed: ['Your agent couldn\u2019t finish', 'See what happened'],
  };
  var agentNote = '';
  function agentBar(state, text) {
    var bar = $('ed-agent'); if (!bar) return;
    var words = AGENT_WORDS[state] || AGENT_WORDS.running;
    if (text != null) agentNote = text;
    bar.dataset.state = state;
    $('ed-agent-title').textContent = words[0];
    $('ed-agent-text').textContent = agentNote ? (state === 'running' || state === 'waiting' ? '\u201c' + agentNote + '\u201d' : agentNote) : '';
    $('ed-agent-open-label').textContent = words[1];
    $('ed-agent-open').classList.toggle('sp-btn-quiet', state !== 'waiting');
    $('ed-agent-x').hidden = state === 'running' || state === 'waiting';
    bar.hidden = false;
  }
  $('ed-agent-open').addEventListener('click', openDock);
  $('ed-agent-x').addEventListener('click', function () { $('ed-agent').hidden = true; });
  /**
   * Where a publish stands, beside the preview: "Live at" only when Space found the space's own address serving its
   * active deploy (live), not because publishing is allowed; an approved publish that failed says so. Shown once per
   * change, so it does not overwrite what the page said since. An approved publish without an address is one the
   * person unpublished since: it says nothing and does not mark the space published again.
   */
  var publishShown = '';
  function publishShow(p) {
    if (!p) return;
    var key = p.id + ':' + p.state + ':' + (p.live ? 1 : 0);
    if (key === publishShown) return;
    publishShown = key;
    if (p.state === 'failed') status('Your space couldn\u2019t go live. See your Dock for why.', 'bad');
    else if (p.state === 'approved' && p.url) { space.published = true; publishLabel(); liveShow(p.live, p.url); }
  }
  function liveShow(live, url) {
    if (!live || !url) { status('Published, but its address isn\u2019t showing it yet. Try again soon.'); return; }
    status('', '');
    statusEl.replaceChildren('Live at ');
    var a = document.createElement('a'); a.href = url; a.target = '_blank'; a.rel = 'noopener'; a.textContent = url.replace(/^https?:\/\//, ''); statusEl.append(a);
  }
  /** Show where the task is, with what the agent wrote; true while it is still going. */
  function agentShow(j) {
    agentFiles(j.files);
    publishShow(j.publish);
    var asking = j.publish && j.publish.state === 'pending';
    if (j.status === 'running' || j.status === 'waiting') { agentBar(asking ? 'waiting' : 'running'); return true; }
    if (j.status === 'done') agentBar('done', j.message || '');
    else if (j.status === 'failed') agentBar('failed', j.message || '');
    else $('ed-agent').hidden = true;
    return false;
  }
  /**
   * Follow the task: Space tells the page each time the agent writes, its task changes, or a publish is asked for
   * or answered (an event stream for that one task). When the task ends, one last read brings the agent's words.
   * Without a stream (an old browser, a refused one) the page asks every few seconds, as before.
   *
   * Each follow is one generation for one task: a new task (from here, or another tab) starts a new one, and anything
   * that comes back for an earlier generation (a late event, a slow read, a poll still in flight) changes nothing.
   */
  var stream = null, followGen = 0;
  function agentPoll(gen, task) {
    if (!agent || gen !== followGen) return;
    call('GET', '/agent').then(function (j) {
      if (gen !== followGen) return;
      // The space has another task by now (started in another tab): follow that one.
      if (j && j.task && j.task !== task) { adopt(j.task); return; }
      if (agentShow(j)) setTimeout(function () { agentPoll(gen, task); }, 3000);
    }, function () { if (gen === followGen) setTimeout(function () { agentPoll(gen, task); }, 5000); });
  }
  /** Another task took this space's place: the bar shows that one, without the earlier task's words. */
  function adopt(task) {
    agent = { task: task, state: 'running' };
    agentBar('running', '');
    follow(0);
  }
  function follow(delay) {
    var gen = ++followGen;
    if (stream) { stream.close(); stream = null; }
    if (!agent || !agent.task) return;
    var task = agent.task;
    if (!window.EventSource) { setTimeout(function () { agentPoll(gen, task); }, delay); return; }
    var es = stream = new EventSource(base + '/agent/events?task=' + encodeURIComponent(task));
    es.addEventListener('agent', function (e) {
      if (gen !== followGen) { es.close(); return; }
      var j; try { j = JSON.parse(e.data); } catch (err) { return; }
      if (j.status === 'replaced') { es.close(); stream = null; if (j.task) adopt(j.task); else $('ed-agent').hidden = true; return; }
      if (j.task && j.task !== task) return;
      if (agentShow(j)) return;
      es.close(); stream = null;
      agentPoll(gen, task);
    });
    es.addEventListener('error', function () {
      if (gen !== followGen) { es.close(); return; }
      // A stream that ended without an ending reconnects by itself (and is sent a fresh snapshot); one that was
      // refused is closed, and the page asks instead.
      if (es.readyState === 2) { stream = null; setTimeout(function () { agentPoll(gen, task); }, delay); }
    });
  }
  if (agent && (agent.state === 'running' || agent.state === 'waiting')) {
    agentBar(agent.state === 'waiting' ? 'waiting' : 'running', space.building_prompt || '');
    openDock();
    follow(1500);
  }

  // ── Settings ──
  var dialog = $('ed-dialog'), form = $('ed-settings-form');
  $('ed-settings').addEventListener('click', function () {
    form.elements.name.value = space.name || '';
    form.elements.description.value = space.description || '';
    form.elements.instructions.value = space.instructions || '';
    Array.prototype.forEach.call(form.querySelectorAll('input[name=cap]'), function (c) { c.checked = space.capabilities.indexOf(c.value) >= 0; });
    Array.prototype.forEach.call(form.querySelectorAll('input[name=visibility]'), function (r) { r.checked = r.value === (space.visibility || 'public'); });
    if (form.elements.embeddable) { form.elements.embeddable.checked = !!space.embeddable; showEmbed(); }
    if (form.elements.agent_review) form.elements.agent_review.checked = !!space.agent_review;
    $('ed-unpublish').hidden = !space.published;
    dialog.showModal();
  });
  dialog.addEventListener('close', function () {
    if (dialog.returnValue !== 'save') return;
    var caps = Array.prototype.filter.call(form.querySelectorAll('input[name=cap]'), function (c) { return c.checked; }).map(function (c) { return c.value; });
    var vis = form.querySelector('input[name=visibility]:checked');
    var body = { name: form.elements.name.value, description: form.elements.description.value, instructions: form.elements.instructions.value, capabilities: caps, visibility: vis ? vis.value : 'public' };
    if (form.elements.embeddable) body.embeddable = form.elements.embeddable.checked;
    if (form.elements.agent_review) body.agent_review = form.elements.agent_review.checked;
    call('PUT', '/settings', body)
      .then(function (j) { space = Object.assign(space, j.space); $('ed-name').textContent = space.name; status('Settings saved'); }, function (e) { status(e.message, 'bad'); });
  });

  // ── Embedding (plan §AD.15): the snippet to paste, shown while "Let any site embed it" is on ──
  function embedSnippet() {
    var src = space.url || '';
    return '<iframe src="' + src + '" title="' + String(space.name || 'Space').replace(/[&<>"]/g, '') + '" width="100%" height="600" style="border:0;border-radius:16px" allow="clipboard-write; fullscreen" loading="lazy"></iframe>';
  }
  function showEmbed() {
    var box = $('ed-embed'); if (!box || !form.elements.embeddable) return;
    box.hidden = !form.elements.embeddable.checked;
    $('ed-embed-code').textContent = embedSnippet();
  }
  if (form.elements.embeddable) form.elements.embeddable.addEventListener('change', showEmbed);
  var copyBtn = $('ed-embed-copy');
  if (copyBtn) copyBtn.addEventListener('click', function () {
    var text = embedSnippet();
    var done = function () { copyBtn.textContent = 'Copied'; setTimeout(function () { copyBtn.textContent = 'Copy'; }, 1600); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { status('Select the snippet and copy it', 'bad'); });
  });

  // ── Publishing ──
  // A guest draft has no Publish button: it is static until a signed-in person keeps it.
  var publishBtn = $('ed-publish');
  function publishLabel() { if (publishBtn) publishBtn.lastChild.textContent = space.published ? ' Update' : ' Publish'; }
  if (publishBtn) publishBtn.addEventListener('click', function () {
    var go = function () {
      status('Publishing…');
      return call('POST', '/publish').then(function (j) {
        space = Object.assign(space, j.space); publishLabel();
        liveShow(j.live === true, j.url);
      }, function (e) { status('', ''); alert(e.message); });
    };
    if (dirty) save().then(go, function () {}); else go();
  });
  var unpublishBtn = $('ed-unpublish');
  if (unpublishBtn) unpublishBtn.addEventListener('click', function () {
    if (!confirm('Unpublish? Its address stops working until you publish again.')) return;
    call('POST', '/unpublish').then(function (j) { space = Object.assign(space, j.space); publishLabel(); dialog.close(); status('Unpublished'); }, function (e) { alert(e.message); });
  });
  $('ed-delete').addEventListener('click', function () {
    if (!confirm('Delete "' + space.name + '" for good? Its files, lists and everyone\'s saved data in it go too.')) return;
    call('POST', '/delete').then(function () { dirty = false; location.href = guest ? '/spaces/guest' : '/spaces/mine'; }, function (e) { alert(e.message); });
  });
  // Opened on a published space: where its address stands, from the check the page was made with.
  if (publishBtn && space.published && boot.live && boot.live.url) liveShow(boot.live.live === true, boot.live.url);
  if (publishBtn && !boot.canPublish) publishBtn.title = 'Publishing at its own address opens with OpenVibe.Space\'s public hosting; the preview runs it now.';

  // Phone: the Preview / Code switch (desktop shows both side by side and hides it).
  var editorEl = $('sp-editor');
  Array.prototype.forEach.call(document.querySelectorAll('.sp-ed-switch button'), function (b) {
    b.addEventListener('click', function () {
      editorEl.dataset.view = b.dataset.view;
      Array.prototype.forEach.call(document.querySelectorAll('.sp-ed-switch button'), function (o) { o.setAttribute('aria-selected', o === b ? 'true' : 'false'); });
      if (b.dataset.view === 'code' && cm) setTimeout(function () { cm.refresh(); cm.focus(); }, 0);
      if (b.dataset.view === 'preview' && dirty) run();
    });
  });

  setText((fileOf(current) || { content: '' }).content, current);
  renderTabs();
  run();
})();
