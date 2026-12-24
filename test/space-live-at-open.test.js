'use strict';
/**
 * The editor opened on a space that is already published (plan 2026-10-22, "Follow Space builds and publish from the
 * preview"): the page is made with the same check as the Publish button (server/spaces/live-at.js), so the editor says
 * "Live at <address>" beside the preview only when the space's own address serves it, says the address isn't showing it
 * when it does not, and says nothing when the check itself failed or the space is not published.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./stageb/boot');
const { csrfToken } = require('../server/auth/forms');

const ORIGIN = 'https://openvibe.space';
const bootOf = (page) => JSON.parse(page.text.match(/<script type="application\/json" id="sp-boot">([\s\S]*?)<\/script>/)[1].replace(/\\u003c/g, '<'));

(async () => {
    const t = await boot();
    const alice = t.user('alice');
    const staff = { kind: 'user', subject: t.user('root', { role: 'admin' }).subject, staff: true };
    const csrf = (u) => csrfToken(t.config, { subject: u.subject });
    const edit = (method, p, json) => t.api(method, p, { session: alice, json, headers: { origin: ORIGIN, 'x-csrf-token': csrf(alice) } });
    const opened = async (slug) => {
        const page = await t.api('GET', `/spaces/${slug}/edit`, { session: alice });
        assert.strictEqual(page.status, 200, page.text);
        return bootOf(page);
    };
    const made = await t.api('POST', '/spaces/new', { session: alice, form: { csrf: csrf(alice), template: 'guestbook' }, headers: { origin: ORIGIN } });
    assert.strictEqual(made.status, 303, made.text);
    const slug = /^\/spaces\/([^/]+)\/edit$/.exec(made.headers.location)[1];
    const address = `https://${slug}.openvibe.website`;
    assert.strictEqual((await edit('PUT', `/spaces/${slug}/files`, { files: [{ path: 'index.html', content: '<h1>Guests</h1>' }] })).status, 200);
    const boots = {};

    try {
        await check('a space never published opens without a live state', async () => {
            boots.draft = await opened(slug);
            assert.strictEqual(boots.draft.live, null);
        });

        await check('a published space whose address serves it opens with live: true and its address', async () => {
            const r = await edit('POST', `/spaces/${slug}/publish`);
            assert.strictEqual(r.status, 200, r.text);
            boots.live = await opened(slug);
            assert.deepStrictEqual(boots.live.live, { live: true, url: address });
            assert.match((await t.get(`${slug}.openvibe.website`, '/')).text, /Guests/, 'and it does');
        });

        await check('a published space staff took down opens with live: false', async () => {
            const space = await t.ctx.spaces.getBySlug(slug);
            await t.ctx.takedowns.takeDown(staff, 'site', space.site_id, 'test');
            try {
                boots.down = await opened(slug);
                assert.deepStrictEqual(boots.down.live, { live: false, url: address });
                assert.strictEqual(boots.down.space.published, true);
            } finally { await t.ctx.takedowns.lift(staff, 'site', space.site_id); }
        });

        await check('a check that fails is not read as live (nor as not live): the page still opens', async () => {
            const resolve = t.ctx.tenant.resolve;
            t.ctx.tenant.resolve = async (host) => { if (host === `${slug}.openvibe.website`) throw new Error('database gone'); return resolve(host); };
            try {
                boots.failed = await opened(slug);
                assert.strictEqual(boots.failed.live, null);
                assert.strictEqual(boots.failed.space.published, true);
            } finally { t.ctx.tenant.resolve = resolve; }
        });

        await check('after an unpublish the editor opens without a live state', async () => {
            assert.strictEqual((await edit('POST', `/spaces/${slug}/unpublish`)).status, 200);
            boots.unpublished = await opened(slug);
            assert.strictEqual(boots.unpublished.live, null);
            assert.strictEqual(boots.unpublished.space.published, false);
        });
    } finally { await t.close(); }

    // ── The editor, run against a small fake page with each boot the server sent ──
    const editorJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'space-editor.js'), 'utf8');
    function editorOpened(bootJson) {
        class El {
            constructor(id) { this.id = id; this.l = {}; this.dataset = {}; this.hidden = false; this.kids = null; this._text = ''; this.value = ''; this.srcdoc = ''; this.elements = {}; this.classList = { toggle() {}, add() {}, remove() {}, contains: () => false }; this.style = {}; this.lastChild = { textContent: '' }; }
            get textContent() { return this.kids ? this.kids.map((k) => (typeof k === 'string' ? k : k.textContent)).join('') : this._text; }
            set textContent(v) { this.kids = null; this._text = String(v); }
            addEventListener(type, fn) { (this.l[type] = this.l[type] || []).push(fn); }
            replaceChildren(...k) { this.kids = k; }
            append(...k) { this.kids = (this.kids || [this._text]).concat(k); }
            setAttribute() {} getAttribute() { return null; } remove() {} insertBefore() {} focus() {} close() {} showModal() {}
            closest() { return null; } querySelector() { return null; } querySelectorAll() { return []; }
        }
        const els = {};
        const $ = (id) => { if (!els[id]) { els[id] = new El(id); if (id === 'sp-boot') els[id].textContent = JSON.stringify(bootJson); } return els[id]; };
        const win = {
            document: { getElementById: $, createElement: (tag) => new El(tag), addEventListener() {}, querySelectorAll: () => [], title: '' },
            fetch: () => new Promise(() => {}),
            setTimeout: () => 0, clearTimeout() {}, addEventListener() {},
            confirm: () => true, alert() {}, prompt: () => '', navigator: {}, location: {},
        };
        win.window = win;
        vm.runInNewContext(editorJs, win, { filename: 'space-editor.js' });
        const st = $('ed-status');
        return { text: st.textContent, link: (st.kids || []).filter((k) => typeof k !== 'string').map((a) => a.href)[0] || null };
    }

    await check('the editor opens saying "Live at" only for the page the check found live', async () => {
        assert.deepStrictEqual(editorOpened(boots.live), { text: `Live at ${slug}.openvibe.website`, link: address });
        const down = editorOpened(boots.down);
        assert.doesNotMatch(down.text, /Live at/);
        assert.match(down.text, /isn\u2019t showing it yet/);
        assert.deepStrictEqual(editorOpened(boots.failed), { text: '', link: null });
        assert.deepStrictEqual(editorOpened(boots.draft), { text: '', link: null });
        assert.deepStrictEqual(editorOpened(boots.unpublished), { text: '', link: null });
        // A live state on a page whose space reads unpublished is not shown either.
        assert.deepStrictEqual(editorOpened({ ...boots.live, space: { ...boots.live.space, published: false } }), { text: '', link: null });
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
