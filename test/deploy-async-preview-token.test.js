'use strict';
/**
 * What PowerChat's first real upload hit (12-13): a big deploy took minutes and nginx gave up at 60 s while the deploy
 * went on; a script could not look at its preview before making it live. Prefer: respond-async answers 202 at once with
 * the deploy's id and GET /api/v1/deploys/:id answers "processing" to its caller until it is done; /preview/<id>/
 * answers a member's Bearer token as it answers their dashboard session (never anyone else's).
 */
const assert = require('assert');
const { boot, check, done, DASHBOARD } = require('./stageb/boot');
const { site: siteTar } = require('./stageb/tar');

(async () => {
    const t = await boot({});
    const alice = t.user('alice');
    const bob = t.user('bob');
    const pa = await t.project(alice, 'A');
    const alpha = await t.site(alice, pa.id, 'alpha');
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));

    let id = null;
    await check('Prefer: respond-async answers 202 with the id; the deploy is polled until it is ready', async () => {
        const r = await t.api('POST', `/api/v1/sites/${alpha.id}/deploys?activate=1`, { as: alice, body: siteTar({ 'index.html': 'ASYNC' }, { gzip: true }),
            headers: { 'content-type': 'application/gzip', prefer: 'respond-async' } });
        assert.strictEqual(r.status, 202, r.text);
        const body = r.json();
        id = body.deploy.id;
        assert.match(id, /^dpl_/);
        assert.strictEqual(body.status_url, `/api/v1/deploys/${id}`);
        assert.strictEqual(r.headers.location, `/api/v1/deploys/${id}`);
        let state = null;
        const end = Date.now() + 10000;
        while (Date.now() < end) {
            const g = await t.api('GET', `/api/v1/deploys/${id}`, { as: alice });
            if (g.status === 200) { state = g.json().deploy.state; break; }
            assert.ok([202].includes(g.status), g.text);
            assert.strictEqual(g.json().deploy.state, 'processing');
            await wait(50);
        }
        assert.strictEqual(state, 'ready', 'the deploy finished under the id the caller was given');
        assert.strictEqual((await t.get('alpha.openvibe.website', '/')).text, 'ASYNC', 'and went live');
        const other = await t.api('GET', `/api/v1/deploys/${id}`, { as: bob });
        assert.ok([403, 404].includes(other.status), 'another person learns nothing');
    });

    await check('a preview answers the member\'s Bearer token, and nobody else\'s', async () => {
        const r = await t.upload(alice, alpha.id, { 'index.html': 'PREVIEW BY TOKEN' }, { activate: false, query: 'preview=1' });
        assert.strictEqual(r.status, 201, r.text);
        const pv = r.json().deploy.id;
        const byToken = await t.get(DASHBOARD, `/preview/${pv}/`, { as: alice });
        assert.strictEqual(byToken.status, 200, byToken.text);
        assert.strictEqual(byToken.text, 'PREVIEW BY TOKEN');
        assert.strictEqual((await t.get(DASHBOARD, `/preview/${pv}/`, { as: bob })).status, 404, 'not a member');
        assert.strictEqual((await t.get(DASHBOARD, `/preview/${pv}/`, {})).status, 404, 'no one');
        assert.strictEqual((await t.get(DASHBOARD, `/preview/${pv}/`, { session: alice })).text, 'PREVIEW BY TOKEN', 'the dashboard session still works');
    });

    await done(t);
})();
