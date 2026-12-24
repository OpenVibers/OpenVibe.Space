'use strict';
/**
 * Deploys in pieces (12-12). Cloudflare in front of openvibe.space refuses any request body over 100 MB on our plan (a
 * limit Cloudflare does not let us raise), so PowerChat's 125 MiB preview never reached Space. A deploy may instead
 * begin from its file list and arrive a piece at a time; every request stays at most 64 MiB:
 *
 *   POST   /api/v1/sites/:id/deploys          Content-Type: application/json
 *          { files: [{ path, sha256, size }], activate?, preview?, part_bytes? }
 *     -> 201 { deploy, activated, preview, url }   Space already stores every file for this project: deployed at once
 *     -> 202 { upload: { id, required: [{ sha256, size, done, parts?, parts_received? }], part_bytes, … } }
 *   PUT    /api/v1/uploads/:id/files/:sha256            a file up to part_bytes, whole
 *   PUT    /api/v1/uploads/:id/files/:sha256/parts/:n   part n (1-based) of a larger one: every part is part_bytes but
 *          the last, which is the rest; X-OV-Part-SHA256 (optional) is checked; parts may arrive in any order, at
 *          once, or again (a resent part replaces the old one)
 *   POST   /api/v1/uploads/:id/files                    multipart: many small files at once, each part's filename its sha256
 *   GET    /api/v1/uploads/:id                          what arrived (resume from here); the deploy once finished. A publish
 *          that a restart of Space cut short reads as state open with failure upload.interrupted (retryable): finish again
 *          and it publishes from the pieces already here, so a poller is never left reading "finishing" for a day.
 *          files_sha256 is its file list's digest (listDigest), so a client reuses it only for exactly the same files
 *   POST   /api/v1/uploads/:id/finish                   -> 201, exactly a single upload's answer; or 202 { upload } while
 *          it is still being stored (read it again); 409 upload.incomplete names the files still missing
 *   DELETE /api/v1/uploads/:id                          cancel: what arrived is deleted (409 while a publish runs)
 *
 * Who publishes is decided by the row, not by one process's memory: a finish claims it (state "publishing", read by
 * clients as "finishing") with a lease, its process's owner id and an expiry it renews while it works. Any process reads a
 * live lease as a publish under way (GET says finishing, finish answers 202, cancel 409) and only a lapsed lease as
 * interrupted, which a finish may then take over. One ownership rule (OWNED: publishing, this owner, lease not lapsed)
 * decides the lease's renewal, the receipt (done, deploy_id) and a refusal's failure, and the receipt and the refusal are
 * each written in the transaction of their deploy row (deploys.create / recordFailure): a deploy is never activated, nor
 * a failed deploy recorded, without its upload saying so, and a publish taken over can never land a second deploy.
 *
 * An older release (before 0027) claims a row as "finishing" with no lease and writes its receipt after its deploy commits,
 * unconditionally. Such a row is fenced both ways while the two releases run side by side:
 * - an older release never claims or reopens "publishing", so it cannot publish a row a newer release holds;
 * - a newer release holds an older release's claim for LEGACY_HOLD_MS from when it first sees it (lease_owner 'legacy',
 *   failure marks it held: an older release's next claim clears failure, which restarts the hold) and only then may take
 *   it over;
 * - a deploy an older release landed without its receipt (it stopped between the two) is found by its content and mode and
 *   recorded as this upload's receipt (legacyDeploy) before any finish publishes, and again inside the publishing
 *   transaction, so a retry answers that deploy instead of publishing the files a second time.
 *
 * A file is checked against its sha256 when its last byte arrives. Nothing is stored or published before finish, which
 * runs the same validation, quota, storage and activation as a single upload (deploys.create). Files the project already
 * stores are never sent again, so a redeploy uploads only what changed. The pieces wait on Space's own disk
 * (<objects>/uploads/<id>/) for at most a day; the object sweep never looks there.
 *
 * The same shape as Media's multipart (numbered parts, a sha256 per part, resume from what arrived), so one client
 * (openvibe-sdk/space, Shared's ov-transfer) speaks both.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { once } = require('events');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const Busboy = require('busboy');
const { newId, isId } = require('../ids');
const { ApiError } = require('../http/errors');
const { buildManifest } = require('../artifacts/validate');
const { principalOf } = require('./access');

const MiB = 1048576;
/** The most one request may carry: Cloudflare refuses a body over 100 MB, so this keeps a wide margin. */
const PART_MAX_BYTES = 64 * MiB;
const PART_MIN_BYTES = 5 * MiB;
/** What an upload uses unless the client asks for another size between the two above. */
const PART_BYTES = 32 * MiB;
const BATCH_MAX_FILES = 2000;
const TTL_MS = 24 * 3600 * 1000;
/** How long finish waits before answering 202 (Cloudflare gives up on an answer after 100 s). */
const FINISH_WAIT_MS = 40 * 1000;
const GATE_WAIT_MS = 120 * 1000;
const MAX_OPEN_PER_PROJECT = 8;
const SWEEP_EVERY_MS = 10 * 60 * 1000;
/** A finish's lease: how long it holds without renewal, and how often its process renews it while it publishes. */
const LEASE_MS = 90 * 1000;
const RENEW_MS = 20 * 1000;
/** An older release's claim (no lease): how long a newer release leaves it to that release, from when it first sees it. */
const LEGACY_HOLD_MS = 15 * 60 * 1000;
const LEGACY = 'legacy';
/** The line deploys.create logs for each mode (a LIKE pattern): an older release's deploy answers only an upload in its mode. */
const MODE_LINE = { preview: 'preview: served only at /preview/%', activate: 'activated: the site now serves this deploy', ready: 'ready; not active until you activate it' };
/** The failure an older release's held claim carries (its own GET shows it; a newer release reads the row as finishing). */
const HELD = JSON.stringify({ status: 503, code: 'upload.held', message: 'Space was updated while this deploy was being published. Finish again: it publishes from the pieces already here, or answers the deploy that landed', retryable: true, deploy_id: null });
/** Limits that refuse nothing: an upload's file list was validated when it began; here only its manifest's hash is wanted. */
const ANY_SIZE = { maxFiles: Infinity, maxFileBytes: Infinity, maxTotalBytes: Infinity };
const SHA_RE = /^[0-9a-f]{64}$/;
const PENDING = Symbol('pending');
/**
 * A file list's digest, as the client computes it (public/js/deploy-receipt.js): "<sha256> <size> <path>" lines, sorted,
 * joined with \n, sha256 of the UTF-8. Lets a client tell whether a remembered upload carries exactly its files.
 */
