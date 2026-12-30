'use strict';
/**
 * Who may see a space is one decision (spaces.load, which the space page, its fork and the editor all ask). When the
 * share lookup itself fails (the database is away, a pool is full), that is neither "this space has no share row" nor
 * "this person is not on the list": the read is refused with 503 and nothing of the space is shown. Before, a failed
 * lookup counted as "no row", and a published space shared with specific people was served to anyone, signed out too.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const h = await boot();
    const { csrfToken } = require('../server/auth/forms');
    const alice = h.network.addUser({ network_user_id: 21, username: 'alice' });
    const bob = h.network.addUser({ network_user_id: 22, username: 'bob' });
    const sam = h.network.addUser({ network_user_id: 23, username: 'sam' });
    const tok = (u) => h.network.sign({ id: u.network_user_id, subject_id: u.subject_id, username: u.username, display_name: u.display_name, role: 'user', aud: ['openvibe.network', 'openvibe.space'] });
    const viewer = (u) => ({ kind: 'user', subject: u.subject_id, user: { username: u.username, display_name: u.display_name } });
    const hosting = h.app.locals.hosting;
    const sharing = hosting.sharing;
    const space = await hosting.spaces.create(viewer(alice), { name: 'Secret plan', description: 'SECRET-PLAN', files: [{ path: 'index.html', content: '<h1>SECRET-PLAN</h1>' }] });
    await hosting.spaces.publish(viewer(alice), await hosting.spaces.get(space.id));
    await sharing.shares.update({ subject: { type: 'user', id: alice.subject_id } }, { service: 'space', kind: 'space', id: space.id },
        { audience: 'people', members: [{ subject: { type: 'user', id: bob.subject_id }, role: 'viewer' }] });
    const path = `/spaces/${space.slug}`;
    const as = (u) => (u ? { cookies: [`ov_token=${tok(u)}`] } : {});
    const fork = (u) => h.get(`${path}/fork`, {
        method: 'POST', cookies: [`ov_token=${tok(u)}`],
        headers: { origin: 'https://openvibe.space', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrf: csrfToken(h.app.locals.config, { subject: u.subject_id }) }).toString(),
    });
    const failing = async (name, fn) => {
        const real = sharing[name];
        sharing[name] = async () => { throw new Error('connection terminated unexpectedly'); };
        try { return await fn(); } finally { sharing[name] = real; }
    };

    try {
        await check('with the lookup working: bob on the list sees it, sam and a signed-out visitor get the gate', async () => {
            const b = await h.get(path, as(bob));
            assert.strictEqual(b.status, 200, b.text);
            for (const u of [sam, null]) {
                const r = await h.get(path, as(u));
                assert.strictEqual(r.status, 404);
                assert.ok(!r.text.includes('SECRET-PLAN'));
            }
        });

        await check('a failed share lookup shows the space to no one who is not its maker: 503, nothing of it', async () => {
            await failing('shareOf', async () => {
                for (const u of [null, sam, bob]) {
                    const r = await h.get(path, as(u));
                    assert.strictEqual(r.status, 503, `${u ? u.username : 'signed out'}: ${r.status}`);
                    assert.ok(!r.text.includes('SECRET-PLAN'), `${u ? u.username : 'signed out'} was shown the space`);
                }
                const before = (await hosting.spaces.mine(viewer(sam))).length;
                assert.strictEqual((await fork(sam)).status, 503, 'no fork on a failed check');
                assert.strictEqual((await hosting.spaces.mine(viewer(sam))).length, before, 'no copy was made');
                const own = await h.get(path, as(alice));
                assert.strictEqual(own.status, 200, 'the maker needs no share lookup');
            });
        });

        await check('a failed list check is not "not on the list": bob is told to try again, not offered Ask for access', async () => {
            await failing('canView', async () => {
                const r = await h.get(path, as(bob));
                assert.strictEqual(r.status, 503, r.text);
                assert.ok(!r.text.includes('data-ov-share-gate'), 'no gate for a person who may be on the list');
                assert.ok(!r.text.includes('SECRET-PLAN'));
            });
        });

        await check('a space from before sharing (no row at all) still follows "published is anyone\'s"', async () => {
            const real = sharing.shareOf;
            sharing.shareOf = async () => null;
            try {
                const r = await h.get(path, as(null));
                assert.strictEqual(r.status, 200, r.text);
            } finally { sharing.shareOf = real; }
        });
    } finally {
        await h.close();
        done();
    }
})();
