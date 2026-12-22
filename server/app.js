'use strict';

/**
 * OpenVibe.Space — static hosting for the OpenVibe network.
 *
 * Express app factory (server/index.js listens; tests build their own instance).
 *
 * Space serves tenant sites, a hosting API and dashboard, plus a public page:
 *
 *   GET /                        the home page: static hosting status and where the forum went
 *   GET /auth/login|callback|fedcm|logout|me|refresh   sign-in (OpenVibe.Network OAuth2 client)
 *   GET /robots.txt, /llms.txt, /llms-full.txt, /sitemap.xml, /feed.xml, /feed.atom   crawler endpoints
 *   GET /api/health, /api/ready, /release.json, /metrics (loopback)
 *
 * The forum is OpenVibe.Community's again (owner decision, 2026-10-08), and it lives at /forum there
 * (2026-11-07): every forum URL here answers a permanent redirect to it — /s and /s/* (301 for GET and
 * HEAD, 308 otherwise), mapped to /forum/<space>/<thread>, and /api/v1/spaces*, /api/v1/posts/*,
 * /api/v1/space-groups* and /api/v1/relay* (308, path unchanged).
 *
 * Space holds hosted content and emits hosting lifecycle events. The historical forum rows belong
 * to Community; the forum redirects below stay intact. See README.md.
 */
const crypto = require('crypto');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');

const config = require('./config');
const discovery = require('./discovery');
const { assetVersion, SITE_NAME } = require('./render/layout');
const { createAuthClient, createAuthRoutes } = require('./auth/routes');
const { getDb } = require('./db');
const seo = require('openvibe-shared/seo');
const cache = require('openvibe-shared/cache-policy');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const VERSION = require('../package.json').version;
// Pages are rendered for the person reading them (and the shared navbar reads their session), so no
// shared or browser cache keeps one.
const PAGE_CACHE = cache.htmlHeaders({ private: true });

/** The forum paths that now live on OpenVibe.Community: /s and /s/*, and the forum APIs. */
const FORUM_PAGE = /^\/s(\/|$)/;
const FORUM_API = /^\/api\/v1\/(spaces|posts|space-groups|relay)(\/|$)/;

/**
 * Permanent redirect to the forum's address on Community. The forum moved from /s (spaces) to /forum
 * and dropped a thread's /t/ segment (2026-11-07), so /s/general/t/123 becomes /forum/general/123 —
 * one hop, never a second redirect. A GET or HEAD of a page keeps its method with a 301; anything else
 * (a form post, a vote) must not be replayed as a GET, and the APIs are called with bodies, so they
 * always answer 308.
 */
function forumTarget(url) {
    const qi = url.indexOf('?');
    const pathname = qi === -1 ? url : url.slice(0, qi);
    const query = qi === -1 ? '' : url.slice(qi);
    if (pathname === '/s') return `/forum${query}`;
    let rest = pathname.replace(/\/+$/, '');
    if (rest === '/s/new-space') return `/forum/new${query}`;
    rest = rest.replace(/^\/s\/([^/]+)\/t(?=\/|$)/, '/forum/$1').replace(/^\/s(?=\/|$)/, '/forum');
    return `${rest}${query}`;
}

function forumRedirect(req, res, next) {
    const isPage = FORUM_PAGE.test(req.path);
    if (!isPage && !FORUM_API.test(req.path)) return next();
    const method = String(req.method || 'GET').toUpperCase();
    const status = isPage && (method === 'GET' || method === 'HEAD') ? 301 : 308;
    res.redirect(status, `${config.communityUrl}${isPage ? forumTarget(req.originalUrl) : req.originalUrl}`);
}

