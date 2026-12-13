'use strict';
/**
 * 12-13: PowerChat deployed a 100.6 MB site as one tarball three times and said the next picture needed room made
 * "under the host's 100 MB cap" — a cap only one request has (Cloudflare), never a deploy sent in pieces. A deploy that
 * arrives as one large request is told so in its answer (hint) and in its log; a small one and a deploy in pieces are not.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./stageb/boot');
const { tarball } = require('./stageb/tar');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

(async () => {
    // The hint starts at 50 MB in production; 200 kB here keeps the test small.
    const t = await boot({ env: { SPACE_PIECES_HINT_BYTES: '200000' } });
    const alice = t.user('alice');
    const project = await t.project(alice, 'Hint');
    const site = await t.site(alice, project.id, 'hint');
    const big = crypto.randomBytes(300 * 1000).toString('base64');   // does not compress below 200 kB

    await check('a large deploy in one tarball answers with a hint to send it in pieces, and logs it', async () => {
        const r = await t.api('POST', `/api/v1/sites/${site.id}/deploys?activate=1`, { as: alice, body: tarball([{ name: 'index.html', content: '<h1>big</h1>' }, { name: 'img/photo.txt', content: big }]), headers: { 'content-type': 'application/gzip' } });
        assert.strictEqual(r.status, 201, r.text);
        const body = r.json();
        assert.strictEqual(body.deploy.state, 'ready');
        assert.ok(body.hint, 'a hint is in the answer');
        assert.strictEqual(body.hint.code, 'deploy.send_in_pieces');
        assert.ok(body.hint.sent_bytes >= 200000, `sent_bytes ${body.hint.sent_bytes}`);
        assert.match(body.hint.message, /Cloudflare refuses any single request over 100 MB/);
        assert.match(body.hint.message, /no size limit/);
        assert.ok(body.hint.command.includes(`openvibe-space deploy dist --site ${site.id} --activate`), body.hint.command);
        assert.ok(body.hint.command.includes('openvibe.sdk/archive/v'), 'the command names the SDK it runs');
        const log = (await t.api('GET', `/api/v1/deploys/${body.deploy.id}/log`, { as: alice })).json();
        const lines = JSON.stringify(log);
        assert.match(lines, /send it in pieces instead/, 'the deploy log carries the hint too');
    });

    await check('a large deploy sent as multipart files is told the same', async () => {
        const boundary = '----ovhint1';
        const part = (name, data) => `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n${data}\r\n`;
        const body = Buffer.from(`${part('index.html', '<h1>files</h1>')}${part('photo.txt', big)}--${boundary}--\r\n`);
        const r = await t.api('POST', `/api/v1/sites/${site.id}/deploys`, { as: alice, body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json().hint && r.json().hint.code, 'deploy.send_in_pieces');
    });

    await check('a small deploy in one request has no hint', async () => {
        const r = await t.api('POST', `/api/v1/sites/${site.id}/deploys?activate=1`, { as: alice, body: tarball([{ name: 'index.html', content: '<h1>small</h1>' }]), headers: { 'content-type': 'application/gzip' } });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json().hint, undefined);
    });

    await check('a deploy in pieces has no hint, however large', async () => {
        const index = Buffer.from('<h1>pieces</h1>');
        const photo = Buffer.from(big);
        const list = [{ path: 'index.html', sha256: sha(index), size: index.length }, { path: 'photo.txt', sha256: sha(photo), size: photo.length }];
        const begin = await t.api('POST', `/api/v1/sites/${site.id}/deploys?activate=1`, { as: alice, body: JSON.stringify({ files: list }), headers: { 'content-type': 'application/json' } });
        assert.ok([201, 202].includes(begin.status), begin.text);
        assert.strictEqual(begin.json().hint, undefined);
    });

    await check('a hint size of 0 turns the hint off', async () => {
        const t2 = await boot({ env: { SPACE_PIECES_HINT_BYTES: '0' } });
        const bob = t2.user('bob');
        const p2 = await t2.project(bob, 'Off');
        const s2 = await t2.site(bob, p2.id, 'off');
        const r = await t2.api('POST', `/api/v1/sites/${s2.id}/deploys`, { as: bob, body: tarball([{ name: 'index.html', content: '<h1>x</h1>' }, { name: 'photo.txt', content: big }]), headers: { 'content-type': 'application/gzip' } });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json().hint, undefined);
        if (t2.close) await t2.close();
    });

    await done(t);
})();
