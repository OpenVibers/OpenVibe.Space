'use strict';
/**
 * The site's own feed list (plan §10c feed coverage v2): GET /api/v1/feed/public serves the newest
 * public spaces from the gallery feed through openvibe-shared/feed-source, so Network's one reader
 * picks Space up with no change there. Drafts and unlisted spaces never appear; the list is public,
 * CORS-open and ETag-cached.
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
        const draft = await create(bob, 'Secret draft', 'Not published.');
        const hidden = await create(alice, 'Link only', 'Not in the gallery.');
        await publish(alice, hidden);
        assert.strictEqual((await edit(alice, 'PUT', `/spaces/${hidden}/settings`, { visibility: 'unlisted' })).status, 200);

        await check('feed/public lists only the newest public spaces with the shared feed shape', async () => {
            let r = await t.api('GET', '/api/v1/feed/public');
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.headers['access-control-allow-origin'], '*');
            assert.match(String(r.headers['cache-control'] || ''), /public, max-age=60/);
            const body = r.json();
            assert.strictEqual(body.site, 'space');
            assert.strictEqual(body.site_name, 'Space');
            assert.ok(Number.isFinite(Date.parse(body.generated_at)), body.generated_at);
            assert.deepStrictEqual(body.items.map((i) => i.title), ['Quick polls', 'Guestbook'], 'newest first');
            assert.deepStrictEqual(body.items.map((i) => i.id), [secondId, firstId]);
            const [latest] = body.items;
            assert.strictEqual(latest.type, 'space');
            assert.strictEqual(latest.kind, 'update');
            assert.strictEqual(latest.text, 'Small polls for friends.');
            assert.strictEqual(latest.url, `https://openvibe.space/spaces/${second}`);
            assert.ok(Number.isFinite(Date.parse(latest.at)), latest.at);
            for (const secret of [draft, hidden]) assert.ok(!r.text.includes(`spaces/${secret}`), 'drafts and unlisted spaces stay out');
            assert.ok(!r.text.includes('Secret draft') && !r.text.includes('Link only'));

            const etag = r.headers.etag;
            assert.ok(etag, 'an ETag rides the list (Network re-reads it every pass)');
            const again = await t.api('GET', '/api/v1/feed/public', { headers: { 'if-none-match': etag } });
            assert.strictEqual(again.status, 304, 'If-None-Match revalidates with 304');
            r = await t.api('GET', '/api/v1/feed/public?limit=1');
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json().items.length, 1, 'limit caps the list');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
