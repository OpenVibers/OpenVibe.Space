'use strict';
/**
 * The space page looks at a space's share row a second time when load() has already said 404, to tell a stranger
 * "this is shared with specific people" instead of "no such space". That second look can fail as well (the first one
 * worked a moment ago; the database goes away in between). A failed look is not "no row": the page must then answer
 * 503 "try again in a minute" like load() does, not a plain 404 that says the space is gone. It stays fail-closed
 * either way — nothing of the space is shown — but the reason is kept.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const h = await boot();
    const alice = h.network.addUser({ network_user_id: 21, username: 'alice' });
    const bob = h.network.addUser({ network_user_id: 22, username: 'bob' });
    const sam = h.network.addUser({ network_user_id: 23, username: 'sam' });
    const tok = (u) => h.network.sign({ id: u.network_user_id, subject_id: u.subject_id, username: u.username, display_name: u.display_name, role: 'user', aud: ['openvibe.network', 'openvibe.space'] });
    const viewer = (u) => ({ kind: 'user', subject: u.subject_id, user: { username: u.username, display_name: u.display_name } });
    const hosting = h.app.locals.hosting;
    const sharing = hosting.sharing;
    const space = await hosting.spaces.create(viewer(alice), { name: 'Secret plan', description: 'SECRET-PLAN', files: [{ path: 'index.html', content: '<h1>SECRET-PLAN</h1>' }] });
    await sharing.shares.update({ subject: { type: 'user', id: alice.subject_id } }, { service: 'space', kind: 'space', id: space.id },
        { audience: 'people', members: [{ subject: { type: 'user', id: bob.subject_id }, role: 'viewer' }] });
    const path = `/spaces/${space.slug}`;
    const as = (u) => (u ? { cookies: [`ov_token=${tok(u)}`] } : {});
    /** The first look (load's) answers; every later one fails, as a database that went away in between would. */
    const secondLookFails = async (fn) => {
        const real = sharing.shareOf;
        let calls = 0;
        sharing.shareOf = async (id) => { calls += 1; if (calls === 1) return await real(id); throw new Error('connection terminated unexpectedly'); };
        try { return { ...(await fn()), calls }; } finally { sharing.shareOf = real; }
    };

    try {
        await check('with both looks working: a stranger and an anon get the gate, the named person opens it', async () => {
            for (const u of [sam, null]) {
                const r = await h.get(path, as(u));
                assert.strictEqual(r.status, 404, r.text);
                assert.ok(r.text.includes('shared with specific people'), `${u ? u.username : 'anon'}: no gate`);
                assert.ok(!r.text.includes('SECRET-PLAN'));
            }
            assert.strictEqual((await h.get(path, as(bob))).status, 200);
        });

        await check('a failed second look says try again in a minute (503), not "no such space" (404)', async () => {
            for (const u of [sam, null]) {
                const who = u ? u.username : 'anon';
                const { status, text, calls } = await secondLookFails(async () => await h.get(path, as(u)));
                assert.strictEqual(calls, 2, `${who}: load looked once and the page looked again`);
                assert.strictEqual(status, 503, `${who}: ${status} — ${text.slice(0, 200)}`);
                assert.ok(text.includes('who can see this space cannot be checked right now; try again in a minute'), `${who}: the reason is missing`);
                assert.ok(!text.includes('No such space') && !text.includes('data-ov-share-gate'), `${who}: told the space is gone, or offered Ask for access`);
                assert.ok(!text.includes('SECRET-PLAN'), `${who} was shown the space`);
            }
        });

        await check('the maker never looks twice: the page still opens', async () => {
            const { status, calls } = await secondLookFails(async () => await h.get(path, as(alice)));
            assert.strictEqual(status, 200);
            assert.strictEqual(calls, 0, 'the owner needs no share lookup');
        });
    } finally {
        await h.close();
        done();
    }
})();
