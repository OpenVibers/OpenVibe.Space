/* Space's dashboard: Retry on a deploy sent in pieces never publishes it twice.
   Shared's ov-transfer resumes the upload it remembers for the same files (OVTransfer.send's resumeKey), but drops one
   that reads as done and begins again; for Space that begin deploys the same files a second time (every file is stored
   by then), activating a second deploy and showing the person its receipt instead of the one that landed. This wraps
   OVTransfer.pieces(o)'s adapter: a remembered upload that is done answers with its own deploy; anything else runs as
   before.

     adapter: OVDeployReceipt.reuseDone(OVTransfer.pieces(o), { base: '/uploads', headers: o.headers, redirect: o.redirect })
*/
(function (root, factory) {
    var api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root && root.document) root.OVDeployReceipt = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';
    /** o: base (the uploads prefix), headers (the form token), redirect(deployId) -> the page to open, fetch (tests). */
    function reuseDone(adapter, o) {
        o = o || {};
        var base = String(o.base || '/uploads').replace(/\/+$/, '');
        return {
            cancel: function () { if (adapter && adapter.cancel) adapter.cancel(); },
            run: async function (files, job, env) {
                var id = env && env.resumeId;
                if (id) {
                    var upload = null;
                    try {
                        var r = await (o.fetch || globalThis.fetch)(base + '/' + encodeURIComponent(id), { headers: o.headers || {}, credentials: 'same-origin' });
                        if (r && r.ok) { var body = await r.json(); upload = body && body.upload; }
                    } catch (e) { upload = null; }   // the adapter reads it again and decides
                    if (upload && upload.state === 'done' && upload.deploy_id) {
                        return { upload_id: upload.id || id, deploy_id: upload.deploy_id, redirect: o.redirect ? o.redirect(upload.deploy_id) : null };
                    }
                }
                return adapter.run(files, job, env);
            },
        };
    }
    return { reuseDone: reuseDone };
});