const listDigest = (list) => crypto.createHash('sha256').update(list.map((f) => `${String(f.sha256).toLowerCase()} ${f.size} ${f.path}`).sort().join('\n')).digest('hex');
const fmtBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MiB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${n} B`);
const truthy = (v) => v === true || v === 1 || ['1', 'true', 'yes', 'on'].includes(String(v == null ? '' : v).toLowerCase());
const iso = (ms) => new Date(Number(ms)).toISOString();

const partsOf = (size, partBytes) => Math.max(1, Math.ceil(size / partBytes));
const partSize = (size, partBytes, n) => (n < partsOf(size, partBytes) ? partBytes : size - partBytes * (partsOf(size, partBytes) - 1));

/** Write a stream to a temp file beside `target`, counting and hashing; refuses past `max` bytes. -> { tmp, size, sha256 } */
async function receive(source, target, max) {
    const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const hash = crypto.createHash('sha256');
    let size = 0;
    const count = new Transform({
        transform(chunk, enc, cb) {
            size += chunk.length;
            if (size > max) return cb(Object.assign(new Error(`more than the ${max} bytes this piece may have`), { tooLarge: true }));
            hash.update(chunk);
            cb(null, chunk);
        },
    });
    try {
        await pipeline(source, count, fs.createWriteStream(tmp, { flags: 'wx' }));
    } catch (err) {
        await fsp.rm(tmp, { force: true });
        if (err && err.tooLarge) throw Object.assign(new ApiError(413, 'upload.piece_too_large', err.message), { closeConnection: true });
        throw err;
    }
    return { tmp, size, sha256: hash.digest('hex') };
}

function createUploads({ store, config, deploys, sites, blobs, uploadGate = null, log = console }) {
    const { db } = store;
    /** The one ownership rule (params: owner, now): renewal, receipt and failure are written only while it holds. */
    const OWNED = `state = 'publishing' AND lease_owner = ? AND lease_until >= ?`;
    /** A claim whose lease lapsed (param: now): a newer release's, or an older release's it has held long enough. */
    const LAPSED = `((state = 'publishing' OR (state = 'finishing' AND failure IS NOT NULL)) AND lease_until IS NOT NULL AND lease_until < ?)`;
    /** This process's name on the leases it holds (not a secret: it only tells processes apart). */
    const owner = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
    const root = path.join(blobs.root, 'uploads');
    fs.mkdirSync(root, { recursive: true });
    const q = {
        insert: db.prepare(`INSERT INTO space_uploads (id, project_id, site_id, created_by, state, files, required, options, part_bytes, created_at, expires_at)
                            VALUES (@id, @project_id, @site_id, @created_by, 'open', @files, @required, @options, @part_bytes, @created_at, @expires_at)`),
        byId: db.prepare('SELECT * FROM space_uploads WHERE id = ?'),
        openFor: db.prepare(`SELECT COUNT(*)::int AS n FROM space_uploads WHERE project_id = ? AND state IN ('open', 'finishing', 'publishing') AND expires_at > ?`),
        // An open upload, or a claim whose lease lapsed (its process is gone), is claimed in one statement. An older
        // release's claim it has not held yet (finishing, failure NULL) is never taken.
        claim: db.prepare(`UPDATE space_uploads SET state = 'publishing', failure = NULL, lease_owner = ?, lease_until = ?
                           WHERE id = ? AND (state = 'open' OR ${LAPSED})`),
        renew: db.prepare(`UPDATE space_uploads SET lease_until = ? WHERE id = ? AND ${OWNED}`),
        receipt: db.prepare(`UPDATE space_uploads SET state = 'done', deploy_id = ?, failure = NULL, lease_owner = NULL, lease_until = NULL
                             WHERE id = ? AND ${OWNED}`),
        failed: db.prepare(`UPDATE space_uploads SET state = 'open', deploy_id = NULL, failure = ?, lease_owner = NULL, lease_until = NULL
                            WHERE id = ? AND ${OWNED}`),
        cancel: db.prepare(`UPDATE space_uploads SET state = 'cancelled', deploy_id = NULL, failure = NULL, lease_owner = NULL, lease_until = NULL
                            WHERE id = ? AND (state IN ('open', 'cancelled') OR ${LAPSED})`),
        // An older release's claim, first seen: leave it to that release for LEGACY_HOLD_MS.
        hold: db.prepare(`UPDATE space_uploads SET lease_owner = '${LEGACY}', lease_until = ?, failure = ? WHERE id = ? AND state = 'finishing' AND failure IS NULL`),
        // The receipt of a deploy an older release landed and never recorded; not over a newer release's live claim.
        reconcile: db.prepare(`UPDATE space_uploads SET state = 'done', deploy_id = ?, failure = NULL, lease_owner = NULL, lease_until = NULL
                               WHERE id = ? AND (state IN ('open', 'finishing') OR ${LAPSED})`),
        // A deploy of exactly this upload (its site, files, kind, mode and the note its publish logs), still there (not
        // deleted), that no upload names as its receipt and that no newer release published (those log "published from
        // upload upl_…" and commit their receipt with them): only an older release's publish that stopped before writing
        // the receipt leaves one. Its mode line (MODE_LINE) keeps a ready deploy from answering an activation, and back.
        landed: db.prepare(`SELECT d.id FROM space_deploys d
                            WHERE d.site_id = ? AND d.manifest_sha256 = ? AND d.source = ? AND d.state = 'ready' AND d.created_at >= ? AND d.id <> ?
                              AND EXISTS (SELECT 1 FROM space_deploy_logs l WHERE l.deploy_id = d.id AND l.message = ?)
                              AND EXISTS (SELECT 1 FROM space_deploy_logs m WHERE m.deploy_id = d.id AND m.message LIKE ?)
                              AND NOT EXISTS (SELECT 1 FROM space_uploads u WHERE u.deploy_id = d.id)
                              AND NOT EXISTS (SELECT 1 FROM space_deploy_logs n WHERE n.deploy_id = d.id AND n.message LIKE 'published from upload upl\\_%')
                            ORDER BY d.created_at, d.id LIMIT 1`),
        setRequired: db.prepare('UPDATE space_uploads SET required = ? WHERE id = ?'),
        expired: db.prepare('SELECT * FROM space_uploads WHERE expires_at < ? ORDER BY expires_at LIMIT 200'),
        drop: db.prepare('DELETE FROM space_uploads WHERE id = ?'),
    };
    const running = new Map();     // upload id -> its finish, while it runs in this process (a join, not the authority)
    const locks = new Map();       // `${id}/${sha}` -> the assembly of that file
    let lastSweep = 0;

    const dirOf = (id) => path.join(root, id);
    const fileOf = (id, sha) => path.join(dirOf(id), sha);
    const partsDir = (id, sha) => path.join(dirOf(id), `${sha}.parts`);
    const exists = async (p) => { try { await fsp.access(p); return true; } catch { return false; } };
    const parse = (row) => row && {
        ...row,
        files: JSON.parse(row.files),
        required: JSON.parse(row.required),
        options: row.options ? JSON.parse(row.options) : {},
        failure: row.failure ? JSON.parse(row.failure) : null,
        part_bytes: Number(row.part_bytes),
        created_at: Number(row.created_at),
        expires_at: Number(row.expires_at),
        lease_until: row.lease_until == null ? null : Number(row.lease_until),
    };
    const claimed = (s) => s.state === 'publishing' || s.state === 'finishing';
    /** Claimed, and its lease is held (or an older release claimed it just now): some process is publishing it. */
    const publishing = (s) => claimed(s) && ((s.state === 'finishing' && s.failure == null) || (s.lease_until != null && s.lease_until >= store.now()));
    /** Claimed, but its lease lapsed: the process that claimed it is gone (Space restarted mid-publish). */
    const interrupted = (s) => claimed(s) && !publishing(s);
    function withLock(key, fn) {
        const prev = locks.get(key) || Promise.resolve();
        const next = prev.catch(() => {}).then(fn);
        const tail = next.catch(() => {});
        locks.set(key, tail);
        tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
        return next;
    }

    async function load(viewer, id) {
        const notFound = new ApiError(404, 'upload.not_found', 'no such upload');
        if (!isId('upload', String(id || ''))) throw notFound;
        const s = parse(await q.byId.get(String(id)));
        if (!s) throw notFound;
        await sites.load(viewer, s.site_id, 'deploy');
        return s.state === 'finishing' ? await legacy(s) : s;
    }

    /**
     * An older release's claim: the receipt of the deploy it landed, if it did; else hold the claim for it (once).
     * -> the row as it is now
     */
    async function legacy(s) {
        const landed = await legacyDeploy(s);
        if (landed) await q.reconcile.run(landed, s.id, store.now());
        else if (s.failure == null) await q.hold.run(store.now() + LEGACY_HOLD_MS, HELD, s.id);
        return parse(await q.byId.get(s.id)) || s;
    }

    /** The deploy an older release published from this upload without recording its receipt, or null. */
    async function legacyDeploy(s, { manifestSha256 = null, except = '' } = {}) {
        const opts = s.options || {};
        const notes = Array.isArray(opts.notes) ? opts.notes : [];
        if (!notes.length) return null;
        let sum = manifestSha256;
        if (!sum) {
            const built = buildManifest(s.files.map((f) => ({ path: f.path, sha256: f.sha256, size: f.size })), ANY_SIZE);
            if (!built.ok) return null;
            sum = built.manifestSha256;
        }
        const source = opts.preview ? 'preview' : (opts.source || 'files');
        const mode = opts.preview ? MODE_LINE.preview : opts.activate ? MODE_LINE.activate : MODE_LINE.ready;
        const row = await q.landed.get(s.site_id, sum, source, s.created_at, except, String(notes[notes.length - 1]).slice(0, 2000), mode);
        return row ? row.id : null;
    }
    function assertOpen(s) {
        if (s.state === 'cancelled') throw new ApiError(410, 'upload.cancelled', 'this upload was cancelled; begin a new one');
        if (s.state === 'done') throw new ApiError(409, 'upload.done', `this upload is finished (deploy ${s.deploy_id})`);
        if (s.expires_at < store.now()) throw new ApiError(410, 'upload.expired', 'this upload expired; begin a new one (files Space already stores are not sent again)');
        if (publishing(s)) throw new ApiError(409, 'upload.finishing', 'this upload is being published; read it again in a moment');
    }

    /** Every required file: done, or which of its parts arrived. */
    async function progress(s) {
        let names = [];
        try { names = await fsp.readdir(dirOf(s.id)); } catch { /* finished or swept */ }
        const have = new Set(names);
        const out = [];
        for (const f of s.required) {
            const parts = partsOf(f.size, s.part_bytes);
            const row = { sha256: f.sha256, size: f.size, done: have.has(f.sha256) };
            if (parts > 1) {
                row.parts = parts;
                let got = [];
                if (!row.done && have.has(`${f.sha256}.parts`)) {
                    try { got = (await fsp.readdir(partsDir(s.id, f.sha256))).filter((n) => /^\d+$/.test(n)).map(Number).sort((a, b) => a - b); } catch { got = []; }
                }
                row.parts_received = row.done ? Array.from({ length: parts }, (_, i) => i + 1) : got;
            }
            out.push(row);
        }
        return out;
    }

    async function view(s) {
        // A finish no process runs any more: retryable, and nothing was published (a deploy and its receipt commit together).
        if (interrupted(s)) {
            s = { ...s, state: 'open', failure: { status: 503, code: 'upload.interrupted', message: 'Space restarted while publishing this deploy; nothing was published. Finish again: the pieces that arrived are kept', retryable: true, deploy_id: null } };
        } else if (publishing(s)) {
            s = { ...s, state: 'finishing', failure: null };   // whichever release claimed it, clients read one state
        }
        const required = s.state === 'done' ? s.required.map((f) => ({ sha256: f.sha256, size: f.size, done: true })) : await progress(s);
        const missing = required.filter((f) => !f.done);
        const base = `/api/v1/uploads/${s.id}`;
        return {
            id: s.id, state: s.state, site_id: s.site_id, project_id: s.project_id,
            file_count: s.files.length, total_bytes: s.files.reduce((n, f) => n + f.size, 0),
            part_bytes: s.part_bytes, max_request_bytes: PART_MAX_BYTES, batch_max_files: BATCH_MAX_FILES,
            required, missing: missing.length, missing_bytes: missing.reduce((n, f) => n + f.size, 0),
            activate: Boolean(s.options.activate), preview: Boolean(s.options.preview),
            // Which files this upload carries, as a digest (listDigest): a client resumes or reuses it only for the same files.
            files_sha256: s.options.list_sha256 || listDigest(s.files),
            deploy_id: s.deploy_id || null, failure: s.failure || null,
            created_at: iso(s.created_at), expires_at: iso(s.expires_at),
            links: { self: base, file: `${base}/files/{sha256}`, part: `${base}/files/{sha256}/parts/{n}`, batch: `${base}/files`, finish: `${base}/finish` },
        };
    }

    async function begin(viewer, siteId, body, { query = {}, traceparent, source = 'files' } = {}) {
        sweepSoon();
        const pre = await deploys.precheck(viewer, siteId);
        const list = body && Array.isArray(body.files) ? body.files : null;
        if (!list) throw new ApiError(422, 'upload.invalid', 'send { "files": [{ "path": "index.html", "sha256": "<64 hex>", "size": 1234 }, …] }');
        const flag = (k) => truthy(body[k] != null ? body[k] : query[k]);
        const preview = flag('preview');
        const activate = !preview && flag('activate');
        const entries = list.map((f) => ({ path: f && f.path, sha256: String((f && f.sha256) || '').toLowerCase(), size: f && f.size }));
        const built = buildManifest(entries, pre.limits);
        const notes = [`sent in pieces: ${list.length} files listed`];
        const opts = { source, activate, preview, notes, traceparent };
        if (!built.ok) await deploys.refuse(viewer, pre, { ...opts, status: /^quota\.|deploy\.too_large/.test(built.code) ? 413 : 422, code: built.code, problems: built.problems });
        const plan = await deploys.plan(pre.project, built);
        if (plan.used + plan.newBytes > pre.limits.quota.storageBytes) {
            await deploys.refuse(viewer, pre, { ...opts, status: 413, code: 'quota.storage', problems: [{ code: 'quota.storage', message: `this deploy adds ${fmtBytes(plan.newBytes)}; the project stores ${fmtBytes(plan.used)} of ${fmtBytes(pre.limits.quota.storageBytes)}` }] });
        }
        if (!plan.fresh.length) {
            // Every file is stored already (a redeploy, a rollback by content): nothing to send.
            const r = await deploys.create(viewer, pre, null, { ...opts, built, notes: [...notes, 'every file was already stored for this project: nothing was sent'], dataOf: () => { throw new Error('a stored file went missing'); } });
            return { deployed: r };
        }
        const minFree = (config && config.uploads && config.uploads.minFreeBytes) || 0;
        let free = Infinity;
        try { free = blobs.freeBytes(); } catch (err) { log.warn('[Space] could not read free disk space:', err.message); }
        if (free - plan.newBytes < minFree) throw new ApiError(507, 'storage.space_full', 'Space is short of disk space and is not accepting deploys right now; try again later');
        if ((await q.openFor.get(pre.project.id, store.now())).n >= MAX_OPEN_PER_PROJECT) {
            throw new ApiError(429, 'upload.too_many', `this project has ${MAX_OPEN_PER_PROJECT} uploads open; finish or cancel one (DELETE /api/v1/uploads/:id)`);
        }
        const want = Number(body.part_bytes);
        const partBytes = Number.isSafeInteger(want) && want > 0 ? Math.min(PART_MAX_BYTES, Math.max(PART_MIN_BYTES, want)) : PART_BYTES;
        const now = store.now();
        const id = newId('upload', now);
        await fsp.mkdir(dirOf(id), { recursive: true });
        await q.insert.run({
            id, project_id: pre.project.id, site_id: pre.site.id, created_by: principalOf(viewer), files: JSON.stringify(built.manifest.files),
            required: JSON.stringify(plan.fresh), options: JSON.stringify({ source, activate, preview, list_sha256: listDigest(entries), notes: [...notes, `${plan.fresh.length} new files to send (${fmtBytes(plan.newBytes)}); ${built.files.length - plan.fresh.length} already stored`] }),
            part_bytes: partBytes, created_at: now, expires_at: now + TTL_MS,
        });
        return { upload: await view(parse(await q.byId.get(id))) };
    }

    async function status(viewer, id) {
        const s = await load(viewer, id);
        const out = { upload: await view(s) };
        if (s.state === 'done' && s.deploy_id) out.deploy_id = s.deploy_id;
        return out;
    }

    /** One file whole (n null) or part n of it. */
    async function putPiece(viewer, id, sha, n, req) {
        const s = await load(viewer, id);
        assertOpen(s);
        sha = String(sha || '').toLowerCase();
        const f = SHA_RE.test(sha) && s.required.find((r) => r.sha256 === sha);
        if (!f) throw new ApiError(404, 'upload.file_unknown', 'this upload does not need that file: it is not in its list, or Space already stores it');
        const final = fileOf(s.id, sha);
        const parts = partsOf(f.size, s.part_bytes);
        if (await exists(final)) { req.resume(); return { sha256: sha, size: f.size, done: true }; }
        if (n == null) {
            if (parts > 1) throw new ApiError(422, 'upload.use_parts', `this file is larger than the upload's part size (${s.part_bytes} bytes): send it as parts 1 to ${parts} (PUT …/files/${sha}/parts/{n})`);
            const got = await receive(req, final, f.size);
            if (got.size !== f.size || got.sha256 !== sha) {
                await fsp.rm(got.tmp, { force: true });
                throw got.size !== f.size
                    ? new ApiError(422, 'upload.file_size', `the file is ${f.size} bytes; ${got.size} arrived`)
                    : new ApiError(422, 'upload.sha256_mismatch', `what arrived has sha256 ${got.sha256}, not ${sha}`);
            }
            await fsp.rename(got.tmp, final);
            return { sha256: sha, size: f.size, done: true };
        }
        if (!Number.isInteger(n) || n < 1 || n > parts) throw new ApiError(422, 'upload.part_number', `the parts of this file are numbered 1 to ${parts}`);
        const size = partSize(f.size, s.part_bytes, n);
        const dir = partsDir(s.id, sha);
        await fsp.mkdir(dir, { recursive: true });
        const got = await receive(req, path.join(dir, String(n)), size);
        const claimed = String(req.headers['x-ov-part-sha256'] || '').toLowerCase();
        if (got.size !== size || (claimed && claimed !== got.sha256)) {
            await fsp.rm(got.tmp, { force: true });
            throw got.size !== size
                ? new ApiError(422, 'upload.part_size', `part ${n} is ${size} bytes; ${got.size} arrived`)
                : new ApiError(422, 'upload.part_sha256', `part ${n} has sha256 ${got.sha256}, not ${claimed}`);
        }
        await fsp.rename(got.tmp, path.join(dir, String(n)));
        const have = (await fsp.readdir(dir)).filter((x) => /^\d+$/.test(x)).length;
        if (have < parts) return { sha256: sha, size: f.size, done: false, part: n, part_sha256: got.sha256, parts, parts_received: have };
        return await withLock(`${s.id}/${sha}`, () => assemble(s, f, parts, n, got.sha256));
    }

    /** Every part is there: join them in order while hashing, and keep the file only if it is the one listed. */
    async function assemble(s, f, parts, n, partSha) {
        const final = fileOf(s.id, f.sha256);
        const dir = partsDir(s.id, f.sha256);
        if (await exists(final)) return { sha256: f.sha256, size: f.size, done: true, part: n, part_sha256: partSha, parts, parts_received: parts };
        const tmp = `${final}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        const hash = crypto.createHash('sha256');
        const out = fs.createWriteStream(tmp, { flags: 'wx' });
        try {
            for (let i = 1; i <= parts; i++) {
                for await (const chunk of fs.createReadStream(path.join(dir, String(i)))) {
                    hash.update(chunk);
                    if (!out.write(chunk)) await once(out, 'drain');
                }
            }
            out.end();
            await once(out, 'finish');
        } catch (err) {
            out.destroy();
            await fsp.rm(tmp, { force: true });
            throw err;
        }
        const digest = hash.digest('hex');
        if (digest !== f.sha256) {
            await fsp.rm(tmp, { force: true });
            await fsp.rm(dir, { recursive: true, force: true });
            throw new ApiError(422, 'upload.sha256_mismatch', `the ${parts} parts add up to a file with sha256 ${digest}, not ${f.sha256}; send its parts again`);
        }
        await fsp.rename(tmp, final);
        await fsp.rm(dir, { recursive: true, force: true });
        return { sha256: f.sha256, size: f.size, done: true, part: n, part_sha256: partSha, parts, parts_received: parts };
    }

    /** Many small files in one multipart request: each part's filename (or field name) is the file's sha256. */
    async function putBatch(viewer, id, req) {
        const s = await load(viewer, id);
        assertOpen(s);
        const declared = Number(req.headers['content-length']);
        if (declared > PART_MAX_BYTES + MiB) throw Object.assign(new ApiError(413, 'upload.piece_too_large', `one request may carry at most ${fmtBytes(PART_MAX_BYTES)}`), { closeConnection: true });
        const need = new Map(s.required.filter((r) => partsOf(r.size, s.part_bytes) === 1).map((r) => [r.sha256, r.size]));
        return await new Promise((resolve, reject) => {
            let bb;
            try {
                bb = Busboy({ headers: req.headers, limits: { files: BATCH_MAX_FILES, fileSize: PART_MAX_BYTES, fields: 0, parts: BATCH_MAX_FILES, headerPairs: 20 } });
            } catch (err) {
                reject(new ApiError(400, 'upload.invalid_multipart', err.message));
                return;
            }
            const received = [];
            const problems = [];
            const work = [];
            let total = 0;
            bb.on('file', (name, stream, info) => {
                const sha = String((info && info.filename) || name || '').toLowerCase();
                const size = SHA_RE.test(sha) ? need.get(sha) : undefined;
                if (size == null) { stream.resume(); problems.push({ sha256: sha.slice(0, 64), code: 'upload.file_unknown' }); return; }
                total += size;
                if (total > PART_MAX_BYTES) { stream.resume(); problems.push({ sha256: sha, code: 'upload.piece_too_large' }); return; }
                const final = fileOf(s.id, sha);
                work.push((async () => {
                    let got;
                    try { got = await receive(stream, final, size); } catch (err) {
                        stream.resume();
                        problems.push({ sha256: sha, code: err.code === 'upload.piece_too_large' ? 'upload.file_size' : 'upload.failed' });
                        return;
                    }
                    if (got.size !== size || got.sha256 !== sha) {
                        await fsp.rm(got.tmp, { force: true });
                        problems.push({ sha256: sha, code: got.size !== size ? 'upload.file_size' : 'upload.sha256_mismatch' });
                        return;
                    }
                    await fsp.rename(got.tmp, final);
                    received.push(sha);
                })());
            });
            bb.on('filesLimit', () => problems.push({ code: 'upload.batch_files', message: `at most ${BATCH_MAX_FILES} files in one request` }));
            bb.on('error', (err) => reject(new ApiError(400, 'upload.invalid_multipart', err.message)));
            bb.on('close', () => { Promise.all(work).then(() => resolve({ received, problems }), reject); });
            req.pipe(bb);
        });
    }

    async function gate() {
        if (!uploadGate) return () => {};
        const until = Date.now() + GATE_WAIT_MS;
        for (;;) {
            const release = uploadGate.enter();
            if (release) return release;
            if (Date.now() > until) throw new ApiError(503, 'upload.busy', 'Space is storing other deploys right now; finish again in a minute');
            await new Promise((r) => { const t = setTimeout(r, 1000); if (t.unref) t.unref(); });
        }
    }

    async function finish(viewer, id, { traceparent } = {}) {
        let s = await load(viewer, id);
        if (s.state === 'done') return { deployed: await finishedDeploy(s) };
        if (s.state === 'cancelled') throw new ApiError(410, 'upload.cancelled', 'this upload was cancelled; begin a new one');
        let job = running.get(s.id);
        // Another process holds the lease: it is publishing this upload. Read it again; never publish it a second time.
        if (!job && publishing(s)) return { pending: true, upload: await view(s) };
        if (!job) {
            // An older release published these files and stopped before its receipt: answer that deploy, never a second.
            const landed = await legacyDeploy(s);
            if (landed) {
                await q.reconcile.run(landed, s.id, store.now());
                return await answer(s.id);
            }
            if (s.expires_at < store.now()) throw new ApiError(410, 'upload.expired', 'this upload expired; begin a new one (files Space already stores are not sent again)');
            const pre = await deploys.precheck(viewer, s.site_id);
            // Every file must be here or stored for the project. A file stored when the upload began may have been
            // deleted since (a deploy removed, its objects collected): then it is needed again.
            let names = [];
            try { names = await fsp.readdir(dirOf(s.id)); } catch { names = []; }
            const here = new Set(names);
            const seen = new Set();
            const missing = [];
            for (const f of s.files) {
                if (seen.has(f.sha256)) continue;
                seen.add(f.sha256);
                if (here.has(f.sha256)) continue;
                if (await deploys.stores(pre.project.id, f.sha256)) continue;
                missing.push({ sha256: f.sha256, size: f.size });
            }
            if (missing.length) {
                const required = new Map(s.required.map((r) => [r.sha256, r]));
                let grew = false;
                for (const m of missing) if (!required.has(m.sha256)) { required.set(m.sha256, m); grew = true; }
                if (grew) await q.setRequired.run(JSON.stringify([...required.values()]), s.id);
                throw new ApiError(409, 'upload.incomplete', `${missing.length} file(s) have not arrived: send them, then finish again`, { missing: missing.slice(0, 1000) });
            }
            // Claim it (or take over a finish whose lease lapsed). Losing the claim means another finish won it, or
            // finished it, since the read above: answer what the row says now.
            const now = store.now();
            if ((await q.claim.run(owner, now + LEASE_MS, s.id, now)).changes !== 1) return await answer(s.id);
            const opts = s.options || {};
            const takenOver = () => new ApiError(409, 'upload.taken_over', 'another finish took this upload over; read it again');
            const renew = setInterval(() => {
                const at = store.now();
                q.renew.run(at + LEASE_MS, s.id, owner, at).catch((err) => log.warn('[Space] could not renew an upload\'s lease:', err.message));
            }, RENEW_MS);
            if (renew.unref) renew.unref();
            job = (async () => {
                try {
                    const release = await gate();
                    try {
                        const built = buildManifest(s.files.map((f) => ({ path: f.path, sha256: f.sha256, size: f.size })), pre.limits);
                        const r = await deploys.create(viewer, pre, null, {
                            source: opts.source || 'files', activate: Boolean(opts.activate), preview: Boolean(opts.preview), notes: [...(opts.notes || []), `published from upload ${s.id}`], traceparent,
                            built, dataOf: (f) => fsp.readFile(fileOf(s.id, f.sha256)),
                            // Inside the deploy's transaction, under OWNED, or nothing commits. An older release's deploy
                            // of this upload that landed meanwhile wins: this one rolls back and that one is the receipt.
                            receipt: async (deployId) => {
                                const landed = await legacyDeploy(s, { manifestSha256: built.manifestSha256, except: deployId });
                                if (landed) throw Object.assign(new ApiError(409, 'upload.landed', 'this upload was already published'), { landed });
                                if ((await q.receipt.run(deployId, s.id, owner, store.now())).changes !== 1) throw takenOver();
                            },
                            // A refusal's failed deploy and the upload's failure commit together, under the same rule.
                            failed: async (deployId, f) => {
                                const failure = { status: f.status || 500, code: f.code, message: String(f.message || f.code).slice(0, 500), deploy_id: deployId };
                                if ((await q.failed.run(JSON.stringify(failure), s.id, owner, store.now())).changes !== 1) throw takenOver();
                            },
                        });
                        fsp.rm(dirOf(s.id), { recursive: true, force: true }).catch(() => {});
                        return r;
                    } finally {
                        release();
                    }
                } catch (err) {
                    if (err.landed && (await q.receipt.run(err.landed, s.id, owner, store.now())).changes === 1) {
                        fsp.rm(dirOf(s.id), { recursive: true, force: true }).catch(() => {});
                        return await finishedDeploy({ deploy_id: err.landed });
                    }
                    // Anything refused before a deploy row (the gate, a read): recorded under OWNED, while the lease
                    // holds, so a reader never mistakes a refusal for an interruption. A refusal recordFailure already
                    // wrote with its failed deploy left the row open, so this changes nothing then.
                    const failure = { status: err.status || 500, code: err.code || 'upload.failed', message: String(err.message || err).slice(0, 500), deploy_id: (err.extra && err.extra.deploy_id) || null };
                    try { await q.failed.run(JSON.stringify(failure), s.id, owner, store.now()); } catch (e) { log.warn('[Space] could not record an upload failure:', e.message); }
                    throw err;
                } finally {
                    clearInterval(renew);
                }
            })();
            running.set(s.id, job);
            const forget = () => { if (running.get(s.id) === job) running.delete(s.id); };
            job.then(forget, forget);
        }
        let timer = null;
        const wait = new Promise((r) => { timer = setTimeout(() => r(PENDING), FINISH_WAIT_MS); if (timer.unref) timer.unref(); });
        try {
            const r = await Promise.race([job, wait]);
            if (r === PENDING) return { pending: true, upload: await view(parse(await q.byId.get(s.id))) };
            return { deployed: r };
        } finally {
            clearTimeout(timer);
        }
    }

    /** What the row says now, after a claim lost to another finish or a receipt reconciled. */
    async function answer(id) {
        const row = parse(await q.byId.get(id));
        if (!row) throw new ApiError(404, 'upload.not_found', 'no such upload');
        if (row.state === 'done') return { deployed: await finishedDeploy(row) };
        if (row.state === 'cancelled') throw new ApiError(410, 'upload.cancelled', 'this upload was cancelled; begin a new one');
        return { pending: true, upload: await view(row) };
    }

    async function finishedDeploy(s) {
        const deploy = await deploys.get(s.deploy_id);
        return { deploy, log: await deploys.logOf(s.deploy_id), activated: null, preview: null };
    }

    async function cancel(viewer, id) {
        const s = await load(viewer, id);
        // One statement decides: an open upload (or a finish whose lease lapsed) is cancelled; a live publish or a
        // finished one is not, whichever process runs it.
        if ((await q.cancel.run(s.id, store.now())).changes !== 1) {
            const now = parse(await q.byId.get(s.id)) || s;
            if (now.state === 'done') throw new ApiError(409, 'upload.done', `this upload is finished (deploy ${now.deploy_id})`);
            throw new ApiError(409, 'upload.finishing', 'this upload is being published and can no longer be cancelled');
        }
        await fsp.rm(dirOf(s.id), { recursive: true, force: true });
        return { cancelled: true };
    }

    /** Expired uploads (and folders a crash left without a row) go. */
    async function sweep() {
        const now = store.now();
        let removed = 0;
        for (const r of await q.expired.all(now)) {
            let row = parse(r);
            // An older release's claim nothing has read: held from now like any other (or its landed deploy recorded),
            // so it goes once the hold lapses instead of reading as a publish under way for ever.
            if (row.state === 'finishing') row = await legacy(row);
            if (running.has(r.id) || publishing(row)) continue;
            await fsp.rm(dirOf(r.id), { recursive: true, force: true });
            await q.drop.run(r.id);
            removed++;
        }
        let names = [];
        try { names = await fsp.readdir(root); } catch { names = []; }
        for (const name of names) {
            if (!isId('upload', name) || await q.byId.get(name)) continue;
            let st = null;
            try { st = await fsp.stat(dirOf(name)); } catch { st = null; }
            if (st && Date.now() - st.mtimeMs > TTL_MS) { await fsp.rm(dirOf(name), { recursive: true, force: true }); removed++; }
        }
        return removed;
    }
    function sweepSoon() {
        if (Date.now() - lastSweep < SWEEP_EVERY_MS) return;
        lastSweep = Date.now();
        sweep().catch((err) => log.warn('[Space] upload sweep:', err.message));
    }

    return { begin, status, putPiece, putBatch, finish, cancel, sweep, root };
}

module.exports = { createUploads, listDigest, PART_MAX_BYTES, PART_BYTES, PART_MIN_BYTES, BATCH_MAX_FILES, LEASE_MS, LEGACY_HOLD_MS };
