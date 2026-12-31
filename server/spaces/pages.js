'use strict';
/**
 * Spaces on the dashboard host (openvibe.space), with the visitor's Space session:
 *
 *   GET  /spaces                      the gallery (published public spaces) and the templates
 *   GET  /spaces/new · POST           make one: from a template, or described to the AI builder
 *   GET  /spaces/mine                 your spaces
 *   GET  /spaces/:slug                a space's page (a draft only for its maker)
 *   GET  /spaces/:slug/edit           the editor (maker or staff)
 *   POST /spaces/:slug/fork           a copy of a space you can open, as your own draft
 *   GET  /spaces/:slug/connect · POST the sign-in a visitor approves for a published space; back to the space with a code
 *   GET  /_openvibe/sdk.js            the SDK in preview mode (the editor's sandboxed frame loads it from here)
 *
 * Guest drafts (openvibe.website, plan 5.9: "making websites and code without needing OpenVibe logins"):
 *
 *   GET  /spaces/guest                the start page: a website template, or a sentence for the AI
 *   POST /spaces/guest                make a draft; the answer is the secret edit link
 *   GET  /spaces/:id/edit             the editor of a guest draft (?key=…, or the cookie that remembers it)
 *   POST /spaces/:id/claim            a signed-in person who holds the key keeps the draft
 *
 * The editor's JSON calls (same origin, the form token in X-CSRF-Token):
 *   PUT /spaces/:slug/files · PUT /spaces/:slug/settings · POST /spaces/:slug/ai · GET /spaces/:slug/ai
 *   POST /spaces/:slug/publish · POST /spaces/:slug/unpublish · POST /spaces/:slug/delete
 *   POST /spaces/:slug/preview        { op, args }: an SDK call from the preview, run as the maker
 *
 * A guest draft is edited with the same calls: the secret opens them, and the form token is one made for the
 * draft (server/auth/forms.js, scopeToken). A guest never publishes, never keeps a visitor's data and never
 * runs server functions.
 */
const express = require('express');
const { ApiError } = require('../http/errors');
const { csrfToken, checkCsrf, scopeToken, checkScopeToken, sameOrigin } = require('../auth/forms');
const templates = require('./templates');
const render = require('./render');
const contentCheck = require('./content-check');
const { sdkSource, avatars } = require('./sdk');
const { TASK_ID } = require('./agent');

const BUILD_STALE = 10 * 60 * 1000;
const STATE_RE = /^[A-Za-z0-9_-]{8,100}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

/** A path on the space's own host to come back to: absolute-path only, no scheme, host, backslash or control character. */
function cleanReturn(v) {
    const s = String(v || '/').split('#')[0];
    if (s.length > 500 || !s.startsWith('/') || s.startsWith('//') || /[\\\u0000-\u001f\u007f\s]/.test(s)) return '/';
    return s;
}

