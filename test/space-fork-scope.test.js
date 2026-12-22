'use strict';
/**
 * Fork scope (plan card 81 PLATFORM-02): seeing a draft is not the right to copy it. A draft its maker shows to
 * specific people, or to everyone with the link, can be looked at but not forked; once the maker publishes it, a fork
 * is the forker's own private draft with a visible "forked from" trail, made of the revision the live site serves and
 * the space's public metadata only. The page and the fork ask the same question (spaces.publication, as the space's
 * API does): a space unpublished, removed in hosting or taken down is not forkable by others until it is live again.
 * The maker may always fork their own space, as a full copy.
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

    await check('the maker forks their own draft: a full copy, draft files and AI instructions included', async () => {
        await spaces.updateSettings(viewer(alice), draft, { instructions: 'MAKER-ONLY-INSTRUCTIONS' });
        assert.ok((await get(path, alice)).text.includes(`${path}/fork`));
        const r = await fork(path, alice);
        assert.strictEqual(r.status, 303, r.text);
        const copy = await spaces.getBySlug(/^\/spaces\/([^/]+)\/edit$/.exec(r.headers.get('location'))[1]);
        assert.deepStrictEqual([copy.owner_subject, copy.instructions], [alice.subject_id, 'MAKER-ONLY-INSTRUCTIONS']);
        assert.deepStrictEqual((await spaces.files(copy)).map((f) => f.content), ['<h1>DRAFT-ONLY</h1>']);
    });

    const hosting = h.app.locals.hosting;
    const staff = { kind: 'user', subject: 'usr_01JZ0000000000000000000STF', staff: true, user: { username: 'staff', display_name: 'Staff' } };
    const forkButton = async (u) => (await get(path, u)).text.includes(`${path}/fork`);
    const apiStatus = async () => (await h.get(`/api/v1/apps/${draft.id}/items/notes`)).status;
    let published;

    await check('once published, a fork is the forker\'s private draft with a trail back', async () => {
        published = await spaces.publish(viewer(alice), await spaces.get(draft.id));
        assert.ok(await forkButton(bob));
        const r = await fork(path, bob);
        assert.strictEqual(r.status, 303, r.text);
        const copy = await spaces.getBySlug(/^\/spaces\/([^/]+)\/edit$/.exec(r.headers.get('location'))[1]);
        assert.deepStrictEqual([copy.owner_subject, copy.forked_from, copy.site_id], [bob.subject_id, draft.id, null]);
        assert.strictEqual((await hosting.sharing.shareOf(copy.id)).audience, 'private', 'the fork starts as Only me');
        assert.ok((await get(`/spaces/${copy.slug}`, bob)).text.includes(`forked from <a href="${path}">`), 'the trail is visible');
    });

    await check('someone else\'s fork of a published space copies the live revision and public metadata only', async () => {
        const now = await spaces.get(draft.id);
        await spaces.saveFiles(viewer(alice), now, [{ path: 'index.html', content: '<h1>UNPUBLISHED-EDIT</h1>' }, { path: 'secret.js', content: 'NOT-LIVE' }]);
        await spaces.updateSettings(viewer(alice), now, { description: 'A public description', capabilities: ['profile'] });
        const r = await fork(path, bob);
        assert.strictEqual(r.status, 303, r.text);
        const copy = await spaces.getBySlug(/^\/spaces\/([^/]+)\/edit$/.exec(r.headers.get('location'))[1]);
        assert.deepStrictEqual((await spaces.files(copy)).map((f) => [f.path, f.content]), [['index.html', '<h1>DRAFT-ONLY</h1>']], 'the files the live site serves, not the unpublished edit');
        assert.deepStrictEqual([copy.instructions, copy.template], ['', null], 'the maker\'s AI instructions stay theirs');
        assert.deepStrictEqual([copy.description, spaces.capsOf(copy.capabilities)], ['A public description', ['profile']]);
    });

    await check('a taken-down space cannot be forked by others, on the page or by a submission, until staff lift it', async () => {
        await hosting.takedowns.takeDown(staff, 'site', published.site.id, 'review');
        assert.strictEqual(await apiStatus(), 451, 'the API says the same');
        assert.ok(!(await forkButton(bob)), 'no Fork button while taken down');
        const before = await owned(bob);
        assert.strictEqual((await fork(path, bob)).status, 403);
        assert.strictEqual(await owned(bob), before, 'no copy was made');
        await hosting.takedowns.lift(staff, 'site', published.site.id, 'ok');
        assert.ok(await forkButton(bob), 'Fork is back once the takedown is lifted');
        assert.strictEqual((await fork(path, bob)).status, 303);
    });

    await check('an unpublished space cannot be forked by others; republished, it can again', async () => {
        await spaces.unpublish(viewer(alice), await spaces.get(draft.id));
        assert.strictEqual(await apiStatus(), 404);
        // Unpublished, it is Only me again: someone else neither sees it nor forks it; shared for review, still no fork.
        assert.strictEqual((await fork(path, bob)).status, 404);
        await shares.setAudience(asAlice, ref, 'link');
        assert.ok(!(await forkButton(bob)));
        assert.strictEqual((await fork(path, bob)).status, 403);
        published = await spaces.publish(viewer(alice), await spaces.get(draft.id));
        assert.ok(await forkButton(bob));
        const r = await fork(path, bob);
        assert.strictEqual(r.status, 303, r.text);
        const copy = await spaces.getBySlug(/^\/spaces\/([^/]+)\/edit$/.exec(r.headers.get('location'))[1]);
        assert.ok((await spaces.files(copy)).some((f) => f.content === 'NOT-LIVE'), 'the republished revision is what is copied');
    });

    await check('a space whose site was removed in hosting is withdrawn: no Fork, and a fork is refused', async () => {
        await hosting.sites.remove(viewer(alice), published.site.id, { deploys: hosting.deploys });
        assert.ok((await spaces.get(draft.id)).site_id, 'the space still points at the removed site');
        assert.strictEqual(await apiStatus(), 404);
        assert.ok(!(await forkButton(bob)));
        assert.strictEqual((await fork(path, bob)).status, 403);
        assert.ok(await forkButton(alice), 'the maker may still fork their own');
    });

    await done();
    await h.close();
})();
