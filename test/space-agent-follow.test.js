'use strict';
/**
 * Follow Space builds from the preview (plan 2026-10-22, "Follow Space builds and publish from the preview").
 *
 * The editor no longer asks every few seconds how the person's agent is doing: Space tells it. GET
 * /spaces/:slug/agent/events is an event stream for the space's maker that sends a snapshot each time the agent
 * writes files, its task changes, or a publish is asked for, and ends when the task ends. Space answers it from
 * what it already knows, so Actor is not asked once per open tab.
 *
 * A stream follows one task: snapshots are written in the order they were read (a slow read never lands after a
 * newer one), a new task ends the old stream ('replaced'), a snapshot Space could not read ends the stream so the
 * browser reconnects, and the watcher changes a space only for the task it asked about, and only when Actor said so
 * (an outage is asked again, a 404 is an ending). The editor itself (public/js/space-editor.js) is run against a small
 * fake page, so a late event, a slow last read or a stream of an earlier task cannot overwrite a newer task.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./stageb/boot');
const { csrfToken } = require('../server/auth/forms');

const ORIGIN = 'https://openvibe.space';
const TASK = 'tsk_01M4W5JBFEG3QG9ER8W1A2K0RX';
const NEXT = ['tsk_01M4W5JBFEG3QG9ER8W1A2K0RY', 'tsk_01M4W5JBFEG3QG9ER8W1A2K0RZ', 'tsk_01M4W5JBFEG3QG9ER8W1A2K0S0', 'tsk_01M4W5JBFEG3QG9ER8W1A2K0S1', 'tsk_01M4W5JBFEG3QG9ER8W1A2K0S2', 'tsk_01M4W5JBFEG3QG9ER8W1A2K0S3', 'tsk_01M4W5JBFEG3QG9ER8W1A2K0S4'];
const defer = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };
const BUILD_CAPS = ['space.build.read', 'space.build.create', 'space.build.write', 'space.build.publish'];

/** Open the stream as the browser does (cookie, no form token) and read its events as they come. */
function openStream(t, slug, user, headers = {}, query = '') {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port: t.port, method: 'GET', path: `/spaces/${slug}/agent/events${query}`,
            headers: { host: 'openvibe.space', accept: 'text/event-stream', cookie: `ov_token=${t.network.userToken(user)}`, ...headers },
        }, (res) => {
            const events = [];
            const waiters = [];
            let buf = '';
            let ended = false;
            const over = defer();
            const wake = () => { for (const w of [...waiters]) w(); };
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                buf += chunk;
                let i;
                while ((i = buf.indexOf('\n\n')) >= 0) {
                    const block = buf.slice(0, i); buf = buf.slice(i + 2);
                    const ev = { event: 'message', data: '' };
                    for (const line of block.split('\n')) {
                        if (line.startsWith('event: ')) ev.event = line.slice(7);
                        else if (line.startsWith('data: ')) ev.data += line.slice(6);
                    }
                    if (ev.data) events.push({ event: ev.event, json: JSON.parse(ev.data) });
                }
                wake();
            });
            res.on('end', () => { ended = true; over.resolve(); wake(); });
            /** The first event from index `from` on that passes `ok`, within two seconds. */
            const next = (ok, from = 0) => new Promise((done2, fail) => {
                const look = () => {
                    const hit = events.slice(from).find((e) => ok(e.json));
                    if (hit) { cleanup(); done2(hit.json); return true; }
                    return false;
                };
                const timer = setTimeout(() => { cleanup(); fail(new Error(`no such event; got ${JSON.stringify(events.map((e) => e.json.status))}`)); }, 2000);
                const cleanup = () => { clearTimeout(timer); const k = waiters.indexOf(look); if (k >= 0) waiters.splice(k, 1); };
                if (!look()) waiters.push(look);
            });
            let text = '';
            if (res.statusCode !== 200) res.on('data', (c) => { text += c; });
            /** The stream ended, within two seconds. */
            const end = () => Promise.race([over.promise, new Promise((r, fail) => setTimeout(() => fail(new Error(`the stream did not end; got ${JSON.stringify(events.map((e) => e.json.status))}`)), 2000).unref())]);
            resolve({ res, status: res.statusCode, headers: res.headers, events, next, end, ended: () => ended, text: () => text, close: () => req.destroy() });
        });
        req.on('error', reject);
        req.end();
    });
}

