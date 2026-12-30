'use strict';
/**
 * The "not on the list" gate in a real headless Chrome (openvibe-shared 4.123.0's [data-ov-share-gate]): the space
 * page carries markup only, ov-share.js draws the gate when it loads, signed out it offers Sign in, and a signed-in
 * person who is not on the list is offered Ask for access — with no console error and no CSP refusal.
 *
 * Skipped (exit 0) without Chrome, or with OV_SKIP_BROWSER=1; OV_REQUIRE_BROWSER=1 makes a missing Chrome an error. The
 * page is served by this repo's own app on a temporary database, so the CSP headers the browser sees are Space's.
 */
const assert = require('assert');
const h = require('openvibe-shared/browser-harness');
const c = require('./helpers/chrome');
c.needChrome('share-gate-chrome');
const { boot, check, done } = require('./helpers/app');

const REFUSED = /Content Security Policy|Refused to (?:load|execute|apply)|Uncaught SyntaxError/i;

(async () => {
    const t = await boot();
    const alice = t.network.addUser({ network_user_id: 21, username: 'alice' });
    t.network.addUser({ network_user_id: 22, username: 'bob' });
    const sam = t.network.addUser({ network_user_id: 23, username: 'sam' });
    const tok = (u) => t.network.sign({ id: u.network_user_id, subject_id: u.subject_id, username: u.username, display_name: u.display_name, role: 'user', aud: ['openvibe.network', 'openvibe.space'] });
    const spaces = t.app.locals.hosting.spaces;
    const space = await spaces.create({ kind: 'user', subject: alice.subject_id, user: { username: 'alice', display_name: 'alice' } }, { name: 'Secret plan', description: 'SECRET-PLAN', files: [{ path: 'index.html', content: '<h1>SECRET-PLAN</h1>' }] });
    await t.app.locals.hosting.sharing.shares.setAudience(
        { subject: { type: 'user', id: alice.subject_id } }, { service: 'space', kind: 'space', id: space.id }, 'people',
    );
    const url = `${t.base}/spaces/${space.slug}`;

    let browser;
    const pages = [];
    // Every console error, page error and browser log entry (a CSP refusal is one) of every page this test opened.
    const errors = () => pages.flatMap((p) => p.state.errors.map((e) => e.text));
    const settled = async (p) => {
        await c.until(p, "document.querySelector('#share-gate .ov-share-gate')", { timeout: 8000, why: 'the gate is drawn' });
        return await p.evaluate("document.querySelector('#share-gate').textContent.replace(/\\s+/g, ' ').trim()");
    };
    const open = async (as) => {
        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx);
        pages.push(p);
        if (as) await c.setCookie(p, 'ov_token', tok(as), t.base);
        await p.goto(url);
        return { p, ctx };
    };

    try {
        await check('headless Chrome: the gate draws itself, signed out, with Sign in', async () => {
            browser = await c.start();
            const { p, ctx } = await open(null);
            assert.strictEqual(p.state.doc && p.state.doc.status, 404, 'the gate answers 404, never the space');
            const text = await settled(p);
            assert.ok(/Sign in/.test(text), `signed out the gate offers Sign in, got: ${text}`);
            const href = await p.evaluate("document.querySelector('#share-gate .ov-share-gate a').getAttribute('href')");
            assert.match(href, /^\/auth\/login\?next=/);
            await ctx.dispose();
        });

        await check('headless Chrome: a stranger is offered Ask for access', async () => {
            const { p, ctx } = await open(sam);
            const text = await settled(p);
            assert.ok(/Ask for access/.test(text), `a stranger is offered Ask for access, got: ${text}`);
            assert.ok(/@sam/.test(text), 'the gate names the account it is signed in as');
            await ctx.dispose();
        });

        await check('headless Chrome: no console error and no CSP refusal on the gate page', async () => {
            const refused = errors().filter((e) => REFUSED.test(e));
            assert.deepStrictEqual(refused, [], `the gate page was refused: ${refused.join(' | ')}`);
        });
    } finally {
        if (browser) await browser.close().catch(() => {});
        await t.close();
        done();
    }
})();
