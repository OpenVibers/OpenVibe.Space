'use strict';
/**
 * A project's room as its members see it (plan 07 ID-03): every limit says whether it follows the owner's standing or
 * was set by staff (exact); the upload size and the disk guard are marked as never scaling; nothing a member reads
 * names the owner's level, factor or Vibes. Only the owner's own page names their own standing.
 */
const assert = require('assert');
const { boot, check, done } = require('./stageb/boot');
const { PART_MAX_BYTES } = require('../server/domain/uploads');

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
        assert.strictEqual(body.host_limits.direct_upload_max_bytes, t.ctx.config.uploads.maxUploadBytes);
        assert.strictEqual(body.host_limits.piece_upload_max_request_bytes, PART_MAX_BYTES);
        assert.strictEqual(body.host_limits.min_free_disk_bytes, 1024 * 1024);
        assert.ok(!('max_upload_bytes' in body.host_limits), 'no one cap that mixes the two upload methods');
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
        assert.match(limits, /Deploy sent whole/);
        assert.match(limits, /Deploy sent in pieces/);
        assert.match(limits, /Disk guard/);
        assert.ok(!/Your standing|Regular|Trusted|×/.test(limits), 'a member never sees the owner\'s level');
        const own = await t.api('GET', `/projects/${p.id}`, { session: owner });
        assert.match(own.text, /Your standing: <b>Regular<\/b>/);
    });

    await check('environment: a sandbox reads 0 custom domains, not available, even when staff set 3', async () => {
        const box = await t.project(owner, 'Sandbox room', { environment: 'sandbox' });
        await t.api('PUT', `/api/v1/projects/${box.id}/members/${helper.subject}`, { as: owner, json: { role: 'maintainer' } });
        const put = await t.api('PUT', `/api/v1/projects/${box.id}/quota`, { as: staff, json: { custom_domains: 3 } });
        assert.strictEqual(put.status, 200, put.text);
        assert.strictEqual(put.json().quota.custom_domains, 0);
        const r = (await t.api('GET', `/api/v1/projects/${box.id}/quota`, { as: helper })).json();
        assert.strictEqual(r.quota.custom_domains, 0);
        assert.strictEqual(r.source.custom_domains, 'environment');
        assert.strictEqual(r.source.sites, 'standing');
        const one = (await t.api('GET', `/api/v1/projects/${box.id}`, { as: helper })).json();
        assert.strictEqual(one.project.quota.custom_domains, 0, JSON.stringify(one.project.quota));
        const s = await t.site(owner, box.id, 'sandbox-room');
        const refused = await t.api('POST', `/api/v1/sites/${s.id}/domains`, { as: owner, json: { hostname: 'www.example.org' } });
        assert.strictEqual(refused.status, 403, refused.text);
        const page = await t.api('GET', `/projects/${box.id}`, { session: helper });
        const limits = page.text.slice(page.text.indexOf('<h2>Limits</h2>'));
        assert.match(limits, /Custom domains <span class="hd-badge[^"]*">not in a sandbox<\/span>/);
        assert.ok(!/<strong>0<\/strong> of 3/.test(limits), 'the page never offers 3 domains a sandbox cannot have');
    });

    await t.close();

    // Each upload method's own cap, from the configuration: SPACE_MAX_UPLOAD_BYTES=0 refuses every deploy sent whole
    // (it reads 0, not "no limit"), pieces keep their 64 MiB per request, and SPACE_MIN_FREE_BYTES=0 turns the disk
    // guard off (null).
    const z = await boot({ env: { SPACE_MAX_UPLOAD_BYTES: '0', SPACE_MIN_FREE_BYTES: '0' } });
    const zOwner = z.user('zoe', { stn: 3 });
    const zHelper = z.user('zed', { stn: 1 });
    const zp = await z.project(zOwner, 'Zero room');
    await z.api('PUT', `/api/v1/projects/${zp.id}/members/${zHelper.subject}`, { as: zOwner, json: { role: 'maintainer' } });
    const zs = await z.site(zOwner, zp.id, 'zero-room');

    await check('environment-method-zero-and-disk-off: the room reports each method\'s actual cap and the guard off', async () => {
        const r = await z.api('GET', `/api/v1/projects/${zp.id}/quota`, { as: zHelper });
        assert.strictEqual(r.status, 200, r.text);
        const h = r.json().host_limits;
        assert.deepStrictEqual(h, { direct_upload_max_bytes: 0, piece_upload_max_request_bytes: PART_MAX_BYTES, min_free_disk_bytes: null, scales: false });
        // The numbers are the ones enforced: a deploy sent whole is refused, one sent in pieces opens with that cap.
        const whole = await z.upload(zOwner, zs.id, { 'index.html': '<h1>hi</h1>' });
        assert.strictEqual(whole.status, 413, whole.text);
        const begun = await z.api('POST', `/api/v1/sites/${zs.id}/deploys`, { as: zOwner, json: { files: [{ path: 'index.html', sha256: 'a'.repeat(64), size: 11 }] } });
        assert.strictEqual(begun.status, 202, begun.text);
        assert.strictEqual(begun.json().upload.max_request_bytes, h.piece_upload_max_request_bytes);
        const page = await z.api('GET', `/projects/${zp.id}`, { session: zHelper });
        const limits = page.text.slice(page.text.indexOf('<h2>Limits</h2>'));
        assert.match(limits, /Deploy sent whole<\/dt><dd>Off: send it in pieces/);
        assert.match(limits, /Deploy sent in pieces<\/dt><dd>[^<]+ per request/);
        assert.ok(!/Disk guard/.test(limits), 'no disk guard is shown when it is off');
    });

    await z.close();
    await done();
})().catch((e) => { console.error(e); process.exit(1); });
