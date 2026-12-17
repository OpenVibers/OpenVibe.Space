'use strict';
/**
 * /feed.xml and /feed.atom: the newest public spaces from the gallery feed query, built with
 * openvibe-shared/seo.feedXml. Drafts and unlisted spaces stay out; feeds carry Cache-Control and
 * an ETag (304 on If-None-Match); home and gallery link them, and llms.txt names them.
 */
const assert = require('assert');
const { boot, check, done } = require('./stageb/boot');
const { csrfToken } = require('../server/auth/forms');

const ORIGIN = 'https://openvibe.space';

(async () => {
    const t = await boot();
    const alice = t.user('alice'), bob = t.user('bob');
    const csrf = (u) => csrfToken(t.config, { subject: u.subject });
    const form = (u, path, fields) => t.api('POST', path, { session: u, form: { csrf: csrf(u), ...fields }, headers: { origin: ORIGIN } });
    const edit = (u, method, path, json) => t.api(method, path, { session: u, json, headers: { origin: ORIGIN, 'x-csrf-token': csrf(u) } });
    const create = async (user, name, description) => {
        const r = await form(user, '/spaces/new', { template: 'guestbook' });
        assert.strictEqual(r.status, 303, r.text);
        const slug = /^\/spaces\/([^/]+)\/edit$/.exec(r.headers.location)[1];
        assert.strictEqual((await edit(user, 'PUT', `/spaces/${slug}/files`, { files: [{ path: 'index.html', content: `<!doctype html><title>${name}</title>` }] })).status, 200);
        assert.strictEqual((await edit(user, 'PUT', `/spaces/${slug}/settings`, { name, description, capabilities: ['profile', 'data'], visibility: 'public' })).status, 200);
        return slug;
    };
    const publish = async (user, slug) => {
        const r = await edit(user, 'POST', `/spaces/${slug}/publish`);
        assert.strictEqual(r.status, 200, r.text);
        return (await t.ctx.spaces.getBySlug(slug)).id;
    };
    try {
        const first = await create(alice, 'Guestbook', 'A friendly guestbook.');
        const firstId = await publish(alice, first);
        t.clock.advance(60_000);
        const second = await create(bob, 'Quick polls', 'Small polls for friends.');
        const secondId = await publish(bob, second);
        // A draft and an unlisted space never appear.
        const draft = await create(bob, 'Secret draft', 'Not published.');
        const hidden = await create(alice, 'Link only', 'Not in the gallery.');
        await publish(alice, hidden);
        assert.strictEqual((await edit(alice, 'PUT', `/spaces/${hidden}/settings`, { visibility: 'unlisted' })).status, 200);

        await check('RSS and Atom feeds list only the newest public spaces with real fields and validators', async () => {
            const rss = await t.api('GET', '/feed.xml');
            assert.strictEqual(rss.status, 200, rss.text);
            assert.match(rss.headers['content-type'], /^application\/rss\+xml/);
            assert.strictEqual(rss.headers['cache-control'], 'public, max-age=300');
            assert.ok(rss.headers.etag, 'RSS has an ETag');
            assert.match(rss.text, /<rss version="2\.0"/);
            assert.match(rss.text, new RegExp(`<title>Quick polls</title><link>https://openvibe\\.space/spaces/${second}</link>`));
            assert.match(rss.text, new RegExp(`<guid isPermaLink="false">tag:openvibe\\.space,2026:space/${secondId}</guid>`));
            assert.match(rss.text, /<description>Small polls for friends\.<\/description><pubDate>/);
            assert.match(rss.text, /<author>noreply@openvibe\.space<\/author>/, 'RSS author is a valid email address');
            assert.match(rss.text, /<description>Small polls for friends\.<\/description><pubDate>/);
            assert.ok(rss.text.indexOf('Quick polls') < rss.text.indexOf('Guestbook'), 'newest first');
            assert.ok(rss.text.includes(`spaces/${first}</link>`) && rss.text.includes(`tag:openvibe.space,2026:space/${firstId}`));
            for (const hiddenName of [draft, hidden]) assert.ok(!rss.text.includes(`spaces/${hiddenName}`), 'drafts and unlisted spaces stay out');
            assert.ok(!rss.text.includes('Secret draft') && !rss.text.includes('Link only'));

            const atom = await t.api('GET', '/feed.atom');
            assert.strictEqual(atom.status, 200, atom.text);
            assert.match(atom.headers['content-type'], /^application\/atom\+xml/);
            assert.strictEqual(atom.headers['cache-control'], 'public, max-age=300');
            assert.ok(atom.headers.etag, 'Atom has an ETag');
            assert.match(atom.text, /<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/);
            assert.match(atom.text, /<id>tag:openvibe\.space,2026:space\//, 'Atom entry ids use the registered tag: URI scheme');
            assert.ok(!atom.text.includes('<id>urn:openvibe.space:'), 'no invalid urn: entry id');
            assert.match(atom.text, /<author><name>Bob<\/name><\/author>|<author><name>bob<\/name><\/author>/);
            assert.match(atom.text, new RegExp(`<title>Quick polls</title><link href="https://openvibe\\.space/spaces/${second}"/>`));
            assert.ok(!atom.text.includes('Secret draft') && !atom.text.includes('Link only'));
            const cached = await t.api('GET', '/feed.atom', { headers: { 'if-none-match': atom.headers.etag } });
            assert.strictEqual(cached.status, 304, 'If-None-Match revalidates with 304');

            for (const p of ['/', '/spaces']) {
                const page = await t.api('GET', p);
                assert.ok(page.text.includes('<link rel="alternate" type="application/rss+xml" title="OpenVibe.Space: newest public spaces" href="/feed.xml">'), `${p}: RSS head link`);
                assert.ok(page.text.includes('<link rel="alternate" type="application/atom+xml" title="OpenVibe.Space: newest public spaces" href="/feed.atom">'), `${p}: Atom head link`);
            }
            const llms = (await t.api('GET', '/llms.txt')).text;
            assert.ok(llms.includes('- [Feeds](https://openvibe.space/feed.xml): RSS and Atom (https://openvibe.space/feed.atom) for the newest public spaces'), llms);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
