'use strict';
// Views on everything (the owner, 12-25: "add the views feature to everything else, like pastes and posts"): a published
// public space's card in the gallery names the item OpenVibe.Media counts (data-ov-view="space:space:<id>", the type and
// id Space's feed hands Network) with the place for its eye and number after the author, and its page says it is open
// on <main> (data-ov-view-open) with the same place in its meta line. A draft, an unlisted space, one taken down or
// unpublished carries neither, and its owner's own list counts nothing.
const assert = require('assert');
const { boot, check, done } = require('./stageb/boot');
const { csrfToken } = require('../server/auth/forms');

const ORIGIN = 'https://openvibe.space';

(async () => {
    const t = await boot();
    const alice = t.user('alice');
    const staff = { kind: 'user', subject: t.user('root', { role: 'admin' }).subject, staff: true };
    const csrf = csrfToken(t.config, { subject: alice.subject });
    const edit = (method, p, json) => t.api(method, p, { session: alice, json, headers: { origin: ORIGIN, 'x-csrf-token': csrf } });
    const made = await t.api('POST', '/spaces/new', { session: alice, form: { csrf, template: 'trivia' }, headers: { origin: ORIGIN } });
    assert.strictEqual(made.status, 303, made.text);
    const slug = /^\/spaces\/([^/]+)\/edit$/.exec(made.headers.location)[1];
    const space = await t.ctx.spaces.getBySlug(slug);
    const ref = `space:space:${space.id}`;
    const page = async (session) => {
        const r = await t.api('GET', `/spaces/${slug}`, session ? { session } : {});
        assert.strictEqual(r.status, 200, r.text);
        return r.text;
    };
    const galleryCard = async () => {
        const r = await t.api('GET', '/spaces');
        assert.strictEqual(r.status, 200, r.text);
        const at = r.text.indexOf(`href="/spaces/${slug}"`);
        if (at < 0) return null;
        const from = r.text.lastIndexOf('<article', at);
        return r.text.slice(from, r.text.indexOf('</article>', at) + 10);
    };
    const silent = (html, what) => {
        assert.ok(!/data-ov-view(?:-open|-count)?[=\s>]/.test(html), `${what}: not counted and no place for a number`);
    };

    try {
        await check('a draft is not counted: its page has no ref and no number, and it is in no list', async () => {
            silent(await page(alice), 'the draft page');
            assert.strictEqual(await galleryCard(), null);
            silent((await t.api('GET', '/spaces/mine', { session: alice })).text, 'your own spaces');
        });

        await check('published for everyone: its card counts it, with the number after the author', async () => {
            assert.strictEqual((await edit('POST', `/spaces/${slug}/publish`)).status, 200);
            assert.strictEqual((await edit('PUT', `/spaces/${slug}/settings`, { visibility: 'public' })).status, 200);
            const card = await galleryCard();
            assert.ok(card, 'it is in the gallery');
            assert.match(card, new RegExp(`^<article class="sp-card" data-ov-view="${ref}" data-ov-view-creator="${alice.subject}">`));
            assert.match(card, /<footer><span>by [^<]+<span class="sp-views" data-ov-view-count><\/span><\/span>/, 'the place stands with the author');
            assert.strictEqual((card.match(/data-ov-view-count/g) || []).length, 1);
        });

        await check('and its page says it is open, on <main>, with the number in its meta line', async () => {
            for (const html of [await page(null), await page(alice)]) {
                assert.match(html, new RegExp(`<main id="main" class="page" data-ov-view-open="${ref}" data-ov-view-creator="${alice.subject}">`));
                assert.match(html, new RegExp(`<p class="sp-muted">by <a [^>]+>[^<]+</a><span class="sp-views" data-ov-view-count="${ref}"></span> · `));
                assert.strictEqual((html.match(/data-ov-view-open=/g) || []).length, 1, 'once');
            }
        });

        await check('unlisted: only by its link, so not counted for others and it says nothing', async () => {
            assert.strictEqual((await edit('PUT', `/spaces/${slug}/settings`, { visibility: 'unlisted' })).status, 200);
            silent(await page(null), 'the unlisted page');
            assert.strictEqual(await galleryCard(), null);
        });

        await check('taken down by staff: not counted', async () => {
            assert.strictEqual((await edit('PUT', `/spaces/${slug}/settings`, { visibility: 'public' })).status, 200);
            const live = await t.ctx.spaces.getBySlug(slug);
            await t.ctx.takedowns.takeDown(staff, 'site', live.site_id, 'test');
            try { silent(await page(alice), 'the page taken down'); } finally { await t.ctx.takedowns.lift(staff, 'site', live.site_id); }
            assert.match(await page(null), /data-ov-view-open=/, 'and counted again once it is back');
        });

        await check('unpublished: not counted', async () => {
            assert.strictEqual((await edit('POST', `/spaces/${slug}/unpublish`)).status, 200);
            silent(await page(alice), 'the unpublished page');
            assert.strictEqual(await galleryCard(), null);
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { process.stderr.write(`${err.stack}\n`); process.exit(1); });