async function createApp(opts = {}) {
    const app = express();
    // GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
    // (openvibe-contracts); the operations they mark internal-only are left out.
    app.get('/openapi.json', (_req, res) => {
        const doc = require('openvibe-contracts').openapi.document('space');
        if (!doc) return res.status(404).type('text/plain').send('No API document.');
        const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
        const paths = {};
        for (const [p, item] of Object.entries(doc.paths || {})) {
            const kept = {};
            for (const [k, op] of Object.entries(item || {})) {
                if (!METHODS.has(k)) { kept[k] = op; continue; }
                const vis = [].concat((op && op['x-openvibe-visibility']) || []);
                if (vis.length && vis.every((v) => v === 'internal')) continue;
                kept[k] = op;
            }
            if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
        }
        res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, paths });
    });
    app.disable('x-powered-by');
    app.set('trust proxy', config.trustProxy);
    // What this server runs (ADR-016); the shared navbar's release-watch polls it.
    const release = require('openvibe-shared/release').createRelease({ service: 'space', root: path.join(__dirname, '..') });
    require('./render/layout').setRelease(release.release);
    // HTTP golden signals by route template, process metrics, release_info; GET /metrics answers
    // direct loopback callers only (Track O), and only on the dashboard host (mounted after the host dispatch).
    // Request metrics only: no content counts. A tenant request is counted as one route, never by its path.
    const sharedMetrics = require('openvibe-shared/metrics');
    const registry = sharedMetrics.createRegistry();
    const httpMetrics = sharedMetrics.httpMetrics(registry, { normalize: (req) => (req.hostTarget === 'site' ? 'tenant_site' : req.hostTarget === 'unknown' ? 'unknown_host' : null) });
    const proc = sharedMetrics.processMetrics(registry);
    sharedMetrics.releaseInfo(registry, { service: 'space', release: release.release });
    app.use(httpMetrics.middleware);
    app.use(require('openvibe-sdk/service').telemetryMiddleware);   // request telemetry: a no-op until server/index.js calls telemetry.init()
    require('openvibe-shared/express-async').routeAsyncErrors(app);
    const metrics = { registry, http: httpMetrics, stop: proc.stop };
    app.locals.metrics = metrics.registry;

    // Host dispatch precedes everything else, including the platform's headers: a tenant site is answered by
    // http/tenant.js with its own headers and never reaches /metrics, auth, the API, readiness or the forum redirects.
    const auth = opts.auth || createAuthClient(config);
    const db = opts.db || getDb();
    app.locals.auth = auth;
    app.locals.config = config;
    app.locals.db = db;
    const hosting = require('./hosting').createHosting(app, { db, auth, config: opts.hostingConfig, now: opts.now, resolver: opts.resolver, fetchImpl: opts.fetchImpl, indexnow: opts.indexnow, log: opts.log, storageDir: opts.storageDir, forumRedirect, spacesAiClient: opts.spacesAiClient || null });
    app.locals.hosting = hosting;
    hosting.mountDispatch(app);
    app.get('/metrics', sharedMetrics.metricsHandler(registry));

    // ── OpenVibe.Events → Space (loopback only: nginx answers 404 for /internal/) ──
    // network.account.export_requested and network.account.deleted (ADR-033), answered by openvibe-sdk/account-data's
    // consumer over server/account-data.js. It reads the raw body itself (the v2 signature covers it) and refuses a
    // request that came through a proxy. The sender posts to Network's internal routes with Space's own token.
    {
        const hc = hosting.config;
        const { createNetworkSender } = require('openvibe-sdk/account-data');
        const accountData = require('./account-data').create({ db, log: opts.log || console });
        const accountSend = opts.accountSend || (hc.oauth.clientSecret
            ? createNetworkSender({ networkInternalUrl: hc.networkInternalUrl, clientId: hc.oauth.clientId, clientSecret: hc.oauth.clientSecret, ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}) })
            : async () => { throw new Error('OV_OAUTH_CLIENT_SECRET is not set: Space cannot answer account events'); });
        app.locals.accountData = accountData;
        // Other topics: the public events a space's events.json listens to (server/spaces/schedules.js).
        app.post('/internal/events', accountData.consumer({ secrets: hc.events.secrets, send: accountSend, log: opts.log || console,
            onEvent: (ev) => (app.locals.hosting && app.locals.hosting.spaceSchedules ? app.locals.hosting.spaceSchedules.onEvent(ev) : 'ignored:type') }));
    }

    app.use(helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                // Shared chrome (theme-loader, navbar, footer, history, ov-mark) comes from the Network.
                // Cloudflare Web Analytics: Cloudflare injects its beacon at the edge and the privacy text says it may
                // measure performance; script-src loads the beacon, connect-src is where it reports.
                scriptSrc: ["'self'", "'unsafe-inline'", 'https://openvibe.network', 'https://cdnjs.cloudflare.com', 'https://static.cloudflareinsights.com'],
                styleSrc: ["'self'", "'unsafe-inline'", 'https://cdnjs.cloudflare.com', 'https://fonts.googleapis.com', 'https://openvibe.network'],
                fontSrc: ["'self'", 'https://cdnjs.cloudflare.com', 'https://fonts.gstatic.com', 'data:'],
                imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
                // The feed's preview videos (ov-home.js watchPreview, the menu's Feed): without media-src, default-src 'self' refused them (2026-11-20).
                mediaSrc: ["'self'", 'blob:', 'https:'],
                // The shared navbar's notification bell hears OpenVibe.Events (notificationsRealtime).
                connectSrc: ["'self'", 'https://openvibe.network', 'https://openvibe.media', 'https://openvibe.chat', 'https://openvibe.events', 'https://cloudflareinsights.com'],
                // The Network's hidden /sso/check frame: how a visitor who is signed in elsewhere gets signed in here.
                frameSrc: ["'self'", 'https://openvibe.network', 'https://openvibe.chat'],
                frameAncestors: ["'self'"],
                objectSrc: ["'none'"],
                baseUri: ["'self'"],
                formAction: ["'self'", 'https://openvibe.network'],
                scriptSrcAttr: ["'unsafe-inline'"],
            },
        },
        crossOriginEmbedderPolicy: false,
        crossOriginResourcePolicy: { policy: 'cross-origin' },
        referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    }));
    // openvibe.website's front door (server/website.js): after the platform's headers, before cookies, sign-in and the API,
    // none of which it ever reaches.
    app.use(require('./website').createWebsite({ sitesDomain: hosting.config.sitesDomain, publicDir: PUBLIC_DIR }));
    app.use(cookieParser());

    const agentRouter = express.Router();
    require('openvibe-shared/agent-layer').mount(agentRouter, {
        descriptor: require('./agent-descriptor'),
        render: require('./agent-pages').createAgentPages({ pages: require('./render/pages'), config, spaces: () => app.locals.ctx && app.locals.ctx.spaces }).renderPublicPage,
    });
    // The site's own feed list (openvibe-shared/feed-source; plan §10c feed coverage v2): Network's one
    // reader polls GET /api/v1/feed/public on every open site. The list is the public gallery's newest
    // public spaces (published, active, not taken down); drafts and unlisted spaces stay out.
    {
        const { createFeedSource, FEED_PATH } = require('openvibe-shared/feed-source');
        app.get(FEED_PATH, createFeedSource({ site: 'space', siteName: 'Space', origin: config.baseUrl, list: async ({ limit }) => {
            const spaces = app.locals.ctx && app.locals.ctx.spaces;
            const { spaces: rows = [] } = spaces ? await spaces.galleryFeed({ limit }) : {};
            return rows.map((s) => ({
                id: s.id, type: 'space', kind: 'update', title: s.name, text: s.description || '',
                url: `${config.baseUrl}/spaces/${encodeURIComponent(s.slug)}`,
                actor: s.owner_name || s.owner_username ? { name: s.owner_name || s.owner_username } : null,
                at: s.published_at != null && Number.isFinite(Number(s.published_at)) ? new Date(Number(s.published_at)).toISOString() : null,
            }));
        } }));
    }
    // The gallery and a public space's Markdown twins: before the hosting routes, which answer the HTML pages.
    // /spaces.md and /spaces/<name>.md, plus Accept: text/markdown negotiation on /spaces and /spaces/<name>.
    app.use((req, res, next) => {
        const raw = String(req.path || '');
        const p = raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
        const reserved = /^\/spaces\/(?:new|mine|guest)$/i.test(p);
        const spacePath = p === '/spaces' || (/^\/spaces\/[a-z0-9][a-z0-9-]*$/i.test(p) && !reserved);
        if (spacePath) res.vary('Accept');
        if (/^\/spaces(?:\/[a-z0-9][a-z0-9-]*)?\.md$/i.test(p) || (spacePath && req.accepts(['html', 'text/markdown']) === 'text/markdown')) {
            const original = req.url;
            if (p !== raw) req.url = p + original.slice(raw.length);
            return agentRouter(req, res, (err) => { req.url = original; next(err); });
        }
        return next();
    });
    hosting.mountRoutes(app);

    // ── Auth (OAuth2 client of OpenVibe.Network) ─────────────
    // /auth/me is the navbar's who-is-signed-in read on every page, so it is not counted with sign-ins: 60 page views in 15 minutes made a signed-in visitor look signed out.
    app.use('/auth/', rateLimit({ windowMs: 15 * 60_000, max: 60, skip: (req) => req.path === '/me', standardHeaders: true, legacyHeaders: false }));
    app.use('/auth', createAuthRoutes(config, auth));
    { const legal = require('openvibe-shared/legal');
    // Shared's legal template starts the navbar without links, so /terms and /privacy showed its fallback
    // (Home, My Account, Themes) instead of Space's own pages. Add Space's list to that init call.
    const navLinks = JSON.stringify(require('./render/layout').navbarInit({ active: '' }).links.map(({ label, href }) => ({ label, href })));
    app.get(legal.PATHS, (req, res, next) => {
        const send = res.send.bind(res);
        res.send = (body) => send(String(body).replace('try{OpenVibeNavbar.init({service:', `try{OpenVibeNavbar.init({links:${navLinks},service:`));
        next();
    }, legal.handler({ id: 'space', service: 'space', host: 'openvibe.space', name: 'OpenVibe.Space', profile: 'ugc' }));
    app.get('/tos', (_req, res) => res.redirect(301, '/terms')); }

    // /updates: what shipped on OpenVibe.Space, the shared update log every OpenVibe site has (it pointed at the
    // community's log, which lists the community's changes, not this site's).
    // The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json and mcp.json, and the Markdown twins
    // of the public pages. Only the manifest/MCP paths and a twin request reach it — the layer renders every page
    // signed out, and the site's own routes answer every browser.
    {
        app.use((req, res, next) => {
            const p = String(req.path || '');
            const agentPath = p === '/.well-known/agent.json' || p === '/.well-known/mcp.json' || p === '/.well-known/mcp';
            if (agentPath) return agentRouter(req, res, next);
            if (p.endsWith('.md') || (req.query && req.query.format === 'markdown')
                || req.accepts(['html', 'text/markdown']) === 'text/markdown') return agentRouter(req, res, next);
            return next();
        });
    }

    app.get('/updates', (req, res) => {
        const html = require('./render/pages').updatesPage({ config, viewer: req.viewer });
        res.setHeader('Link', require('openvibe-shared/agent-layer').linkHeaderTags(`${config.baseUrl}/updates`, `${config.baseUrl}/llms.txt`).header);
        res.type('html').send(html);
    });

    app.get('/api/health', (_req, res) => res.json({ status: 'ok', service: 'openvibe-space', version: VERSION }));
    // GET /release.json (ADR-016) and POST /release-metrics: open tabs' update reports (a same-origin
    // sendBeacon, no auth) into /metrics as release_client_updates_total.
    release.mount(app, { registry: metrics.registry });
    // Readiness reports what is actually served: 503 only without the database; a Network key that has
    // not loaded degrades (server/observability.js).
    const readiness = require('./observability').createSpaceReadiness({ db, auth, config, release: release.release, hosting });
    app.get('/api/ready', readiness.handler);

    // ── Static assets (content-hashed ?v= → immutable) ───────
    // This site's own pinned copy of the OpenVibe Frame's browser files (openvibe-shared/serve).
    app.use('/shared', require('openvibe-shared/serve').handler());
    app.use(express.static(PUBLIC_DIR, {
        index: false, etag: true, redirect: false,
        setHeaders(res, filePath) {
            const rel = path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/');
            const v = res.req && res.req.query && res.req.query.v;
            res.setHeader('Cache-Control', cache.assetHeaders(rel, { hashed: !!v && v === assetVersion(rel) }));
        },
    }));

    // ── Machine endpoints ────────────────────────────────────
    // Written by openvibe-shared/seo from server/discovery.js; the sitemap is / alone.
    app.get('/robots.txt', (_req, res) => res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 }))
        .send(seo.robotsTxt({ sitemaps: [`${config.baseUrl}/sitemap.xml`], disallow: discovery.ROBOTS_DISALLOW })));
    app.get('/llms.txt', (_req, res) => {
        const llms = seo.llmsTxt({ name: SITE_NAME, markdown: true, base: config.baseUrl, summary: discovery.SUMMARY, details: discovery.SUMMARY, sections: discovery.llmsSections(), optional: discovery.llmsOptional() });
        const body = llms.includes('\n## Optional\n')
            ? llms.replace('\n## Optional\n', `\n${discovery.commandLine()}\n\n## Optional\n`)
            : `${llms}\n${discovery.commandLine()}`;
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(body);
    });
    app.get('/llms-full.txt', wrap(async (_req, res) => res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 }))
        .send(seo.llmsFull({ site: SITE_NAME, summary: discovery.SUMMARY, base: config.baseUrl, sections: await discovery.llmsFullSections(), maxBytes: 512 * 1024 }))));
    app.get('/sitemap.xml', async (_req, res) => {
        let rows;
        try { rows = await discovery.sitemapRows(release.full().released_at === release.full().booted_at ? undefined : release.full().released_at, db); } catch { return res.status(503).end(); }
        res.type('application/xml').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(seo.sitemapXml(rows));
    });
    const sendFeed = (req, res, type, xml) => {
        const etag = `"${crypto.createHash('sha256').update(xml).digest('hex').slice(0, 32)}"`;
        res.type(type).set('Cache-Control', 'public, max-age=300').set('ETag', etag);
        const inm = req.headers && req.headers['if-none-match'];
        if (inm && String(inm).split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}`)) return res.status(304).end();
        return res.send(xml);
    };
    async function sendSpaceFeed(req, res, format) {
        const spaces = app.locals.ctx && app.locals.ctx.spaces;
        const { spaces: rows = [] } = spaces ? await spaces.galleryFeed({ limit: 50 }) : {};
        const items = rows.slice(0, 50).map((s) => {
            const published = Number.isFinite(Number(s.published_at)) ? new Date(Number(s.published_at)).toISOString() : undefined;
            const description = String(s.description || '').replace(/\s+/g, ' ').trim().slice(0, 500)
                || `A space by ${s.owner_name || s.owner_username || 'someone'} on OpenVibe.Space.`;
            const author = s.owner_name || s.owner_username || 'OpenVibe.Space';
            return {
                title: s.name,
                link: `${config.baseUrl}/spaces/${encodeURIComponent(s.slug)}`,
                guid: `urn:openvibe.space:${s.id}`,
                description,
                published,
                // JSON Feed omits the optional date_modified: editor saves and private setting edits do not change the
                // public feed; public metadata changes update the entry/ETag naturally. RSS/Atom keep their existing clock.
                ...(format === 'json' ? {} : { updated: published }),
                author: format === 'rss' ? 'noreply@openvibe.space' : String(author),
            };
        });
        const self = `${config.baseUrl}/feed.${format === 'rss' ? 'xml' : format === 'atom' ? 'atom' : 'json'}`;
        const xml = seo.feedXml({
            title: 'OpenVibe.Space: newest public spaces',
            link: `${config.baseUrl}/spaces`,
            description: 'The newest public spaces made on OpenVibe.Space, with their makers and publish times.',
            language: 'en',
            selfUrl: self,
            items,
        }, { format });
        return sendFeed(req, res, format === 'rss' ? 'application/rss+xml' : format === 'atom' ? 'application/atom+xml' : 'application/feed+json', xml);
    }
    app.get('/feed.xml', wrap(async (req, res) => sendSpaceFeed(req, res, 'rss')));
    app.get('/feed.atom', wrap(async (req, res) => sendSpaceFeed(req, res, 'atom')));
    app.get('/feed.json', wrap(async (req, res) => sendSpaceFeed(req, res, 'json')));

    // ── Pages ────────────────────────────────────────────────
    // The public home page: what works now and what comes next.
    app.get('/', (_req, res) => {
        res.setHeader('Link', require('openvibe-shared/agent-layer').linkHeaderTags(`${config.baseUrl}/`, `${config.baseUrl}/llms.txt`).header);
        res.type('html').set('Cache-Control', PAGE_CACHE).send(require('./render/pages').homePage());
    });

    // ── 404 / errors ─────────────────────────────────────────
    app.use((req, res) => {
        if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
        const pages = require('./render/pages');
        res.status(404).type('html').set('Cache-Control', PAGE_CACHE).send(pages.errorPage({ status: 404, title: 'Page not found', message: 'Nothing lives at that address.' }));
    });
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, _next) => {
        console.error('[App]', err && err.stack ? err.stack : err);
        if (res.headersSent) return;
        if (req.path.startsWith('/api/')) return res.status(500).json({ error: 'Internal error' });
        const pages = require('./render/pages');
        res.status(500).type('html').set('Cache-Control', PAGE_CACHE).send(pages.errorPage({ status: 500, title: 'Something went wrong', message: 'This one is on us. Please try again.' }));
    });

    return app;
}

/** Async route wrapper — rejections reach the error handler. */
function wrap(fn) { return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next); }

module.exports = { createApp };
