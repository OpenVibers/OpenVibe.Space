'use strict';
/**
 * /api/v1 — Host's API for people (a Network user JWT as a Bearer token) and principals (Network
 * client-credentials tokens for audience openvibe.space). Cookies are ignored here: tenant pages
 * on <site>.openvibe.space are same-site with openvibe.space, so cookie-authenticated API calls could
 * be forged from any tenant page.
 *
 *   projects   GET/POST /projects · GET/DELETE /projects/:id · GET/PUT /projects/:id/quota
 *              PUT/DELETE /projects/:id/members/:principal                        space.site.manage
 *   sites      GET/POST /projects/:id/sites · GET/DELETE /sites/:id                space.site.manage
 *              GET/PUT/DELETE /sites/:id/config (headers, redirects, SPA fallback)  space.site.config
 *              GET/PUT/DELETE /sites/:id/source (Git repository + branch)          space.site.manage
 *   deploys    GET/POST /sites/:id/deploys · GET /deploys/:id · GET /deploys/:id/log
 *              POST /deploys/:id/activate · POST /sites/:id/rollback              space.deploy.create
 *              DELETE /deploys/:id                                                space.site.manage
 *              POST /sites/:id/source/deploys (the project's CI posts a build; always a preview)
 *   in pieces  POST /sites/:id/deploys with a JSON file list · GET/DELETE /uploads/:id · PUT /uploads/:id/files/:sha256
 *              [/parts/:n] · POST /uploads/:id/files (many small) · POST /uploads/:id/finish     space.deploy.create
 *                                                                                 space.deploy.create
 *   domains    GET/POST /sites/:id/domains · POST /domains/:id/verify
 *              DELETE /domains/:id                                                space.domain.manage
 *   takedowns  POST/DELETE /projects/:id/takedown · POST/DELETE /sites/:id/takedown   space.site.manage (staff)
 */
const express = require('express');
const contracts = require('openvibe-contracts');
const { run, jsonBody, privateNoStore, sendError, ApiError } = require('./errors');
const { guard } = require('../auth/viewer');
const { readUpload, UploadError } = require('./upload');
const out = require('./serialize');

const truthy = (v) => v === true || v === 1 || ['1', 'true', 'yes', 'on'].includes(String(v || '').toLowerCase());

