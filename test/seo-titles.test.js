'use strict';
/**
 * Searched titles (M6-1): the home names what people search for ("make a web app with AI") instead of
 * falling back to the room default, the spaces gallery is not titled plain "Spaces", and a published
 * space's page title/description say it is a web app people made and can open — without claiming the
 * staff-only hosting launch is public. Signed-out readers still get the public pages; the editor and
 * dashboard stay off the public surface.
 */
const assert = require('assert');
const { boot, check, done, DASHBOARD } = require('./stageb/boot');
const { spacePage } = require('../server/spaces/render');

const titleOf = (html) => (html.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
const metaOf = (html, name) => (html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '';

(async () => {
    const t = await boot();
    await check('home title and description carry the searched words', async () => {
        const r = await t.get(DASHBOARD, '/');
        assert.strictEqual(r.status, 200);
        assert.ok(titleOf(r.text).includes('Make a Web App with AI'), titleOf(r.text));
        assert.ok(titleOf(r.text).length <= 60, `home title too long (${titleOf(r.text).length})`);
        const desc = metaOf(r.text, 'description');
        assert.ok(/web app with AI/i.test(desc) && /in your browser/i.test(desc), desc);
        assert.ok(desc.length <= 160, `home description too long (${desc.length})`);
        assert.doesNotMatch(r.text, /free public hosting/i, 'staff-only hosting is not dressed as public');
    });
    await check('the spaces gallery title names what the spaces are, without claiming AI authorship', async () => {
        const r = await t.get(DASHBOARD, '/spaces');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(titleOf(r.text), 'Spaces: Small Web Apps Anyone Can Make · OpenVibe.Space');
        assert.ok(!/made with ai/i.test(titleOf(r.text)), 'gallery title does not claim every space was made with AI');
        assert.ok(/template/i.test(metaOf(r.text, 'description')) && /editor/i.test(metaOf(r.text, 'description')), `gallery description names every build path: ${metaOf(r.text, 'description')}`);
    });
    await check('a published space detail keeps its full name, a neutral label and its description', async () => {
        const ada = t.user('ada');
        const viewer = { kind: 'user', subject: ada.subject, user: { username: ada.username, display_name: 'Ada' } };
        const files = [{ path: 'index.html', content: '<h1>hi</h1>' }];
        const longName = 'Grandmas Kitchen Recipe Box and Planner';
        assert.strictEqual(longName.length, 39, 'the long-name case is exactly 39 chars');
        for (const name of ['Quiz Night', longName]) {
            const space = await t.ctx.spaces.create(viewer, { name, description: '', files });
            await t.ctx.spaces.publish(viewer, space);
            const r = await t.get(DASHBOARD, `/spaces/${space.slug}`);
            assert.strictEqual(r.status, 200, `${name}: ${r.status}`);
            const expectedTitle = `${name} on OpenVibe.Space`;
            assert.strictEqual(titleOf(r.text), expectedTitle);
            assert.strictEqual(metaOf(r.text, 'og:title'), expectedTitle, `${name}: OG title matches`);
            assert.strictEqual(metaOf(r.text, 'twitter:title'), expectedTitle, `${name}: Twitter title matches`);
            assert.ok(titleOf(r.text).length <= 60, `${name}: title within 60 chars (${titleOf(r.text).length})`);
            assert.ok(titleOf(r.text).includes(name), `${name}: full name preserved, suffix intact`);
            assert.ok(!/made with ai/i.test(titleOf(r.text)), `${name}: no AI-authorship claim in the title`);
            const desc = metaOf(r.text, 'description');
            assert.ok(desc.startsWith(`${name}: a web app on OpenVibe.Space`), `${name}: neutral fallback description: ${desc}`);
            assert.ok(!/made with OpenVibe AI/i.test(desc), `${name}: no AI-authorship claim in the description`);
        }
        // A draft (never published) gets the same neutral title and stays noindex — render-level, since a
        // draft detail is the owner's page, not a public one.
        const draft = await t.ctx.spaces.create(viewer, { name: 'Secret Draft', description: '', files });
        const html = String(spacePage({ viewer: null, space: draft, owner: false, url: null, csrf: '', forkedFrom: null }));
        assert.strictEqual(titleOf(html), 'Secret Draft on OpenVibe.Space');
        assert.ok(!/made with ai/i.test(titleOf(html)), 'draft title makes no AI-authorship claim');
        assert.match(html, /<meta name="robots" content="noindex/);
    });
    await check('llms.txt home note uses the searched words', async () => {
        const r = await t.get(DASHBOARD, '/llms.txt');
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /make a web app with AI/i);
    });
    await check('signed out, the space editor is still not a public page', async () => {
        const r = await t.get(DASHBOARD, '/spaces/new');
        assert.notStrictEqual(r.status, 200, `expected refusal or redirect, got ${r.status}`);
        assert.doesNotMatch(r.text, /Make a Web App with AI, No Code Needed<\/title>/, 'no indexed marketing title on the private page');
    });
    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
