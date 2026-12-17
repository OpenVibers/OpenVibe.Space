'use strict';
// A public space's page has its Markdown version, /spaces/<name>.md (the hosting routes took "<name>.md" for a space's name and answered 404).
// An unpublished or unlisted space has none and says nothing, and the .md files inside a space stay the space's own.
const assert = require('assert');
const { boot, check, done } = require('./stageb/boot');

const ORIGIN = 'https://openvibe.space';

(async () => {
    const t = await boot();
    const { csrfToken } = require('../server/auth/forms');
    const alice = t.user('alice');
    const csrf = csrfToken(t.config, { subject: alice.subject });
    const edit = (method, path, json) => t.api(method, path, { session: alice, json, headers: { origin: ORIGIN, 'x-csrf-token': csrf } });
    try {
        const made = await t.api('POST', '/spaces/new', { session: alice, form: { csrf, template: 'trivia' }, headers: { origin: ORIGIN } });
        const slug = /^\/spaces\/([^/]+)\/edit$/.exec(made.headers.location)[1];
        assert.strictEqual((await edit('PUT', `/spaces/${slug}/settings`, { name: 'Quiet Lighthouse Trivia' })).status, 200);
        const twin = () => t.api('GET', `/spaces/${slug}.md`);
        const nothing = async () => {
            const r = await twin();
            assert.notStrictEqual(r.status, 200);
            assert.ok(!String(r.text || '').includes('Quiet Lighthouse'), 'not even its name');
        };

        await check('a space that is not published has no Markdown version and says nothing', nothing);
        await check('nor has an unlisted one', async () => {
            assert.strictEqual((await edit('POST', `/spaces/${slug}/publish`)).status, 200);
            assert.strictEqual((await edit('PUT', `/spaces/${slug}/settings`, { visibility: 'unlisted' })).status, 200);
            await nothing();
        });

        await check('a public space has one, in the words of its page', async () => {
            assert.strictEqual((await edit('PUT', `/spaces/${slug}/settings`, { visibility: 'public' })).status, 200);
            const r = await twin();
            assert.strictEqual(r.status, 200, r.text);
            assert.match(String(r.headers['content-type']), /^text\/markdown/);
            assert.ok(r.text.includes('Quiet Lighthouse Trivia'));
            assert.notStrictEqual((await t.api('GET', '/spaces/no-such-space.md')).status, 200);
        });
        await check('gallery and public space negotiate Markdown, and HTML varies on Accept', async () => {
            const galleryMd = await t.api('GET', '/spaces.md');
            assert.strictEqual(galleryMd.status, 200, galleryMd.text);
            assert.match(String(galleryMd.headers['content-type']), /^text\/markdown/);
            assert.ok(galleryMd.text.includes('Spaces people made'));
            const trailingMd = await t.api('GET', '/spaces/', { headers: { accept: 'text/markdown' } });
            assert.strictEqual(trailingMd.status, 200, 'trailing-slash gallery negotiates Markdown');
            assert.match(String(trailingMd.headers['content-type']), /^text\/markdown/);
            assert.match(String(trailingMd.headers.vary || ''), /Accept/i, 'trailing-slash response varies by Accept');
            const galleryAcc = await t.api('GET', '/spaces', { headers: { accept: 'text/markdown' } });
            assert.strictEqual(galleryAcc.status, 200);
            assert.match(String(galleryAcc.headers['content-type']), /^text\/markdown/);
            assert.match(String(galleryAcc.headers.vary || ''), /Accept/i);
            const spaceAcc = await t.api('GET', `/spaces/${slug}`, { headers: { accept: 'text/markdown' } });
            assert.strictEqual(spaceAcc.status, 200);
            assert.match(String(spaceAcc.headers['content-type']), /^text\/markdown/);
            const galleryHtml = await t.api('GET', '/spaces', { headers: { accept: 'text/html' } });
            assert.match(String(galleryHtml.headers['content-type']), /^text\/html/);
            assert.match(String(galleryHtml.headers.vary || ''), /Accept/i);
        });
        await check('template start controls name the template', async () => {
            const g = await t.api('GET', '/spaces', { session: alice });
            assert.strictEqual(g.status, 200);
            assert.doesNotMatch(g.text, />Start from this</);
            assert.match(g.text, />Start from [A-Za-z][^<]*<\/button>/);
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stderr.write(`${err.stack}\n`); process.exit(1); });
