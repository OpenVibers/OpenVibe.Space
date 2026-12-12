'use strict';
// A newcomer's first site (12-12, Codex's newcomer walk, UI note 617: "Create site" ended on "Something went wrong"):
// what they type becomes an address ("My Site!" → my-site), and a refused form goes back to the page it came from with
// the reason in words (a taken name, a reserved one), never a dead-end error page.
const assert = require('assert');
const { boot, check, done } = require('./stageb/boot');
const { csrfToken } = require('../server/auth/forms');

(async () => {
    const t = await boot();
    const alice = t.user('alice');
    const project = await t.project(alice, 'First');
    const origin = 'https://openvibe.space';
    const form = (p, body, referer) => t.api('POST', p, { session: alice, form: { csrf: csrfToken({ formSecret: 'test-form-secret' }, { subject: alice.subject }), ...body },
        headers: { origin, ...(referer ? { referer } : {}) } });

    await check('a name with spaces and capitals becomes an address', async () => {
        const r = await form(`/projects/${project.id}/sites`, { name: 'My Site!' }, `${origin}/projects/${project.id}`);
        assert.strictEqual(r.status, 303);
        assert.match(r.headers.location, /^\/sites\/sit_[A-Za-z0-9]+\?notice=Site%20created%3A%20/);
        assert.match(decodeURIComponent(r.headers.location), /my-site\./, 'my-site');
    });

    await check('a refused form returns to its page with the reason', async () => {
        const again = await form(`/projects/${project.id}/sites`, { name: 'my site' }, `${origin}/projects/${project.id}`);
        assert.strictEqual(again.status, 303, 'not an error page');
        const to = decodeURIComponent(again.headers.location);
        assert.ok(to.startsWith(`/projects/${project.id}?notice=`), to);
        assert.match(to, /is taken\.&kind=error$/, 'the reason, as a sentence, marked as an error');
        const reserved = await form(`/projects/${project.id}/sites`, { name: 'openvibe-shop' }, `${origin}/projects/${project.id}`);
        assert.match(decodeURIComponent(reserved.headers.location), /is reserved\.&kind=error$/);
    });

    await check('without a page of its own to return to, the error page as before', async () => {
        const r = await form(`/projects/${project.id}/sites`, { name: 'my site' });
        assert.strictEqual(r.status, 409);
        const foreign = await form(`/projects/${project.id}/sites`, { name: 'my site' }, 'https://evil.example/projects/x');
        assert.strictEqual(foreign.status, 409, 'never sent back to another site');
    });

    await done(t);
})().catch((e) => { console.error(e); process.exit(1); });
