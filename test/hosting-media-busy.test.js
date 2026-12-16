'use strict';
// Task E (12-16): a published Space file is a private Media object, read through a signed download URL
// (/download?format=json). A signed URL is now asked with ttl=3600 and kept until a minute before expires_at,
// concurrent lookups share one call, and a Media 429/5xx answer to the site request is 503 with Retry-After and
// no-store, never a 404 or a 500.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./stageb/boot');
const { startMedia } = require('./stageb/media');

const shaOf = (s) => crypto.createHash('sha256').update(s).digest('hex');
const cachePath = (t, projectId, sha) => path.join(t.dir, 'objects', 'projects', projectId, sha.slice(0, 2), sha);
const filesOf = async (t, as, deployId) => (await t.api('GET', `/api/v1/deploys/${deployId}`, { as })).json().deploy.files;

(async () => {
    const media = await startMedia();
    const t = await boot({ env: { SPACE_OBJECT_STORE: 'media', OV_MEDIA_URL: media.url } });
    const alice = t.user('alice');
    const project = await t.project(alice, 'Busy');
    const site = await t.site(alice, project.id, 'busy');
    const html = 'HELLO MEDIA BUSY';
    const other = 'OTHER MEDIA BUSY';
    const deploy = await t.deploy(alice, site.id, { 'index.html': html, 'other.html': other });
    const files = await filesOf(t, alice, deploy.id);
    const sha = files.find((f) => f.path === 'index.html').sha256;
    const otherSha = files.find((f) => f.path === 'other.html').sha256;
    const local = cachePath(t, project.id, sha);
    const otherLocal = cachePath(t, project.id, otherSha);
    assert.strictEqual(sha, shaOf(html));

    await check('concurrent cache misses share one signed URL ask (ttl=3600), and a kept URL is reused after the cache goes', async () => {
        fs.rmSync(local);
        const before = media.signedUrlCalls();
        const got = await Promise.all([t.get('busy.openvibe.website', '/'), t.get('busy.openvibe.website', '/'), t.get('busy.openvibe.website', '/')]);
        assert.deepStrictEqual(got.map((r) => r.status), [200, 200, 200]);
        assert.ok(got.every((r) => r.text === html));
        assert.strictEqual(media.signedUrlCalls(), before + 1, 'one signed URL ask shared by the burst');
        const ask = media.calls.filter((c) => c.method === 'GET' && new URL(c.url, 'http://x').pathname.endsWith('/download')).pop();
        const params = new URL(ask.url, 'http://x').searchParams;
        assert.strictEqual(params.get('format'), 'json');
        assert.strictEqual(params.get('ttl'), '3600');
        fs.rmSync(local);
        const again = await t.get('busy.openvibe.website', '/');
        assert.strictEqual(again.status, 200);
        assert.strictEqual(media.signedUrlCalls(), before + 1, 'the kept signed URL is reused while it is good');
    });

    await check('a Media 429 on the signed URL is a 503 with Retry-After and no-store, and the retry serves the file', async () => {
        fs.rmSync(otherLocal);
        const before = media.signedUrlCalls();
        media.busySignedUrls = 3; // the SDK's three GET attempts (its two retries), all 429
        const busy = await t.get('busy.openvibe.website', '/other.html');
        assert.strictEqual(busy.status, 503, busy.text);
        assert.strictEqual(busy.headers['retry-after'], '7', "Media's wait");
        assert.match(String(busy.headers['cache-control'] || ''), /no-store/);
        assert.match(busy.text, /busy/);
        assert.ok(media.signedUrlCalls() > before, 'the fake Media counted the /download calls');
        const retry = await t.get('busy.openvibe.website', '/other.html');
        assert.strictEqual(retry.status, 200, retry.text);
        assert.strictEqual(retry.text, other);
    });

    await t.close();
    await media.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
