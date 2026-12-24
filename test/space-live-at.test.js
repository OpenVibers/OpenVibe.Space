'use strict';
/**
 * "Live at" beside the preview (plan 2026-10-22, "Follow Space builds and publish from the preview").
 *
 * The editor says a space is live at its own address only when Space found that address serving the space's active
 * deploy (server/spaces/live-at.js): the address resolves through the tenant server to the space's site, its active
 * deploy is ready with an index.html, and staff have not taken it down. Being allowed to publish is not proof. An
 * approved publish that fails reads "couldn't go live". Both the Publish button's answer and the agent's snapshots
 * carry it, and the editor (public/js/space-editor.js, run against a small fake page) shows only what they say.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./stageb/boot');
const { csrfToken } = require('../server/auth/forms');

const ORIGIN = 'https://openvibe.space';
const TASK = 'tsk_01M4W5JBFEG3QG9ER8W1A2K0T1';
const BUILD_CAPS = ['space.build.read', 'space.build.create', 'space.build.write', 'space.build.publish'];
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

(async () => {
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        if (u.host !== 'actor.test') return await fetch(url, init);
        const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        if (init.method === 'POST') return json(201, { id: TASK, state: 'queued' });
        return json(200, { id: TASK, state: 'running', task: 'build it', result: null });
    };
    const t = await boot({ env: { SPACE_BUILDER: 'agent', OV_ACTOR_INTERNAL_URL: 'http://actor.test' }, fetchImpl });
    const alice = t.user('alice');
    const staff = { kind: 'user', subject: t.user('root', { role: 'admin' }).subject, staff: true };
    const csrf = (u) => csrfToken(t.config, { subject: u.subject });
    const edit = (method, p) => t.api(method, p, { session: alice, headers: { origin: ORIGIN, 'x-csrf-token': csrf(alice) } });
    const agent = (method, p, json) => t.api(method, p, { as: t.network.serviceToken('actor', BUILD_CAPS), json, headers: { 'x-ov-subject': alice.subject } });
    const decide = (id) => t.api('POST', `/api/v1/agent/approvals/${id}/decide`, { as: alice, json: { decision: 'approve' }, headers: { origin: ORIGIN } });

    const made = await t.api('POST', '/spaces/new', { session: alice, form: { csrf: csrf(alice), prompt: 'A board of the songs we like' }, headers: { origin: ORIGIN } });
    assert.strictEqual(made.status, 303, made.text);
    const slug = String(made.headers.location || '').split('/').slice(-2)[0];
    const page = await t.api('GET', `/spaces/${slug}/edit`, { session: alice });
    const spaceId = JSON.parse(page.text.match(/<script type="application\/json" id="sp-boot">([\s\S]*?)<\/script>/)[1].replace(/\\u003c/g, '<')).space.id;
    const address = `https://${slug}.openvibe.website`;
    const write = await agent('PUT', `/api/v1/builder/spaces/${spaceId}/files`, { files: [{ path: 'index.html', content: '<h1>Songs</h1>' }] });
    assert.strictEqual(write.status, 200, write.text);

    await check('an approved publish says it is live only once its own address serves the space', async () => {
        const ask = await agent('POST', `/api/v1/builder/spaces/${spaceId}/publish`, {});
        assert.strictEqual(ask.status, 200, ask.text);
        assert.strictEqual((await decide(ask.json().approval_id)).json().state, 'approved');
        const snap = (await edit('GET', `/spaces/${slug}/agent`)).json();
        assert.deepStrictEqual(snap.publish, { id: ask.json().approval_id, state: 'approved', live: true, url: address });
        assert.match((await t.get(`${slug}.openvibe.website`, '/')).text, /Songs/, 'and it does');
    });

    await check('a site staff took down is not live, though it is still published', async () => {
        const space = await t.ctx.spaces.get(spaceId);
        await t.ctx.takedowns.takeDown(staff, 'site', space.site_id, 'test');
        try {
            const snap = (await edit('GET', `/spaces/${slug}/agent`)).json();
            assert.strictEqual(snap.publish.state, 'approved');
            assert.strictEqual(snap.publish.live, false);
            assert.strictEqual((await t.get(`${slug}.openvibe.website`, '/')).status, 451);
        } finally { await t.ctx.takedowns.lift(staff, 'site', space.site_id); }
    });

    await check('the Publish button: live when the address answers with it, not merely because publishing worked', async () => {
        const r = await edit('POST', `/spaces/${slug}/publish`);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json().live, true);
        assert.strictEqual(r.json().url, address);
        // The address leads somewhere else (a name the tenant server does not route to this site): not live.
        const resolve = t.ctx.tenant.resolve;
        t.ctx.tenant.resolve = async (host) => (host === `${slug}.openvibe.website` ? { kind: 'unknown', host } : resolve(host));
        try {
            const again = await edit('POST', `/spaces/${slug}/publish`);
            assert.strictEqual(again.status, 200, again.text);
            assert.strictEqual(again.json().live, false);
        } finally { t.ctx.tenant.resolve = resolve; }
    });

    await check('an approved publish that fails reads as failed, with no address', async () => {
        const ask = await agent('POST', `/api/v1/builder/spaces/${spaceId}/publish`, {});
        assert.strictEqual(ask.status, 200, ask.text);
        const before = t.config.publicHosting;
        t.config.publicHosting = false;
        try { assert.strictEqual((await decide(ask.json().approval_id)).json().state, 'failed'); } finally { t.config.publicHosting = before; }
        const snap = (await edit('GET', `/spaces/${slug}/agent`)).json();
        assert.deepStrictEqual(snap.publish, { id: ask.json().approval_id, state: 'failed' });
    });

    // Approved, then unpublished from the editor: the request still reads approved, but the space has no address now.
    let unpublishedSnap = null;
    await check('an approved publish that was unpublished since has no address', async () => {
        const ask = await agent('POST', `/api/v1/builder/spaces/${spaceId}/publish`, {});
        assert.strictEqual(ask.status, 200, ask.text);
        assert.strictEqual((await decide(ask.json().approval_id)).json().state, 'approved');
        const off = await edit('POST', `/spaces/${slug}/unpublish`);
        assert.strictEqual(off.status, 200, off.text);
        assert.strictEqual(off.json().space.published, false);
        unpublishedSnap = (await edit('GET', `/spaces/${slug}/agent`)).json();
        assert.deepStrictEqual(unpublishedSnap.publish, { id: ask.json().approval_id, state: 'approved', live: false, url: null });
    });

    await t.close();

    // ── The editor, run against a small fake page ──
    const editorJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'space-editor.js'), 'utf8');
    function editorPage() {
        class El {
            constructor(id) { this.id = id; this.l = {}; this.dataset = {}; this.hidden = false; this.kids = null; this._text = ''; this.value = ''; this.srcdoc = ''; this.elements = {}; this.classList = { toggle() {}, add() {}, remove() {}, contains: () => false }; this.style = {}; this.lastChild = { textContent: '' }; }
            get textContent() { return this.kids ? this.kids.map((k) => (typeof k === 'string' ? k : k.textContent)).join('') : this._text; }
            set textContent(v) { this.kids = null; this._text = String(v); }
            addEventListener(type, fn) { (this.l[type] = this.l[type] || []).push(fn); }
            fire(type, ev) { for (const fn of this.l[type] || []) fn(Object.assign({ preventDefault() {}, target: this }, ev)); }
            replaceChildren(...k) { this.kids = k; }
            append(...k) { this.kids = (this.kids || [this._text]).concat(k); }
            setAttribute() {} getAttribute() { return null; } remove() {} insertBefore() {} focus() {} close() {} showModal() {}
            closest() { return null; } querySelector() { return null; } querySelectorAll() { return []; }
        }
        const els = {};
        const bootJson = JSON.stringify({ space: { id: 'spc_1', slug: 'songs', name: 'Songs', capabilities: [], building_prompt: 'songs' }, files: [{ path: 'index.html', content: '<p>now</p>' }], csrf: 'x', canPublish: true, agent: { task: TASK, state: 'running' } });
        const $ = (id) => { if (!els[id]) { els[id] = new El(id); if (id === 'sp-boot') els[id].textContent = bootJson; } return els[id]; };
        const fetches = [], sources = [];
        class FakeEventSource {
            constructor(url) { this.url = url; this.readyState = 1; this.l = {}; sources.push(this); }
            addEventListener(type, fn) { (this.l[type] = this.l[type] || []).push(fn); }
            close() { this.readyState = 2; }
            emit(type, data) { for (const fn of this.l[type] || []) fn({ data: JSON.stringify(data) }); }
        }
        const win = {
            document: { getElementById: $, createElement: (tag) => new El(tag), addEventListener() {}, querySelectorAll: () => [], title: '' },
            fetch: (url, init) => new Promise((resolve) => {
                fetches.push({ url, method: init.method, answer: (body) => resolve({ ok: true, status: 200, json: async () => body }) });
            }),
            setTimeout: () => 0, clearTimeout() {}, addEventListener() {},
            confirm: () => true, alert() {}, prompt: () => '', navigator: {}, location: {},
            OpenVibeNavbar: { openDock() {} },
            EventSource: FakeEventSource,
        };
        win.window = win;
        vm.runInNewContext(editorJs, win, { filename: 'space-editor.js' });
        const shown = () => ({ text: $('ed-status').textContent, link: ($('ed-status').kids || []).filter((k) => typeof k !== 'string').map((a) => a.href)[0] || null });
        return { $, fetches, sources, shown };
    }

    await check('the editor says "Live at" for a live approved publish, and not for one whose address does not serve it', async () => {
        const p = editorPage();
        const snap = (publish) => ({ status: 'running', task: TASK, files: [{ path: 'index.html', content: '<p>now</p>' }], publish });
        p.sources[0].emit('agent', snap({ id: 'apr_1', state: 'approved', live: false, url: address }));
        assert.doesNotMatch(p.shown().text, /Live at/);
        assert.match(p.shown().text, /isn\u2019t showing it yet/);
        p.sources[0].emit('agent', snap({ id: 'apr_1', state: 'approved', live: true, url: address }));
        assert.deepStrictEqual(p.shown(), { text: `Live at ${slug}.openvibe.website`, link: address });
        p.sources[0].emit('agent', snap({ id: 'apr_2', state: 'failed' }));
        assert.match(p.shown().text, /couldn\u2019t go live/);
        assert.strictEqual(p.$('ed-status').dataset.kind, 'bad');
    });

    await check('the Publish button shows "Live at" only when Space says the address serves it', async () => {
        for (const live of [false, true]) {
            const p = editorPage();
            p.$('ed-publish').fire('click');
            await flush();
            const post = p.fetches.find((f) => f.method === 'POST' && /\/publish$/.test(f.url));
            post.answer({ space: { published: true }, url: address, live });
            await flush();
            if (live) assert.deepStrictEqual(p.shown(), { text: `Live at ${slug}.openvibe.website`, link: address });
            else assert.doesNotMatch(p.shown().text, /Live at/);
        }
    });

    await check('after an unpublish, the agent\u2019s old approved publish does not make the editor say it is published', async () => {
        const p = editorPage();
        const snap = (publish) => ({ status: 'running', task: TASK, files: [{ path: 'index.html', content: '<p>now</p>' }], publish });
        p.sources[0].emit('agent', snap({ id: unpublishedSnap.publish.id, state: 'approved', live: true, url: address }));
        assert.strictEqual(p.$('ed-publish').lastChild.textContent, ' Update');
        // The person unpublishes in the settings; the next snapshot is the server's own after that unpublish.
        p.$('ed-unpublish').fire('click');
        await flush();
        p.fetches.find((f) => f.method === 'POST' && /\/unpublish$/.test(f.url)).answer({ space: { published: false } });
        await flush();
        assert.strictEqual(p.shown().text, 'Unpublished');
        p.sources[0].emit('agent', { ...snap(unpublishedSnap.publish), files: [{ path: 'index.html', content: '<p>later</p>' }] });
        assert.strictEqual(p.$('ed-publish').lastChild.textContent, ' Publish', 'the button still offers Publish');
        assert.strictEqual(p.shown().text, 'Unpublished', 'and nothing says it is published');
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