(async () => {
    const actorCalls = [];
    // Actor, as the test wants it: each new task an id of its own, a state per task, an outage, a task that is gone,
    // and a read the test holds back (a slow Actor).
    const states = {};
    const queue = [TASK, ...NEXT];
    const gone = new Set();
    let outage = false;
    let holdActor = null;
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        if (u.host !== 'actor.test') return await fetch(url, init);
        actorCalls.push({ method: init.method || 'GET', path: u.pathname });
        const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        if (init.method === 'POST') { const id = queue.shift(); states[id] = 'queued'; return json(201, { id, state: 'queued' }); }
        const id = u.pathname.split('/').pop();
        if (holdActor) { const h = holdActor; holdActor = null; h.entered.resolve(); await h.gate.promise; }
        if (outage) return json(503, { code: 'actor.unavailable', detail: 'down for a moment' });
        if (gone.has(id)) return json(404, { code: 'task.not_found' });
        const st = states[id] || 'running';
        return json(200, { id, state: st, task: 'build it', result: st === 'succeeded' ? { answer: 'A quiz.' } : null });
    };

    const t = await boot({ env: { SPACE_BUILDER: 'agent', OV_ACTOR_INTERNAL_URL: 'http://actor.test' }, fetchImpl });
    const alice = t.user('alice'), bob = t.user('bob');
    const csrf = (u) => csrfToken(t.config, { subject: u.subject });
    const agent = (method, p, person, json) => t.api(method, p, { as: t.network.serviceToken('actor', BUILD_CAPS), json, headers: { 'x-ov-subject': person.subject } });

    const made = await t.api('POST', '/spaces/new', { session: alice, form: { csrf: csrf(alice), prompt: 'A trivia quiz about 90s cartoons' }, headers: { origin: ORIGIN } });
    assert.strictEqual(made.status, 303, made.text);
    const slug = String(made.headers.location || '').split('/').slice(-2)[0];
    const page = await t.api('GET', `/spaces/${slug}/edit`, { session: alice });
    const spaceId = JSON.parse(page.text.match(/<script type="application\/json" id="sp-boot">([\s\S]*?)<\/script>/)[1].replace(/\\u003c/g, '<')).space.id;

    let s = null;
    await check('the editor opens one event stream and is told where the build is at once', async () => {
        s = await openStream(t, slug, alice);
        assert.strictEqual(s.status, 200);
        assert.match(String(s.headers['content-type']), /^text\/event-stream/);
        assert.strictEqual(s.headers['x-accel-buffering'], 'no', 'nginx passes each event on as it comes');
        const first = await s.next((j) => j.status === 'running');
        assert.strictEqual(first.task, TASK);
        assert.strictEqual(first.publish, null);
    });

    await check('what the agent writes reaches the open editor without it asking, and without Actor being asked', async () => {
        const asked = actorCalls.filter((c) => c.method === 'GET').length;
        const from = s.events.length;
        const write = await agent('PUT', `/api/v1/builder/spaces/${spaceId}/files`, alice, { files: [{ path: 'index.html', content: '<h1>90s cartoons</h1>' }] });
        assert.strictEqual(write.status, 200, write.text);
        const got = await s.next((j) => j.files && j.files.some((f) => f.content === '<h1>90s cartoons</h1>'), from);
        assert.strictEqual(got.status, 'running');
        assert.strictEqual(actorCalls.filter((c) => c.method === 'GET').length, asked, 'the stream reads what Space knows');
    });

    await check('the agent asking to publish shows beside the preview as it happens', async () => {
        const from = s.events.length;
        const ask = await agent('POST', `/api/v1/builder/spaces/${spaceId}/publish`, alice, {});
        assert.strictEqual(ask.status, 200, ask.text);
        const got = await s.next((j) => j.publish && j.publish.state === 'pending', from);
        assert.strictEqual(got.publish.id, ask.json().approval_id);
    });

    await check('when the task ends the stream says so and closes', async () => {
        const from = s.events.length;
        states[TASK] = 'succeeded';
        await t.ctx.spaceAgentWatch.tick();
        const got = await s.next((j) => j.status === 'done', from);
        assert.strictEqual(got.task, TASK);
        await s.end();
        assert.strictEqual(t.ctx.spaceLive.count(spaceId), 0, 'nothing is left listening');
    });

    await check('only the maker, on this site, may follow it', async () => {
        const other = await openStream(t, slug, bob);
        assert.strictEqual(other.status, 404, 'another person\'s space is not there');
        other.close();
        const cross = await openStream(t, slug, alice, { 'sec-fetch-site': 'cross-site' });
        assert.strictEqual(cross.status, 403, 'a page elsewhere cannot open it');
        cross.close();
    });

    // ── One task, in order, retried when it should be, ended only when it is ──
    const sp = t.ctx.spaces;
    const startTask = async (prompt) => {
        const r = await t.api('POST', `/spaces/${slug}/ai`, { session: alice, json: { prompt }, headers: { origin: ORIGIN, 'x-csrf-token': csrf(alice) } });
        assert.strictEqual(r.status, 200, r.text);
        const id = r.json().task;
        states[id] = 'running';
        return id;
    };
    // The stream's reads go through spaces.get/files: the test holds one back, fails one, or counts them.
    const realFiles = sp.files, realGet = sp.get;
    let holdFiles = null, failFiles = 0, reads = 0;
    sp.files = async (...a) => {
        if (failFiles > 0) { failFiles--; throw new Error('the database did not answer'); }
        const out = await realFiles.apply(sp, a);
        if (holdFiles) { const h = holdFiles; holdFiles = null; h.entered.resolve(); await h.gate.promise; }
        return out;
    };
    sp.get = (...a) => { reads++; return realGet.apply(sp, a); };
    /** Files written without telling the stream (the person's own save), so the test tells it when it wants. */
    const writeQuietly = async (content) => {
        const space = await realGet(spaceId);
        await sp.saveFiles(sp.viewerOf(alice.subject, space), space, [{ path: 'index.html', content }], { source: 'editor' });
    };
    const has = (content) => (j) => Array.isArray(j.files) && j.files.some((f) => f.content === content);

    await check('a slow snapshot never lands after a newer one: one read at a time, and a change told meanwhile is read after it', async () => {
        const A = await startTask('a clock');
        const st = await openStream(t, slug, alice);
        await st.next((j) => j.status === 'running' && j.task === A);
        await writeQuietly('<p>v1</p>');
        const h = { entered: defer(), gate: defer() };
        holdFiles = h;
        // The stream waits 150 ms to gather changes; here it reads at once, so nothing below waits on a clock.
        const realSetTimeout = global.setTimeout;
        global.setTimeout = (fn, ms, ...rest) => (ms === 150 ? setImmediate(fn, ...rest) : realSetTimeout(fn, ms, ...rest));
        try {
            t.ctx.spaceLive.notify(spaceId);
            await h.entered.promise;                      // the read of v1 is under way, and slow
            await writeQuietly('<p>v2</p>');
            reads = 0;
            t.ctx.spaceLive.notify(spaceId);
            await flush();
            assert.strictEqual(reads, 0, 'no second read starts while the first one is still out');
            h.gate.resolve();
            const v2 = await st.next(has('<p>v2</p>'));
            const order = st.events.map((e) => e.json);
            const i1 = order.findIndex(has('<p>v1</p>')), i2 = order.indexOf(v2);
            assert.ok(i1 >= 0 && i1 < i2, 'the older snapshot was sent first');
            assert.ok(!order.slice(i2 + 1).some(has('<p>v1</p>')), 'nothing older follows the newer snapshot');
        } finally {
            global.setTimeout = realSetTimeout;
            h.gate.resolve();
            st.close();
        }
    });

    await check('a new task ends the old task\'s stream (replaced), whether the old read was slow or the stream opened after', async () => {
        const A = (await realGet(spaceId)).agent_task_id;
        const st = await openStream(t, slug, alice, {}, `?task=${A}`);
        await st.next((j) => j.status === 'running' && j.task === A);
        // Order one: a read of the old task is out when the new task starts.
        const h = { entered: defer(), gate: defer() };
        holdFiles = h;
        t.ctx.spaceLive.notify(spaceId);
        await h.entered.promise;
        const B = await startTask('a calendar');
        h.gate.resolve();
        const told = await st.next((j) => j.status === 'replaced');
        assert.strictEqual(told.task, B, 'the stream names the task that took its place');
        await st.end();
        assert.ok(st.events.every((e) => e.json.task === A || e.json.status === 'replaced'), 'the old stream never shows the new task as the old one');
        // Order two: the old task's stream opens (a reconnect) after the new task started.
        const late = await openStream(t, slug, alice, {}, `?task=${A}`);
        assert.strictEqual(late.status, 200);
        const first = await late.next(() => true);
        assert.deepStrictEqual(first, { status: 'replaced', task: B });
        await late.end();
        // No task named: the stream follows the space's task.
        const now = await openStream(t, slug, alice);
        assert.strictEqual((await now.next(() => true)).task, B);
        now.close();
    });

    await check('a publish asked for by an earlier task, and its answer in the Dock, never show on the new task', async () => {
        const B = (await realGet(spaceId)).agent_task_id;
        const ask = await agent('POST', `/api/v1/builder/spaces/${spaceId}/publish`, alice, {});
        assert.strictEqual(ask.status, 200, ask.text);
        const asked = ask.json().approval_id;
        const C = await startTask('a calendar, in blue');
        const st = await openStream(t, slug, alice);
        const first = await st.next((j) => j.task === C);
        assert.strictEqual(first.publish, null, 'the new task has asked nothing yet');
        assert.notStrictEqual(B, C);
        // The new task asks: the request still waiting is its question now.
        const again = await agent('POST', `/api/v1/builder/spaces/${spaceId}/publish`, alice, {});
        assert.strictEqual(again.json().approval_id, asked);
        const pending = await st.next((j) => j.publish && j.publish.state === 'pending');
        assert.strictEqual(pending.publish.id, asked);
        const decided = await t.api('POST', `/api/v1/agent/approvals/${asked}/decide`, { as: alice, json: { decision: 'decline' }, headers: { origin: ORIGIN } });
        assert.strictEqual(decided.status, 200, decided.text);
        await st.next((j) => j.publish && j.publish.state === 'declined');
        // A task after it starts clean: the declined answer is not its own.
        const D = await startTask('a calendar, in green');
        const sd = await openStream(t, slug, alice);
        assert.strictEqual((await sd.next((j) => j.task === D)).publish, null);
        sd.close();
        st.close();
    });

    await check('a snapshot Space could not read ends the stream, and the reconnect is sent a fresh one', async () => {
        const D = (await realGet(spaceId)).agent_task_id;
        const st = await openStream(t, slug, alice);
        await st.next((j) => j.task === D);
        failFiles = 1;
        await writeQuietly('<p>v3</p>');
        t.ctx.spaceLive.notify(spaceId);
        await st.end();
        assert.ok(!st.events.some(has('<p>v3</p>')), 'nothing was sent for the read that failed');
        assert.strictEqual(t.ctx.spaceLive.count(spaceId), 0, 'the stream that ended is not listening');
        const again = await openStream(t, slug, alice, {}, `?task=${D}`);
        const fresh = await again.next(has('<p>v3</p>'));
        assert.strictEqual(fresh.status, 'running');
        again.close();
    });

    await check('the watcher changes a space only for the task it asked about: a late answer never ends the new task', async () => {
        const D = (await realGet(spaceId)).agent_task_id;
        const h = { entered: defer(), gate: defer() };
        holdActor = h;
        const round = t.ctx.spaceAgentWatch.tick();
        await h.entered.promise;                          // Actor is being asked about D, slowly
        const E = await startTask('a calendar, in red');
        states[D] = 'succeeded';
        h.gate.resolve();
        await round;
        const space = await realGet(spaceId);
        assert.strictEqual(space.agent_task_id, E);
        assert.strictEqual(space.agent_task_state, 'running', 'the new task is still running');
        const ended = (await t.events('agent.step.ended')).filter((e) => e.payload.step_id === D);
        assert.ok(ended.length, 'the Dock still hears that the old task ended (its own step)');
    });

    await check('Actor not answering is asked again, not an ending; a task Actor says is gone is one', async () => {
        const E = (await realGet(spaceId)).agent_task_id;
        const st = await openStream(t, slug, alice);
        await st.next((j) => j.task === E && j.status === 'running');
        outage = true;
        try {
            await t.ctx.spaceAgentWatch.tick();
            assert.strictEqual((await realGet(spaceId)).agent_task_state, 'running', 'an outage leaves the task running');
            const page = await t.api('GET', `/spaces/${slug}/agent`, { session: alice, headers: { origin: ORIGIN, 'x-csrf-token': csrf(alice) } });
            assert.strictEqual(page.status, 200, page.text);
            assert.strictEqual(page.json().status, 'running', 'the page shows what Space keeps meanwhile');
            assert.ok(!st.ended(), 'the stream goes on');
        } finally { outage = false; }
        gone.add(E);
        await t.ctx.spaceAgentWatch.tick();
        assert.strictEqual((await realGet(spaceId)).agent_task_state, 'failed');
        const last = await st.next((j) => j.status === 'failed');
        assert.strictEqual(last.task, E);
        await st.end();
    });

    sp.files = realFiles;
    sp.get = realGet;

    // ── The editor, run against a small fake page ──
    const editorJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'space-editor.js'), 'utf8');
    /** The editor script on a page that follows task `task`; answers the page's fetches and stream by hand. */
    function editorPage(task, { eventSource = true } = {}) {
        class El {
            constructor(id) { this.id = id; this.l = {}; this.dataset = {}; this.hidden = false; this.textContent = ''; this.value = ''; this.srcdoc = ''; this.elements = {}; this.classList = { toggle() {}, add() {}, remove() {}, contains: () => false }; this.style = {}; }
            addEventListener(type, fn) { (this.l[type] = this.l[type] || []).push(fn); }
            fire(type, ev) { for (const fn of this.l[type] || []) fn(Object.assign({ preventDefault() {}, target: this }, ev)); }
            setAttribute() {} getAttribute() { return null; } append() {} replaceChildren() {} remove() {} insertBefore() {} focus() {}
            closest() { return null; } querySelector() { return null; } querySelectorAll() { return []; }
        }
        const els = {};
        const bootJson = JSON.stringify({ space: { id: 'spc_1', slug: 'quiz', name: 'Quiz', capabilities: [], building_prompt: 'a clock' }, files: [{ path: 'index.html', content: '<p>now</p>' }], csrf: 'x', agent: { task, state: 'running' } });
        const $ = (id) => { if (!els[id]) { els[id] = new El(id); if (id === 'sp-boot') els[id].textContent = bootJson; } return els[id]; };
        const fetches = [], sources = [], timers = [], docks = [];
        class FakeEventSource {
            constructor(url) { this.url = url; this.readyState = 1; this.l = {}; sources.push(this); }
            addEventListener(type, fn) { (this.l[type] = this.l[type] || []).push(fn); }
            close() { this.readyState = 2; }
            emit(type, data) { for (const fn of this.l[type] || []) fn({ data: JSON.stringify(data) }); }
            fail(state) { this.readyState = state; for (const fn of this.l.error || []) fn({}); }
        }
        const win = {
            document: { getElementById: $, createElement: (tag) => new El(tag), addEventListener() {}, querySelectorAll: () => [], title: '' },
            fetch: (url, init) => {
                const d = defer();
                fetches.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null, answer: (body) => d.resolve({ ok: true, status: 200, json: async () => body }) });
                return d.promise;
            },
            setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
            clearTimeout() {},
            addEventListener() {},
            confirm: () => true, alert() {}, prompt: () => '', navigator: {}, location: {},
            OpenVibeNavbar: { openDock: (kind, o) => docks.push(o.task) },
        };
        if (eventSource) win.EventSource = FakeEventSource;
        win.window = win;
        vm.runInNewContext(editorJs, win, { filename: 'space-editor.js' });
        const runTimers = () => { const due = timers.splice(0); for (const x of due) x.fn(); };
        const bar = () => ({ state: $('ed-agent').dataset.state, hidden: $('ed-agent').hidden, text: $('ed-agent-text').textContent });
        /** The person asks for a change; Space answers with a new task. */
        const ask = async (prompt, newTask) => {
            $('ed-ai').value = prompt;
            $('ed-ai-form').fire('submit');
            await flush();
            const post = fetches.find((f) => f.method === 'POST' && /\/ai$/.test(f.url) && !f.answered);
            post.answered = true;
            post.answer({ building: true, task: newTask });
            await flush();
        };
        return { els, $, fetches, sources, timers, docks, runTimers, bar, ask, preview: () => $('ed-frame').srcdoc };
    }
    const [OLD, NEW] = [TASK, NEXT[0]];

    await check('the editor follows one task per stream, named in it', async () => {
        const p = editorPage(OLD);
        assert.strictEqual(p.sources.length, 1);
        assert.match(p.sources[0].url, new RegExp(`/agent/events\\?task=${OLD}$`));
        await p.ask('make it blue', NEW);
        assert.strictEqual(p.sources.length, 2, 'a new task opens its own stream');
        assert.strictEqual(p.sources[0].readyState, 2, 'the old task\'s stream is closed');
        assert.match(p.sources[1].url, new RegExp(`task=${NEW}$`));
        assert.deepStrictEqual(p.docks, [OLD, NEW], 'the Dock opens at each task the page starts');
    });

    await check('a late snapshot of the old task never closes the new task\'s follow or restores its files and words', async () => {
        const p = editorPage(OLD);
        const shown = p.preview();
        await p.ask('make it blue', NEW);
        // Order one: the old task's snapshots arrive after the new task started.
        p.sources[0].emit('agent', { status: 'running', task: OLD, files: [{ path: 'index.html', content: '<p>stale</p>' }], publish: null });
        p.sources[0].emit('agent', { status: 'done', task: OLD, files: [{ path: 'index.html', content: '<p>stale</p>' }], publish: null });
        await flush();
        assert.deepStrictEqual(p.bar(), { state: 'running', hidden: false, text: '\u201cmake it blue\u201d' });
        assert.strictEqual(p.preview(), shown, 'the old task\'s files are not put back');
        assert.ok(!p.fetches.some((f) => f.method === 'GET'), 'no last read of the old task');
        assert.ok(p.sources.length >= 2 && p.sources[p.sources.length - 1].readyState === 1, 'the new task\'s stream stays open');
        // The new task's own snapshot does show.
        p.sources[p.sources.length - 1].emit('agent', { status: 'running', task: NEW, files: [{ path: 'index.html', content: '<p>blue</p>' }], publish: { id: 'apr_1', state: 'pending' } });
        assert.strictEqual(p.bar().state, 'waiting');
        assert.match(p.preview(), /blue/);
    });

    await check('the old task\'s last read, answered after the new task started, changes nothing', async () => {
        const p = editorPage(OLD);
        const shown = p.preview();
        // Order two: the old task ends first, the page goes to read its last words, then the new task starts.
        p.sources[0].emit('agent', { status: 'done', task: OLD, files: [{ path: 'index.html', content: '<p>now</p>' }], publish: null });
        await flush();
        const last = p.fetches.find((f) => f.method === 'GET' && /\/agent$/.test(f.url));
        assert.ok(last, 'the page reads the old task\'s last words');
        await p.ask('make it blue', NEW);
        last.answer({ status: 'done', task: OLD, message: 'Made a clock.', files: [{ path: 'index.html', content: '<p>stale</p>' }], publish: null });
        await flush();
        assert.deepStrictEqual(p.bar(), { state: 'running', hidden: false, text: '\u201cmake it blue\u201d' });
        assert.strictEqual(p.preview(), shown);
        p.runTimers();
        await flush();
        assert.strictEqual(p.fetches.filter((f) => f.method === 'GET').length, 1, 'the old task is not asked about again');
        assert.strictEqual(p.sources[p.sources.length - 1].readyState, 1, 'the new task is still followed');
    });

    await check('a task started in another tab takes over: the page follows it, without the old task\'s words', async () => {
        const p = editorPage(OLD);
        p.sources[0].emit('agent', { status: 'replaced', task: NEW });
        await flush();
        assert.strictEqual(p.sources[0].readyState, 2);
        assert.strictEqual(p.sources.length, 2);
        assert.match(p.sources[1].url, new RegExp(`task=${NEW}$`));
        assert.deepStrictEqual(p.bar(), { state: 'running', hidden: false, text: '' });
        // Without a stream, the last read names the new task, and the page follows that one.
        const q = editorPage(OLD, { eventSource: false });
        q.runTimers();
        await flush();
        q.fetches[0].answer({ status: 'running', task: NEW, files: [], publish: null });
        await flush();
        q.runTimers();
        await flush();
        assert.strictEqual(q.fetches.length, 2, 'it asks about the space\'s task now');
        q.fetches[1].answer({ status: 'done', task: NEW, message: 'Made a calendar.', files: [], publish: null });
        await flush();
        assert.deepStrictEqual(q.bar(), { state: 'done', hidden: false, text: 'Made a calendar.' });
    });

    await check('a stream cut short reconnects by itself; a refused one falls back to asking, for the same task', async () => {
        const p = editorPage(OLD);
        p.sources[0].fail(0);
        p.runTimers();
        await flush();
        assert.strictEqual(p.fetches.length, 0, 'a reconnecting stream is left to reconnect');
        p.sources[0].fail(2);
        p.runTimers();
        await flush();
        assert.strictEqual(p.fetches.length, 1, 'a refused stream: the page asks');
        p.fetches[0].answer({ status: 'running', task: OLD, files: [], publish: null });
        await flush();
        assert.ok(p.timers.some((x) => x.ms === 3000), 'and asks again in a few seconds');
    });

    s.close();
    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
