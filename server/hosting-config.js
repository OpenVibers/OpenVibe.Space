'use strict';

/**
 * OpenVibe.Space Stage B (tenant static hosting) configuration. Every value comes from the
 * environment (production: /etc/openvibe/space.env, see .env.example). Only environment variable
 * NAMES appear in code and docs; secret values are never logged or returned.
 *
 * load(env) is pure so tests can build a config without touching process.env.
 */
require('dotenv').config();

const trim = (s) => String(s || '').replace(/\/+$/, '');
const int = (v, def) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : def);
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const MiB = 1024 * 1024;

function load(env = process.env) {
    const nodeEnv = env.NODE_ENV || 'development';
    const isProduction = nodeEnv === 'production';
    const port = int(env.PORT, 4940);
    const baseUrl = trim(env.BASE_URL || (isProduction ? 'https://openvibe.space' : `http://localhost:${port}`));
    const dashboardHost = new URL(baseUrl).hostname.toLowerCase();
    // Tenant sites are served at <site>.<sitesDomain>. It must be a registrable domain of its own,
    // never a subdomain of openvibe.network / openvibe.live (their cookies must never reach tenants).
    const sitesDomain = String(env.SPACE_SITES_DOMAIN || 'openvibe.website').toLowerCase().replace(/^\.+|\.+$/g, '');

    const quota = (prefix, defaults) => ({
        storageBytes: int(env[`${prefix}STORAGE_BYTES`], defaults.storageBytes),
        deploysPerDay: int(env[`${prefix}DEPLOYS_PER_DAY`], defaults.deploysPerDay),
        maxFiles: int(env[`${prefix}MAX_FILES`], defaults.maxFiles),
        maxFileBytes: int(env[`${prefix}MAX_FILE_BYTES`], defaults.maxFileBytes),
        sites: int(env[`${prefix}SITES`], defaults.sites),
        customDomains: int(env[`${prefix}CUSTOM_DOMAINS`], defaults.customDomains),
    });

    return {
        service: 'space',
        port,
        host: env.HOST || '127.0.0.1',
        nodeEnv,
        isProduction,
        baseUrl,
        dashboardHost,
        sitesDomain,
        trustProxy: env.TRUST_PROXY != null ? Number(env.TRUST_PROXY) : 1,   // nginx (realip) → Node

        // PostgreSQL (ADR-035): DATABASE_URL serves (PgBouncer), DATABASE_DIRECT_URL migrates (owner role).
        // SPACE_PGLITE_DIR: where the development-only embedded database lives (default data/pglite); tests
        // point it at a temp directory so a spawned server gets a database of its own.
        db: { url: env.DATABASE_URL || '', directUrl: env.DATABASE_DIRECT_URL || '', pgliteDir: env.SPACE_PGLITE_DIR || '' },
        valkey: { url: env.VALKEY_URL || '', prefix: env.VALKEY_PREFIX || 'ov:space:' },
        // Content-addressed deploy objects, one directory per project (tenancy keyed by project id).
        storageDir: env.SPACE_STORAGE_DIR || './data/objects',

        // Tenant objects: local disk is the store and the read cache. SPACE_OBJECT_STORE=media writes
        // every object through to OpenVibe.Media as well (Space's own namespace `space`, keyed per
        // project, sha256 as content_hash) and serves a local miss from there; unset keeps the local
        // store exactly as it is. OV_MEDIA_INTERNAL_URL (else OV_MEDIA_URL) is the internal Media base URL; the credential is
        // Space's Network service principal (OV_OAUTH_CLIENT_ID/SECRET), audience openvibe.media.
        objectStore: {
            mode: String(env.SPACE_OBJECT_STORE || '').toLowerCase() === 'media' ? 'media' : 'local',
            // With Media: how much the local cache may keep (bytes; 0 = no cap). Default 2 GiB.
            cacheBytes: (() => { const n = Number(env.SPACE_CACHE_BYTES); return Number.isFinite(n) && n >= 0 && String(env.SPACE_CACHE_BYTES || '').trim() !== '' ? n : 2 * 1024 ** 3; })(),
        },
        // OpenVibe.Git (plan §AD.10 step 2, domain/git-publish.js): where a site published from a person's repository
        // asks Git to send it (Git sends the files; Host never fetches one). Its public address names the repository.
        git: {
            internalUrl: trim(env.OV_GIT_INTERNAL_URL || (env.NODE_ENV === 'production' ? 'http://127.0.0.1:5270' : '')),
            url: trim(env.OV_GIT_URL || 'https://git.openvibe.codes'),
        },
        media: {
            // 12-12: the internal address wins (production named both and this read only OV_MEDIA_URL, its public one, so
            // every stored file went out through Cloudflare and back); OV_MEDIA_URL stays as the fallback.
            url: trim(env.OV_MEDIA_INTERNAL_URL || env.OV_MEDIA_URL || 'http://127.0.0.1:4100'),
            namespace: String(env.OV_MEDIA_NAMESPACE || 'space').trim() || 'space',
            scope: 'media.object.upload media.object.read media.object.list media.object.delete',
        },

        // OpenVibe.Network: SSO (OAuth2 authorization server), JWKS, client-credentials tokens.
        networkUrl: trim(env.OV_NETWORK_URL || 'https://openvibe.network'),
        networkInternalUrl: trim(env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000'),
        // A channel site's data (OV.channel, 11-29): Live's public channel read over loopback (no Origin, no per-address
        // limit), its channel pages and where its recordings play. Tests never reach production: 127.0.0.1:9 unless set.
        liveInternalUrl: trim(env.OV_LIVE_INTERNAL_URL || (env.NODE_ENV === 'test' ? 'http://127.0.0.1:9' : 'http://127.0.0.1:3000')),
        liveUrl: trim(env.OV_LIVE_URL || 'https://openvibe.live'),
        videoUrl: trim(env.OV_VIDEO_URL || 'https://openvibe.video'),
        // OpenVibe.Search's owner API (server/search-index.js: live sites as documents); off when empty.
        search: { url: trim(env.SPACE_SEARCH_URL || (isProduction ? 'http://127.0.0.1:4710' : '')) },
        oauth: {
            clientId: env.OV_OAUTH_CLIENT_ID || 'space',
            clientSecret: env.OV_OAUTH_CLIENT_SECRET || '',
            redirectUri: env.OV_OAUTH_REDIRECT_URI || `${baseUrl}/auth/callback`,
            scope: 'profile theme',
        },
        cookies: { secure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : isProduction },
        // Signs the dashboard form tokens (CSRF). Unset: a random per-process key.
        formSecret: env.SPACE_FORM_SECRET || '',

        // IndexNow (openvibe-shared/indexnow): a key makes search engines recrawl a tenant site the
        // moment its active deploy appears, changes or goes away (the key file is served at
        // /<key>.txt on every host). Unset → off: no key file, nothing sent. Tests and drills never
        // set it (the drill sets INDEXNOW_KEY empty in space.example.json).
        indexnow: { key: String(env.INDEXNOW_KEY || '').trim() },

        // OpenVibe.Events: the outbox relay runs only when EVENTS_URL and the client secret are set.
        events: {
            url: trim(env.EVENTS_URL || ''),
            intervalMs: int(env.EVENTS_RELAY_INTERVAL_MS, 2000),
            // OpenVibe.Events → Space (ADR-033 account export and deletion, server/account-data.js): the secret(s) that
            // sign its deliveries to /internal/events; the first one is what Space's subscriptions are created with.
            secrets: list(env.SPACE_EVENTS_SECRET),
        },
        // OpenVibe.Billing (plan T5 step 14): daily gb-month storage readings for the bytes the local object store
        // keeps (server/billing.js). SPACE_BILLING_INTERVAL_MS=0 (the default) starts nothing; Media mode emits no
        // reading (Media bills the bytes). Relayed with Space's service token (OV_OAUTH_CLIENT_ID/SECRET).
        billing: {
            intervalMs: Math.max(0, int(env.SPACE_BILLING_INTERVAL_MS, 0)),
            url: trim(env.OV_BILLING_URL || env.OV_BILLING_INTERNAL_URL || ''),
            audience: env.OV_BILLING_AUDIENCE || 'openvibe.billing',
            timeoutMs: int(env.SPACE_BILLING_TIMEOUT_MS, 10000),
        },
        community: {
            internalUrl: trim(env.SPACE_COMMUNITY_URL || ''),
            publicUrl: trim(env.OV_COMMUNITY_URL || 'https://openvibe.community'),
        },

        uploads: {
            // Largest request body accepted for one deploy (the compressed archive or all multipart parts).
            // 12-11 (the owner: "why are we still capping shit … the cap should be … larger … just make sure rate limits are
            // tuned well"): 512 MiB a deploy (was 100; PowerChat's previews were 124 MiB). The host has 125 GB of memory
            // and the disk guard below still refuses an upload with under 5 GiB free.
            maxUploadBytes: int(env.SPACE_MAX_UPLOAD_BYTES, 512 * MiB),
            // Largest size an archive may unpack to (also capped by the project's storage quota). The
            // unpacked files are held in memory while they are checked, so this bounds what a small
            // gzip bomb can cost, whatever quota staff grant a project.
            maxUnpackedBytes: int(env.SPACE_MAX_UNPACKED_BYTES, 1024 * MiB),
            // Uploads read and validated at the same time, service-wide (each is held in memory).
            maxConcurrent: int(env.SPACE_MAX_CONCURRENT_UPLOADS, 4),
            // 12-13 (PowerChat kept a 100.6 MB site "690 KB under the cap" as one tarball): a deploy sent as one request
            // at least this large answers with a hint and a log line to send it in pieces, before Cloudflare's 100 MB
            // limit on a request refuses it.
            piecesHintBytes: int(env.SPACE_PIECES_HINT_BYTES, 50 * 1000 * 1000),
            // Uploads are refused while the object store's filesystem has less than this free. The
            // disk is shared with every other service on the host (Live, Media, databases), so a
            // tenant must never be able to fill it.
            minFreeBytes: int(env.SPACE_MIN_FREE_BYTES, 5 * 1024 * MiB),
        },
        // Projects one person may own (each gets the per-project quotas below).
        projects: {
            maxPerOwner: int(env.SPACE_MAX_PROJECTS_PER_OWNER, 25),
        },
        // Public hosting is open (the owner, 12-11: "All this shit should be enabled and configured and set up and ready
        // to go … Don't leave shit off"). Everyone signed in can create projects and publish; SPACE_PUBLIC_HOSTING=off
        // closes it again (only OpenVibe staff create projects then). Takedowns, the per-project quotas, the deploy rate
        // and the disk guard keep applying.
        publicHosting: String(env.SPACE_PUBLIC_HOSTING || 'on').trim().toLowerCase() !== 'off',

        // Per-project quotas (a row in space_quotas overrides them per project; only staff set it).
        quotas: {
            // 12-11 (the owner: "it's kind of limiting how small some things are"): ten times the room.
            production: quota('SPACE_QUOTA_', { storageBytes: 10 * 1024 * MiB, deploysPerDay: 200, maxFiles: 50000, maxFileBytes: 200 * MiB, sites: 50, customDomains: 25 }),
            sandbox: quota('SPACE_SANDBOX_QUOTA_', { storageBytes: 1024 * MiB, deploysPerDay: 100, maxFiles: 10000, maxFileBytes: 50 * MiB, sites: 10, customDomains: 0 }),
        },

        domains: {
            // What a custom domain's CNAME points at. Default: the site's own <site>.<sitesDomain>.
            cnameTarget: String(env.SPACE_CNAME_TARGET || '').toLowerCase() || null,
            originIpv4: env.SPACE_ORIGIN_IPV4 || null,
            originIpv6: env.SPACE_ORIGIN_IPV6 || null,
            dnsServers: list(env.SPACE_DNS_SERVERS),
            recheckIntervalMs: int(env.SPACE_DOMAIN_RECHECK_MS, 10 * 60 * 1000),
            pendingDays: int(env.SPACE_DOMAIN_PENDING_DAYS, 7),
            lapseDays: int(env.SPACE_DOMAIN_LAPSE_DAYS, 7),
            extraReserved: list(env.SPACE_RESERVED_DOMAINS).map((d) => d.toLowerCase()),
        },

        sites: { extraReservedNames: list(env.SPACE_RESERVED_SITE_NAMES).map((d) => d.toLowerCase()) },

        // The builder (plan 2026-10-22 section Z, stage Z1): who builds a space when the person describes one.
        //   'legacy'  Space's own AI loop (the way it was before the agent became the builder)
        //   'agent'   a task of the person's one agent (OpenVibe.Actor), with the space_* tools
        // The old path stays until the new one is proven; nothing is deleted. Production runs 'agent' once the
        // checks pass (SPACE_BUILDER=agent in /etc/openvibe/space.env).
        builder: {
            mode: ['agent', 'legacy'].includes(String(env.SPACE_BUILDER || 'legacy').trim().toLowerCase())
                ? String(env.SPACE_BUILDER || 'legacy').trim().toLowerCase() : 'legacy',
            // OpenVibe.Actor, the person's one agent (its API answers the task and the tools it uses).
            actorUrl: trim(env.OV_ACTOR_INTERNAL_URL || env.OV_ACTOR_URL || 'http://127.0.0.1:4950'),
            timeoutMs: int(env.SPACE_ACTOR_TIMEOUT_MS, 15000),
            // How often Space asks Actor how the task is doing (the agent's steps reach the Dock through Events).
            pollMs: int(env.SPACE_ACTOR_POLL_MS, 3000),
        },

        // Spaces (server/spaces/): apps people make here. Making, editing, previewing and the AI builder are open to
        // everyone signed in; publishing follows publicHosting (or staff). The limits keep one person or one space from
        // filling the database or spending everyone's AI.
        spaces: {
            maxPerOwner: int(env.SPACE_SPACES_PER_OWNER, 100),
            maxFiles: int(env.SPACE_SPACE_MAX_FILES, 200),
            maxBytes: int(env.SPACE_SPACE_MAX_BYTES, 16 * MiB),
            itemsPerSpace: int(env.SPACE_SPACE_ITEMS, 20000),
            itemBytes: int(env.SPACE_SPACE_ITEM_BYTES, 8 * 1024),
            kvKeysPerPerson: int(env.SPACE_SPACE_KV_KEYS, 200),
            kvBytes: int(env.SPACE_SPACE_KV_BYTES, 64 * 1024),
            writesPerMinute: int(env.SPACE_SPACE_WRITES_PER_MINUTE, 30),
            apiPerMinute: int(env.SPACE_SPACE_API_PER_MINUTE, 300),
            aiBuildsPerDay: int(env.SPACE_AI_BUILDS_PER_DAY, 20),
            aiAsksPerMinute: int(env.SPACE_AI_ASKS_PER_MINUTE, 6),
            aiAsksPerSpacePerDay: int(env.SPACE_AI_ASKS_PER_SPACE_PER_DAY, 500),
            // Space functions (server/spaces/functions.js): worker threads, and calls per minute per space and per caller.
            fnWorkers: int(env.SPACE_FN_WORKERS, 2),
            fnCallsPerMinute: int(env.SPACE_FN_CALLS_PER_MINUTE, 240),
            fnCallsPerCallerPerMinute: int(env.SPACE_FN_CALLS_PER_CALLER_PER_MINUTE, 60),
            // Schedules (server/spaces/schedules.js): a published space's schedules.json, run once a minute; off with
            // SPACE_SCHEDULES=off or SPACE_SCHEDULES_INTERVAL_MS=0, and off by default outside production (drills, tests).
            schedules: {
                enabled: String(env.SPACE_SCHEDULES || 'on').trim().toLowerCase() !== 'off',
                intervalMs: int(env.SPACE_SCHEDULES_INTERVAL_MS, nodeEnv === 'production' ? 60000 : 0),
            },
            ai: {
                enabled: String(env.SPACE_AI || 'on').trim().toLowerCase() !== 'off',
                url: trim(env.OV_AI_INTERNAL_URL || env.OV_AI_URL || 'http://127.0.0.1:4700'),
                // The AI builder reads OpenVibe.Design's public component registry (design.component@1) as its
                // interface vocabulary. A build never waits long for it: on failure the prompt goes without it.
                designUrl: trim(env.OV_DESIGN_URL || 'https://openvibe.design'),
            },
            // Guest drafts (openvibe.website, plan 5.9): a visitor who is not signed in makes a draft with a
            // secret edit link and claims it later. These limits are the abuse screen's first half: what one
            // address may make a day, what one draft may ask the AI, how many drafts the service makes a day,
            // and how long a draft lives after its last edit (a job removes it).
            guest: {
                enabled: String(env.SPACE_GUEST_DRAFTS || 'on').trim().toLowerCase() !== 'off',
                draftsPerIpPerDay: int(env.SPACE_GUEST_DRAFTS_PER_IP_PER_DAY, 3),
                aiBuildsPerIpPerDay: int(env.SPACE_GUEST_AI_BUILDS_PER_IP_PER_DAY, 2),
                aiEditsPerDraft: int(env.SPACE_GUEST_AI_EDITS_PER_DRAFT, 20),
                draftsPerDay: int(env.SPACE_GUEST_DRAFTS_PER_DAY, 500),
                ttlDays: int(env.SPACE_GUEST_TTL_DAYS, 7),
                cleanupIntervalMs: int(env.SPACE_GUEST_CLEANUP_INTERVAL_MS, 60 * 60 * 1000),
            },
        },

        worker: {
            enabled: env.SPACE_WORKER !== 'off',
            id: env.SPACE_WORKER_ID || `space-${process.pid}`,
        },

        // Browser origins that may call /api/v1 with a Bearer Network JWT (never cookies).
        apiCorsOrigins: list(env.API_CORS_ORIGINS || 'https://openvibe.network,https://openvibe.codes'),
    };
}

module.exports = { load };
