'use strict';

/** Static hosting engine mounted by Space's existing app. */
const rateLimit = require('express-rate-limit');
const contracts = require('openvibe-contracts');
const { createIndexNow } = require('openvibe-shared/indexnow');
const { load } = require('./hosting-config');
const { createBlobStore } = require('./storage');
const { createHostOutbox } = require('./events/outbox');
const { createAccess } = require('./domain/access');
const { createTakedowns } = require('./domain/takedowns');
const { createProjects } = require('./domain/projects');
const { createSites } = require('./domain/sites');
const { createDeploys } = require('./domain/deploys');
const { createUploads } = require('./domain/uploads');
const { createDomains } = require('./domain/domains');
const { createSiteConfig } = require('./domain/site-config');
const { createSiteSources } = require('./domain/site-sources');
const { createGitPublish } = require('./domain/git-publish');
const { createViewerResolver, guard } = require('./auth/viewer');
const { createTenantServer } = require('./http/tenant');
const { createUploadGate } = require('./http/upload');
const { createSharing, describeRef } = require('./sharing');
const { createApi } = require('./http/api');
const resourceIndex = require('./registry/resource-index');
const { createDashboard } = require('./http/dashboard');
const { createWorker } = require('./worker');
const { createSpaceBilling } = require('./billing');
const { createStore } = require('./db');

