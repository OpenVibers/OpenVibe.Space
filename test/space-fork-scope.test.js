'use strict';
/**
 * Fork scope (plan card 81 PLATFORM-02): seeing a draft is not the right to copy it. A draft its maker shows to
 * specific people, or to everyone with the link, can be looked at but not forked; once the maker publishes it, a fork
 * is the forker's own private draft with a visible "forked from" trail, made of the revision the live site serves and
 * the space's public metadata only. The page and the fork ask the same question (spaces.publication, as the space's
 * API does): a space unpublished, removed in hosting or taken down is not forkable by others until it is live again.
 * The maker may always fork their own space, as a full copy. Someone else's fork never copies the space's server code
 * (functions/), which the live site never serves; a site with no revision of its own to serve is not live either.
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

    // A space with server code, published: what a fork by someone else may copy, and when.
    const SERVER_CODE = 'const KEY = "MAKER-SERVER-SECRET"; async function handle() { return KEY.length; }';
    const app = await spaces.create(viewer(alice), { name: 'Server code', files: [{ path: 'index.html', content: '<h1>V1</h1>' }, { path: 'functions/hello.js', content: SERVER_CODE }] });
    const appPath = `/spaces/${app.slug}`;
    const first = await spaces.publish(viewer(alice), await spaces.get(app.id));
    const site = first.site;
    assert.ok(first.deploy.deploy.id, 'publish answers with the deploy it made');
    const forkOf = async (u) => {
        const r = await fork(appPath, u);
        assert.strictEqual(r.status, 303, r.text);
        const copy = await spaces.getBySlug(/^\/spaces\/([^/]+)\/edit$/.exec(r.headers.get('location'))[1]);
        return (await spaces.files(copy)).map((f) => [f.path, f.content]);
    };
    const appApi = async () => (await h.get(`/api/v1/apps/${app.id}/items/notes`)).status;
    const appPage = async (u) => (await get(appPath, u)).text;
    const opens = (html) => html.includes('class="sp-frame"') || html.includes('> Open</a>');
    const setPointer = async (id) => await h.db.prepare('UPDATE space_sites SET active_deploy_id = ? WHERE id = ?').run(id, site.id);

    await check('someone else\'s fork copies only what the live site serves: never the space\'s server code (functions/)', async () => {
        const files = await forkOf(bob);
        assert.deepStrictEqual(files, [['index.html', '<h1>V1</h1>']]);
        assert.ok(!JSON.stringify(files).includes('MAKER-SERVER-SECRET'));
    });

    await check('the maker\'s own fork of a published space is complete, server code included', async () => {
        assert.deepStrictEqual(await forkOf(alice), [['functions/hello.js', SERVER_CODE], ['index.html', '<h1>V1</h1>']]);
    });

    await check('a rollback restores an earlier revision: the page, the API and a fork all follow the restored one', async () => {
        await spaces.saveFiles(viewer(alice), await spaces.get(app.id), [{ path: 'index.html', content: '<h1>V2</h1>' }]);
        await spaces.publish(viewer(alice), await spaces.get(app.id));
        assert.deepStrictEqual(await forkOf(bob), [['index.html', '<h1>V2</h1>']]);
        await hosting.deploys.rollback(viewer(alice), site.id, { deployId: first.deploy.deploy.id });
        assert.strictEqual(await appApi(), 200);
        assert.ok(opens(await appPage(bob)));
        assert.deepStrictEqual(await forkOf(bob), [['index.html', '<h1>V1</h1>']], 'the restored revision, its server code still left out');
    });

    await check('a site with no revision to serve is not live: no Open, no frame, no Fork, the API 404s and a fork is refused', async () => {
        await setPointer(null);
        assert.strictEqual(await appApi(), 404, 'the API agrees with the page');
        const page = await appPage(bob);
        assert.ok(!opens(page), 'no Open or frame pointing at a site that serves nothing');
        assert.ok(!page.includes(`${appPath}/fork`), 'no Fork button');
        assert.ok(page.includes('This space is not online right now.'));
        const before = await owned(bob);
        assert.strictEqual((await fork(appPath, bob)).status, 403);
        assert.strictEqual(await owned(bob), before, 'no copy was made');
        assert.ok((await appPage(alice)).includes(`${appPath}/fork`), 'the maker may still fork their own');
        await setPointer(first.deploy.deploy.id);
        assert.strictEqual(await appApi(), 200);
        assert.ok(opens(await appPage(bob)) && (await appPage(bob)).includes(`${appPath}/fork`), 'live again once it has a revision');
    });

    await check('a site pointing at a revision that is not its own is not live: nothing of it is copied', async () => {
        const other = await spaces.create(viewer(alice), { name: 'Other site', files: [{ path: 'index.html', content: '<h1>OTHER-SITE</h1>' }] });
        const otherPub = await spaces.publish(viewer(alice), await spaces.get(other.id));
        await setPointer(otherPub.deploy.deploy.id);
        assert.strictEqual(await appApi(), 404);
        assert.ok(!(await appPage(bob)).includes(`${appPath}/fork`));
        const before = await owned(bob);
        assert.strictEqual((await fork(appPath, bob)).status, 403);
        assert.strictEqual(await owned(bob), before, 'no copy was made');
        await setPointer(first.deploy.deploy.id);
    });

    await check('taken down: the page shows no Open or frame, says why, and the API and a fork refuse; lifted, all three are back', async () => {
        await hosting.takedowns.takeDown(staff, 'site', site.id, 'review');
        assert.strictEqual(await appApi(), 451);
        const page = await appPage(bob);
        assert.ok(!opens(page), 'no Open or frame pointing at a 451');
        assert.ok(page.includes('OpenVibe.Space staff took it down'));
        assert.strictEqual((await fork(appPath, bob)).status, 403);
        await hosting.takedowns.lift(staff, 'site', site.id, 'ok');
        assert.strictEqual(await appApi(), 200);
        assert.ok(opens(await appPage(bob)));
        assert.deepStrictEqual(await forkOf(bob), [['index.html', '<h1>V1</h1>']]);
    });

    await check('its site removed in hosting: the page shows no Open or frame and the API and a fork refuse', async () => {
        await hosting.sites.remove(viewer(alice), site.id, { deploys: hosting.deploys });
        assert.strictEqual(await appApi(), 404);
        // The space page stays readable (its share row still says Everyone), but there is nothing to open or copy.
        const page = await appPage(bob);
        assert.ok(!opens(page));
        assert.ok(!page.includes(`${appPath}/fork`));
        assert.strictEqual((await fork(appPath, bob)).status, 403);
    });

    // Withdrawn while the fork reads the live files (a slow object store): checked again right before the copy is made.
    const racy = await spaces.create(viewer(alice), { name: 'Racy', files: [{ path: 'index.html', content: '<h1>R1</h1>' }] });
    const racyPath = `/spaces/${racy.slug}`;
    const racyFirst = await spaces.publish(viewer(alice), await spaces.get(racy.id));
    await spaces.saveFiles(viewer(alice), await spaces.get(racy.id), [{ path: 'index.html', content: '<h1>R2-LEAKED</h1>' }]);
    await spaces.publish(viewer(alice), await spaces.get(racy.id));
    /** Runs `during` once, while the fork reads the first file of the live revision. */
    const whileReading = async (during, u) => {
        const ensure = hosting.blobs.ensure;
        let ran = false;
        hosting.blobs.ensure = async (...args) => {
            if (!ran) { ran = true; await during(); }
            return await ensure.apply(hosting.blobs, args);
        };
        try { return await fork(racyPath, u); } finally { hosting.blobs.ensure = ensure; }
    };

    await check('taken down while the fork reads the live files: no copy is made', async () => {
        const before = await owned(bob);
        const forks = (await spaces.get(racy.id)).forks;
        try {
            const r = await whileReading(() => hosting.takedowns.takeDown(staff, 'site', racyFirst.site.id, 'phishing'), bob);
            assert.strictEqual(r.status, 403, 'a fork of a space staff took down mid-copy');
            assert.strictEqual(await owned(bob), before, 'no copy was made');
            assert.strictEqual((await spaces.get(racy.id)).forks, forks, 'no fork counted');
        } finally { await hosting.takedowns.lift(staff, 'site', racyFirst.site.id, 'ok'); }
    });

    await check('rolled back while the fork reads the live files: the withdrawn revision is not copied; a retry copies the restored one', async () => {
        const before = await owned(bob);
        const r = await whileReading(() => hosting.deploys.rollback(viewer(alice), racyFirst.site.id, { deployId: racyFirst.deploy.deploy.id }), bob);
        assert.strictEqual(r.status, 409, `${r.status}: the revision the maker withdrew mid-copy was copied`);
        assert.strictEqual(await owned(bob), before, 'no copy was made');
        const again = await fork(racyPath, bob);
        assert.strictEqual(again.status, 303, again.text);
        const copy = await spaces.getBySlug(/^\/spaces\/([^/]+)\/edit$/.exec(again.headers.get('location'))[1]);
        assert.deepStrictEqual((await spaces.files(copy)).map((f) => f.content), ['<h1>R1</h1>']);
    });

    await check('deleted by its maker while the fork reads the live files: no copy is made', async () => {
        const before = await owned(bob);
        const r = await whileReading(async () => await spaces.remove(viewer(alice), await spaces.get(racy.id)), bob);
        assert.strictEqual(r.status, 403, `${r.status}: a fork of a space deleted mid-copy`);
        assert.strictEqual(await owned(bob), before, 'no copy was made');
    });

    await check('a signed-out caller is sent to sign in and makes no copy', async () => {
        const forks = (await spaces.get(app.id)).forks;
        const r = await h.get(`${appPath}/fork`, { method: 'POST', headers: { origin: 'https://openvibe.space', 'content-type': 'application/x-www-form-urlencoded' }, body: 'csrf=x' });
        assert.strictEqual(r.status, 303);
        assert.ok(r.headers.get('location').startsWith('/auth/login?'), r.headers.get('location'));
        assert.strictEqual((await spaces.get(app.id)).forks, forks, 'no fork counted');
    });

    await check('a space deleted by its maker is gone everywhere: page, API and a fork', async () => {
        await spaces.remove(viewer(alice), await spaces.get(app.id));
        assert.strictEqual(await appApi(), 404);
        assert.strictEqual((await get(appPath, bob)).status, 404);
        assert.strictEqual((await fork(appPath, bob)).status, 404);
    });

    await done();
    await h.close();
})();
