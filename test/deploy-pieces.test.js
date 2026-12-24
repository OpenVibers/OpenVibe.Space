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
const { createUploads, listDigest, LEASE_MS, LEGACY_HOLD_MS } = require('../server/domain/uploads');
const { buildManifest } = require('../server/artifacts/validate');
const { reuseDone, listDigest: clientDigest } = require('../public/js/deploy-receipt');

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
        // Space stopped after claiming the finish: the row says publishing, but its lease lapsed (no process renews it).
        await t.ctx.store.db.prepare(`UPDATE space_uploads SET state = 'publishing', lease_owner = 'gone', lease_until = ? WHERE id = ?`).run(t.clock.now() - 1, id);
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
    let lastViewer = null;
    /**
     * Hold this process's publish inside deploys.create: `before` stops it before the deploy, `after` once it committed.
     * `override` replaces some of create's options once released (a refusal: { built }).
     */
    function hold(where, override = null) {
        let release; let entered; let viewer = null; let created = null;
        const held = new Promise((r) => { release = r; });
        const inside = new Promise((r) => { entered = r; });
        t.ctx.deploys.create = async (v, ...rest) => {
            viewer = v; lastViewer = v;
            if (override) rest[2] = { ...rest[2], ...override };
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

    // An older release (before 0027) on the same database, as it ran: its claim, its reopen, and a publish that writes
    // no receipt with its deploy (it wrote "done" afterwards, and stopped in between if it crashed).
    const oldRelease = {
        claim: (id) => t.ctx.store.db.prepare(`UPDATE space_uploads SET state = 'finishing', failure = NULL WHERE id = ? AND state = 'open'`).run(id),
        reopen: (id) => t.ctx.store.db.prepare(`UPDATE space_uploads SET state = 'open' WHERE id = ? AND state = 'finishing'`).run(id),
        async publish(viewer, id) {
            const row = await t.ctx.store.db.prepare('SELECT * FROM space_uploads WHERE id = ?').get(id);
            const files = JSON.parse(row.files);
            const opts = JSON.parse(row.options);
            const pre = await t.ctx.deploys.precheck(viewer, site.id);
            const built = buildManifest(files.map((f) => ({ path: f.path, sha256: f.sha256, size: f.size })), pre.limits);
            return (await realCreate(viewer, pre, null, {
                source: opts.source || 'files', activate: Boolean(opts.activate), preview: Boolean(opts.preview), notes: opts.notes || [], built,
                dataOf: (f) => fs.promises.readFile(path.join(t.ctx.uploads.root, id, f.sha256)),
            })).deploy.id;
        },
    };
    const activeDeploy = async () => (await t.ctx.store.db.prepare('SELECT active_deploy_id FROM space_sites WHERE id = ?').get(site.id)).active_deploy_id;

    await check('an older release cannot reopen or claim a publish a newer release holds', async () => {
        const id = await sent('<!doctype html><h1>Held by the newer release</h1>');
        const before = await deploysOf();
        const h = hold('before');
        try {
            const finA = t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
            await h.inside;
            assert.strictEqual((await oldRelease.reopen(id)).changes, 0, 'the older release\'s reopen does not touch it');
            assert.strictEqual((await oldRelease.claim(id)).changes, 0, 'nor does its claim');
            h.release();
            assert.strictEqual((await finA).status, 201);
            assert.strictEqual(await deploysOf(), before + 1, 'exactly one deploy');
        } finally { h.release(); }
    });

    await check('an older release\'s claim is left to it for the hold, then read as interrupted and taken over once', async () => {
        const V = lastViewer;
        const id = await sent('<!doctype html><h1>Claimed by the older release</h1>');
        const before = await deploysOf();
        assert.strictEqual((await oldRelease.claim(id)).changes, 1);
        const st = (await t.api('GET', `/api/v1/uploads/${id}`, { as: alice })).json().upload;
        assert.strictEqual(st.state, 'finishing', 'not interrupted: the older release may be publishing it');
        assert.strictEqual(st.failure, null);
        const fin = await t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
        assert.strictEqual(fin.status, 202, 'a newer release does not publish it a second time');
        assert.strictEqual((await t.api('DELETE', `/api/v1/uploads/${id}`, { as: alice })).json().code, 'upload.finishing');
        t.clock.advance(LEGACY_HOLD_MS - 60 * 1000);
        assert.strictEqual((await other().status(V, id)).upload.state, 'finishing', 'held from when it was first seen');
        // The older release reopens and claims it again: a new claim, held anew.
        assert.strictEqual((await oldRelease.reopen(id)).changes, 1);
        assert.strictEqual((await oldRelease.claim(id)).changes, 1);
        t.clock.advance(2 * 60 * 1000);
        assert.strictEqual((await other().status(V, id)).upload.state, 'finishing', 'its second claim is held too');
        t.clock.advance(LEGACY_HOLD_MS + 1000);
        const later = (await t.api('GET', `/api/v1/uploads/${id}`, { as: alice })).json().upload;
        assert.strictEqual(later.state, 'open');
        assert.strictEqual(later.failure && later.failure.code, 'upload.interrupted');
        const again = await t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
        assert.strictEqual(again.status, 201, again.text);
        assert.strictEqual(await deploysOf(), before + 1);
    });

    await check('a deploy an older release landed without its receipt is the receipt: no finish publishes it again', async () => {
        const V = lastViewer;
        // Stopped between its deploy and its receipt: the row still says finishing.
        const id = await sent('<!doctype html><h1>Landed by the older release</h1>');
        assert.strictEqual((await oldRelease.claim(id)).changes, 1);
        const landed = await oldRelease.publish(V, id);
        const before = await deploysOf();
        const st = (await t.api('GET', `/api/v1/uploads/${id}`, { as: alice })).json().upload;
        assert.strictEqual(st.state, 'done', 'GET reconciles it');
        assert.strictEqual(st.deploy_id, landed);
        const fin = await t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
        assert.strictEqual(fin.status, 201, fin.text);
        assert.strictEqual(fin.json().deploy.id, landed);
        // And one an older release reopened after that (its next finish), before anything read it: open, deploy landed.
        const id2 = await sent('<!doctype html><h1>Landed, then reopened</h1>');
        assert.strictEqual((await oldRelease.claim(id2)).changes, 1);
        const landed2 = await oldRelease.publish(V, id2);
        assert.strictEqual((await oldRelease.reopen(id2)).changes, 1);
        const fin2 = await other().finish(V, id2);
        assert.strictEqual(fin2.deployed && fin2.deployed.deploy.id, landed2, 'finish answers the deploy that landed');
        assert.strictEqual(await deploysOf(), before + 1, 'no second deploy of either');
        assert.strictEqual(await activeDeploy(), landed2);
    });

    await check('an older release\'s deploy that lands while a newer release publishes the same upload wins; the newer one rolls back', async () => {
        const V = lastViewer;
        const id = await sent('<!doctype html><h1>Both releases at once</h1>');
        assert.strictEqual((await oldRelease.claim(id)).changes, 1);
        await other().status(V, id);                     // first seen: held
        t.clock.advance(LEGACY_HOLD_MS + 1000);          // the hold lapses: a newer release may take it over
        const before = await deploysOf();
        const h = hold('before');
        try {
            const finB = t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
            await h.inside;
            const landed = await oldRelease.publish(V, id);   // the older release was still alive after all
            h.release();
            const r = await finB;
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(r.json().deploy.id, landed, 'the answer is the deploy that landed');
            assert.strictEqual(await deploysOf(), before + 1, 'the newer release\'s deploy rolled back');
            assert.strictEqual(await activeDeploy(), landed);
            assert.strictEqual((await other().status(V, id)).upload.deploy_id, landed);
        } finally { h.release(); }
    });

    await check('a refusal is recorded only under the lease, like the receipt: a process that lost it records no failed deploy', async () => {
        const failedOf = async () => (await t.ctx.store.db.prepare(`SELECT COUNT(*)::int AS n FROM space_deploys WHERE site_id = ? AND state = 'failed'`).get(site.id)).n;
        const refused = { ok: false, code: 'deploy.empty', problems: [{ code: 'deploy.empty', message: 'refused for the test' }], warnings: [] };
        // The owner's refusal: the failed deploy and the upload's failure commit together and name each other.
        const id = await sent('<!doctype html><h1>Refused by its owner</h1>');
        let h = hold('before', { built: refused });
        let failedBefore = await failedOf();
        try {
            const fin = t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
            await h.inside;
            h.release();
            const r = await fin;
            assert.strictEqual(r.status, 422, r.text);
            const st = (await t.api('GET', `/api/v1/uploads/${id}`, { as: alice })).json().upload;
            assert.strictEqual(st.state, 'open');
            assert.strictEqual(st.failure.code, 'deploy.empty');
            assert.strictEqual(st.failure.deploy_id, r.json().deploy_id);
            assert.strictEqual(await failedOf(), failedBefore + 1);
        } finally { h.release(); }
        // A process whose lease was taken over (and whose taker published) refuses late: nothing of it is recorded.
        const id2 = await sent('<!doctype html><h1>Refused too late</h1>');
        h = hold('before', { built: refused });
        try {
            const finA = t.api('POST', `/api/v1/uploads/${id2}/finish`, { as: alice, json: {} });
            await h.inside;
            t.clock.advance(LEASE_MS + 1000);
            const mine = (await other().finish(h.viewer(), id2)).deployed.deploy.id;
            failedBefore = await failedOf();
            h.release();
            const late = await finA;
            assert.strictEqual(late.json().code, 'upload.taken_over', late.text);
            assert.strictEqual(await failedOf(), failedBefore, 'no failed deploy (nor its event) from a process that no longer owns the upload');
            const st = (await other().status(h.viewer(), id2)).upload;
            assert.strictEqual(st.state, 'done');
            assert.strictEqual(st.deploy_id, mine);
            assert.strictEqual(st.failure, null);
        } finally { h.release(); }
    });

    // The dashboard's Retry (public/js/deploy-receipt.js) against the real dashboard GET /uploads/:id.
    const hdr = (extra = {}) => ({ origin: new URL(t.config.baseUrl).origin, 'x-ov-csrf': csrfToken(t.config, { subject: alice.subject }), ...extra });
    const dashFetch = async (url, o) => {
        const r = await t.api('GET', url, { session: alice, headers: hdr(o.headers) });
        return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.json() };   // 202 until done
    };
    const asFiles = (text) => [{ path: 'index.html', size: Buffer.byteLength(text), blob: new Blob([text]) }];
    function retry(mode, sleep) {
        const calls = [];
        const pieces = { run: async (files, job, env) => { calls.push(env.resumeId || null); return { began: true }; } };
        return { calls, adapter: reuseDone(pieces, { base: '/uploads', headers: {}, redirect: (d) => `/deploys/${d}`, fetch: dashFetch, mode, sleep }) };
    }

    await check('the dashboard\'s Retry opens the deploy a finished upload landed instead of deploying the files again', async () => {
        const page = await t.api('GET', `/sites/${site.id}`, { session: alice });
        assert.match(page.text, /js\/deploy-receipt\.js[^]*js\/hosting-upload\.js/, 'the form loads the guard before the uploader');
        const text = '<!doctype html><h1>Retried</h1>';
        const id = await sent(text);
        const fin = await t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
        assert.strictEqual(fin.status, 201, fin.text);
        const landed = fin.json().deploy.id;
        const st = (await t.api('GET', `/api/v1/uploads/${id}`, { as: alice })).json().upload;
        assert.strictEqual(st.files_sha256, listDigest([{ path: 'index.html', sha256: sha(Buffer.from(text)), size: Buffer.byteLength(text) }]));
        assert.strictEqual(await clientDigest([{ path: 'index.html', sha256: sha(Buffer.from(text)), size: Buffer.byteLength(text) }]), st.files_sha256, 'the page and Space digest a list alike');
        const before = await deploysOf();
        const { adapter, calls } = retry('activate');
        const r = await adapter.run(asFiles(text), {}, { resumeId: id });
        assert.deepStrictEqual(r, { upload_id: id, deploy_id: landed, redirect: `/deploys/${landed}` });
        assert.deepStrictEqual(calls, [], 'nothing is begun again');
        assert.strictEqual(await deploysOf(), before);
        const openText = '<!doctype html><h1>Still open</h1>';
        const open = await sent(openText);
        assert.deepStrictEqual(await adapter.run(asFiles(openText), {}, { resumeId: open }), { began: true });
        assert.deepStrictEqual(await adapter.run([], {}, {}), { began: true });
        assert.deepStrictEqual(calls, [open, null], 'an upload not done resumes as before');
        await t.api('DELETE', `/api/v1/uploads/${open}`, { as: alice });
    });

    await check('the dashboard\'s Retry while the publish runs waits for it and opens its deploy once it is done', async () => {
        const text = '<!doctype html><h1>Retried while publishing</h1>';
        const id = await sent(text);
        const before = await deploysOf();
        const h = hold('before');
        try {
            const finA = t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
            await h.inside;
            let finished = null;
            const sleeps = [];
            // The page's wait between reads: the publish under way completes during the first one.
            const sleep = async (ms) => { sleeps.push(ms); if (!finished) { h.release(); finished = await finA; } };
            const { adapter, calls } = retry('activate', sleep);
            const r = await adapter.run(asFiles(text), {}, { resumeId: id });
            assert.strictEqual(finished.status, 201, finished.text);
            const landed = finished.json().deploy.id;
            assert.deepStrictEqual(r, { upload_id: id, deploy_id: landed, redirect: `/deploys/${landed}` });
            assert.deepStrictEqual(calls, [], 'the files are not begun again when the publish turns done');
            assert.ok(sleeps.length >= 1);
            assert.strictEqual(await deploysOf(), before + 1, 'one deploy');
        } finally { h.release(); }
    });

    await check('the dashboard\'s Retry while Space does not answer (a restart) reads again; it never hands the upload on unread', async () => {
        const text = '<!doctype html><h1>Retried through a restart</h1>';
        const id = await sent(text);
        const fin = await t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
        assert.strictEqual(fin.status, 201, fin.text);
        const landed = fin.json().deploy.id;
        // nginx answers 502 while Space restarts, then Space answers again. Shared's adapter would hash the files, read
        // the upload (its own read retries a 5xx), find it done, drop it and begin: every file is stored, so it deploys again.
        let down = 2;
        const sleeps = [];
        const flaky = async (url, o) => (down-- > 0 ? { ok: false, status: 502, json: async () => ({}) } : dashFetch(url, o));
        const calls = [];
        const pieces = { run: async (files, job, env) => { calls.push(env.resumeId || null); return { began: true }; } };
        const adapter = reuseDone(pieces, { base: '/uploads', headers: {}, redirect: (d) => `/deploys/${d}`, fetch: flaky, mode: 'activate', sleep: async (ms) => { sleeps.push(ms); } });
        const before = await deploysOf();
        const r = await adapter.run(asFiles(text), {}, { resumeId: id });
        assert.deepStrictEqual(r, { upload_id: id, deploy_id: landed, redirect: `/deploys/${landed}` });
        assert.deepStrictEqual(calls, [], 'the adapter is not handed an upload nobody could read');
        assert.strictEqual(sleeps.length, 2, 'it waits between reads');
        assert.strictEqual(await deploysOf(), before);
        // Space never answers: Retry fails and keeps the upload remembered; it does not begin the files again.
        const gone = reuseDone(pieces, { base: '/uploads', headers: {}, fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }), mode: 'activate', sleep: async () => {} });
        await assert.rejects(gone.run(asFiles(text), {}, { resumeId: id }), (e) => e.code === 'transfer.network');
        assert.deepStrictEqual(calls, [], 'nothing is begun');
    });

    await check('the dashboard\'s Retry never answers another mode\'s receipt, nor one of other bytes under the same names and sizes', async () => {
        const text = '<!doctype html><h1>Preview first</h1>';
        const page = Buffer.from(text);
        const r = await t.api('POST', `/api/v1/sites/${site.id}/deploys`, { as: alice, json: { preview: true, files: [{ path: 'index.html', sha256: sha(page), size: page.length }] } });
        assert.strictEqual(r.status, 202, r.text);
        const id = r.json().upload.id;
        await t.api('PUT', `/api/v1/uploads/${id}/files/${sha(page)}`, { as: alice, body: page, headers: { 'content-type': 'application/octet-stream' } });
        const fin = await t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
        assert.strictEqual(fin.status, 201, fin.text);
        // Preview, then Activate with the same files: the remembered preview is not the activation.
        const toActivate = retry('activate');
        assert.deepStrictEqual(await toActivate.adapter.run(asFiles(text), {}, { resumeId: id }), { began: true });
        assert.deepStrictEqual(toActivate.calls, [null], 'it begins anew, not from the preview\'s upload');
        // An edit that keeps every name and size: the old deploy is not this one.
        const edited = text.replace('Preview', 'Weiview');
        assert.strictEqual(Buffer.byteLength(edited), page.length);
        const sameSize = retry('preview');
        assert.deepStrictEqual(await sameSize.adapter.run(asFiles(edited), {}, { resumeId: id }), { began: true });
        assert.deepStrictEqual(sameSize.calls, [null]);
        // The same files in the same mode are that deploy.
        const same = retry('preview');
        assert.strictEqual((await same.adapter.run(asFiles(text), {}, { resumeId: id })).deploy_id, fin.json().deploy.id);
        assert.deepStrictEqual(same.calls, []);
        // An open upload of other bytes is not resumed either (its file list would publish the old files).
        const openText = '<!doctype html><h1>Open, old bytes</h1>';
        const open = await sent(openText);
        const resumed = retry('activate');
        await resumed.adapter.run(asFiles(openText.replace('old', 'new')), {}, { resumeId: open });
        assert.deepStrictEqual(resumed.calls, [null]);
        await t.api('DELETE', `/api/v1/uploads/${open}`, { as: alice });
    });

    /** Begin an upload of one page in a mode ({ activate } or { preview }) and send it; -> its id. */
    async function sentAs(text, mode) {
        const page = Buffer.from(text);
        const r = await t.api('POST', `/api/v1/sites/${site.id}/deploys`, { as: alice, json: { ...mode, files: [{ path: 'index.html', sha256: sha(page), size: page.length }] } });
        assert.strictEqual(r.status, 202, r.text);
        const id = r.json().upload.id;
        const put = await t.api('PUT', `/api/v1/uploads/${id}/files/${sha(page)}`, { as: alice, body: page, headers: { 'content-type': 'application/octet-stream' } });
        assert.strictEqual(put.status, 200, put.text);
        return id;
    }

    await check('an older release\'s deploy is the receipt only of an upload in its mode: a ready deploy never answers an activation', async () => {
        const V = lastViewer;
        const text = '<!doctype html><h1>Ready and activate, the same files</h1>';
        const toActivate = await sentAs(text, { activate: true });
        const toReady = await sentAs(text, { activate: false });
        // The older release publishes the ready one and stops before its receipt.
        assert.strictEqual((await oldRelease.claim(toReady)).changes, 1);
        const readyDeploy = await oldRelease.publish(V, toReady);
        const live = await activeDeploy();
        assert.notStrictEqual(live, readyDeploy, 'a ready deploy is not served');
        const fin = await t.api('POST', `/api/v1/uploads/${toActivate}/finish`, { as: alice, json: {} });
        assert.strictEqual(fin.status, 201, fin.text);
        assert.notStrictEqual(fin.json().deploy.id, readyDeploy, 'the activation is not answered with the ready deploy');
        assert.strictEqual(await activeDeploy(), fin.json().deploy.id, 'the activation activated');
        const st = (await t.api('GET', `/api/v1/uploads/${toReady}`, { as: alice })).json().upload;
        assert.strictEqual(st.state, 'done', 'the ready upload reconciles its own deploy');
        assert.strictEqual(st.deploy_id, readyDeploy);
    });

    await check('a deleted deploy is never an upload\'s receipt: the upload is published again, not answered with nothing served', async () => {
        const V = lastViewer;
        const id = await sentAs('<!doctype html><h1>Landed, then deleted</h1>', { activate: false });
        assert.strictEqual((await oldRelease.claim(id)).changes, 1);
        const landed = await oldRelease.publish(V, id);
        await t.ctx.deploys.remove(V, landed);
        const st = (await t.api('GET', `/api/v1/uploads/${id}`, { as: alice })).json().upload;
        assert.notStrictEqual(st.deploy_id, landed, 'the deleted deploy is not reconciled as the receipt');
        assert.strictEqual(st.state, 'finishing', 'the older release\'s claim is held as any other');
        t.clock.advance(LEGACY_HOLD_MS + 1000);
        const fin = await t.api('POST', `/api/v1/uploads/${id}/finish`, { as: alice, json: {} });
        assert.strictEqual(fin.status, 201, fin.text);
        assert.notStrictEqual(fin.json().deploy.id, landed);
        assert.strictEqual(fin.json().deploy.state, 'ready');
    });

    await check('the sweep removes an expired upload an older release claimed and nothing read since', async () => {
        const id = await sent('<!doctype html><h1>Claimed, then abandoned</h1>');
        assert.strictEqual((await oldRelease.claim(id)).changes, 1);
        const row = async () => t.ctx.store.db.prepare('SELECT id FROM space_uploads WHERE id = ?').get(id);
        t.clock.advance(24 * 3600 * 1000 + 1000);   // the upload expired; its claimant is long gone
        await t.ctx.uploads.sweep();
        assert.ok(await row(), 'not at once: the older release may still be publishing it');
        t.clock.advance(LEGACY_HOLD_MS + 1000);
        await t.ctx.uploads.sweep();
        assert.strictEqual(await row(), undefined, 'the row goes once its hold lapsed');
        assert.ok(!fs.existsSync(path.join(t.ctx.uploads.root, id)), 'and its pieces with it');
    });

    done();
})().catch((err) => { console.error(err); process.exit(1); });