function createHosting(app, { db, auth, config: suppliedConfig, now, resolver, fetchImpl, indexnow: injectedIndexNow, log = console, storageDir, valkey, forumRedirect, spacesAiClient = null } = {}) {
    const config = suppliedConfig || load();
    const store = createStore(db, { now });
    const media = config.objectStore.mode === 'media' ? {
        url: config.media.url, namespace: config.media.namespace, scope: config.media.scope,
        clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
        tokenUrl: `${config.networkInternalUrl}/oauth/token`, ...(fetchImpl ? { fetchImpl } : {}),
    } : null;
    const referenced = db.prepare('SELECT 1 FROM space_blobs WHERE project_id = ? AND sha256 = ?');
    const blobs = createBlobStore(storageDir || config.storageDir, {
        media, isReferenced: async (projectId, sha256) => Boolean(await referenced.get(projectId, sha256)),
    });
    const indexnow = injectedIndexNow !== undefined ? injectedIndexNow : createIndexNow({ host: config.baseUrl, key: config.indexnow.key, ...(fetchImpl ? { fetch: fetchImpl } : {}), log });
    const indexnowHosts = new Map();
    function announce(hostname, paths) {
        if (!indexnow.enabled || !hostname) return;
        if (!indexnowHosts.has(hostname)) indexnowHosts.set(hostname, createIndexNow({ host: hostname, key: config.indexnow.key, ...(fetchImpl ? { fetch: fetchImpl } : {}), log }));
        const u = new URL(config.baseUrl);
        const origin = `${u.protocol}//${hostname}${u.port ? `:${u.port}` : ''}`;
        (injectedIndexNow !== undefined ? indexnow : indexnowHosts.get(hostname)).pingSoon(paths.map((p) => new URL(p, origin).href));
    }
    const outbox = createHostOutbox({ db, config, fetchImpl, now: store.now, log });
    const access = createAccess({ store });
    const takedowns = createTakedowns({ store });
    const projects = createProjects({ store, config, access, blobs, takedowns, log, indexnow: announce });
    const sites = createSites({ store, config, access, projects, takedowns, indexnow: announce });
    const deploys = createDeploys({ store, config, access, projects, sites, blobs, outbox, takedowns, log, indexnow: announce });
    const domains = createDomains({ store, config, access, projects, sites, outbox, resolver, log, indexnow: announce });
    const siteConfig = createSiteConfig({ store });
    const siteSources = createSiteSources({ store, sites });
    const gitPublish = createGitPublish({ config, log, ...(fetchImpl ? { fetchImpl } : {}) });
    const viewers = createViewerResolver({ auth, config, log });
    const tenant = createTenantServer({ store, config, blobs, takedowns, siteConfig, access, apps: () => app.locals.ctx && app.locals.ctx.apps, log });
    const uploadGate = createUploadGate(config.uploads.maxConcurrent);
    // Deploys sent in pieces (12-12: Cloudflare refuses a request over 100 MB): server/domain/uploads.js.
    const uploads = createUploads({ store, config, deploys, sites, blobs, uploadGate, log });
    const worker = createWorker({ config, store, domains, blobs, outbox, log });
    const billing = createSpaceBilling({ db, config, now: store.now, ...(fetchImpl ? { fetchImpl } : {}), log });
    const ctx = { config, store, blobs, outbox, billing, access, takedowns, projects, sites, deploys, uploads, domains, siteConfig, siteSources, gitPublish, auth, viewers, tenant, worker, uploadGate, indexnow, log, valkey: valkey || null };
    // Live sites in OpenVibe.Search (server/search-index.js), started by server/index.js; off without a search URL and secret.
    ctx.searchIndex = require('./search-index').createSiteSearchIndex({ db, blobs, sites, takedowns, config, fetchImpl, log });
    // Sharing (openvibe-sdk/share): the shares row next to each space, members, transfers and the one access check.
    ctx.sharing = createSharing({ db, config, outbox, now: store.now, ...(fetchImpl ? { fetchImpl } : {}), log });
    ctx.actorLimits = require('./http/actor-limits').createHostActorLimits({ registry: app.locals.metrics, valkey: ctx.valkey });
    app.locals.ctx = ctx;

    // Spaces (server/spaces/): apps people make here and publish as sites of their Spaces project.
    // The editor follows a space's build through this hub (server/spaces/live.js), not by asking again and again.
    ctx.spaceLive = require('./spaces/live').createLive();
    ctx.spaces = require('./spaces/spaces').createSpaces({ store, config, projects, sites, deploys, takedowns, blobs, outbox, log, sharing: ctx.sharing, live: ctx.spaceLive });
    ctx.spacesAi = require('./spaces/ai').createSpacesAi({ config, client: spacesAiClient, log });
    ctx.spaceData = require('./spaces/data').createSpaceData({ store, config, spaces: ctx.spaces, ai: ctx.spacesAi });
    ctx.spaceFunctions = require('./spaces/functions').createSpaceFunctions({ data: ctx.spaceData, workers: config.spaces.fnWorkers, log });
    // The person's one agent (plan 2026-10-22 §Z, stage Z1): the builder API the agent works through, the
    // steps it publishes into the network's agent namespace, and the watcher that follows its task.
    ctx.spaceSteps = require('./spaces/steps').createSpaceSteps({ outbox, config, log });
    ctx.spaceAgent = require('./spaces/agent').createSpaceAgent({ config, fetchImpl, log });
    ctx.spaceAgentWatch = require('./spaces/agent-watch').createAgentWatcher({ config, spaces: ctx.spaces, agent: ctx.spaceAgent, steps: ctx.spaceSteps, log });
    // Guest drafts (openvibe.website, plan 5.9): the job that removes the drafts whose week is up.
    ctx.guestCleanup = require('./spaces/guest-cleanup').createGuestCleanup({ store, config, log });
    // Spaces that keep working (plan §AD.15): schedules.json runs a published space's functions on a clock.
    ctx.spaceSchedules = require('./spaces/schedules').createSpaceSchedules({ store, blobs, apps: () => ctx.apps, config, log });
    // Spaces that talk (plan §AD.15): a space's out.<topic> reaches the spaces that listen to it.
    ctx.spaceData.onOut((space, topic, value) => ctx.spaceSchedules.tell(space, topic, value));
    {
        const { sdkSource } = require('./spaces/sdk');
        const bySite = new Map();
        ctx.apps = {
            // The space a site serves (cached briefly: every request to a tenant asks).
            async forSite(siteId) {
                const hit = bySite.get(siteId);
                if (hit && store.now() - hit.at < 15000) return hit.space;
                const space = await ctx.spaces.forSite(siteId);
                bySite.set(siteId, { space, at: store.now() });
                if (bySite.size > 2000) bySite.clear();
                return space;
            },
            forget(siteId) { bySite.delete(siteId); },
            sdk: (space) => sdkSource({ mode: 'live', space, api: new URL(config.baseUrl).origin, avatar: `${config.networkUrl}/avatar/{username}` }),
            // functions/<name>.js of a published space, for one request to https://<slug>.<sitesDomain>/api/<name>.
            async runFunction(space, name, code, request, { bearer = null, caller = '' } = {}) {
                const visitor = bearer ? await ctx.spaceData.verify(space, bearer) : null;
                return await ctx.spaceFunctions.call(space, name, code, request, {
                    visitor, caller: visitor ? visitor.person.subject : `ip:${caller}`,
                    perMinute: config.spaces.fnCallsPerMinute, perCallerPerMinute: config.spaces.fnCallsPerCallerPerMinute,
                });
            },
        };
    }
    if (app.locals.metrics && typeof app.locals.metrics.gauge === 'function') {
        app.locals.metrics.gauge({
            name: 'space_sites', help: 'Active tenant sites',
            collect: async () => [{ labels: {}, value: (await db.prepare("SELECT COUNT(*) AS n FROM space_sites WHERE status = 'active'").get()).n }],
        });
    }
    require('./http/errors').setLogger(log);

    /**
     * Mounted first (server/app.js), before the platform's own headers, metrics route, auth, API and readiness:
     * a tenant host is answered here and never reaches anything below (Host's order, test/hosting-isolation and
     * test/hosting-site-config). The IndexNow key file answers on every host, a tenant's included.
     */
    ctx.mountDispatch = (target) => {
        if (indexnow.enabled) target.use(indexnow.keyFile);
        target.use(async (req, res, next) => {
            try {
                const target = await tenant.resolve(req.headers.host);
                req.hostTarget = target.kind;
                if (target.kind === 'dashboard' || target.kind === 'website') return next();
                if (target.kind === 'site') return await tenant.handle(req, res, target.site);
                return tenant.unknownHost(req, res);
            } catch (err) { return next(err); }
        });
    };

    /** The dashboard host's hosting routes: forum redirects, the hosting API, previews, the dashboard and the limits page. */
    ctx.mountRoutes = (app) => {
        if (forumRedirect) app.use(forumRedirect);
        app.use(contracts.http.middleware());
        app.use('/api/v1/resources', rateLimit({ windowMs: 60_000, max: 240, standardHeaders: true, legacyHeaders: false }), viewers.middleware('api'), require('./registry/resource-control').router({ guard: guard('space.resource.control') }), resourceIndex.router({ guard: guard('space.resource.read') }));
        // The Spaces API had no rate limit of its own (it is mounted before /api/v1's): a space's page calls it, so its
        // limit is wider than the API's (REVIEW-0 11-03).
        // ── /api/v1/<kind>/<id>/share — the uniform share API (openvibe-sdk/share) ────
        // GET/PUT /api/v1/space/:id/share, .../share/requests, .../share/transfer[/accept|decline|cancel],
        // GET /api/v1/share/people?name=, GET /api/v1/shared-with-me.
        {
            const shareApi = require('express').Router();
            shareApi.use(viewers.middleware('api'));
            shareApi.use(ctx.sharing.shares.router({
                service: 'space',
                authenticate: (req) => ctx.sharing.shareViewer(req.viewer),
                describe: describeRef(db, config),
            }));
            const SHARE_PATH = /^\/api\/v1\/(?:shared-with-me$|share\/people$|[^/]+\/[^/]+\/share(?:\/|$))/;
            app.use((req, res, next) => (SHARE_PATH.test(req.path) ? shareApi(req, res, next) : next()));
        }
        app.use('/api/v1/apps', rateLimit({ windowMs: 60_000, max: 600, standardHeaders: true, legacyHeaders: false }), require('./spaces/api').createSpacesApi({ config, spaces: ctx.spaces, data: ctx.spaceData, sites, takedowns, log }));
        // Space's builder API (plan 2026-10-22 §Z, stage Z1): what the person's own agent (OpenVibe.Actor)
        // works through, and where the person's answer to its publish request lands. It is mounted before
        // /api/v1, which answers everything else.
        app.use('/api/v1/builder/spaces', rateLimit({ windowMs: 60_000, max: 240, standardHeaders: true, legacyHeaders: false }), viewers.middleware('api'), require('./spaces/agent-api').createSpacesBuilderApi({ config, spaces: ctx.spaces, steps: ctx.spaceSteps, log }));
        // A website from a person's OpenVibe.Git repository, made by their agent (plan §AD.10): space.build.publish.
        app.use('/api/v1/builder/sites', rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false }), viewers.middleware('api'), require('./spaces/repo-sites-api').createRepoSitesApi({ config, spaces: ctx.spaces, sites, deploys, siteSources, gitPublish, log }));
        app.use('/api/v1/agent/approvals', rateLimit({ windowMs: 60_000, max: 240, standardHeaders: true, legacyHeaders: false }), viewers.middleware('api'), require('./spaces/agent-api').createApprovalsApi({ spaces: ctx.spaces, steps: ctx.spaceSteps, log }));
        // A person's live sites, public (server/http/people-sites.js): Network's profile reads it.
        app.use('/api/v1', rateLimit({ windowMs: 60_000, max: 240, standardHeaders: true, legacyHeaders: false, skip: (req) => !/^\/people\/[^/]+\/(?:spaces|sites)$/.test(req.path) }),
            require('./http/people-sites').createPeopleSites({ db, sites: ctx.sites, spaces: ctx.spaces, takedowns: ctx.takedowns, config }));
        app.use('/api/v1', rateLimit({ windowMs: 60_000, max: 240, standardHeaders: true, legacyHeaders: false }), createApi(ctx));
        // 12-13 (PowerChat: "openvibe.space/preview/<id>/ answers 404 to the service token, so a script cannot look at a
        // preview before activating it"): a Bearer is read the API's way, and a service token needs space.deploy.create.
        const previewViewer = (req, res, next) => viewers.middleware(/^Bearer\s/i.test(String(req.get('authorization') || '')) ? 'api' : 'dashboard')(req, res, next);
        app.use('/preview', rateLimit({ windowMs: 60_000, max: 300, standardHeaders: true, legacyHeaders: false }), previewViewer, require('./auth/viewer').guard('space.deploy.create'), (req, res, next) => Promise.resolve(tenant.preview(req, res)).catch(next));
        {
            const spacesPages = require('./spaces/pages').createSpacesPages(ctx);
            const spacesLimit = rateLimit({ windowMs: 60_000, max: 300, standardHeaders: true, legacyHeaders: false });
            app.use((req, res, next) => (req.path === '/spaces' || req.path.startsWith('/spaces/') || req.path === '/_openvibe/sdk.js' ? spacesLimit(req, res, () => spacesPages(req, res, next)) : next()));
        }
        app.use(rateLimit({ windowMs: 60_000, max: 300, standardHeaders: true, legacyHeaders: false }), createDashboard(ctx));
        require('./limits').mountLimits(app, config);
    };
    return ctx;
}

module.exports = { createHosting };
