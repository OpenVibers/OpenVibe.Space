'use strict';
/**
 * The dashboard: server-rendered pages for projects, sites, deploys (with rollback), domains
 * (with DNS instructions), quotas and upload logs. Every action is a POST form that must come from
 * the dashboard's own origin and carry the form token (see auth/forms.js for why SameSite is not
 * enough on openvibe.space). Every response is private and never cached by a shared cache.
 */
const express = require('express');
const { renderPage } = require('../render/hosting-layout');
const pages = require('../render/hosting-pages');
const { csrfToken, checkCsrf, sameOrigin } = require('../auth/forms');
const { readUpload, UploadError } = require('./upload');
const { ApiError, privateNoStore, sendError } = require('./errors');

function createDashboard(ctx) {
    const { config, projects, sites, deploys, domains, siteConfig, siteSources, gitPublish, viewers, access, log = console } = ctx;
    const router = express.Router();
    const urlencoded = express.urlencoded({ extended: false, limit: '16kb' });

    const siteUrl = (s) => {
        const u = new URL(config.baseUrl);
        return `${u.protocol}//${sites.defaultHostname(s.name)}${u.port ? `:${u.port}` : ''}`;
    };

    router.use(viewers.middleware('dashboard'));
    if (ctx.actorLimits) router.use(ctx.actorLimits);
    router.use((req, res, next) => { privateNoStore(res); next(); });

    function page(req, res, status, title, body, notice, { indexable = false, styles, css, jsonLd, uploadKit = false } = {}) {
        res.status(status).type('html').send(renderPage({ title, body, viewer: req.viewer, config, path: req.originalUrl, notice, indexable, styles, css, jsonLd, uploadKit }));
    }

    function fail(req, res, err) {
        if (err instanceof ApiError || (err && Number.isInteger(err.status) && err.code)) {
            if (err.status === 401) return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
            // A refused form (12-12, Codex's newcomer walk, UI note 617: "Create site" ended on "Something went wrong" for a
            // name with a space): back to the page it came from, the reason in words where the person is, the form kept.
            if (req.method === 'POST' && err.status >= 400 && err.status < 500) {
                const from = sameSitePath(req);
                if (from) return res.redirect(303, back(from, sentence(err.message), 'error'));
            }
            return page(req, res, err.status, 'Error', pages.errorPage({ status: err.status, message: err.message }));
        }
        log.error('[Space dashboard]', err && err.stack ? err.stack : err);
        return page(req, res, 500, 'Error', pages.errorPage({ status: 500, message: 'Something went wrong on our side. Try again in a moment.' }));
    }

    const view = (fn) => async (req, res) => {
        try { await fn(req, res); } catch (err) { fail(req, res, err); }
    };

    /** POST guard: signed in, same origin, valid form token (urlencoded forms). */
    const action = (fn) => [urlencoded, async (req, res) => {
        try {
            if (req.viewer.kind !== 'user') throw new ApiError(401, 'auth.required', 'sign in first');
            if (!sameOrigin(config, req) || !checkCsrf(config, req.viewer, req.body && req.body.csrf)) throw new ApiError(403, 'form.invalid', 'this form expired or did not come from this dashboard; reload the page and try again');
            const to = await fn(req, res);
            if (to && !res.headersSent) res.redirect(303, to);
        } catch (err) { fail(req, res, err); }
    }];

    const notice = (req) => {
        const n = req.query.notice;
        return typeof n === 'string' && n.length < 300 ? { kind: req.query.kind === 'error' ? 'error' : 'info', text: n } : null;
    };
    /** A staff takedown outranks any other notice: members must see why nothing is served. */
    const takedownNotice = (t) => (t ? { kind: 'error', text: `This ${t.scope} was taken down by OpenVibe staff: ${t.reason}. Nothing of it is served, and nothing can be published or deleted, until staff lift the takedown.` } : null);
    const back = (path, text, kind) => `${path}?notice=${encodeURIComponent(text)}${kind ? `&kind=${kind}` : ''}`;
    /** The dashboard page a form was sent from (its own path, never another site's), or null. */
    function sameSitePath(req) {
        try {
            const r = new URL(String(req.get('referer') || ''));
            if (r.origin !== new URL(config.baseUrl).origin || !r.pathname.startsWith('/')) return null;
            return r.pathname;
        } catch { return null; }
    }
    /** A refusal as a sentence: a capital first, a full stop last. */
    const sentence = (m) => { const t = String(m || 'That did not work').trim(); return (t.charAt(0).toUpperCase() + t.slice(1)).replace(/([^.!?])$/, '$1.'); };
    /** What a person types as a site's name, as an address: "My Site!" → "my-site". */
    const asAddress = (v) => String(v || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');

    // ── Pages ───────────────────────────────────────────────
    // What shipped on OpenVibe.Space: the shared update log every OpenVibe site has.
    router.get('/dashboard', view(async (req, res) => {
        if (req.viewer.kind !== 'user') return res.redirect(303, '/auth/login?next=%2Fdashboard');
        page(req, res, 200, 'Projects', pages.home({ projects: await projects.listFor(req.viewer), csrf: csrfToken(config, req.viewer), canCreate: config.publicHosting || Boolean(req.viewer.staff) }), notice(req));
    }));

    router.get('/projects/:id', view(async (req, res) => {
        if (req.viewer.kind !== 'user') throw new ApiError(401, 'auth.required', 'sign in first');
        const project = await projects.get(req.params.id);
        const role = await access.authorize(project, req.viewer, 'read');
        const room = await projects.roomOf(project);
        page(req, res, 200, project.name, pages.project({
            project, role, sites: await sites.listForProject(project.id), quota: room.quota, usage: await projects.usageOf(project),
            room, ownStanding: projects.ownStanding(req.viewer, project),
            members: await projects.members(project), csrf: csrfToken(config, req.viewer), siteUrl, viewer: req.viewer,
        }), takedownNotice(await ctx.takedowns.ofProject(project.id)) || notice(req));
    }));

    router.get('/sites/:id', view(async (req, res) => {
        if (req.viewer.kind !== 'user') throw new ApiError(401, 'auth.required', 'sign in first');
        const { site, project, role } = await sites.load(req.viewer, req.params.id, 'read');
        const cfg = await siteConfig.getForSite(site.id);
        page(req, res, 200, site.name, pages.site({
            site, project, role, url: siteUrl(site), csrf: csrfToken(config, req.viewer), now: ctx.store.now(),
            uploadLimits: { ...(await deploys.limitsFor(project)), maxUploadBytes: config.uploads.maxUploadBytes },
            deploys: await deploys.list(site.id, 50), activations: await deploys.activationsOf(site.id, 10),
            domains: (await domains.listForSite(site.id)).map((d) => ({ domain: d, instructions: domains.instructions(d, site) })),
            siteConfig: { ...cfg, headersText: siteConfig.headersToText(cfg.headers), redirectsText: siteConfig.redirectsToText(cfg.redirects) },
            source: await siteSources.forSite(site.id),
            publish: await publishView(req.viewer, await siteSources.forSite(site.id), role),
        }), takedownNotice(await ctx.takedowns.ofSite(site)) || notice(req), { uploadKit: true });
    }));

    router.get('/deploys/:id', view(async (req, res) => {
        if (req.viewer.kind !== 'user') throw new ApiError(401, 'auth.required', 'sign in first');
        const { deploy, site, project } = await deploys.load(req.viewer, req.params.id, 'read');
        page(req, res, 200, `Deploy ${deploy.id.slice(0, 12)}`, pages.deploy({
            deploy, site, project, active: site.active_deploy_id === deploy.id, files: await deploys.filesOf(deploy.id), log: await deploys.logOf(deploy.id),
        }), notice(req));
    }));

    // ── Actions ─────────────────────────────────────────────
    router.post('/projects', action(async (req) => {
        const p = await projects.create(req.viewer, { name: req.body.name, environment: req.body.environment });
        return back(`/projects/${p.id}`, 'Project created.');
    }));
    router.post('/projects/:id/sites', action(async (req) => {
        const project = await projects.get(req.params.id);
        await access.authorize(project, req.viewer, 'read');
        const s = await sites.create(req.viewer, project, { name: asAddress(req.body.name) || String(req.body.name || '') });
        return back(`/sites/${s.id}`, `Site created: ${siteUrl(s)}`);
    }));
    router.post('/projects/:id/members', action(async (req) => {
        const project = await projects.get(req.params.id);
        await access.authorize(project, req.viewer, 'read');
        await projects.setMember(req.viewer, project, String(req.body.principal || '').trim(), String(req.body.role || ''));
        return back(`/projects/${project.id}`, 'Member saved.');
    }));
    router.post('/projects/:id/members/remove', action(async (req) => {
        const project = await projects.get(req.params.id);
        await access.authorize(project, req.viewer, 'read');
        await projects.removeMember(req.viewer, project, String(req.body.principal || ''));
        return back(`/projects/${project.id}`, 'Member removed.');
    }));
    router.post('/projects/:id/delete', action(async (req) => {
        const project = await projects.get(req.params.id);
        await access.authorize(project, req.viewer, 'read');
        if (req.body.confirm !== 'yes') throw new ApiError(422, 'form.confirm', 'tick the confirmation box to delete');
        await projects.remove(req.viewer, project, { sites });
        return back('/dashboard', 'Project deleted.');
    }));
    router.post('/sites/:id/config', action(async (req) => {
        const { site } = await sites.load(req.viewer, req.params.id, 'maintain');
        const headers = siteConfig.parseHeadersText(req.body.headers);
        const redirects = siteConfig.parseRedirectsText(req.body.redirects);
        await siteConfig.set(req.viewer, site, { headers, redirects, spa: req.body.spa === '1' });
        return back(`/sites/${site.id}`, 'Site configuration saved.');
    }));
    // Published from OpenVibe.Git (plan §AD.10 step 2): what the site's card shows. A source on OpenVibe.Git shows
    // Git's setting and its last deploy; no source shows the person's repositories to choose from.
    async function publishView(viewer, source, role) {
        if (!gitPublish || !gitPublish.enabled) return { enabled: false };
        const maintain = role === 'owner' || role === 'maintainer';
        const repo = gitPublish.repoOf(source);
        try {
            if (repo) return { enabled: true, maintain, repo, status: await gitPublish.status(viewer, repo) };
            if (source || !maintain) return { enabled: true, maintain, other: Boolean(source) };
            return { enabled: true, maintain, repos: await gitPublish.repos(viewer) };
        } catch (err) {
            return { enabled: true, maintain, repo, error: (err && err.message) || 'OpenVibe.Git did not answer' };
        }
    }
    // Publish from one of the person's OpenVibe.Git repositories: the site's source is that repository and branch, and
    // Git is told to send that folder of every push here (it lands as a preview). Host never fetches the repository.
    router.post('/sites/:id/git-publish', action(async (req) => {
        const repo = gitPublish.repoOk(req.body.repo);
        const branch = String(req.body.branch || '').trim() || 'main';
        const folder = String(req.body.folder || '').trim();
        const { site } = await siteSources.put(req.viewer, req.params.id, { provider: 'openvibe', repo_url: gitPublish.repoUrl(repo), ref: branch });
        try { await gitPublish.set(req.viewer, repo, { site_id: site.id, branch, folder }); }
        catch (err) { await siteSources.remove(req.viewer, site.id).catch(() => {}); throw err; }
        return back(`/sites/${site.id}`, `Publishing ${repo} (${branch}${folder ? `, ${folder}/` : ''}). Each push arrives here as a preview; make one live from Deploys.`);
    }));
    router.post('/sites/:id/git-publish/deploy', action(async (req) => {
        const { site } = await sites.load(req.viewer, req.params.id, 'deploy');
        const repo = gitPublish.repoOf(await siteSources.forSite(site.id));
        if (!repo) throw new ApiError(409, 'publish.not_set', 'this site is not published from OpenVibe.Git');
        await gitPublish.deployNow(req.viewer, repo);
        return back(`/sites/${site.id}`, 'Sent from OpenVibe.Git: the branch arrives as a preview in a moment.');
    }));
    router.post('/sites/:id/git-publish/stop', action(async (req) => {
        const { site } = await sites.load(req.viewer, req.params.id, 'maintain');
        const repo = gitPublish.repoOf(await siteSources.forSite(site.id));
        if (repo) await gitPublish.stop(req.viewer, repo).catch((err) => { if (err.status !== 404) throw err; });
        await siteSources.remove(req.viewer, site.id);
        return back(`/sites/${site.id}`, 'No longer published from OpenVibe.Git. What is live stays live.');
    }));
    // The Git source the project's CI deploys from (Host never fetches it); git deploys land as previews.
    router.post('/sites/:id/source', action(async (req) => {
        const { site } = await siteSources.put(req.viewer, req.params.id, { provider: req.body.provider || undefined, repo_url: req.body.repo_url, ref: req.body.ref });
        return back(`/sites/${site.id}`, 'Git source saved. Your CI posts each build to it as a preview.');
    }));
    router.post('/sites/:id/source/remove', action(async (req) => {
        const { site } = await siteSources.remove(req.viewer, req.params.id);
        return back(`/sites/${site.id}`, 'Git source removed.');
    }));
    router.post('/sites/:id/domains', action(async (req) => {
        const { domain } = await domains.add(req.viewer, req.params.id, { hostname: req.body.hostname });
        return back(`/sites/${domain.site_id}`, `Added ${domain.hostname}: publish the DNS records below, then check.`);
    }));
    router.post('/sites/:id/rollback', action(async (req) => {
        const r = await deploys.rollback(req.viewer, req.params.id, { expectedActive: req.body.expected_active || null, traceparent: req.ov && req.ov.traceparent });
        return back(`/sites/${req.params.id}`, r.changed ? `Rolled back: ${r.deploy_id} is active.` : 'Nothing changed.');
    }));
    router.post('/sites/:id/listing', action(async (req) => {
        const unlisted = req.body.unlisted === '1';
        const site = await sites.setUnlisted(req.viewer, req.params.id, unlisted);
        return back(`/sites/${site.id}`, unlisted ? 'Unlisted: new deploys stay off the feed, your profile and search.' : 'Listed: the next deploy shows on the feed.');
    }));
    router.post('/sites/:id/delete', action(async (req) => {
        const { site } = await sites.load(req.viewer, req.params.id, 'maintain');
        if (req.body.confirm !== 'yes') throw new ApiError(422, 'form.confirm', 'tick the confirmation box to delete');
        await sites.remove(req.viewer, site.id, { deploys });
        return back(`/projects/${site.project_id}`, `${site.name} deleted.`);
    }));
    router.post('/deploys/:id/activate', action(async (req) => {
        const { site } = await deploys.load(req.viewer, req.params.id, 'deploy');
        const r = await deploys.activate(req.viewer, req.params.id, { expectedActive: req.body.expected_active || null, traceparent: req.ov && req.ov.traceparent });
        return back(`/sites/${site.id}`, r.changed ? `${r.deploy_id} is active.` : 'That deploy was already active.');
    }));
    router.post('/deploys/:id/delete', action(async (req) => {
        const { site } = await deploys.load(req.viewer, req.params.id, 'maintain');
        await deploys.remove(req.viewer, req.params.id);
        return back(`/sites/${site.id}`, 'Deploy deleted.');
    }));
    router.post('/domains/:id/verify', action(async (req) => {
        const d = await domains.verify(req.viewer, req.params.id, { traceparent: req.ov && req.ov.traceparent });
        return back(`/sites/${d.site_id}`, d.status === 'verified' ? `${d.hostname} is verified and served.` : `${d.hostname}: ${d.last_error || d.status}`, d.status === 'verified' ? null : 'error');
    }));
    router.post('/domains/:id/delete', action(async (req) => {
        const { domain } = await domains.load(req.viewer, req.params.id, 'maintain');
        await domains.remove(req.viewer, domain.id);
        return back(`/sites/${domain.site_id}`, `${domain.hostname} removed.`);
    }));

    /**
     * A deploy sent in pieces from this dashboard (Shared's ov-transfer in hosting-upload.js; 12-12, Cloudflare refuses a
     * request over 100 MB): the API's calls (server/domain/uploads.js) on the dashboard session, same-origin, with the
     * page's form token in X-OV-CSRF. JSON answers; a finished deploy names the page to open.
     */
    const pieceJson = express.json({ limit: '32mb' });
    const pieceAuth = (req) => {
        if (req.viewer.kind !== 'user') throw new ApiError(401, 'auth.required', 'sign in first');
        if (!sameOrigin(config, req) || !checkCsrf(config, req.viewer, req.get('x-ov-csrf'))) throw new ApiError(403, 'form.invalid', 'this page expired; reload it and try again');
    };
    const deployed = (r) => ({ deploy_id: r.deploy.id, redirect: `/deploys/${r.deploy.id}`, preview: Boolean(r.preview), activated: Boolean(r.activated && r.activated.changed) });
    const piece = (fn) => async (req, res) => {
        try {
            pieceAuth(req);
            const out = await fn(req);
            if (res.headersSent) return;
            if (out && out.deployed) return res.status(201).json(deployed(out.deployed));
            if (out && out.pending) return res.status(202).json({ upload: out.upload });
            res.status(out && out.upload && !out.deploy_id ? 202 : 200).json(out);
        } catch (err) {
            if (!req.complete || err.closeConnection) res.set('Connection', 'close');
            if (!res.headersSent) sendError(res, req, err);
        }
    };
    const tpOf = (req) => req.ov && req.ov.traceparent;
    async function beginPieces(req, res) {
        await piece(async () => {
            await new Promise((ok, no) => pieceJson(req, res, (err) => (err ? no(new ApiError(400, 'request.invalid_json', 'the file list is not valid JSON, or is larger than 32 MB')) : ok())));
            const mode = ['activate', 'ready', 'preview'].includes(req.body && req.body.mode) ? req.body.mode : 'ready';
            return await ctx.uploads.begin(req.viewer, req.params.id, { ...req.body, activate: mode === 'activate', preview: mode === 'preview' }, { traceparent: tpOf(req) });
        })(req, res);
    }
    router.get('/uploads/:id', piece((req) => ctx.uploads.status(req.viewer, req.params.id)));
    router.put('/uploads/:id/files/:sha256', piece((req) => ctx.uploads.putPiece(req.viewer, req.params.id, req.params.sha256, null, req)));
    router.put('/uploads/:id/files/:sha256/parts/:n', piece((req) => ctx.uploads.putPiece(req.viewer, req.params.id, req.params.sha256, Number(req.params.n), req)));
    router.post('/uploads/:id/files', piece((req) => ctx.uploads.putBatch(req.viewer, req.params.id, req)));
    router.post('/uploads/:id/finish', piece((req) => ctx.uploads.finish(req.viewer, req.params.id, { traceparent: tpOf(req) })));
    router.delete('/uploads/:id', piece((req) => ctx.uploads.cancel(req.viewer, req.params.id)));

    // Upload: multipart; the form token is checked after the body is parsed (Origin before).
    router.post('/sites/:id/deploys', async (req, res) => {
        if (/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return beginPieces(req, res);
        let release = null;
        try {
            if (req.viewer.kind !== 'user') throw new ApiError(401, 'auth.required', 'sign in first');
            if (!sameOrigin(config, req)) throw new ApiError(403, 'form.invalid', 'this form did not come from this dashboard');
            const pre = await deploys.precheck(req.viewer, req.params.id);
            release = ctx.uploadGate.enter();
            if (!release) { res.set('Retry-After', '30'); throw new ApiError(503, 'upload.busy', 'Space is validating other uploads right now; try again in 30 seconds'); }
            let up;
            try {
                up = await readUpload(req, { maxUploadBytes: config.uploads.maxUploadBytes, maxUnpackedBytes: config.uploads.maxUnpackedBytes, limits: pre.limits });
            } catch (err) {
                if (!(err instanceof UploadError)) throw err;
                if (err.closeConnection) res.set('Connection', 'close');
                if (!checkCsrf(config, req.viewer, err.fields && err.fields.csrf) && !err.closeConnection) throw new ApiError(403, 'form.invalid', 'this form expired; reload the page and try again');
                const r = await deploys.recordFailure(req.viewer, pre, { source: err.source || 'files', code: err.code, problems: [{ code: err.code, message: err.message }], traceparent: req.ov && req.ov.traceparent });
                return res.redirect(303, back(`/deploys/${r.deploy.id}`, `Upload refused: ${err.message}`, 'error'));
            }
            if (!checkCsrf(config, req.viewer, up.fields.csrf)) throw new ApiError(403, 'form.invalid', 'this form expired; reload the page and try again');
            try {
                // The form's choice: activate it, keep it ready, or make it the site's private preview.
                const mode = ['activate', 'ready', 'preview'].includes(up.fields.mode) ? up.fields.mode : (up.fields.activate === '1' ? 'activate' : 'ready');
                const r = await deploys.create(req.viewer, pre, up.entries, { source: up.source, activate: mode === 'activate', preview: mode === 'preview', notes: up.notes, traceparent: req.ov && req.ov.traceparent });
                const done = r.preview ? 'Deployed as a preview: open it from the site page. Only members of this project can see it.'
                    : r.activated && r.activated.changed ? 'Deployed and activated.' : 'Deployed. Activate it from the site page.';
                return res.redirect(303, back(`/deploys/${r.deploy.id}`, done));
            } catch (err) {
                if (err instanceof ApiError && err.extra && err.extra.deploy_id) return res.redirect(303, back(`/deploys/${err.extra.deploy_id}`, `Upload refused: ${err.message}`, 'error'));
                throw err;
            }
        } catch (err) {
            if (!req.complete) res.set('Connection', 'close');
            fail(req, res, err);
        } finally {
            if (release) release();
        }
    });

    return router;
}

module.exports = { createDashboard };
