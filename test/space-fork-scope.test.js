'use strict';
/**
 * Fork scope (plan card 81 PLATFORM-02): seeing a draft is not the right to copy it. A draft its maker shows to
 * specific people, or to everyone with the link, can be looked at but not forked; once the maker publishes it, a fork
 * is the forker's own private draft with a visible "forked from" trail. The maker may always fork their own draft.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const h = await boot();
    const { csrfToken } = require('../server/auth/forms');
    const alice = h.network.addUser({ network_user_id: 21, username: 'alice' });
    const bob = h.network.addUser({ network_user_id: 22, username: 'bob' });
    const tok = (u) => h.network.sign({ id: u.network_user_id, subject_id: u.subject_id, username: u.username, display_name: u.display_name, role: 'user', aud: ['openvibe.network', 'openvibe.space'] });
    const spaces = h.app.locals.hosting.spaces;
    const shares = h.app.locals.hosting.sharing.shares;
    const viewer = (u) => ({ kind: 'user', subject: u.subject_id, user: { username: u.username, display_name: u.display_name } });
    const get = (path, u) => h.get(path, { cookies: [`ov_token=${tok(u)}`] });
    const fork = (path, u) => h.get(`${path}/fork`, {
        method: 'POST', cookies: [`ov_token=${tok(u)}`],
        headers: { origin: 'https://openvibe.space', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrf: csrfToken(h.app.locals.config, { subject: u.subject_id }) }).toString(),
    });
    const owned = async (u) => (await spaces.mine(viewer(u))).length;

    const draft = await spaces.create(viewer(alice), { name: 'Review me', files: [{ path: 'index.html', content: '<h1>DRAFT-ONLY</h1>' }] });
    const path = `/spaces/${draft.slug}`;
    const ref = { service: 'space', kind: 'space', id: draft.id };
    const asAlice = { subject: { type: 'user', id: alice.subject_id } };

    await check('a person shown a draft for review opens it but cannot fork it', async () => {
        await shares.update(asAlice, ref, { audience: 'people', members: [{ subject: { type: 'user', id: bob.subject_id }, role: 'viewer' }] });
        const page = await get(path, bob);
        assert.strictEqual(page.status, 200, page.text);
        assert.ok(!page.text.includes(`${path}/fork`), 'no Fork button on someone else\'s draft');
        const before = await owned(bob);
        const r = await fork(path, bob);
        assert.strictEqual(r.status, 403, r.text);
        assert.strictEqual(await owned(bob), before, 'no copy was made');
        assert.strictEqual((await spaces.get(draft.id)).forks, 0);
    });

    await check('a draft shared with anyone who has the link is still not forkable by others', async () => {
        await shares.setAudience(asAlice, ref, 'link');
        assert.strictEqual((await get(path, bob)).status, 200);
        assert.strictEqual((await fork(path, bob)).status, 403);
    });

    await check('the maker forks their own draft', async () => {
        assert.ok((await get(path, alice)).text.includes(`${path}/fork`));
        assert.strictEqual((await fork(path, alice)).status, 303);
    });

    await check('once published, a fork is the forker\'s private draft with a trail back', async () => {
        await h.db.prepare('UPDATE space_apps SET site_id = ?, published_at = ? WHERE id = ?').run('sit_01J8ZQ4Y7N3M2K1H0G9F8E7D6C', Date.now(), draft.id);
        const r = await fork(path, bob);
        assert.strictEqual(r.status, 303, r.text);
        const copy = await spaces.getBySlug(/^\/spaces\/([^/]+)\/edit$/.exec(r.headers.get('location'))[1]);
        assert.deepStrictEqual([copy.owner_subject, copy.forked_from, copy.site_id], [bob.subject_id, draft.id, null]);
        assert.strictEqual((await h.app.locals.hosting.sharing.shareOf(copy.id)).audience, 'private', 'the fork starts as Only me');
        assert.ok((await get(`/spaces/${copy.slug}`, bob)).text.includes(`forked from <a href="${path}">`), 'the trail is visible');
    });

    await done();
    await h.close();
})();
