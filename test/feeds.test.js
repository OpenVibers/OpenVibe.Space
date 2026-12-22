'use strict';
/**
 * /feed.xml, /feed.atom and /feed.json: the newest public spaces from the gallery feed query, built with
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
            assert.match(rss.text, new RegExp(`<guid isPermaLink="false">urn:openvibe\\.space:${secondId}</guid>`));
            assert.match(rss.text, /<description>Small polls for friends\.<\/description><pubDate>/);
            assert.match(rss.text, /<author>noreply@openvibe\.space<\/author>/, 'RSS author is a valid email address');
            assert.match(rss.text, /<description>Small polls for friends\.<\/description><pubDate>/);
            assert.ok(rss.text.indexOf('Quick polls') < rss.text.indexOf('Guestbook'), 'newest first');
            assert.ok(rss.text.includes(`spaces/${first}</link>`) && rss.text.includes(`urn:openvibe.space:${firstId}`));
            for (const hiddenName of [draft, hidden]) assert.ok(!rss.text.includes(`spaces/${hiddenName}`), 'drafts and unlisted spaces stay out');
            assert.ok(!rss.text.includes('Secret draft') && !rss.text.includes('Link only'));

            const atom = await t.api('GET', '/feed.atom');
            assert.strictEqual(atom.status, 200, atom.text);
            assert.match(atom.headers['content-type'], /^application\/atom\+xml/);
            assert.strictEqual(atom.headers['cache-control'], 'public, max-age=300');
            assert.ok(atom.headers.etag, 'Atom has an ETag');
            assert.match(atom.text, /<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/);
            assert.ok(atom.text.includes(`<id>urn:openvibe.space:${secondId}</id>`), 'Atom keeps the existing stable entry id');
            assert.match(atom.text, /<author><name>Bob<\/name><\/author>|<author><name>bob<\/name><\/author>/);
            assert.match(atom.text, new RegExp(`<title>Quick polls</title><link href="https://openvibe\\.space/spaces/${second}"/>`));
            assert.ok(!atom.text.includes('Secret draft') && !atom.text.includes('Link only'));
            const cached = await t.api('GET', '/feed.atom', { headers: { 'if-none-match': atom.headers.etag } });
            assert.strictEqual(cached.status, 304, 'If-None-Match revalidates with 304');

            const json = await t.api('GET', '/feed.json');
            const jsonAgain = await t.api('GET', '/feed.json');
            assert.strictEqual(json.status, 200, json.text);
            assert.match(json.headers['content-type'], /^application\/feed\+json/);
            assert.strictEqual(json.headers['cache-control'], 'public, max-age=300');
            assert.ok(json.headers.etag, 'JSON Feed has an ETag');
            assert.strictEqual(json.text, jsonAgain.text, 'the JSON Feed is byte-identical between calls');
            const feed = JSON.parse(json.text);
            assert.strictEqual(feed.version, 'https://jsonfeed.org/version/1.1');
            assert.strictEqual(feed.title, 'OpenVibe.Space: newest public spaces');
            assert.strictEqual(feed.home_page_url, 'https://openvibe.space/spaces');
            assert.strictEqual(feed.feed_url, 'https://openvibe.space/feed.json');
            assert.strictEqual(feed.description, 'The newest public spaces made on OpenVibe.Space, with their makers and publish times.');
            assert.deepStrictEqual(feed.authors, [{ name: 'OpenVibe.Space: newest public spaces', url: 'https://openvibe.space/spaces' }]);
            assert.ok(Array.isArray(feed.items) && feed.items.length === 2, 'only the two public spaces are listed');
            assert.strictEqual(feed.items[0].id, `urn:openvibe.space:${secondId}`);
            assert.strictEqual(feed.items[0].url, `https://openvibe.space/spaces/${second}`);
            assert.strictEqual(feed.items[0].title, 'Quick polls');
            assert.strictEqual(feed.items[0].content_text, 'Small polls for friends.');
            assert.deepStrictEqual(feed.items[0].authors, [{ name: 'bob' }]);
            assert.ok(Date.parse(feed.items[0].date_published) > Date.parse(feed.items[1].date_published), 'newest first');
            assert.strictEqual(feed.items[1].id, `urn:openvibe.space:${firstId}`);
            assert.ok(!json.text.includes('Secret draft') && !json.text.includes('Link only'));
            assert.ok(!json.text.includes(draft) && !json.text.includes(hidden));
            assert.strictEqual((await t.api('GET', '/feed.json', { headers: { 'if-none-match': json.headers.etag } })).status, 304, 'JSON Feed If-None-Match revalidates with 304');
            assert.strictEqual((await t.api('GET', '/feed.json', { headers: { 'if-none-match': '"stale"' } })).status, 200);

            for (const p of ['/', '/spaces']) {
                const page = await t.api('GET', p);
                assert.ok(page.text.includes('<link rel="alternate" type="application/rss+xml" title="OpenVibe.Space: newest public spaces" href="/feed.xml">'), `${p}: RSS head link`);
                assert.ok(page.text.includes('<link rel="alternate" type="application/atom+xml" title="OpenVibe.Space: newest public spaces" href="/feed.atom">'), `${p}: Atom head link`);
                assert.ok(page.text.includes('<link rel="alternate" type="application/feed+json" title="OpenVibe.Space: newest public spaces" href="/feed.json">'), `${p}: JSON Feed head link`);
            }
            const llms = (await t.api('GET', '/llms.txt')).text;
            assert.ok(llms.includes('- [Feeds](https://openvibe.space/feed.xml): RSS, Atom (https://openvibe.space/feed.atom) and JSON Feed (https://openvibe.space/feed.json) for the newest public spaces'), llms);
        });
        await check('draft edits and private settings leave the feeds alone; public metadata edits update them; activated publishes preserve identity', async () => {
            const feedState = async () => {
                const json = await t.api('GET', '/feed.json');
                const rss = await t.api('GET', '/feed.xml');
                const atom = await t.api('GET', '/feed.atom');
                const item = JSON.parse(json.text).items.find((it) => it.id === `urn:openvibe.space:${secondId}`);
                assert.ok(item);
                return { json, rss, atom, item };
            };
            const start = await feedState();
            assert.strictEqual(start.item.id, `urn:openvibe.space:${secondId}`);
            assert.strictEqual(start.item.url, `https://openvibe.space/spaces/${second}`);
            assert.strictEqual(start.item.title, 'Quick polls');
            assert.strictEqual(start.item.content_text, 'Small polls for friends.');
            assert.ok(start.item.date_published);
            assert.strictEqual(Object.hasOwn(start.item, 'date_modified'), false);

            // A draft file save updates the editor row but not the live feed or ETags.
            t.clock.advance(120_000);
            const draft = await edit(bob, 'PUT', `/spaces/${second}/files`, { files: [{ path: 'index.html', content: '<!doctype html><title>Quick polls draft</title>' }] });
            assert.strictEqual(draft.status, 200, draft.text);
            const afterDraft = await feedState();
            assert.strictEqual(afterDraft.json.text, start.json.text, 'a draft file save leaves the JSON Feed unchanged');
            assert.strictEqual(afterDraft.json.headers.etag, start.json.headers.etag);
            assert.strictEqual(afterDraft.rss.text, start.rss.text);
            assert.strictEqual(afterDraft.atom.text, start.atom.text);

            // Private settings (instructions/embed) update the editor row only: feeds stay byte-identical.
            t.clock.advance(120_000);
            const privateEdit = await edit(bob, 'PUT', `/spaces/${second}/settings`, { instructions: 'A private editor note', embeddable: true, agent_review: true });
            assert.strictEqual(privateEdit.status, 200, privateEdit.text);
            const afterPrivate = await feedState();
            assert.strictEqual(afterPrivate.json.text, start.json.text, 'private settings leave the JSON Feed unchanged');
            assert.strictEqual(afterPrivate.json.headers.etag, start.json.headers.etag);
            assert.strictEqual(afterPrivate.rss.text, start.rss.text);
            assert.strictEqual(afterPrivate.atom.text, start.atom.text);

            // Public metadata (name/description) changes the feed entry and ETag, preserving id, URL and first-published date.
            t.clock.advance(120_000);
            const publicEdit = await edit(bob, 'PUT', `/spaces/${second}/settings`, { name: 'Quick polls renamed', description: 'Renamed polls for friends.' });
            assert.strictEqual(publicEdit.status, 200, publicEdit.text);
            const afterPublic = await feedState();
            assert.strictEqual(afterPublic.item.id, start.item.id);
            assert.strictEqual(afterPublic.item.url, start.item.url);
            assert.strictEqual(afterPublic.item.date_published, start.item.date_published);
            assert.strictEqual(Object.hasOwn(afterPublic.item, 'date_modified'), false);
            assert.strictEqual(afterPublic.item.title, 'Quick polls renamed');
            assert.strictEqual(afterPublic.item.content_text, 'Renamed polls for friends.');
            assert.notStrictEqual(afterPublic.json.headers.etag, start.json.headers.etag, 'the JSON Feed ETag changes with public metadata');
            assert.ok(afterPublic.rss.text.includes('Quick polls renamed') && afterPublic.rss.text.includes(`https://openvibe.space/spaces/${second}`));
            assert.ok(afterPublic.atom.text.includes('Quick polls renamed') && afterPublic.atom.text.includes(`https://openvibe.space/spaces/${second}`));
            assert.notStrictEqual(afterPublic.rss.headers.etag, start.rss.headers.etag);
            assert.notStrictEqual(afterPublic.atom.headers.etag, start.atom.headers.etag);

            // Activating the pending draft publishes the new live files; identity, metadata date and RSS/Atom bytes stay put.
            t.clock.advance(120_000);
            const pub = await edit(bob, 'POST', `/spaces/${second}/publish`);
            assert.strictEqual(pub.status, 200, pub.text);
            const afterPublish = await feedState();
            assert.strictEqual(afterPublish.item.id, start.item.id);
            assert.strictEqual(afterPublish.item.url, start.item.url);
            assert.strictEqual(afterPublish.item.date_published, start.item.date_published);
            assert.strictEqual(Object.hasOwn(afterPublish.item, 'date_modified'), false);
            assert.strictEqual(afterPublish.item.title, 'Quick polls renamed');
            assert.strictEqual(afterPublish.item.content_text, 'Renamed polls for friends.');
            assert.strictEqual(afterPublish.json.text, afterPublic.json.text, 'an activated publish without metadata changes leaves the JSON Feed unchanged');
            assert.strictEqual(afterPublish.json.headers.etag, afterPublic.json.headers.etag);
            assert.strictEqual(afterPublish.rss.text, afterPublic.rss.text, 'RSS behavior is preserved across activation');
            assert.strictEqual(afterPublish.atom.text, afterPublic.atom.text, 'Atom behavior is preserved across activation');
            assert.strictEqual(afterPublish.rss.headers.etag, afterPublic.rss.headers.etag);
            assert.strictEqual(afterPublish.atom.headers.etag, afterPublic.atom.headers.etag);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
