/* Space's dashboard: Retry on a deploy sent in pieces never publishes it twice, and never answers another deploy's receipt.
   Shared's ov-transfer resumes the upload it remembers for the same files (OVTransfer.send's resumeKey: the form and each
   file's name, size, type and date, not its bytes nor the mode), but drops one that reads as done and begins again; for
   Space that begin deploys the same files a second time (every file is stored by then). This wraps
   OVTransfer.pieces(o)'s adapter. A remembered upload is reused only when it carries exactly these files (its
   files_sha256, over each file's sha256, size and path) in this mode (activate, ready or preview); any other begins anew.
   One being published is waited for, so a publish that becomes done answers with its own deploy; one done answers with
   its deploy; anything else runs as before.

     adapter: OVDeployReceipt.reuseDone(OVTransfer.pieces(o), { base: '/uploads', headers: o.headers, redirect: o.redirect, mode })
*/
(function (root, factory) {
    var api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root && root.document) root.OVDeployReceipt = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';
    function hex(buf) {
        var b = new Uint8Array(buf), s = '';
        for (var i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16);
        return s;
    }
    async function sha256(data) {
        var T = globalThis.OVTransfer;
        if (T && typeof T.sha256 === 'function') return T.sha256(data);
        var buf = data && typeof data.arrayBuffer === 'function' ? await data.arrayBuffer() : data;
        return hex(await globalThis.crypto.subtle.digest('SHA-256', buf));
    }
    /** A file list's digest, as Space computes it (server/domain/uploads.js listDigest). list: [{ path, sha256, size }] */
    async function listDigest(list, hash) {
        var text = list.map(function (f) { return String(f.sha256).toLowerCase() + ' ' + f.size + ' ' + f.path; }).sort().join('\n');
        return (hash || sha256)(new TextEncoder().encode(text));
    }
    function failed(message, code) { var e = new Error(message); e.code = code; return e; }

    /**
     * o: base (the uploads prefix), headers (the form token), redirect(deployId) -> the page to open, mode ('activate',
     * 'ready' or 'preview': what this deploy asks for), fetch and sleep (tests), sha256(blob or bytes) -> hex (tests).
     */
    function reuseDone(adapter, o) {
        o = o || {};
        var base = String(o.base || '/uploads').replace(/\/+$/, '');
        var sleep = o.sleep || function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
        /** -> the upload; null when Space says it is gone; throws when Space could not be asked. */
        async function read(id) {
            var r = await (o.fetch || globalThis.fetch)(base + '/' + encodeURIComponent(id), { headers: o.headers || {}, credentials: 'same-origin' });
            if (r && r.ok) { var body = await r.json(); return (body && body.upload) || null; }
            if (r && r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) return null;
            throw failed('Space did not answer (' + (r ? r.status : 0) + ')', 'transfer.network');
        }
        /**
         * read(id), tried again while Space does not answer (a restart, a dropped connection): a read that failed is never
         * taken for "no upload". Handed on unread, Shared's adapter would read it later (its read retries a 5xx), find it
         * done, drop it and begin, and for Space that begin deploys the same files a second time.
         */
        async function readSure(id, job) {
            for (var miss = 0; ; miss++) {
                try { return await read(id); } catch (e) {
                    if (miss >= 4) throw e;
                    if (job && job.signal && job.signal.aborted) throw failed('Cancelled', 'transfer.cancelled');
                }
                await sleep(Math.min(5000, 1000 + miss * 500));
            }
        }
        function sameMode(upload) {
            if (!o.mode) return true;
            return Boolean(upload.preview) === (o.mode === 'preview') && Boolean(upload.activate) === (o.mode === 'activate');
        }
        async function sameFiles(upload, files, job) {
            if (!upload.files_sha256 || upload.file_count !== files.length) return false;
            if (job && job.phase) job.phase('hashing', 'Checking files');
            var list = [];
            for (var i = 0; i < files.length; i++) {
                if (job && job.signal && job.signal.aborted) throw failed('Cancelled', 'transfer.cancelled');
                list.push({ path: files[i].path, sha256: await (o.sha256 || sha256)(files[i].blob), size: files[i].size });
            }
            return (await listDigest(list, o.sha256)) === upload.files_sha256;
        }
        return {
            cancel: function () { if (adapter && adapter.cancel) adapter.cancel(); },
            run: async function (files, job, env) {
                var id = env && env.resumeId;
                if (!id) return adapter.run(files, job, env);
                var upload = await readSure(id, job);   // Space not answering fails the Retry; the upload stays remembered
                if (!upload || upload.state === 'cancelled') return adapter.run(files, job, env);
                // Another mode, or other bytes under the same names and sizes: that upload (or its deploy) is not this one.
                if (!sameMode(upload) || !(await sameFiles(upload, files || [], job))) {
                    return adapter.run(files, job, Object.assign({}, env, { resumeId: null }));
                }
                // Being published (here or by another tab, the CLI, another Space process): wait for it to settle, so a
                // publish that becomes done answers with its deploy instead of the adapter beginning the files again.
                for (var wait = 0, misses = 0; upload && upload.state === 'finishing'; wait++) {
                    if (job && job.phase && wait === 0) job.phase('publishing', 'Publishing');
                    if (job && job.signal && job.signal.aborted) throw failed('Cancelled', 'transfer.cancelled');
                    await sleep(Math.min(5000, 1000 + wait * 500));
                    try { upload = await read(id); misses = 0; } catch (e) { if (++misses >= 5) throw e; }
                }
                if (upload && upload.state === 'done' && upload.deploy_id) {
                    return { upload_id: upload.id || id, deploy_id: upload.deploy_id, redirect: o.redirect ? o.redirect(upload.deploy_id) : null };
                }
                return adapter.run(files, job, upload ? env : Object.assign({}, env, { resumeId: null }));
            },
        };
    }
    return { reuseDone: reuseDone, listDigest: listDigest };
});
