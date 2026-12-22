'use strict';
/**
 * Deploys sent in pieces (12-12, PowerChat's 125 MiB preview: Cloudflare refuses a request over 100 MB). The file list
 * first; Space answers with what it lacks; small files arrive together, a large one in numbered parts (any order,
 * resent parts replace); finish publishes exactly like a single upload; a redeploy sends nothing it already stores.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./stageb/boot');
const { csrfToken } = require('../server/auth/forms');
const { createUploads, LEASE_MS } = require('../server/domain/uploads');
const { reuseDone } = require('../public/js/deploy-receipt');

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const MiB = 1048576;

function multipart(files) {
    const boundary = `----ovpieces${crypto.randomBytes(8).toString('hex')}`;
    const chunks = [];
    for (const f of files) {
        chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`));
        chunks.push(f.data, Buffer.from('\r\n'));
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`));
    return { body: Buffer.concat(chunks), type: `multipart/form-data; boundary=${boundary}` };
}

(async () => {
    const t = await boot();
    const alice = t.user('alice');
    const bob = t.user('bob');
    const project = await t.project(alice, 'Pieces');
    const site = await t.site(alice, project.id, 'pieces');

    const index = Buffer.from('<!doctype html><h1>In pieces</h1>');
    const css = Buffer.from('body{color:teal}');
    const same = Buffer.from('the same bytes twice');
    const big = crypto.randomBytes(12 * MiB + 12345);       // 3 parts of 5 MiB (the smallest part size)
    const list = [
        { path: 'index.html', sha256: sha(index), size: index.length },
        { path: 'css/site.css', sha256: sha(css), size: css.length },
        { path: 'a.txt', sha256: sha(same), size: same.length },
        { path: 'b/a-copy.txt', sha256: sha(same), size: same.length },
        { path: 'media/big.mp4', sha256: sha(big), size: big.length },
    ];

    await check('a file list answers 202 with only the files Space lacks, each once', async () => {
        const r = await t.api('POST', `/api/v1/sites/${site.id}/deploys?activate=1`, { as: alice, json: { files: list, part_bytes: 1 } });
        assert.strictEqual(r.status, 202, r.text);
        const u = r.json().upload;
        assert.match(u.id, /^upl_/);
        assert.strictEqual(u.part_bytes, 5 * MiB, 'part_bytes is clamped to 5..64 MiB');
        assert.strictEqual(u.max_request_bytes, 64 * MiB);
        assert.strictEqual(u.required.length, 4, 'the duplicated file is required once');
        const bigRow = u.required.find((f) => f.sha256 === sha(big));
        assert.strictEqual(bigRow.parts, 3);
        assert.deepStrictEqual(bigRow.parts_received, []);
        assert.strictEqual(u.missing_bytes, index.length + css.length + same.length + big.length);
        assert.strictEqual(u.activate, true);
        t.upload = u;
    });
    const u = () => `/api/v1/uploads/${t.upload.id}`;

    await check('someone without access to the site cannot see or feed the upload', async () => {
        assert.strictEqual((await t.api('GET', u(), { as: bob })).status, 404);
        assert.strictEqual((await t.api('PUT', `${u()}/files/${sha(css)}`, { as: bob, body: css, headers: { 'content-type': 'application/octet-stream' } })).status, 404);
    });

    await check('small files arrive together in one multipart request, each checked against its sha256', async () => {
        const wrong = Buffer.from('not the index');
        const m = multipart([{ name: sha(css), data: css }, { name: sha(same), data: same }, { name: sha(index), data: wrong }, { name: 'f'.repeat(64), data: css }]);
        const r = await t.api('POST', `${u()}/files`, { as: alice, body: m.body, headers: { 'content-type': m.type } });
        assert.strictEqual(r.status, 200, r.text);
        const b = r.json();
        assert.deepStrictEqual(b.received.sort(), [sha(css), sha(same)].sort());
        assert.deepStrictEqual(b.problems.map((p) => p.code).sort(), ['upload.file_size', 'upload.file_unknown'].sort());
    });

    await check('one file whole by PUT; a wrong body is refused', async () => {
        const bad = await t.api('PUT', `${u()}/files/${sha(index)}`, { as: alice, body: Buffer.alloc(index.length, 65), headers: { 'content-type': 'application/octet-stream' } });
        assert.strictEqual(bad.status, 422);
        assert.strictEqual(bad.json().code, 'upload.sha256_mismatch');
        const ok = await t.api('PUT', `${u()}/files/${sha(index)}`, { as: alice, body: index, headers: { 'content-type': 'application/octet-stream' } });
        assert.strictEqual(ok.status, 200, ok.text);
        assert.strictEqual(ok.json().done, true);
        const big1 = await t.api('PUT', `${u()}/files/${sha(big)}`, { as: alice, body: big.subarray(0, 10), headers: { 'content-type': 'application/octet-stream' } });
        assert.strictEqual(big1.json().code, 'upload.use_parts', 'a file over part_bytes must come in parts');
    });

    await check('finishing early names what is missing', async () => {
        const r = await t.api('POST', `${u()}/finish`, { as: alice, json: {} });
        assert.strictEqual(r.status, 409);
        assert.strictEqual(r.json().code, 'upload.incomplete');
        assert.deepStrictEqual(r.json().missing.map((m) => m.sha256), [sha(big)]);
    });

    await check('a large file arrives in numbered parts, in any order; wrong sizes and hashes are refused; resent parts replace', async () => {
        const p = (n) => big.subarray((n - 1) * 5 * MiB, Math.min(big.length, n * 5 * MiB));
        const put = (n, body, headers = {}) => t.api('PUT', `${u()}/files/${sha(big)}/parts/${n}`, { as: alice, body, headers: { 'content-type': 'application/octet-stream', ...headers } });
        assert.strictEqual((await put(4, p(3))).json().code, 'upload.part_number');
        assert.strictEqual((await put(2, p(3))).json().code, 'upload.part_size');
        assert.strictEqual((await put(2, p(2), { 'x-ov-part-sha256': '0'.repeat(64) })).json().code, 'upload.part_sha256');
        let r = await put(3, p(3));
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json().done, false);
        r = await put(1, p(1), { 'x-ov-part-sha256': sha(p(1)) });
        assert.strictEqual(r.json().part_sha256, sha(p(1)));
        r = await put(1, p(1));
        assert.strictEqual(r.json().parts_received, 2, 'a resent part replaces the first');
        const st = (await t.api('GET', u(), { as: alice })).json().upload;
        assert.deepStrictEqual(st.required.find((f) => f.sha256 === sha(big)).parts_received, [1, 3], 'GET says which parts arrived (resume)');
        assert.strictEqual(st.missing, 1);
        r = await put(2, p(2));
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json().done, true, 'the last part joins the file and checks it');
        assert.ok(!fs.existsSync(path.join(t.ctx.uploads.root, t.upload.id, `${sha(big)}.parts`)), 'the parts are gone once joined');
    });

    await check('finish publishes it like a single upload: active, served, with its log', async () => {
        const r = await t.api('POST', `${u()}/finish`, { as: alice, json: {} });
        assert.strictEqual(r.status, 201, r.text);
        const b = r.json();
        assert.strictEqual(b.activated, true);
        assert.strictEqual(b.deploy.file_count, 5);
        assert.ok(b.deploy.log.some((l) => /sent in pieces: 5 files listed/.test(l.message || l)), JSON.stringify(b.deploy.log));
        assert.strictEqual((await t.get('pieces.openvibe.website', '/')).text, index.toString());
        assert.strictEqual((await t.get('pieces.openvibe.website', '/b/a-copy.txt')).text, same.toString());
        const served = (await t.get('pieces.openvibe.website', '/media/big.mp4')).body;
        assert.strictEqual(sha(served), sha(big));
        const again = await t.api('POST', `${u()}/finish`, { as: alice, json: {} });
        assert.strictEqual(again.status, 201, 'finish is idempotent once done');
        assert.strictEqual(again.json().deploy.id, b.deploy.id);
        assert.ok(!fs.existsSync(path.join(t.ctx.uploads.root, t.upload.id)), 'the pieces are cleaned up');
        assert.strictEqual((await t.api('PUT', `${u()}/files/${sha(css)}`, { as: alice, body: css })).json().code, 'upload.done');
    });

    await check('a redeploy of stored files sends nothing: 201 at once', async () => {
        const changed = Buffer.from('<!doctype html><h1>Changed</h1>');
        const r = await t.api('POST', `/api/v1/sites/${site.id}/deploys`, { as: alice, json: { files: list.slice(1), activate: true } });
        assert.strictEqual(r.status, 201, r.text);
        assert.ok(r.json().deploy.log.some((l) => /nothing was sent/.test(l.message || l)));
        const one = await t.api('POST', `/api/v1/sites/${site.id}/deploys`, { as: alice, json: { files: [{ path: 'index.html', sha256: sha(changed), size: changed.length }, ...list.slice(1)] } });
        assert.strictEqual(one.status, 202);
        assert.deepStrictEqual(one.json().upload.required.map((f) => f.sha256), [sha(changed)], 'only what changed is sent');
        const c = await t.api('DELETE', `/api/v1/uploads/${one.json().upload.id}`, { as: alice });
        assert.strictEqual(c.status, 200, c.text);
        const after = await t.api('PUT', `/api/v1/uploads/${one.json().upload.id}/files/${sha(changed)}`, { as: alice, body: changed });
        assert.strictEqual(after.status, 410, 'a cancelled upload takes nothing');
    });

    await check('a bad list is refused like a bad upload: a failed deploy with its log', async () => {
        const r = await t.api('POST', `/api/v1/sites/${site.id}/deploys`, { as: alice, json: { files: [{ path: 'index.html', sha256: 'nope', size: 3 }, { path: '../x', sha256: sha(css), size: css.length }] } });
        assert.strictEqual(r.status, 422, r.text);
        assert.ok(r.json().deploy_id, 'it names the failed deploy');
        const empty = await t.api('POST', `/api/v1/sites/${site.id}/deploys`, { as: alice, json: { nope: true } });
        assert.strictEqual(empty.json().code, 'upload.invalid');
    });

    await check('the dashboard sends the same pieces on its session, same-origin, with the form token', async () => {
        const hdr = (extra = {}) => ({ origin: new URL(t.config.baseUrl).origin, 'x-ov-csrf': csrfToken(t.config, { subject: alice.subject }), ...extra });
        const page = Buffer.from('<!doctype html><h1>From the dashboard</h1>');
        const forged = await t.api('POST', `/sites/${site.id}/deploys`, { session: alice, json: { files: [{ path: 'index.html', sha256: sha(page), size: page.length }] }, headers: hdr({ 'x-ov-csrf': 'nope' }) });
        assert.strictEqual(forged.status, 403);
        const r = await t.api('POST', `/sites/${site.id}/deploys`, { session: alice, json: { mode: 'activate', files: [{ path: 'index.html', sha256: sha(page), size: page.length }] }, headers: hdr() });
        assert.strictEqual(r.status, 202, r.text);
        const id = r.json().upload.id;
        const put = await t.api('PUT', `/uploads/${id}/files/${sha(page)}`, { session: alice, body: page, headers: hdr({ 'content-type': 'application/octet-stream' }) });
        assert.strictEqual(put.status, 200, put.text);
        const fin = await t.api('POST', `/uploads/${id}/finish`, { session: alice, json: {}, headers: hdr() });
        assert.strictEqual(fin.status, 201, fin.text);
        assert.match(fin.json().redirect, /^\/deploys\/dpl_/);
        assert.strictEqual(fin.json().activated, true);
        assert.strictEqual((await t.get('pieces.openvibe.website', '/')).text, page.toString());
    });

    await check('a publish a restart cut short reads as retryable, keeps the live deploy, and finishes from what arrived', async () => {
        const live = (await t.get('pieces.openvibe.website', '/')).text;
        const next = Buffer.from('<!doctype html><h1>After the restart</h1>');
        const r = await t.api('POST', `/api/v1/sites/${site.id}/deploys`, { as: alice, json: { activate: true, files: [{ path: 'index.html', sha256: sha(next), size: next.length }] } });
        assert.strictEqual(r.status, 202, r.text);
        const id = r.json().upload.id;
        const put = await t.api('PUT', `/api/v1/uploads/${id}/files/${sha(next)}`, { as: alice, body: next, headers: { 'content-type': 'application/octet-stream' } });
        assert.strictEqual(put.status, 200, put.text);
        // Space stopped after claiming the finish: the row says finishing, but no process publishes it any more.
        await t.ctx.store.db.prepare(`UPDATE space_uploads SET state = 'finishing' WHERE id = ?`).run(id);
        const st = (await t.api('GET', `/api/v1/uploads/${id}`, { as: alice })).json().upload;
        assert.strictEqual(st.state, 'open', 'a poller is not left reading "finishing"');
        assert.strictEqual(st.failure && st.failure.code, 'upload.interrupted');
        assert.strictEqual(st.failure.retryable, true);
        assert.strictEqual(st.missing, 0, 'what arrived is kept: nothing to send again');
        assert.strictEqual((await t.get('pieces.openvibe.website', '/')).text, live, 'the live deploy is unchanged until the finish');
        assert.strictEqual((await t.api('GET', `/api/v1/uploads/${id}`, { as: bob })).status, 404, 'still only for who may deploy the site');
        const fin = await t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
        assert.strictEqual(fin.status, 201, fin.text);
        assert.strictEqual(fin.json().activated, true);
        assert.strictEqual((await t.get('pieces.openvibe.website', '/')).text, next.toString());
        const after = (await t.api('GET', `/api/v1/uploads/${id}`, { as: alice })).json().upload;
        assert.strictEqual(after.state, 'done');
        assert.strictEqual(after.failure, null);
    });

    // A second Space process on the same database (two run side by side during a release, or a restart while the old
    // one drains): its own memory knows nothing of the first one's publish; only the row does.
    const quiet = { log() {}, info() {}, warn() {}, error() {} };
    const realCreate = t.ctx.deploys.create;
    const other = () => createUploads({ store: t.ctx.store, config: t.ctx.config, deploys: { ...t.ctx.deploys, create: realCreate }, sites: t.ctx.sites, blobs: t.ctx.blobs, log: quiet });
    const deploysOf = async () => (await t.ctx.store.db.prepare(`SELECT COUNT(*)::int AS n FROM space_deploys WHERE site_id = ? AND state = 'ready'`).get(site.id)).n;
    /** Begin an upload of one page and send it; -> its id. */
    async function sent(text) {
        const page = Buffer.from(text);
        const r = await t.api('POST', `/api/v1/sites/${site.id}/deploys`, { as: alice, json: { activate: true, files: [{ path: 'index.html', sha256: sha(page), size: page.length }] } });
        assert.strictEqual(r.status, 202, r.text);
        const id = r.json().upload.id;
        const put = await t.api('PUT', `/api/v1/uploads/${id}/files/${sha(page)}`, { as: alice, body: page, headers: { 'content-type': 'application/octet-stream' } });
        assert.strictEqual(put.status, 200, put.text);
        return id;
    }
    /** Hold this process's publish inside deploys.create: `before` stops it before the deploy, `after` once it committed. */
    function hold(where) {
        let release; let entered; let viewer = null; let created = null;
        const held = new Promise((r) => { release = r; });
        const inside = new Promise((r) => { entered = r; });
        t.ctx.deploys.create = async (v, ...rest) => {
            viewer = v;
            if (where === 'before') { entered(); await held; return realCreate(v, ...rest); }
            created = await realCreate(v, ...rest);
            entered();
            await held;
            return created;
        };
        return { inside, release: () => { release(); t.ctx.deploys.create = realCreate; }, viewer: () => viewer, created: () => created };
    }

    await check('a publish under way in one process is not read as interrupted, published again or cancelled by another', async () => {
        const id = await sent('<!doctype html><h1>Published by the first process</h1>');
        const before = await deploysOf();
        const h = hold('before');
        try {
            const finA = t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
            await h.inside;
            const b = other();
            const st = (await b.status(h.viewer(), id)).upload;
            assert.strictEqual(st.state, 'finishing', 'an active publish reads as finishing in every process');
            assert.strictEqual(st.failure, null);
            const fin = await b.finish(h.viewer(), id);
            assert.strictEqual(fin.pending, true, 'a finish elsewhere waits for the publish under way; it does not start a second one');
            assert.strictEqual(fin.upload.state, 'finishing');
            await assert.rejects(b.cancel(h.viewer(), id), (e) => e.code === 'upload.finishing');
            h.release();
            const done = await finA;
            assert.strictEqual(done.status, 201, done.text);
            const after = (await b.status(h.viewer(), id)).upload;
            assert.strictEqual(after.state, 'done');
            assert.strictEqual(after.deploy_id, done.json().deploy.id);
            assert.strictEqual(await deploysOf(), before + 1, 'exactly one deploy');
            assert.strictEqual((await t.get('pieces.openvibe.website', '/')).text, '<!doctype html><h1>Published by the first process</h1>');
        } finally { h.release(); }
    });

    await check('a publish whose process stopped is taken over once; the stopped one can no longer land a second deploy', async () => {
        const id = await sent('<!doctype html><h1>Taken over</h1>');
        const before = await deploysOf();
        const h = hold('before');
        try {
            const finA = t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
            await h.inside;
            t.clock.advance(LEASE_MS + 1000);   // the first process stopped renewing its lease
            const b = other();
            const st = (await b.status(h.viewer(), id)).upload;
            assert.strictEqual(st.state, 'open');
            assert.strictEqual(st.failure && st.failure.code, 'upload.interrupted');
            const fin = await b.finish(h.viewer(), id);
            assert.ok(fin.deployed, 'the second process publishes it');
            const mine = fin.deployed.deploy.id;
            h.release();   // the first process wakes up and tries to finish its own publish
            const late = await finA;
            assert.strictEqual(late.status, 409, late.text);
            assert.strictEqual(late.json().code, 'upload.taken_over');
            assert.strictEqual(await deploysOf(), before + 1, 'its deploy and activation rolled back with the refused receipt');
            const after = (await b.status(h.viewer(), id)).upload;
            assert.strictEqual(after.state, 'done');
            assert.strictEqual(after.deploy_id, mine, 'the receipt names the deploy that landed');
            const active = await t.ctx.store.db.prepare('SELECT active_deploy_id FROM space_sites WHERE id = ?').get(site.id);
            assert.strictEqual(active.active_deploy_id, mine);
        } finally { h.release(); }
    });

    await check('a deploy and its upload receipt commit together: a retry after a crash reconciles the same deploy', async () => {
        const id = await sent('<!doctype html><h1>Activated, then the process died</h1>');
        const before = await deploysOf();
        const h = hold('after');
        try {
            const finA = t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
            await h.inside;   // the deploy committed and is active; the process dies before anything else runs
            t.clock.advance(LEASE_MS + 1000);
            const landed = h.created().deploy.id;
            const b = other();
            const st = (await b.status(h.viewer(), id)).upload;
            assert.strictEqual(st.state, 'done', 'the receipt was written with the deploy, not after it');
            assert.strictEqual(st.deploy_id, landed);
            const fin = await b.finish(h.viewer(), id);
            assert.strictEqual(fin.deployed && fin.deployed.deploy.id, landed, 'a retry answers the deploy that landed');
            assert.strictEqual(await deploysOf(), before + 1, 'no second deploy');
            await assert.rejects(b.cancel(h.viewer(), id), (e) => e.code === 'upload.done');
            h.release();
            assert.strictEqual((await finA).status, 201);
        } finally { h.release(); }
    });

    await check('the dashboard\'s Retry opens the deploy a finished upload landed instead of deploying the files again', async () => {
        const hdr = (extra = {}) => ({ origin: new URL(t.config.baseUrl).origin, 'x-ov-csrf': csrfToken(t.config, { subject: alice.subject }), ...extra });
        const page = await t.api('GET', `/sites/${site.id}`, { session: alice });
        assert.match(page.text, /js\/deploy-receipt\.js[^]*js\/hosting-upload\.js/, 'the form loads the guard before the uploader');
        const id = await sent('<!doctype html><h1>Retried</h1>');
        const fin = await t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
        assert.strictEqual(fin.status, 201, fin.text);
        const landed = fin.json().deploy.id;
        const fetch = async (url, o) => {
            const r = await t.api('GET', url, { session: alice, headers: hdr(o.headers) });
            return { ok: r.status === 200, json: async () => r.json() };
        };
        let runs = 0;
        const pieces = { run: async () => { runs++; return { began: true }; } };
        const adapter = reuseDone(pieces, { base: '/uploads', headers: {}, redirect: (d) => `/deploys/${d}`, fetch });
        const before = await deploysOf();
        const r = await adapter.run([], {}, { resumeId: id });
        assert.deepStrictEqual(r, { upload_id: id, deploy_id: landed, redirect: `/deploys/${landed}` });
        assert.strictEqual(runs, 0, 'nothing is begun again');
        assert.strictEqual(await deploysOf(), before);
        const open = await sent('<!doctype html><h1>Still open</h1>');
        assert.deepStrictEqual(await adapter.run([], {}, { resumeId: open }), { began: true }, 'an upload not done resumes as before');
        assert.deepStrictEqual(await adapter.run([], {}, {}), { began: true });
        assert.strictEqual(runs, 2);
        await t.api('DELETE', `/api/v1/uploads/${open}`, { as: alice });
    });

    done();
})().catch((err) => { console.error(err); process.exit(1); });
