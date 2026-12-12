'use strict';
/**
 * Storing a deploy's new files (12-12): a 124-file, 60 MB deploy spent ~50 s storing them one at a time through to
 * Media (each object is a few round trips). They are written several at once now, with a cap on bytes in memory; a
 * refusal still fails the whole deploy and names every object it left. And the object store talks to Media on its
 * internal address when the environment names one (production named both and read only the public one).
 */
const assert = require('assert');
const { boot, check, done } = require('./stageb/boot');
const { site: tarball } = require('./stageb/tar');
const { load } = require('../server/hosting-config');

(async () => {
    const t = await boot();
    const alice = t.user('alice');
    const project = await t.project(alice, 'Store');
    const site = await t.site(alice, project.id, 'store-parallel');
    const blobs = t.ctx.blobs;
    const realPut = blobs.put.bind(blobs);

    await check('a deploy\'s new files are stored several at once', async () => {
        let now = 0, most = 0;
        blobs.put = async (...args) => {
            now++; most = Math.max(most, now);
            try { await new Promise((r) => setTimeout(r, 25)); return await realPut(...args); } finally { now--; }
        };
        const files = { 'index.html': '<h1>many</h1>' };
        for (let i = 0; i < 24; i++) files[`f/${i}.txt`] = `file ${i} ${'x'.repeat(i)}`;
        const r = await t.api('POST', `/api/v1/sites/${site.id}/deploys?activate=1`, { as: alice, body: tarball(files), headers: { 'content-type': 'application/gzip' } });
        assert.strictEqual(r.status, 201, r.text);
        assert.ok(most >= 2 && most <= 6, `stored ${most} at once`);
        assert.strictEqual((await t.get('store-parallel.openvibe.website', '/f/7.txt')).text, `file 7 ${'x'.repeat(7)}`);
    });

    await check('a refusal part way still fails the whole deploy and names what it left', async () => {
        let n = 0;
        blobs.put = async (...args) => { if (++n === 3) throw Object.assign(new Error('media said no'), { code: 'storage.media' }); return realPut(...args); };
        const files = { 'index.html': '<h1>refused</h1>' };
        for (let i = 0; i < 10; i++) files[`g/${i}.txt`] = `refused ${i}`;
        const r = await t.api('POST', `/api/v1/sites/${site.id}/deploys?activate=1`, { as: alice, body: tarball(files), headers: { 'content-type': 'application/gzip' } });
        assert.strictEqual(r.status, 502, r.text);
        assert.strictEqual(r.json().code, 'storage.object_store');
        assert.ok(r.json().log.some((l) => /objects left by the failed deploy[^:]*: [0-9a-f]{64}/.test(l)), 'the objects it left are named');
        assert.strictEqual((await t.get('store-parallel.openvibe.website', '/f/7.txt')).text, `file 7 ${'x'.repeat(7)}`, 'the active deploy is unchanged');
        blobs.put = realPut;
    });

    await check('the object store uses Media\'s internal address when it is named', async () => {
        assert.strictEqual(load({ OV_MEDIA_INTERNAL_URL: 'http://127.0.0.1:4100', OV_MEDIA_URL: 'https://openvibe.media' }).media.url, 'http://127.0.0.1:4100');
        assert.strictEqual(load({ OV_MEDIA_URL: 'https://media.example' }).media.url, 'https://media.example');
        assert.strictEqual(load({}).media.url, 'http://127.0.0.1:4100');
    });

    done();
})().catch((err) => { console.error(err); process.exit(1); });