function createApi(ctx) {
    const { config, projects, sites, deploys, uploads, domains, siteConfig, siteSources, viewers, takedowns } = ctx;
    const router = express.Router();

    // CORS for first-party browser origins presenting a Bearer token (never credentials/cookies).
    router.use((req, res, next) => {
        const origin = req.get('origin');
        if (origin && config.apiCorsOrigins.includes(origin)) {
            res.set('Access-Control-Allow-Origin', origin);
            res.vary('Origin');
            res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, traceparent, X-OpenVibe-Request-Id, X-OV-Part-SHA256');
            res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE');
            res.set('Access-Control-Max-Age', '600');
        }
        if (req.method === 'OPTIONS') return res.status(204).end();
        privateNoStore(res);
        next();
    });
    router.use(viewers.middleware('api'));
    if (ctx.actorLimits) router.use(ctx.actorLimits);

    const siteUrl = (hostname) => {
        const u = new URL(config.baseUrl);
        return `${u.protocol}//${hostname}${u.port ? `:${u.port}` : ''}`;
    };
    const siteOut = async (s) => { const hostname = sites.defaultHostname(s.name); return out.site(s, { hostname, url: siteUrl(hostname), takedown: await takedowns.ofSite(s) }); };
    const projectOut = async (p, role) => out.project(p, { role, quota: await projects.quotaOf(p), usage: await projects.usageOf(p), takedown: await takedowns.ofProject(p.id) });
    const tp = (req) => (req.ov ? req.ov.traceparent : undefined);
    const loadProject = async (req, need) => {
        const project = await projects.get(req.params.id);
        const role = await ctx.access.authorize(project, req.viewer, need);
        return { project, role };
    };

    // ── Projects ────────────────────────────────────────────
    router.get('/projects', guard('space.site.manage'), run(async (req) => {
        if (req.viewer.kind === 'anonymous') throw new ApiError(401, 'auth.required', 'sign in with OpenVibe, or present a service token');
        return { projects: (await Promise.all((await projects.listFor(req.viewer)).map(async (p) => out.project(p, { takedown: await takedowns.ofProject(p.id) })))) };
    }));
    router.post('/projects', guard('space.site.manage'), jsonBody, run(async (req) => {
        if (req.viewer.kind === 'anonymous') throw new ApiError(401, 'auth.required', 'sign in with OpenVibe, or present a service token');
        const p = await projects.create(req.viewer, req.body || {});
        return { project: await projectOut(p, 'owner') };
    }, 201));
    router.get('/projects/:id', guard('space.site.manage'), run(async (req) => {
        const { project, role } = await loadProject(req, 'read');
        return { project: await projectOut(project, role), sites: (await Promise.all((await sites.listForProject(project.id)).map(siteOut))), members: (await projects.members(project)).map((m) => ({ principal: m.principal, role: m.role, added_at: out.iso(m.created_at) })) };
    }));
    router.delete('/projects/:id', guard('space.site.manage'), run(async (req) => {
        const { project } = await loadProject(req, 'read');
        return await projects.remove(req.viewer, project, { sites });
    }));
    router.get('/projects/:id/quota', guard('space.site.manage'), run(async (req) => {
        const { project } = await loadProject(req, 'read');
        const room = await projects.roomOf(project);
        return { quota: out.quotaOut(room.quota), ...out.roomOut(room), usage: out.usageOut(await projects.usageOf(project)) };
    }));
    router.put('/projects/:id/quota', guard('space.site.manage'), jsonBody, run(async (req) => {
        const project = await projects.get(req.params.id);
        await projects.setQuota(req.viewer, project, req.body || {});
        const room = await projects.roomOf(project);
        return { quota: out.quotaOut(room.quota), ...out.roomOut(room), usage: out.usageOut(await projects.usageOf(project)) };
    }));
    router.put('/projects/:id/members/:principal', guard('space.site.manage'), jsonBody, run(async (req) => {
        const { project } = await loadProject(req, 'read');
        const list = await projects.setMember(req.viewer, project, req.params.principal, String((req.body || {}).role || ''));
        return { members: list.map((m) => ({ principal: m.principal, role: m.role, added_at: out.iso(m.created_at) })) };
    }));
    router.delete('/projects/:id/members/:principal', guard('space.site.manage'), run(async (req) => {
        const { project } = await loadProject(req, 'read');
        const list = await projects.removeMember(req.viewer, project, req.params.principal);
        return { members: list.map((m) => ({ principal: m.principal, role: m.role, added_at: out.iso(m.created_at) })) };
    }));

    // ── Takedowns (staff only; members see them on the project and site) ──
    // Serving stops at once and the content is kept for review (domain/takedowns.js).
    router.post('/projects/:id/takedown', guard('space.site.manage'), jsonBody, run(async (req) => {
        const { project } = await loadProject(req, 'read');
        return { takedown: out.takedownOut(await takedowns.takeDown(req.viewer, 'project', project.id, (req.body || {}).reason)) };
    }, 201));
    router.delete('/projects/:id/takedown', guard('space.site.manage'), jsonBody, run(async (req) => {
        const { project } = await loadProject(req, 'read');
        return await takedowns.lift(req.viewer, 'project', project.id, (req.body || {}).note);
    }));
    router.post('/sites/:id/takedown', guard('space.site.manage'), jsonBody, run(async (req) => {
        const { site } = await sites.load(req.viewer, req.params.id, 'read');
        return { takedown: out.takedownOut(await takedowns.takeDown(req.viewer, 'site', site.id, (req.body || {}).reason)) };
    }, 201));
    router.delete('/sites/:id/takedown', guard('space.site.manage'), jsonBody, run(async (req) => {
        const { site } = await sites.load(req.viewer, req.params.id, 'read');
        return await takedowns.lift(req.viewer, 'site', site.id, (req.body || {}).note);
    }));

    // ── Sites ───────────────────────────────────────────────
    router.get('/projects/:id/sites', guard('space.site.manage'), run(async (req) => {
        const { project } = await loadProject(req, 'read');
        return { sites: (await Promise.all((await sites.listForProject(project.id)).map(siteOut))) };
    }));
    router.post('/projects/:id/sites', guard('space.site.manage'), jsonBody, run(async (req) => {
        const project = await projects.get(req.params.id);
        await ctx.access.authorize(project, req.viewer, 'read');
        return { site: await siteOut(await sites.create(req.viewer, project, req.body || {})) };
    }, 201));
    router.get('/sites/:id', guard('space.site.manage'), run(async (req) => {
        const { site } = await sites.load(req.viewer, req.params.id, 'read');
        return { site: await siteOut(site), domains: (await domains.listForSite(site.id)).map((d) => out.domain(d, domains.instructions(d, site))) };
    }));
    router.delete('/sites/:id', guard('space.site.manage'), run(async (req) => await sites.remove(req.viewer, req.params.id, { deploys })));
    // { unlisted: true|false }: served either way; an unlisted site's deploys are not announced (migration 0024).
    router.patch('/sites/:id', guard('space.site.manage'), jsonBody, run(async (req) => {
        const body = req.body || {};
        if (!Object.prototype.hasOwnProperty.call(body, 'unlisted')) throw new ApiError(422, 'site.nothing_to_change', 'send { unlisted: true | false }');
        return { site: await siteOut(await sites.setUnlisted(req.viewer, req.params.id, body.unlisted)) };
    }));

    // ── Deploys ─────────────────────────────────────────────
    router.get('/sites/:id/deploys', guard('space.deploy.create'), run(async (req) => {
        // Reads need the least member role (deployer); staff may read them too, e.g. to review a takedown.
        const { site } = await sites.load(req.viewer, req.params.id, 'read');
        return {
            active_deploy_id: site.active_deploy_id || null,
            deploys: (await deploys.list(site.id, Number(req.query.limit) || 50)).map((d) => out.deploy(d, { active: d.id === site.active_deploy_id })),
            activations: (await deploys.activationsOf(site.id, 20)).map(out.activation),
        };
    }));

    /**
     * An upload (POST /sites/:id/deploys) or, with `git`, a git deploy (POST /sites/:id/source/deploys):
     * the same body, limits, gate and failure records; a git deploy also names ref and commit_sha
     * (query or form fields) and always lands as the site's preview.
     */
    /**
     * Deploys still being built after a 202 (12-13, PowerChat: a 97 MB deploy took 12 minutes and nginx gave up after 60 s,
     * so the caller saw an error while the deploy went on). id → { state, who, error, at }; GET /deploys/:id answers 202
     * "processing" (or the failure) to the caller that sent it until the deploy's row exists. In memory: a restart loses
     * only the answer, never the deploy.
     */
    const pending = new Map();
    const whoOf = (viewer) => (viewer && (viewer.subject || viewer.principal || (viewer.claims && viewer.claims.sub))) || '';
    const wantsAsync = (req) => /\brespond-async\b/i.test(String(req.get('prefer') || ''));

    /**
     * 12-13: PowerChat deployed a 100.6 MB site as one tarball three times and called it "690 KB under the host's 100 MB
     * cap", though deploys in pieces (12-12) have no such cap. One request is what Cloudflare refuses over 100 MB, so a
     * deploy sent as one large request is told, in its answer and its log, to send it in pieces.
     */
    const SDK_TARBALL = 'https://git.openvibe.codes/api/v1/repos/openvibers/openvibe.sdk/archive/v0.207.1.tar.gz';
    function piecesHint(bytes, siteId) {
        const at = config.uploads.piecesHintBytes;
        if (!(at > 0) || !(bytes >= at)) return null;
        const mb = (bytes / 1e6).toFixed(1);
        return {
            code: 'deploy.send_in_pieces',
            sent_bytes: bytes,
            message: `this deploy came as one ${mb} MB request; Cloudflare refuses any single request over 100 MB, so send it in pieces instead: there is no size limit that way, and a redeploy sends only the files that changed`,
            command: `npx -y -p ${SDK_TARBALL} openvibe-space deploy dist --site ${siteId} --activate`,
            docs: 'https://openvibe.space/#api',
        };
    }

    async function receive(req, res, { git = false } = {}) {
        if (!git && isJson(req)) return beginPieces(req, res);
        let release = null;
        try {
            const pre = await deploys.precheck(req.viewer, req.params.id);
            if (git) {
                // Refused before a byte is read: activate, an unconnected site, a wrong ref or SHA in the query.
                if (truthy(req.query.activate)) throw noActivate();
                await deploys.gitTarget(pre.site, { ref: req.query.ref, commit_sha: req.query.commit_sha });
            }
            release = ctx.uploadGate.enter();
            if (!release) { res.set('Retry-After', '30'); throw new ApiError(503, 'upload.busy', 'Space is validating other uploads right now; try again in 30 seconds'); }
            let up;
            try {
                up = await readUpload(req, { maxUploadBytes: config.uploads.maxUploadBytes, maxUnpackedBytes: config.uploads.maxUnpackedBytes, limits: pre.limits });
            } catch (err) {
                if (!(err instanceof UploadError)) throw err;
                if (err.closeConnection) res.set('Connection', 'close');
                const multipart = String(req.headers['content-type'] || '').startsWith('multipart/');
                const r = await deploys.recordFailure(req.viewer, pre, { source: git ? 'git' : err.source || (multipart ? 'files' : 'archive'), code: err.code, problems: [{ code: err.code, message: err.message }], traceparent: tp(req) });
                return contracts.http.sendProblem(res, err.status, err.code, { detail: err.message, ctx: req.ov, extra: { deploy_id: r.deploy.id, log: r.log.map((l) => `${l.level}: ${l.message}`) } });
            }
            if (git) {
                if (truthy(up.fields.activate)) throw noActivate();
                const field = (name) => (up.fields[name] != null ? up.fields[name] : req.query[name]);
                const r = await deploys.ingestGit(req.viewer, pre, pre.site.id, up.entries, { ref: field('ref'), commit_sha: field('commit_sha'), notes: up.notes, traceparent: tp(req) });
                const site = await sites.get(pre.site.id);
                return res.status(201).json({ deploy: out.deploy(r.deploy, { active: site.active_deploy_id === r.deploy.id, log: r.log }), activated: false, preview: r.preview, url: siteUrl(sites.defaultHostname(site.name)) });
            }
            const hint = piecesHint(up.sent_bytes, pre.site.id);
            if (hint) up.notes.push(hint.message);
            const preview = truthy(up.fields.preview != null ? up.fields.preview : req.query.preview);
            // A preview is never the site's active deploy; it is served only at /preview/<id>/ later.
            const activate = !preview && truthy(up.fields.activate != null ? up.fields.activate : req.query.activate);
            if (wantsAsync(req)) {
                // The upload is in; the rest (checking, storing, activating) can take minutes. Answer now and let the
                // caller poll GET /api/v1/deploys/:id; the gate is released when the work ends, not here.
                const id = require('../ids').newId('deploy', Date.now());
                const who = whoOf(req.viewer);
                pending.set(id, { state: 'processing', who, at: Date.now() });
                const held = release; release = null;
                deploys.create(req.viewer, pre, up.entries, { source: up.source, activate, preview, notes: up.notes, traceparent: tp(req), id })
                    .then(() => { pending.delete(id); })
                    .catch((err) => { pending.set(id, { state: 'failed', who, at: Date.now(), error: { code: err.code || 'deploy.failed', message: err.message } }); })
                    .finally(() => { if (held) held(); for (const [k, v] of pending) if (Date.now() - v.at > 3600_000) pending.delete(k); });
                res.set('Location', `/api/v1/deploys/${id}`).set('Preference-Applied', 'respond-async');
                return res.status(202).json({ deploy: { id, state: 'processing' }, status_url: `/api/v1/deploys/${id}`, poll_seconds: 5, ...(hint ? { hint } : {}) });
            }
            const r = await deploys.create(req.viewer, pre, up.entries, { source: up.source, activate, preview, notes: up.notes, traceparent: tp(req) });
            const site = await sites.get(pre.site.id);
            res.status(201).json({ deploy: out.deploy(r.deploy, { active: site.active_deploy_id === r.deploy.id, log: r.log }), activated: Boolean(r.activated && r.activated.changed), preview: r.preview, url: siteUrl(sites.defaultHostname(site.name)), ...(hint ? { hint } : {}) });
        } catch (err) {
            // Refused before the body was read (404, 429, 503): close instead of draining a large upload.
            if (!req.complete) res.set('Connection', 'close');
            if (!res.headersSent) sendError(res, req, err);
        } finally {
            if (release) release();
        }
    }
    /**
     * Deploys in pieces (server/domain/uploads.js; 12-12, PowerChat's 125 MiB preview: Cloudflare refuses a request over
     * 100 MB). The file list comes first; the files Space lacks follow a piece at a time; finish publishes.
     */
    const isJson = (req) => /^application\/json\b/i.test(String(req.headers['content-type'] || ''));
    const bigJson = express.json({ limit: '32mb' });
    async function deployReply(r) {
        const site = await sites.get(r.deploy.site_id);
        return { deploy: out.deploy(r.deploy, { active: site.active_deploy_id === r.deploy.id, log: r.log }), activated: r.activated == null ? site.active_deploy_id === r.deploy.id : Boolean(r.activated && r.activated.changed), preview: r.preview == null ? r.deploy.source === 'preview' : r.preview, url: siteUrl(sites.defaultHostname(site.name)) };
    }
    async function beginPieces(req, res) {
        try {
            await new Promise((ok, no) => bigJson(req, res, (err) => (err ? no(new ApiError(400, 'request.invalid_json', 'the file list is not valid JSON, or is larger than 32 MB')) : ok())));
            const r = await uploads.begin(req.viewer, req.params.id, req.body, { query: req.query, traceparent: tp(req) });
            if (r.deployed) return res.status(201).json(await deployReply(r.deployed));
            res.status(202).json(r);
        } catch (err) {
            if (!res.headersSent) sendError(res, req, err);
        }
    }
    /** A request that carries bytes: refused before they were read, the connection closes instead of draining them. */
    const piece = (fn) => async (req, res) => {
        try {
            const body = await fn(req);
            if (!res.headersSent) res.status(200).json(body);
        } catch (err) {
            if (!req.complete || err.closeConnection) res.set('Connection', 'close');
            if (!res.headersSent) sendError(res, req, err);
        }
    };
    router.get('/uploads/:id', guard('space.deploy.create'), run(async (req) => await uploads.status(req.viewer, req.params.id)));
    router.put('/uploads/:id/files/:sha256', guard('space.deploy.create'), piece((req) => uploads.putPiece(req.viewer, req.params.id, req.params.sha256, null, req)));
    router.put('/uploads/:id/files/:sha256/parts/:n', guard('space.deploy.create'), piece((req) => uploads.putPiece(req.viewer, req.params.id, req.params.sha256, Number(req.params.n), req)));
    router.post('/uploads/:id/files', guard('space.deploy.create'), piece((req) => uploads.putBatch(req.viewer, req.params.id, req)));
    router.post('/uploads/:id/finish', guard('space.deploy.create'), async (req, res) => {
        try {
            const r = await uploads.finish(req.viewer, req.params.id, { traceparent: tp(req) });
            if (r.pending) return res.status(202).json({ upload: r.upload });
            res.status(201).json(await deployReply(r.deployed));
        } catch (err) {
            if (!res.headersSent) sendError(res, req, err);
        }
    });
    router.delete('/uploads/:id', guard('space.deploy.create'), run(async (req) => await uploads.cancel(req.viewer, req.params.id)));

    const noActivate = () => new ApiError(422, 'source.activate', 'a git deploy is never activated on arrival: it lands as the site\'s preview; approve it with POST /api/v1/deploys/:id/activate');
    router.post('/sites/:id/deploys', guard('space.deploy.create'), (req, res) => receive(req, res));

    router.get('/deploys/:id', guard('space.deploy.create'), (req, res, next) => {
        // Still being built after a 202: its caller gets "processing" (or the failure), anyone else the usual answer.
        const p = pending.get(req.params.id);
        if (p && p.who && p.who === whoOf(req.viewer)) {
            res.set('Retry-After', '5');
            return res.status(p.state === 'failed' ? 422 : 202).json({ deploy: { id: req.params.id, state: p.state }, ...(p.error ? { error: p.error } : {}) });
        }
        next();
    }, run(async (req) => {
        const { deploy, site } = await deploys.load(req.viewer, req.params.id, 'read');
        return { deploy: out.deploy(deploy, { active: site.active_deploy_id === deploy.id, files: await deploys.filesOf(deploy.id) }) };
    }));
    router.get('/deploys/:id/log', guard('space.deploy.create'), run(async (req) => {
        const { deploy } = await deploys.load(req.viewer, req.params.id, 'read');
        return { deploy_id: deploy.id, state: deploy.state, log: (await deploys.logOf(deploy.id)).map(out.logLine) };
    }));
    router.post('/deploys/:id/activate', guard('space.deploy.create'), jsonBody, run(async (req) => {
        const body = req.body || {};
        const r = await deploys.activate(req.viewer, req.params.id, { expectedActive: 'expected_active' in body ? body.expected_active : undefined, traceparent: tp(req) });
        return { active_deploy_id: r.deploy_id, previous_deploy_id: r.previous_deploy_id, changed: r.changed };
    }));
    router.post('/sites/:id/rollback', guard('space.deploy.create'), jsonBody, run(async (req) => {
        const body = req.body || {};
        const r = await deploys.rollback(req.viewer, req.params.id, { deployId: body.deploy_id || null, expectedActive: 'expected_active' in body ? body.expected_active : undefined, traceparent: tp(req) });
        return { active_deploy_id: r.deploy_id, previous_deploy_id: r.previous_deploy_id, changed: r.changed };
    }));
    router.delete('/deploys/:id', guard('space.site.manage'), run(async (req) => await deploys.remove(req.viewer, req.params.id)));

    // ── Domains ─────────────────────────────────────────────
    router.get('/sites/:id/domains', guard('space.domain.manage'), run(async (req) => {
        const { site } = await sites.load(req.viewer, req.params.id, 'read');
        return { domains: (await domains.listForSite(site.id)).map((d) => out.domain(d, domains.instructions(d, site))) };
    }));
    router.post('/sites/:id/domains', guard('space.domain.manage'), jsonBody, run(async (req) => {
        const { domain, site } = await domains.add(req.viewer, req.params.id, req.body || {});
        return { domain: out.domain(domain, domains.instructions(domain, site)) };
    }, 201));
    router.post('/domains/:id/verify', guard('space.domain.manage'), run(async (req) => {
        const d = await domains.verify(req.viewer, req.params.id, { traceparent: tp(req) });
        const site = await sites.get(d.site_id);
        return { domain: out.domain(d, domains.instructions(d, site)) };
    }));
    router.delete('/domains/:id', guard('space.domain.manage'), run(async (req) => await domains.remove(req.viewer, req.params.id)));

    // ── Per-site configuration: headers, redirects, SPA fallback (space.site.config) ──
    // Applied by http/tenant.js before the platform's headers; reserved headers are refused on write.
    router.get('/sites/:id/config', guard('space.site.config'), run(async (req) => {
        const { site } = await sites.load(req.viewer, req.params.id, 'read');
        return { config: await siteConfig.getForSite(site.id) };
    }));
    router.put('/sites/:id/config', guard('space.site.config'), jsonBody, run(async (req) => {
        const { site } = await sites.load(req.viewer, req.params.id, 'maintain');
        return { config: await siteConfig.set(req.viewer, site, req.body || {}) };
    }));
    router.delete('/sites/:id/config', guard('space.site.config'), run(async (req) => {
        const { site } = await sites.load(req.viewer, req.params.id, 'maintain');
        return { config: await siteConfig.remove(site) };
    }));

    // ── Git source: the repository + branch the project's own CI deploys from (space.site.manage) ──
    // Host never clones, fetches or builds it and holds no credential: the CI posts its build output
    // to /source/deploys with the ref and the commit it built, and that deploy is only ever a preview.
    router.get('/sites/:id/source', guard('space.site.manage'), run(async (req) => {
        const { source } = await siteSources.get(req.viewer, req.params.id);
        return { source: out.source(source) };
    }));
    router.put('/sites/:id/source', guard('space.site.manage'), jsonBody, run(async (req) => {
        const { source } = await siteSources.put(req.viewer, req.params.id, req.body);
        return { source: out.source(source) };
    }));
    router.delete('/sites/:id/source', guard('space.site.manage'), run(async (req) => {
        await siteSources.remove(req.viewer, req.params.id);
        return { source: null };
    }));
    router.post('/sites/:id/source/deploys', guard('space.deploy.create'), (req, res) => receive(req, res, { git: true }));

    router.use((req, res) => contracts.http.sendProblem(res, 404, 'route.not_found', { detail: `no route ${req.method} ${req.baseUrl}${req.path}`, ctx: req.ov }));
    return router;
}

module.exports = { createApi };
