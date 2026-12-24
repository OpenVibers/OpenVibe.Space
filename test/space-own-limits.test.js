'use strict';
/**
 * Your limits on Your spaces (plan 07 ID-03): a person sees how many spaces they own of the number they may own, the AI
 * builds left today and their own standing's name. The spaces follow the standing (a Regular ×4, a sanctioned person
 * half); the AI builds a day do not. Nobody sees another person's standing or numbers, and a person Space has not seen
 * a standing for gets the base with no standing named.
 */
const assert = require('assert');
const { boot, check, done } = require('./stageb/boot');
const render = require('../server/spaces/render');

(async () => {
    const t = await boot();
    const regular = t.user('reggie', { stn: 3 });
    const limited = t.user('lim', { stn: 0 });
    const plain = t.user('plainjane');
    const base = t.config.spaces.maxPerOwner;
    const builds = t.config.spaces.aiBuildsPerDay;
    const viewer = (u) => ({ kind: 'user', subject: u.subject, user: { username: u.username } });
    const make = (u, name) => t.ctx.spaces.create(viewer(u), { name, files: [{ path: 'index.html', content: '<h1>Hi</h1>' }] });
    const room = (html) => {
        const at = html.indexOf('id="sp-room-title"');
        assert.ok(at > 0, 'a Your limits card');
        return html.slice(at, html.indexOf('</section>', at));
    };
    const mine = async (u) => {
        const r = await t.api('GET', '/spaces/mine', { session: u });
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        return r.text;
    };

    await check('a Regular sees their own spaces of four times the base, the AI builds left today and their standing', async () => {
        await mine(regular);   // the session carries the standing
        await make(regular, 'One');
        await make(regular, 'Two');
        assert.ok(await t.ctx.spaces.spend(`build:${regular.subject}`, builds));
        const card = room(await mine(regular));
        assert.match(card, new RegExp(`<strong>2</strong> of ${base * 4}<`));
        assert.match(card, new RegExp(`<strong>${builds - 1}</strong> of ${builds}<`), 'the AI builds a day never scale');
        assert.match(card, /Your standing: <b>Regular<\/b>/);
        assert.match(card, /role="meter"/);
    });

    await check('a sanctioned person gets half the spaces and the same AI builds; a token without standing the base, no standing named', async () => {
        const lim = room(await mine(limited));
        assert.match(lim, new RegExp(`<strong>0</strong> of ${Math.floor(base / 2)}<`));
        assert.match(lim, new RegExp(`<strong>${builds}</strong> of ${builds}<`));
        assert.match(lim, /Your standing: <b>Limited<\/b>/);
        const own = room(await mine(plain));
        assert.match(own, new RegExp(`<strong>0</strong> of ${base}<`));
        assert.ok(!/Your standing/.test(own), 'no standing is named when the token carries none');
    });

    await check('nobody sees someone else\'s values: each page is the viewer\'s own room', async () => {
        const other = room(await mine(plain));
        assert.ok(!/Regular|Limited/.test(other), 'another person\'s standing never shows');
        assert.ok(!other.includes(`of ${base * 4}<`), 'another person\'s limit never shows');
        assert.ok(!other.includes(`<strong>${builds - 1}</strong>`), 'another person\'s AI use never shows');
    });

    await check('a person Space has not seen a standing for: the base, and no standing named', async () => {
        const unseen = t.user('neverseen');
        const r = await t.ctx.spaces.roomOf(viewer(unseen));
        assert.deepStrictEqual(r, { spaces: { used: 0, max: base }, aiBuilds: { used: 0, max: builds }, standing: null });
        const html = render.minePage({ spaces: [], room: r, aiOn: false });
        const card = room(html);
        assert.ok(!/Your standing/.test(card));
        assert.match(card, /Not available here right now/);
        await assert.rejects(() => t.ctx.spaces.roomOf({ kind: 'service', service: 'svc:powerchat' }), (e) => e.status === 401);
    });

    await done();
})();
