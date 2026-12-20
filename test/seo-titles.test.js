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

const titleOf = (html) => (html.match(/<title>([^<]*)<\/title>/) || [])[1] || '';
const metaOf = (html, name) => (html.match(new RegExp(`<meta name="${name}" content="([^"]*)"`)) || [])[1] || '';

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
    await check('the spaces gallery title names what the spaces are', async () => {
        const r = await t.get(DASHBOARD, '/spaces');
        assert.strictEqual(r.status, 200);
        assert.ok(titleOf(r.text).includes('Web Apps People Made'), titleOf(r.text));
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