function createSpacesPages(ctx) {
    const { config, viewers, spaces, spaceData: data, spacesAi: ai, log = console } = ctx;
    const router = express.Router();
    const urlencoded = express.urlencoded({ extended: false, limit: '16kb' });
    const json = express.json({ limit: Math.ceil(config.spaces.maxBytes * 1.5) + 65536 });
    const limits = config.spaces;

    router.use(viewers.middleware('dashboard'));
    if (ctx.actorLimits) router.use(ctx.actorLimits);
    router.use((req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        // The editor's preview frame (srcdoc) inherits this policy, so a space's pinned CDN scripts and fonts run in
        // it as they will on the space's own address; a space's page embeds the published space.
        const sites = `https://*.${config.sitesDomain}`;
        res.set('Content-Security-Policy', [
            "default-src 'self'",
            "script-src 'self' 'unsafe-inline' https://openvibe.network https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://static.cloudflareinsights.com",
            "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com https://openvibe.network",
            "font-src 'self' data: https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://fonts.gstatic.com",
            "img-src 'self' data: blob: https:", "media-src 'self' data: blob: https:",
            "connect-src 'self' https://openvibe.network https://openvibe.media https://openvibe.chat https://openvibe.events https://cloudflareinsights.com",
            `frame-src 'self' https://openvibe.network ${sites}`, "frame-ancestors 'self'", "object-src 'none'", "base-uri 'self'",
            // Codes builds a space as a full project (2026-11-15): the new-space form hands the words over by redirect.
            "form-action 'self' https://openvibe.network https://openvibe.codes", "script-src-attr 'unsafe-inline'",
        ].join('; '));
        next();
    });

    const signedIn = (req) => req.viewer && req.viewer.kind === 'user';
    const csrfOf = (req) => (signedIn(req) ? csrfToken(config, req.viewer) : '');
    const html = (res, status, body) => res.status(status).type('html').send(body);
    function failPage(req, res, err) {
        // A gated page answers on this origin with noindex, so a crawler is never handed Network sign-in's
        // canonical (audit SEO-7). A form still redirects: its session ended, and sign-in brings the person back.
        if (err && err.status === 401) {
            if (req.method !== 'GET') return res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
            // The link goes back to the path only: a query string on a gated page must never come back in an
            // anonymous response (the same rule Chat's security suite enforces; SEO-7 review 2026-10-29).
            return html(res, 401, render.signInPage({ path: req.path, next: req.path }));
        }
        if (!(err instanceof ApiError) && !(err && Number.isInteger(err.status) && err.code)) log.error('[Spaces]', err && err.stack ? err.stack : err);
        const status = err && Number.isInteger(err.status) ? err.status : 500;
        return html(res, status, render.errorBody(status, status === 500 ? 'Something went wrong on our side. Try again in a moment.' : err.message));
    }
    const view = (fn) => async (req, res) => { try { await fn(req, res); } catch (err) { failPage(req, res, err); } };
    /** A form POST: signed in, from this site, with the form token. */
    const action = (fn) => [urlencoded, view(async (req, res) => {
        if (!signedIn(req)) throw new ApiError(401, 'auth.required', 'sign in first');
        if (!sameOrigin(config, req) || !checkCsrf(config, req.viewer, req.body && req.body.csrf)) throw new ApiError(403, 'form.invalid', 'this form expired or did not come from this site; reload the page and try again');
        await fn(req, res);
    })];
    /**
     * A guest's form POST: no session, but it must come from this site (the Origin), so a page elsewhere
     * cannot make drafts here.
     */
    const guestAction = (fn) => [urlencoded, view(async (req, res) => {
        if (!sameOrigin(config, req)) throw new ApiError(403, 'form.invalid', 'this form did not come from this site; reload the page and try again');
        await fn(req, res);
    })];
    /**
     * Who is editing this space: its maker (signed in, own space) or a guest holding the draft's secret.
     * The parameter is a space id (a guest draft) or a slug (an owned space).
     * Throws 404 when there is no such space (or a guest draft whose week is up), 403 when the secret is wrong.
     */
    async function editorOf(req) {
        const param = req.params.slug;
        const space = (await spaces.get(param)) || (await spaces.getBySlug(param));
        if (!space) throw new ApiError(404, 'space.not_found', 'no such space');
        if (spaces.isGuest(space)) {
            if (spaces.guestExpired(space, ctx.store.now())) throw new ApiError(404, 'space.not_found', 'this draft is gone');
            const key = guestKeyOf(req, space);
            if (!spaces.guestKeyOk(space, key)) throw new ApiError(403, 'space.forbidden', 'this draft needs the secret from its link');
            return { space, guest: true, key };
        }
        if (!signedIn(req)) throw new ApiError(401, 'auth.required', 'sign in first');
        const owner = spaces.isOwner(req.viewer, space) || Boolean(req.viewer && req.viewer.staff);
        // A published space says who may change it; a draft is nobody's but its maker's, so it is simply not there.
        if (!owner) {
            if (space.site_id) throw new ApiError(403, 'space.not_owner', 'only the space\'s maker can change it');
            throw new ApiError(404, 'space.not_found', 'no such space');
        }
        return { space, guest: false, key: null };
    }
    /** An editor JSON call: signed in, same origin, the form token in X-CSRF-Token. */
    const api = (fn) => [json, async (req, res) => {
        try {
            const who = await editorOf(req);
            // A guest draft is edited with its own form token (one made for the draft) and its own secret.
            const ok = who.guest
                ? checkScopeToken(config, `guest:${who.space.id}`, req.get('x-csrf-token'))
                : checkCsrf(config, req.viewer, req.get('x-csrf-token'));
            if (!sameOrigin(config, req) || !ok) throw new ApiError(403, 'form.invalid', 'this page expired; reload it');
            res.json(await fn(req, res, who));
        } catch (err) {
            if (!(err instanceof ApiError) && !(err && Number.isInteger(err.status) && err.code)) log.error('[Spaces editor]', err && err.stack ? err.stack : err);
            const status = err && Number.isInteger(err.status) ? err.status : 500;
            res.status(status).json({ error: { code: (err && err.code) || 'internal', message: status === 500 ? 'Something went wrong on our side' : err.message } });
        }
    }];
    const buildsLeft = async (req) => (signedIn(req) ? Math.max(0, limits.aiBuildsPerDay - await spaces.used(`build:${req.viewer.subject}`)) : 0);
    /**
     * The agent is the builder (plan 2026-10-22 §Z, stage Z1): the flag says so, and OpenVibe.Actor is there to
     * answer. Guests never get an agent (they have no account, and the agent works for the person).
     */
    const agentOn = () => Boolean(config.builder && config.builder.mode === 'agent' && ctx.spaceAgent && ctx.spaceAgent.enabled);
    // "Live at" only when the space's own address serves its active deploy (server/spaces/live-at.js).
    const liveAt = require('./live-at').createLiveAt({ tenant: ctx.tenant, deploys: ctx.deploys, takedowns: ctx.takedowns, spaces });
    /** The publish request as the editor shows it: an approved one says whether the space is live at its address. */
    async function publishOut(space, request) {
        if (!request) return null;
        const out = { id: request.id, state: request.state };
        if (request.state === 'approved') Object.assign(out, await liveAt.check(space));
        return out;
    }
    const settingsOut = (s) => ({ id: s.id, slug: s.slug, name: s.name, description: s.description, instructions: s.instructions, capabilities: spaces.capsOf(s.capabilities), visibility: s.visibility, embeddable: s.embeddable === true, agent_review: s.agent_review === true, published: Boolean(s.site_id), url: spaces.urlOf(s), building: Boolean(s.building_run_id) });

    // ── Guest drafts (openvibe.website, plan 5.9) ────────────────────────────────────────────────────────────
    // A visitor who is not signed in makes a draft on openvibe.space. The draft has no owner and a random
    // secret; only the secret's hash is stored (server/spaces/guest.js). The secret opens the draft's editor
    // and is what a signed-in person needs to claim it.
    const guestLimits = limits.guest;
    const guestCookie = (id) => `spc_key_${id}`;
    /** The form token of a guest draft: one made for the draft, not for a session. */
    const guestCsrf = (id) => scopeToken(config, `guest:${id}`);
    /** The address the request came from: the abuse screen counts what one address makes. */
    const ipOf = (req) => String(req.ip || (req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '').slice(0, 64);
    /** The draft's secret: from the link, from the cookie that remembers it, or from the editor's header. */
    const guestKeyOf = (req, space) => {
        const q = req.query && req.query.key;
        if (typeof q === 'string' && q) return q;
        const h = req.get('x-space-key');
        if (typeof h === 'string' && h) return h;
        const c = req.cookies && req.cookies[guestCookie(space.id)];
        return typeof c === 'string' ? c : '';
    };
    /** Remember the secret for this one draft (host-only, so only openvibe.space ever sees it). */
    const setGuestCookie = (res, space, key) => res.cookie(guestCookie(space.id), key, {
        httpOnly: true, sameSite: 'lax', secure: config.cookies.secure, path: `/spaces/${space.id}`,
        maxAge: guestLimits.ttlDays * 24 * 3600 * 1000,
    });
    const clearGuestCookie = (res, space) => res.clearCookie(guestCookie(space.id), { path: `/spaces/${space.id}` });
    /** How many AI builds this address has left today. */
    const guestBuildsLeft = async (req) => Math.max(0, guestLimits.aiBuildsPerIpPerDay - await spaces.used(`guest-ai:ip:${ipOf(req)}`));

    router.get('/_openvibe/sdk.js', (req, res) => {
        res.set('Cache-Control', 'no-cache').type('application/javascript').send(sdkSource({ mode: 'preview', ...avatars(config.networkUrl) }));
    });

    router.get('/spaces', view(async (req, res) => {
        const q = typeof req.query.q === 'string' ? req.query.q : '';
        const sort = req.query.sort === 'popular' ? 'popular' : 'new';
        html(res, 200, render.galleryPage({ viewer: signedIn(req) ? req.viewer : null, spaces: await spaces.gallery({ q, sort }), templates: templates.list(), q, sort, csrf: csrfOf(req) }));
    }));

    // ?prompt=<text>: a description written elsewhere on the network (openvibe.codes "Something new") fills the box,
    // one press from a build; nothing is built until the person presses Build. ?from=codes says where it came from.
    // A space from a page (plan §AD.15): ?page=<an OpenVibe address> writes the description from what the page is.
    const promptOf = (req) => {
        if (typeof req.query.page === 'string') { const d = require('./from-page').describe(req.query.page); if (d) return d.prompt; }
        return typeof req.query.prompt === 'string' ? req.query.prompt.replace(/\r\n?/g, '\n').trim().slice(0, 4000) : '';
    };
    const fromOf = (req) => (req.query.from === 'codes' ? 'codes' : null);
    router.get('/spaces/new', view(async (req, res) => {
        if (!signedIn(req)) throw new ApiError(401, 'auth.required', 'sign in first');
        // ?template=<id>: someone picked a template on openvibe.website; it leads the page, one press from a new space.
        const pick = req.query.template ? templates.get(String(req.query.template)) : null;
        html(res, 200, render.newPage({ viewer: req.viewer, templates: templates.list(), csrf: csrfOf(req), aiOn: ai.enabled(), agentOn: agentOn(), builder: String(req.query.builder || ''), buildsLeft: await buildsLeft(req), pick, prompt: pick ? '' : promptOf(req), from: fromOf(req) }));
    }));
    router.post('/spaces/new', ...action(async (req, res) => {
        const body = req.body || {};
        const prompt = String(body.prompt || '').trim();
        if (body.template) {
            const t = templates.get(String(body.template));
            if (!t) throw new ApiError(404, 'space.template_not_found', 'no such template');
            const space = await spaces.create(req.viewer, { name: t.name, description: t.description, instructions: t.instructions || '', capabilities: t.capabilities, files: templates.files(t.id), template: t.id });
            return res.redirect(303, `/spaces/${space.slug}/edit`);
        }
        const builder = ['actor', 'quick', 'codes'].includes(String(body.builder || '')) ? String(body.builder) : '';
        const again = (error) => html(res, 422, render.newPage({ viewer: req.viewer, templates: templates.list(), csrf: csrfOf(req), aiOn: ai.enabled(), agentOn: agentOn(), builder, buildsLeft: 0, error, prompt }));
        if (prompt.length < 8) return again('Describe your space in a sentence or two (what it does, who uses it, how it should look).');
        // Codes (2026-11-15): a full project with its own repository; Codes takes the words over (its home's ?prompt=).
        if (builder === 'codes') {
            const codes = String((config.codesPublicUrl || 'https://openvibe.codes')).replace(/\/+$/, '');
            return res.redirect(303, `${codes}/?mode=new&kind=website&prompt=${encodeURIComponent(prompt.slice(0, 4000))}`);
        }
        // The builder: the person's own agent (plan 2026-10-22 §Z, stage Z1) or Space's quick AI loop. The person
        // picks (2026-11-15); without a pick the agent builds when it is on.
        const withAgent = builder === 'quick' ? false : agentOn();
        if (!withAgent && !ai.enabled()) return again('OpenVibe AI is not available right now. Start from a template instead.');
        // The abuse screen: what is asked of the builder must pass it (a guest's prompt passes the same checks).
        contentCheck.refuse(contentCheck.promptReason(prompt));
        if (!(await spaces.spend(`build:${req.viewer.subject}`, limits.aiBuildsPerDay))) return again(`You have used today's ${limits.aiBuildsPerDay} AI builds. Start from a template, or try again tomorrow.`);
        const t = templates.get('blank');
        const space = await spaces.create(req.viewer, { name: 'New space', description: '', capabilities: t.capabilities, files: templates.files('blank'), template: null });
        if (withAgent) {
            // The space is a task of the person's own agent: it writes the files, and the Dock shows the step.
            const person = spaces.personOf(req.viewer);
            const task = await ctx.spaceAgent.createTask({
                person: person.subject,
                task: ctx.spaceAgent.taskText(space, prompt, await spaces.files(space)),
                idempotencyKey: `space:${space.id}`,
            });
            if (task.error) {
                // Nothing was built: the space goes away with the empty promise.
                await spaces.remove(req.viewer, space).catch(() => {});
                return again(task.error.message);
            }
            await spaces.setAgentTask(space, task.id, 'running');
            await ctx.spaceSteps.started({ space, person: person.subject, taskId: task.id });
            return res.redirect(303, `/spaces/${space.slug}/edit`);
        }
        const runId = await ai.build(spaces.personOf(req.viewer), { prompt, spaceId: space.id });
        await spaces.startBuild(space, runId, prompt);
        res.redirect(303, `/spaces/${space.slug}/edit`);
    }));

    // ── Guest drafts (openvibe.website, plan 5.9) ────────────────────────────────────────────────────────────
    // A visitor who is not signed in makes a draft here, on openvibe.space (never on openvibe.website, which
    // reads no cookie and sets none). The answer is the secret edit link; the cookie only remembers it.
    router.get('/spaces/guest', view(async (req, res) => {
        // ?template=<id>: a website template picked on openvibe.website leads the page, one press from a draft.
        const picked = req.query.template ? templates.get(String(req.query.template)) : null;
        const pick = picked && picked.kind === 'site' ? picked : null;
        html(res, 200, render.guestPage({ templates: templates.sites(), error: null, prompt: pick ? '' : promptOf(req), aiOn: ai.enabled(), pick, from: fromOf(req) }));
    }));
    router.post('/spaces/guest', ...guestAction(async (req, res) => {
        const body = req.body || {};
        const prompt = String(body.prompt || '').trim();
        const t = body.template ? templates.get(String(body.template)) : null;
        const again = (error) => html(res, 422, render.guestPage({ templates: templates.sites(), error, prompt, aiOn: ai.enabled() }));
        if (!guestLimits.enabled) return again('Guest drafts are off right now.');
        if (body.template && (!t || t.kind !== 'site')) return again('That is not a website template.');
        if (!t && prompt.length < 8) return again('Describe your site in a sentence or two (what it does, who uses it, how it should look).');
        if (!t && !ai.enabled()) return again('OpenVibe AI is not available right now. Start from a template instead.');
        // The abuse screen: what the guest asks for, and what the draft starts from, must pass it.
        contentCheck.refuse(contentCheck.promptReason(prompt));
        const files = t ? templates.files(t.id) : templates.files('blank');
        contentCheck.refuse(contentCheck.filesReason(files, { sitesDomain: config.sitesDomain, forms: true }));
        // The AI's share of the day, before anything is made.
        let aiRoom = { ok: true };
        if (!t) {
            aiRoom = await spaces.spendGuestAi(ipOf(req), null);
            if (!aiRoom.ok) return again(`You have used today's ${guestLimits.aiBuildsPerIpPerDay} AI builds. Start from a template, or try again tomorrow.`);
        }
        // The limits: what this address may make a day, and what the service makes a day.
        const room = await spaces.spendGuestDraft(ipOf(req));
        if (!room.ok) return again(room.reason === 'service'
            ? 'We have made as many drafts today as we can. Please try again tomorrow.'
            : `You have made today's ${guestLimits.draftsPerIpPerDay} drafts. Please try again tomorrow.`);
        const { space, key } = await spaces.createGuest({
            ip: ipOf(req), name: t ? t.name : 'Untitled site', description: t ? t.description : '',
            template: t ? t.id : null, files,
        });
        // The secret is in the link; the cookie remembers it for this one draft (the link alone works too).
        setGuestCookie(res, space, key);
        if (!t && aiRoom.ok) {
            const runId = await ai.build(null, { prompt, spaceId: space.id });
            await spaces.startBuild(space, runId, prompt);
        }
        res.redirect(303, `/spaces/${space.id}/edit?key=${encodeURIComponent(key)}`);
    }));

    router.get('/spaces/mine', view(async (req, res) => {
        if (!signedIn(req)) throw new ApiError(401, 'auth.required', 'sign in first');
        html(res, 200, render.minePage({ spaces: await spaces.mine(req.viewer),
            shareDefault: await ctx.sharing.defaultAudience(req.viewer.subject), csrf: csrfOf(req),
            room: await spaces.roomOf(req.viewer), aiOn: ai.enabled() || agentOn() }));
    }));

    router.post('/spaces/mine/share-default', ...action(async (req, res) => {
        const audience = String((req.body || {}).audience || '');
        if (!['public', 'link'].includes(audience)) throw new ApiError(422, 'space.invalid_default', 'choose Everyone or Anyone with the link for published spaces');
        const owner = spaces.personOf(req.viewer).subject;
        await ctx.sharing.setDefaultAudience(owner, audience);
        if (req.body && req.body.apply === '1') await ctx.sharing.applyDefault(owner, audience);
        res.redirect(303, '/spaces/mine');
    }));

    router.get('/spaces/:slug', view(async (req, res) => {
        let loaded;
        try { loaded = await spaces.load(req.viewer, req.params.slug, 'read'); } catch (err) {
            // A space shared with specific people answers with the gate, never its name, description or files.
            if (err.status === 404 && ctx.sharing) {
                const space = await spaces.getBySlug(req.params.slug);
                // The second look can fail too (the first one succeeded a moment ago): that is not "no row", and a
                // plain 404 would say the space is gone. It answers with the same 503 load() gives (spaces.js).
                const row = space ? await ctx.sharing.shareOf(space.id).catch((err) => { throw spaces.sharingUnavailable(err); }) : null;
                if (row && row.audience === 'people') {
                    return html(res, 404, render.sharedGate({ id: space.id, signedInAs: req.viewer && req.viewer.user && req.viewer.user.username ? req.viewer.user.username : null,
                        signInUrl: `/auth/login?next=${encodeURIComponent(req.originalUrl)}` }));
                }
            }
            throw err;
        }
        const { space, owner } = loaded;
        const forkedFrom = space.forked_from ? await spaces.get(space.forked_from) : null;
        // Open, the live frame and Fork follow the one publication decision the API and the fork itself use.
        const pub = await spaces.publication(space);
        html(res, 200, render.spacePage({ viewer: signedIn(req) ? req.viewer : null, space, owner, url: spaces.urlOf(space), csrf: csrfOf(req), forkedFrom: forkedFrom && forkedFrom.site_id ? forkedFrom : null,
            live: pub.live, takenDown: Boolean(pub.takedown), canFork: await spaces.canFork(req.viewer, space, pub) }));
    }));

    router.get('/spaces/:slug/edit', view(async (req, res) => {
        const who = await editorOf(req);
        if (who.guest) {
            html(res, 200, render.editorPage({
                space: who.space, files: await spaces.files(who.space), csrf: guestCsrf(who.space.id),
                canPublish: false, url: null, aiOn: ai.enabled(), buildsLeft: await guestBuildsLeft(req),
                templates: templates.list(),
                guest: { id: who.space.id, key: who.key, claimCsrf: csrfOf(req), signedIn: signedIn(req) },
            }));
            return;
        }
        const { space } = who;
        const schedules = space.site_id && ctx.spaceSchedules ? await ctx.spaceSchedules.status(space.site_id).catch(() => null) : null;
        const memory = await data.memory(space, 200).catch(() => null);
        const versions = await spaces.versions(space).catch(() => null);
        const proposals = await spaces.proposals(space).catch(() => null);
        // Already published: the editor opens saying whether its own address serves it, from the same check as the
        // Publish button (server/spaces/live-at.js). A check that fails says nothing either way, never "Live at".
        const live = space.site_id ? await liveAt.check(space).catch((err) => { log.warn('[Spaces editor] live check:', (err && err.message) || err); return null; }) : null;
        html(res, 200, render.editorPage({ space, schedules, memory, versions, proposals, live, files: await spaces.files(space), csrf: csrfOf(req), canPublish: spaces.canPublish(req.viewer), url: spaces.urlOf(space), aiOn: ai.enabled(), buildsLeft: await buildsLeft(req), templates: templates.list() }));
    }));

    router.post('/spaces/:slug/fork', ...action(async (req, res) => {
        const { space } = await spaces.load(req.viewer, req.params.slug, 'read');
        const copy = await spaces.fork(req.viewer, space);
        res.redirect(303, `/spaces/${copy.slug}/edit`);
    }));

    // The claim (openvibe.website, plan 5.9): a signed-in person who holds the draft's secret keeps it. The
    // draft becomes theirs — with an address from its name — and follows every rule a signed-in space does.
    router.post('/spaces/:slug/claim', ...action(async (req, res) => {
        const space = await spaces.get(req.params.slug);
        if (!space || !spaces.isGuest(space)) throw new ApiError(404, 'space.not_found', 'no such draft');
        if (spaces.guestExpired(space, ctx.store.now())) throw new ApiError(404, 'space.not_found', 'this draft is gone');
        const claimed = await spaces.claimGuest(space, String((req.body || {}).key || ''), spaces.personOf(req.viewer));
        clearGuestCookie(res, space);
        res.redirect(303, `/spaces/${claimed.slug}`);
    }));

    // ── The editor's JSON calls ──
    // The maker (signed in) or a guest holding the draft's secret; who they are, editorOf() says.
    router.put('/spaces/:slug/files', ...api(async (req, res, who) => {
        const space = who.space;
        if (space.building_run_id) throw new ApiError(409, 'space.building', 'the AI is changing this space; wait for it to finish');
        const list = (req.body || {}).files;
        // The abuse screen: what is saved must pass it (a guest draft's forms may not post off-site).
        contentCheck.refuse(contentCheck.filesReason(list, { sitesDomain: config.sitesDomain, forms: who.guest }));
        const files = await spaces.saveFiles(req.viewer, space, list);
        if (who.guest) await spaces.touchGuest(space);
        return { files };
    }));
    router.put('/spaces/:slug/settings', ...api(async (req, res, who) => {
        const body = req.body || {};
        // A guest draft has no capabilities (there is no visitor to ask anything of) and is never in the gallery.
        const input = who.guest ? { name: body.name, description: body.description, instructions: body.instructions, capabilities: [], visibility: 'unlisted' } : body;
        const updated = await spaces.updateSettings(req.viewer, who.space, input);
        // Its pages read the space through a short cache: a changed setting (embedding) applies at once.
        if (updated.site_id && ctx.apps && typeof ctx.apps.forget === 'function') ctx.apps.forget(updated.site_id);
        if (who.guest) await spaces.touchGuest(updated);
        return { space: settingsOut(updated) };
    }));
    router.post('/spaces/:slug/ai', ...api(async (req, res, who) => {
        const space = who.space;
        const prompt = String((req.body || {}).prompt || '').trim();
        if (prompt.length < 3) throw new ApiError(422, 'space.prompt_required', 'say what to change');
        if (space.building_run_id) throw new ApiError(409, 'space.building', 'the AI is already changing this space');
        // The abuse screen: what the guest asks the AI must pass it (the maker's prompt passes it too).
        contentCheck.refuse(contentCheck.promptReason(prompt));
        if (who.guest) {
            const room = await spaces.spendGuestAi(ipOf(req), space.id);
            if (!room.ok) throw new ApiError(429, 'quota', room.reason === 'ip'
                ? `you have used today's ${guestLimits.aiBuildsPerIpPerDay} AI builds; try again tomorrow`
                : `this draft has had its ${guestLimits.aiEditsPerDraft} AI changes; try again tomorrow`);
        } else if (agentOn()) {
            // The agent changes the space, as a task of the person's own agent (plan 2026-10-22 §Z stage Z1).
            const person = spaces.personOf(req.viewer);
            if (!(await spaces.spend(`build:${person.subject}`, limits.aiBuildsPerDay))) {
                throw new ApiError(429, 'quota', `you have used today's ${limits.aiBuildsPerDay} AI builds; try again tomorrow`);
            }
            const task = await ctx.spaceAgent.createTask({
                person: person.subject,
                task: ctx.spaceAgent.taskText(space, prompt, await spaces.files(space)),
                idempotencyKey: `space:${space.id}:${ctx.store.now()}`,
            });
            if (task.error) throw new ApiError(502, 'actor.unavailable', task.error.message);
            await spaces.setAgentTask(space, task.id, 'running');
            await ctx.spaceSteps.started({ space, person: person.subject, taskId: task.id });
            return { building: true, task: task.id };
        } else if (!(await spaces.spend(`build:${req.viewer.subject}`, limits.aiBuildsPerDay))) {
            throw new ApiError(429, 'quota', `you have used today's ${limits.aiBuildsPerDay} AI builds; try again tomorrow`);
        }
        const runId = await ai.build(who.guest ? null : spaces.personOf(req.viewer), { prompt, name: space.name, current: await spaces.files(space), spaceId: space.id });
        await spaces.startBuild(space, runId, prompt);
        return { building: true };
    }));
    router.get('/spaces/:slug/ai', ...api(async (req, res, who) => {
        const space = who.space;
        if (!space.building_run_id) return { status: 'idle' };
        const runId = space.building_run_id;
        const r = await ai.result(runId);
        if (r.status === 'running') {
            if (Number(space.updated_at) < ctx.store.now() - BUILD_STALE) { await spaces.failBuild(space, runId); return { status: 'failed', message: 'The AI took too long. Try again, perhaps with a smaller change.' }; }
            return { status: 'running' };
        }
        if (r.status === 'succeeded') {
            try {
                // The abuse screen: what the AI answered must pass it too.
                contentCheck.refuse(contentCheck.filesReason(r.output && r.output.files, { sitesDomain: config.sitesDomain, forms: who.guest }));
                // A guest draft has no capabilities: there is no visitor to ask anything of.
                await spaces.finishBuild(space, runId, who.guest ? { ...r.output, capabilities: [] } : r.output);
            } catch (err) {
                await spaces.failBuild(space, runId);
                const refused = err && (err.code === 'space.guest_abuse' || err.code === 'space.guest_offsite_form');
                return { status: 'failed', message: refused ? `The AI's answer was refused: ${err.message}` : `The AI's answer was not a working space (${err.message}). Try again.` };
            }
            const fresh = await spaces.get(space.id);
            return { status: 'done', space: settingsOut(fresh), files: await spaces.files(fresh) };
        }
        await spaces.failBuild(space, runId);
        return { status: 'failed', message: r.error === 'quota.exceeded' ? 'Your OpenVibe AI allowance for today is used up.' : 'The AI could not build that. Try again, or describe it differently.' };
    }));
    // The task of the person's own agent that builds this space (plan 2026-10-22 §Z, stage Z1): the editor asks
    // it how it is doing, so the page can show the space as the agent writes it.
    router.get('/spaces/:slug/agent', ...api(async (req, res, who) => {
        const space = who.space;
        // A guest draft has no agent (there is no person to run one).
        if (who.guest || !space.agent_task_id) return { status: 'idle' };
        const person = spaces.personOf(req.viewer);
        // Actor not answering is not an ending: the page shows the state Space keeps (the watcher asks again).
        let t = null;
        try { t = await ctx.spaceAgent.task({ person: person.subject, id: space.agent_task_id }); } catch { t = null; }
        const status = t ? (ctx.spaceAgent.stateOf(t.state) || 'running') : (space.agent_task_state || 'running');
        const fresh = await spaces.get(space.id);
        const publish = space.agent_publish_id ? await spaces.publishRequest(person.subject, space.agent_publish_id) : null;
        return {
            status,
            task: space.agent_task_id,
            files: await spaces.files(fresh),
            publish: await publishOut(fresh, publish),
            message: t && t.result && typeof t.result.answer === 'string' ? t.result.answer.slice(0, 300) : '',
        };
    }));
    /**
     * What the stream sends: the build of one task as Space knows it (the watcher keeps the task's state), without
     * asking Actor again. When the space has another task by now, the snapshot says so ('replaced', naming the space's
     * task) instead of showing the new task's files and state as the old one's. The agent's last words come from
     * GET /agent once the task has ended.
     */
    const KEPT = ['running', 'waiting', 'done', 'failed'];
    async function agentSnapshot(person, spaceId, taskId) {
        const space = await spaces.get(spaceId);
        if (!space || !space.agent_task_id) return { status: 'idle' };
        if (space.agent_task_id !== taskId) return { status: 'replaced', task: space.agent_task_id };
        const s = space.agent_task_state;
        const publish = space.agent_publish_id ? await spaces.publishRequest(person, space.agent_publish_id) : null;
        return {
            status: KEPT.includes(s) ? s : (ctx.spaceAgent.stateOf(s) || 'running'),
            task: space.agent_task_id,
            files: await spaces.files(space),
            publish: await publishOut(space, publish),
        };
    }
    // The editor follows the build as it happens (server/spaces/live.js): one event stream per open editor and task
    // (?task=, the space's task when absent), a snapshot whenever the agent writes, its task changes or a publish is
    // asked for or answered, and the end when it is done or another task took its place.
    router.get('/spaces/:slug/agent/events', async (req, res) => {
        let who;
        try {
            // Read by the editor on this site only (a stream carries no form token: EventSource sends no headers).
            const from = req.get('sec-fetch-site');
            if (from && from !== 'same-origin') throw new ApiError(403, 'form.invalid', 'this stream is for the editor on this site');
            who = await editorOf(req);
            if (who.guest || !who.space.agent_task_id) throw new ApiError(404, 'space.no_agent', 'no agent is building this space');
        } catch (err) {
            const status = err && Number.isInteger(err.status) ? err.status : 500;
            if (status === 500) log.error('[Spaces editor]', err && err.stack ? err.stack : err);
            return res.status(status).json({ error: { code: (err && err.code) || 'internal', message: status === 500 ? 'Something went wrong on our side' : err.message } });
        }
        const person = spaces.personOf(req.viewer).subject;
        const spaceId = who.space.id;
        const asked = typeof req.query.task === 'string' && TASK_ID.test(req.query.task) ? req.query.task : null;
        const taskId = asked || who.space.agent_task_id;
        // One snapshot is read and written at a time, so an older one (a slow read) never lands after a newer one;
        // a change told while one is being read is read again after it.
        let closed = false, pending = null, reading = false, again = false, n = 0;
        const off = ctx.spaceLive.listen(spaceId, () => {
            if (closed) return;
            if (reading) { again = true; return; }
            if (!pending) pending = setTimeout(send, 150);
        });
        if (!off) return res.status(429).json({ error: { code: 'space.too_many_streams', message: 'this space is open in too many tabs' } });
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
        res.write('retry: 3000\n\n');
        // A comment now and then keeps proxies from closing a quiet stream; a stream lives 15 minutes, then reconnects.
        const beat = setInterval(() => { if (!closed) res.write(': still here\n\n'); }, 25_000);
        const life = setTimeout(finish, 15 * 60_000);
        if (beat.unref) beat.unref();
        if (life.unref) life.unref();
        function finish() {
            if (closed) return;
            closed = true;
            clearTimeout(pending); clearInterval(beat); clearTimeout(life);
            off();
            res.end();
        }
        async function send() {
            pending = null;
            if (closed) return;
            reading = true; again = false;
            let snap;
            try {
                snap = await agentSnapshot(person, spaceId, taskId);
            } catch (err) {
                // Space could not read it this time: the stream ends without an ending, and the browser opens it
                // again by itself (retry: 3000) and is sent a fresh snapshot. Nothing is left unsaid.
                log.warn('[Spaces editor] stream:', (err && err.message) || err);
                reading = false;
                finish();
                return;
            }
            reading = false;
            if (closed) return;
            res.write(`id: ${++n}\nevent: agent\ndata: ${JSON.stringify(snap)}\n\n`);
            // The task ended, is gone or was replaced: the editor reads the agent's last words and closes the stream.
            if (!['running', 'waiting'].includes(snap.status)) { finish(); return; }
            if (again && !pending) pending = setTimeout(send, 0);
        }
        res.on('close', finish);
        send();
    });
    router.post('/spaces/:slug/publish', ...api(async (req, res, who) => {
        // A guest draft is not published: it has no owner to publish under, and it is static.
        if (who.guest) throw new ApiError(403, 'space.guest_cannot_publish', 'a guest draft cannot be published; sign in and keep it first');
        const out = await spaces.publish(req.viewer, who.space, { traceparent: req.ov ? req.ov.traceparent : undefined });
        // The deploy is made; the editor says "Live at" only when its address serves it.
        const { live } = await liveAt.check(out.space);
        return { space: settingsOut(out.space), url: out.url, live };
    }));
    router.post('/spaces/:slug/unpublish', ...api(async (req, res, who) => {
        if (who.guest) throw new ApiError(403, 'space.guest_cannot_publish', 'a guest draft was never published');
        return { space: settingsOut(await spaces.unpublish(req.viewer, who.space)) };
    }));
    router.post('/spaces/:slug/delete', ...api(async (req, res, who) => { await spaces.remove(req.viewer, who.space); return { deleted: true }; }));
    // An agent's change waiting for the maker's OK (plan §AD.15): apply it (a version) or discard it.
    router.post('/spaces/:slug/proposals/:id/apply', ...api(async (req, res, who) => {
        if (who.space.building_run_id) throw new ApiError(409, 'space.building', 'the AI is changing this space; wait for it to finish');
        return { files: await spaces.applyProposal(req.viewer, who.space, req.params.id) };
    }));
    router.post('/spaces/:slug/proposals/:id/discard', ...api(async (req, res, who) => ({ discarded: await spaces.discardProposal(who.space, req.params.id) })));
    // Time travel (plan §AD.15): a version's files, for the preview to show as it was then (nothing changes).
    router.post('/spaces/:slug/versions/:n/view', ...api(async (req, res, who) => spaces.versionFiles(who.space, req.params.n)));
    // Versions (plan §AD.15): undo to one; the undo is itself a version.
    router.post('/spaces/:slug/versions/:n/restore', ...api(async (req, res, who) => {
        if (who.space.building_run_id) throw new ApiError(409, 'space.building', 'the AI is changing this space; wait for it to finish');
        const files = await spaces.restoreVersion(req.viewer, who.space, req.params.n);
        return { files };
    }));
    // Memory you can see (plan §AD.15): the maker forgets one fact the space keeps (ov.store), or all of them.
    router.post('/spaces/:slug/memory/forget', ...api(async (req, res, who) => {
        const body = req.body || {};
        if (body.all === true) { for (const m of await data.memory(who.space, 500)) await data.forget(who.space, m.key); return { forgotten: 'all' }; }
        await data.forget(who.space, String(body.key || ''));
        return { forgotten: String(body.key || '') };
    }));
    router.post('/spaces/:slug/preview', ...api(async (req, res, who) => {
        const space = who.space;
        const b = req.body || {};
        if (who.guest) {
            // A guest draft is static: no visitor's lists, no private storage, no server functions. The SDK
            // answers "sign in to use this" where a visitor's account would be needed — not an error.
            if (b.op === 'fn.call') throw new ApiError(403, 'space.guest_no_functions', 'a guest draft runs no server functions');
            if (b.op === 'me') return { result: null };
            // A channel's public face needs no account (OV.channel): a guest's channel site previews for real.
            if (b.op === 'network.channel') return { result: await data.run('network.channel', b.args || {}, { space, person: null, capabilities: [], owner: false }) };
            if (b.op === 'items.list') return { result: [] };
            return { result: { error: 'sign_in_required', message: 'Sign in to use this' } };
        }
        const person = spaces.personOf(req.viewer);
        // OV.fn in the preview: the editor's copy of functions/<name>.js (unsaved changes too), run as the maker.
        if (b.op === 'fn.call') {
            const a = b.args && typeof b.args === 'object' ? b.args : {};
            const name = String(a.name || '');
            if (!ctx.spaceFunctions.NAME_RE.test(name)) throw new ApiError(404, 'space.function_not_found', 'function names are 1-40 characters: a-z, 0-9 and "-"');
            const saved = (await spaces.files(space)).find((f) => f.path === `functions/${name}.js`);
            const source = typeof a.source === 'string' ? a.source : saved && saved.content;
            if (typeof source !== 'string') throw new ApiError(404, 'space.function_not_found', `this space has no functions/${name}.js`);
            const query = {};
            if (a.query && typeof a.query === 'object') for (const [k, v] of Object.entries(a.query).slice(0, 50)) query[String(k).slice(0, 100)] = String(v).slice(0, 1000);
            const request = { method: a.method === 'POST' ? 'POST' : 'GET', path: `/api/${name}`, query, headers: {}, body: a.body === undefined ? null : a.body };
            return { result: await ctx.spaceFunctions.call(space, name, source, request, {
                visitor: { person, capabilities: spaces.CAPABILITIES }, caller: person.subject,
                perMinute: limits.fnCallsPerMinute, perCallerPerMinute: limits.fnCallsPerCallerPerMinute,
            }) };
        }
        return { result: await data.run(String(b.op || ''), b.args || {}, { space, person, capabilities: spaces.CAPABILITIES, owner: true }) };
    }));

    // ── A visitor signs in to a published space ──
    async function connectTarget(req) {
        const space = await spaces.getBySlug(req.params.slug);
        if (!space || !space.site_id) throw new ApiError(404, 'space.not_found', 'no such space, or it is not published');
        const src = req.method === 'POST' ? (req.body || {}) : req.query;
        const challenge = String(src.challenge || '');
        const state = String(src.state || '');
        if (!CHALLENGE_RE.test(challenge) || !STATE_RE.test(state)) throw new ApiError(400, 'space.invalid_connect', 'this sign-in link is incomplete; go back to the space and press its sign-in button again');
        return { space, challenge, state, returnPath: cleanReturn(src.return) };
    }
    const backTo = (space, returnPath, code, state) => `${spaces.urlOf(space)}${returnPath}${code ? `#ov_code=${encodeURIComponent(code)}&ov_state=${encodeURIComponent(state)}` : ''}`;
    router.get('/spaces/:slug/connect', view(async (req, res) => {
        const t = await connectTarget(req);
        if (!signedIn(req)) throw new ApiError(401, 'auth.required', 'sign in first');
        const person = spaces.personOf(req.viewer);
        const granted = await data.grantedFor(t.space, person.subject);
        const wanted = spaces.capsOf(t.space.capabilities);
        if (granted && wanted.every((c) => granted.includes(c))) {
            const code = await data.approve(t.space, person, { challenge: t.challenge });
            return res.redirect(303, backTo(t.space, t.returnPath, code, t.state));
        }
        res.set('X-Frame-Options', 'DENY');
        html(res, 200, render.connectPage({ viewer: req.viewer, space: t.space, csrf: csrfOf(req), challenge: t.challenge, state: t.state, returnPath: t.returnPath }));
    }));
    router.post('/spaces/:slug/connect', ...action(async (req, res) => {
        const t = await connectTarget(req);
        if (req.body.decision !== 'allow') return res.redirect(303, backTo(t.space, t.returnPath));
        const code = await data.approve(t.space, spaces.personOf(req.viewer), { challenge: t.challenge });
        res.redirect(303, backTo(t.space, t.returnPath, code, t.state));
    }));

    return router;
}

module.exports = { createSpacesPages, cleanReturn };
