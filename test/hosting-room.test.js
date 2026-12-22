'use strict';
/**
 * A project's room as its members see it (plan 07 ID-03): every limit says whether it follows the owner's standing or
 * was set by staff (exact); the upload size and the disk guard are marked as never scaling; nothing a member reads
 * names the owner's level, factor or Vibes. Only the owner's own page names their own standing.
 */
const assert = require('assert');
const { boot, check, done } = require('./stageb/boot');

const LEAKS = /\b(stn|factor|Regular|Trusted|Member|Limited|Vibes|level)\b/;

(async () => {
    const t = await boot({ env: { SPACE_MIN_FREE_BYTES: String(1024 * 1024) } });
    const owner = t.user('reggie', { stn: 3 });
    const helper = t.user('helper', { stn: 1 });
    const staff = t.user('root', { role: 'admin' });
    const p = await t.project(owner, 'Shared room');
    const add = await t.api('PUT', `/api/v1/projects/${p.id}/members/${helper.subject}`, { as: owner, json: { role: 'maintainer' } });
    assert.strictEqual(add.status, 200, add.text);

    await check('a member reads the room: each limit follows the owner\'s standing, the host guards never scale', async () => {
        const r = await t.api('GET', `/api/v1/projects/${p.id}/quota`, { as: helper });
        assert.strictEqual(r.status, 200, r.text);
        const body = r.json();
        assert.deepStrictEqual(Object.values(body.source), ['standing', 'standing', 'standing', 'standing', 'standing', 'standing']);
        assert.deepStrictEqual(Object.keys(body.source), Object.keys(body.quota));
        assert.strictEqual(body.host_limits.scales, false);
        assert.ok(body.host_limits.max_upload_bytes > 0 && body.host_limits.min_free_disk_bytes > 0, JSON.stringify(body.host_limits));
        assert.ok(!LEAKS.test(r.text), `the member's answer names a level: ${r.text}`);
    });

    await check('a staff override is marked as set by staff and stays exact; the rest still follow the standing', async () => {
        const put = await t.api('PUT', `/api/v1/projects/${p.id}/quota`, { as: staff, json: { sites: 3 } });
        assert.strictEqual(put.status, 200, put.text);
        assert.strictEqual(put.json().source.sites, 'override');
        const r = (await t.api('GET', `/api/v1/projects/${p.id}/quota`, { as: helper })).json();
        assert.strictEqual(r.quota.sites, 3);
        assert.strictEqual(r.source.sites, 'override');
        assert.strictEqual(r.source.deploys_per_day, 'standing');
    });

    await check('the member\'s project page shows the room without the owner\'s level; the owner sees their own', async () => {
        const mine = await t.api('GET', `/projects/${p.id}`, { session: helper });
        assert.strictEqual(mine.status, 200, mine.text.slice(0, 300));
        const limits = mine.text.slice(mine.text.indexOf('<h2>Limits</h2>'));
        assert.ok(mine.text.includes('<h2>Limits</h2>'), 'a Limits card');
        assert.match(limits, /follow the owner&#39;s standing|follow the owner's standing/);
        assert.match(limits, /set by staff/);
        assert.match(limits, /Upload per request/);
        assert.match(limits, /Disk guard/);
        assert.ok(!/Your standing|Regular|Trusted|×/.test(limits), 'a member never sees the owner\'s level');
        const own = await t.api('GET', `/projects/${p.id}`, { session: owner });
        assert.match(own.text, /Your standing: <b>Regular<\/b>/);
    });

    await done();
})().catch((e) => { console.error(e); process.exit(1); });
