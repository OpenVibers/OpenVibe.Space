'use strict';
/**
 * Spaces (plan T20 step 2; owner 2026-10-08: "a system where people can make spaces that interact with your openvibe
 * account and the network and interconnected with sdk and such, compete with openai chatgpt spaces type of product but
 * better"): small web apps a person makes here — from a template, from a sentence through the AI builder, or by forking
 * someone else's — edited and run in the browser, and published at <slug>.openvibe.website, where the space SDK
 * (/_openvibe/sdk.js, server/spaces/sdk.js) gives them the visitor's sign-in, shared lists, private storage and AI.
 *
 * A space is a row in space_apps (spc_<ULID>) with its source files in space_app_files. Publishing deploys those files
 * to a site of the same name in the owner's Spaces project, so the hosting engine serves it (immutable deploys,
 * takedowns, quotas) and publishing opens with hosting (SPACE_PUBLIC_HOSTING, or OpenVibe staff). Making, editing,
 * previewing and the AI builder need no hosting: the preview runs in a sandboxed frame on the editor's own page.
 */
const crypto = require('crypto');
const fs = require('fs');
const { ids } = require('openvibe-contracts');
const { ApiError } = require('../http/errors');
const guest = require('./guest');
const standing = require('../standing');

const SPACE_RE = /^spc_[0-9A-HJKMNP-TV-Z]{26}$/;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,39}$/;
const CAPABILITIES = ['profile', 'data', 'kv', 'ai'];
const DAY = 24 * 3600 * 1000;
/** A space's server code (functions/<name>.js): run at /api/<name>, never served as a file (server/http/tenant.js). */
const SERVER_ONLY = /^functions(\/|$)/i;

/** A file path a space may have: up to four short segments of safe characters, relative, never "..". */
function cleanPath(p) {
    const s = String(p || '').trim().replace(/^\.?\/+/, '');
    if (!s || s.length > 80 || !/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*){0,3}$/.test(s) || s.split('/').includes('..')) return null;
    return s;
}

const text = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const capsOf = (v) => {
    let list = v;
    if (typeof v === 'string') { try { list = JSON.parse(v); } catch { list = []; } }
    return [...new Set((Array.isArray(list) ? list : []).map(String).filter((c) => CAPABILITIES.includes(c)))];
};

/** "My Pizza Poll!" → "my-pizza-poll" (a DNS label), padded so it is at least three characters. */
function slugBase(name) {
    const s = String(name || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/g, '');
    return s.length >= 3 ? s : `space-${s}`.replace(/-+$/, '');
}

function createSpaces({ store, config, projects, sites, deploys, takedowns, blobs = null, outbox = null, log = console, sharing = null, live = null }) {
    /** The editor's event stream hears about a change to this space (server/spaces/live.js). */
    const told = (spaceId) => { if (live) live.notify(spaceId); };
    const { db } = store;
    const limits = config.spaces;
    const q = {
        byId: db.prepare("SELECT * FROM space_apps WHERE id = ? AND status = 'active'"),
        bySlug: db.prepare("SELECT * FROM space_apps WHERE slug = ? AND status = 'active'"),
        bySite: db.prepare("SELECT * FROM space_apps WHERE site_id = ? AND status = 'active'"),
        slugUsed: db.prepare("SELECT 1 FROM space_apps WHERE slug = ? AND status = 'active' UNION ALL SELECT 1 FROM space_sites WHERE name = ? AND status = 'active'"),
        ownedCount: db.prepare("SELECT COUNT(*) AS n FROM space_apps WHERE owner_subject = ? AND status = 'active'"),
        mine: db.prepare("SELECT * FROM space_apps WHERE owner_subject = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 100"),
        insert: db.prepare(`INSERT INTO space_apps (id, slug, owner_subject, owner_username, owner_name, name, description, instructions, capabilities,
                            template, forked_from, visibility, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
        files: db.prepare('SELECT path, content FROM space_app_files WHERE space_id = ? ORDER BY path'),
        clearFiles: db.prepare('DELETE FROM space_app_files WHERE space_id = ?'),
        addFile: db.prepare('INSERT INTO space_app_files (space_id, path, content, updated_at) VALUES (?, ?, ?, ?)'),
        // Versions (plan §AD.15): the files after each change, the last VERSIONS_KEPT of each space.
        versionAdd: db.prepare(`INSERT INTO space_app_versions (space_id, n, files, by_subject, by_name, source, note, bytes, created_at)
            VALUES (?, COALESCE((SELECT max(n) FROM space_app_versions WHERE space_id = ?), 0) + 1, ?, ?, ?, ?, ?, ?, ?)`),
        versionLast: db.prepare('SELECT n, files FROM space_app_versions WHERE space_id = ? ORDER BY n DESC LIMIT 1'),
        versionList: db.prepare('SELECT n, files, by_subject, by_name, source, note, bytes, created_at FROM space_app_versions WHERE space_id = ? ORDER BY n DESC LIMIT ?'),
        versionGet: db.prepare('SELECT n, files, source, created_at FROM space_app_versions WHERE space_id = ? AND n = ?'),
        versionPrune: db.prepare('DELETE FROM space_app_versions WHERE space_id = ? AND n <= (SELECT max(n) FROM space_app_versions WHERE space_id = ?) - ?'),
        touch: db.prepare('UPDATE space_apps SET updated_at = ? WHERE id = ?'),
        settings: db.prepare('UPDATE space_apps SET name = ?, description = ?, instructions = ?, capabilities = ?, visibility = ?, embeddable = ?, agent_review = ?, updated_at = ? WHERE id = ?'),
        // An agent's change waiting for its maker's OK (plan §AD.15), the last five of a space.
        proposalAdd: db.prepare('INSERT INTO space_app_proposals (space_id, files, by_subject, by_name, note, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
        proposalList: db.prepare('SELECT id, files, by_name, note, created_at FROM space_app_proposals WHERE space_id = ? ORDER BY id DESC LIMIT 5'),
        proposalGet: db.prepare('SELECT id, files, by_subject, by_name, note FROM space_app_proposals WHERE space_id = ? AND id = ?'),
        proposalRemove: db.prepare('DELETE FROM space_app_proposals WHERE space_id = ? AND id = ?'),
        proposalPrune: db.prepare('DELETE FROM space_app_proposals WHERE space_id = ? AND id NOT IN (SELECT id FROM space_app_proposals WHERE space_id = ? ORDER BY id DESC LIMIT 5)'),
        building: db.prepare('UPDATE space_apps SET building_run_id = ?, building_prompt = ?, updated_at = ? WHERE id = ?'),
        built: db.prepare('UPDATE space_apps SET building_run_id = NULL, building_prompt = NULL, name = ?, description = ?, instructions = ?, capabilities = ?, updated_at = ? WHERE id = ? AND building_run_id = ?'),
        buildFailed: db.prepare('UPDATE space_apps SET building_run_id = NULL, building_prompt = NULL, updated_at = ? WHERE id = ? AND building_run_id = ?'),
        forked: db.prepare('UPDATE space_apps SET forks = forks + 1 WHERE id = ?'),
        published: db.prepare('UPDATE space_apps SET site_id = ?, published_at = ?, updated_at = ? WHERE id = ?'),
        unpublished: db.prepare('UPDATE space_apps SET site_id = NULL, published_at = NULL, updated_at = ? WHERE id = ?'),
        // Deleting is for good: its files, lists, everyone's private storage and sign-ins in it go too (ON DELETE CASCADE).
        remove: db.prepare('DELETE FROM space_apps WHERE id = ?'),
        project: db.prepare('SELECT project_id FROM space_app_projects WHERE owner_subject = ?'),
        addProject: db.prepare('INSERT INTO space_app_projects (owner_subject, project_id, created_at) VALUES (?, ?, ?) ON CONFLICT (owner_subject) DO NOTHING'),
        gallery: db.prepare(`SELECT * FROM space_apps WHERE status = 'active' AND site_id IS NOT NULL AND visibility = 'public'
                             AND (? = '' OR name ILIKE ? OR description ILIKE ? OR owner_username ILIKE ?)
                             ORDER BY CASE WHEN ? = 'popular' THEN forks ELSE 0 END DESC, published_at DESC LIMIT ?`),
        galleryFeed: db.prepare(`SELECT * FROM space_apps WHERE status = 'active' AND site_id IS NOT NULL AND visibility = 'public'
                             AND (?::bigint IS NULL OR published_at < ?::bigint OR (published_at = ?::bigint AND id < ?))
                             ORDER BY published_at DESC, id DESC LIMIT ?`),
        peopleFeed: db.prepare(`SELECT id, slug, name, description, site_id, published_at FROM space_apps
                             WHERE owner_subject = ? AND status = 'active' AND site_id IS NOT NULL AND visibility = 'public'
                             AND (?::bigint IS NULL OR (published_at, id) < (?::bigint, ?))
                             ORDER BY published_at DESC, id DESC LIMIT ?`),
        counter: db.prepare(`INSERT INTO space_app_counters (scope, day, n) VALUES (?, ?, 1)
                             ON CONFLICT (scope, day) DO UPDATE SET n = space_app_counters.n + 1 RETURNING n`),
        counterGet: db.prepare('SELECT n FROM space_app_counters WHERE scope = ? AND day = ?'),
        // The task of the person's own agent that builds this space (plan 2026-10-22 §Z stage Z1).
        // A new task starts with no publish request of its own; a state is written only for the task the space has.
        setAgentTask: db.prepare('UPDATE space_apps SET agent_task_id = ?, agent_task_state = ?, agent_publish_id = NULL, updated_at = ? WHERE id = ?'),
        setAgentState: db.prepare('UPDATE space_apps SET agent_task_state = ?, updated_at = ? WHERE id = ? AND agent_task_id = ?'),
        setAgentStep: db.prepare('UPDATE space_apps SET agent_step_id = ?, updated_at = ? WHERE id = ?'),
        setAgentPublish: db.prepare('UPDATE space_apps SET agent_publish_id = ?, updated_at = ? WHERE id = ?'),
        agentTasks: db.prepare("SELECT * FROM space_apps WHERE agent_task_id IS NOT NULL AND agent_task_state IN ('running','waiting') AND status = 'active'"),
        // A publish the agent asked for: the person answers it (migrations/0011_space_agent.sql).
        addPublish: db.prepare(`INSERT INTO space_publish_requests (id, space_id, owner_subject, state, created_at) VALUES (?, ?, ?, 'pending', ?)`),
        publishById: db.prepare('SELECT * FROM space_publish_requests WHERE id = ?'),
        publishPending: db.prepare("SELECT * FROM space_publish_requests WHERE space_id = ? AND state = 'pending' ORDER BY created_at DESC LIMIT 1"),
        decidePublish: db.prepare("UPDATE space_publish_requests SET state = ?, decided_at = ? WHERE id = ? AND state = 'pending'"),
        // Guest drafts (openvibe.website, plan 5.9): no owner yet, a secret of their own, and a time they live until.
        insertGuest: db.prepare(`INSERT INTO space_apps (id, slug, owner_subject, owner_username, owner_name, name, description, instructions, capabilities,
                                 template, forked_from, visibility, status, created_at, updated_at, guest_hash, guest_ip, guest_expires_at)
                                 VALUES (?, ?, NULL, '', '', ?, ?, '', '[]', ?, NULL, 'unlisted', 'active', ?, ?, ?, ?, ?)`),
        touchGuest: db.prepare('UPDATE space_apps SET updated_at = ?, guest_expires_at = ? WHERE id = ? AND guest_hash IS NOT NULL'),
        claimGuest: db.prepare(`UPDATE space_apps SET owner_subject = ?, owner_username = ?, owner_name = ?, slug = ?, visibility = 'public',
                                 guest_hash = NULL, guest_ip = NULL, guest_expires_at = NULL, updated_at = ?
                                 WHERE id = ? AND guest_hash IS NOT NULL`),
    };

    const isSpaceId = (v) => typeof v === 'string' && SPACE_RE.test(v);
    const hostnameOf = (space) => `${space.slug}.${config.sitesDomain}`;
    const urlOf = (space) => {
        const u = new URL(config.baseUrl);
        return `${u.protocol}//${hostnameOf(space)}${u.port ? `:${u.port}` : ''}`;
    };
    const today = () => new Date(store.now()).toISOString().slice(0, 10);
    const personOf = (viewer) => {
        if (!viewer || viewer.kind !== 'user' || !ids.isSubjectId('user', viewer.subject)) throw new ApiError(401, 'auth.required', 'sign in with OpenVibe first');
        const u = viewer.user || {};
        return { subject: viewer.subject, username: text(u.username || u.preferred_username, 40), name: text(u.display_name || u.name || u.username, 80) };
    };

    async function get(id) { return isSpaceId(id) ? (await q.byId.get(id)) || null : null; }
    async function getBySlug(slug) { return typeof slug === 'string' && SLUG_RE.test(slug) ? (await q.bySlug.get(slug)) || null : null; }
    async function forSite(siteId) { return siteId ? (await q.bySite.get(siteId)) || null : null; }

    const isOwner = (viewer, space) => Boolean(viewer && viewer.kind === 'user' && viewer.subject === space.owner_subject);
    /**
     * A share lookup that failed is not "no row" (that would publish a space shared with specific people) and not
     * "not on the list" (that would offer a member Ask for access): the read is refused until it can be answered.
     * load() and the space page's own second look at the row (spaces/pages.js) both answer with this one 503.
     */
    const sharingUnavailable = (err) => {
        log.warn('[Spaces] share check:', (err && err.message) || err);
        return new ApiError(503, 'space.sharing_unavailable', 'who can see this space cannot be checked right now; try again in a minute');
    };
    /**
     * read: the owner and staff, or whoever the space's share row admits (Everyone, the link, the
     * people on its list); a draft is Only me until its maker shares it. own: the owner or staff.
     */
    async function load(viewer, slug, need = 'read') {
        const space = await getBySlug(slug);
        const notFound = new ApiError(404, 'space.not_found', 'no such space');
        if (!space) throw notFound;
        const owner = isOwner(viewer, space) || Boolean(viewer && viewer.staff);
        if (need === 'own' && !owner) throw isOwner(viewer, space) || space.site_id ? new ApiError(403, 'space.not_owner', 'only the space\'s maker can change it') : notFound;
        if (need === 'read' && !owner) {
            // A space from before sharing has no row: it falls back to "published is anyone's, a draft is the maker's".
            const row = sharing ? await sharing.shareOf(space.id).catch((err) => { throw sharingUnavailable(err); }) : null;
            const allowed = row ? await sharing.canView(viewer, space.id).catch((err) => { throw sharingUnavailable(err); }) : Boolean(space.site_id);
            if (!allowed) throw notFound;
        }
        return { space, owner };
    }

    async function files(space) { return await q.files.all(space.id); }

    /** Checked file list: safe unique paths, an index.html, within the file and size limits. */
    function checkFiles(list) {
        if (!Array.isArray(list) || !list.length) throw new ApiError(422, 'space.files_required', 'a space needs at least an index.html');
        if (list.length > limits.maxFiles) throw new ApiError(422, 'space.too_many_files', `a space has at most ${limits.maxFiles} files`);
        const seen = new Set();
        let total = 0;
        const out = [];
        for (const f of list) {
            const path = cleanPath(f && f.path);
            if (!path) throw new ApiError(422, 'space.invalid_path', `"${String(f && f.path).slice(0, 80)}" is not a file path a space can have (letters, digits, ".", "-", "_", up to four folders)`);
            if (seen.has(path.toLowerCase())) throw new ApiError(422, 'space.duplicate_path', `${path} is there twice`);
            if (typeof f.content !== 'string') throw new ApiError(422, 'space.invalid_content', `${path} has no text content`);
            seen.add(path.toLowerCase());
            total += Buffer.byteLength(f.content);
            out.push({ path, content: f.content });
        }
        if (total > limits.maxBytes) throw new ApiError(413, 'space.too_large', `a space's files add up to at most ${Math.round(limits.maxBytes / 1024)} KB`);
        if (!seen.has('index.html')) throw new ApiError(422, 'space.index_required', 'a space needs an index.html');
        return out;
    }

    async function writeFiles(space, list, now, meta = {}) {
        await store.tx(async () => {
            await q.clearFiles.run(space.id);
            for (const f of list) await q.addFile.run(space.id, f.path, f.content, now);
            await q.touch.run(now, space.id);
            await recordVersion(space.id, list, now, meta);
        });
    }

    // ── Versions (plan §AD.15: "every change … is a version you can see, compare and undo") ──
    /** Who made a change, for its version; a guest or a service is no one in particular (never throws). */
    const byOf = (viewer) => { try { return personOf(viewer); } catch { return null; } };
    const VERSIONS_KEPT = 20;
    const snapshot = (list) => JSON.stringify([...list].map((f) => ({ path: f.path, content: f.content })).sort((a, b) => (a.path < b.path ? -1 : 1)));
    /** Keep the files after a change as a version (nothing changed: nothing kept), and only the last VERSIONS_KEPT. */
    async function recordVersion(spaceId, list, now, { by = null, source = 'editor', note = null } = {}) {
        const files = snapshot(list);
        const last = await q.versionLast.get(spaceId);
        if (last && last.files === files) return null;
        await q.versionAdd.run(spaceId, spaceId, files, by && by.subject ? String(by.subject) : null, by && (by.name || by.username) ? String(by.name || by.username).slice(0, 80) : null,
            String(source).slice(0, 20), note ? String(note).slice(0, 200) : null, Buffer.byteLength(files), now);
        await q.versionPrune.run(spaceId, spaceId, VERSIONS_KEPT);
        return true;
    }
    /** What changed from one file list to the next: { added, changed, removed } paths. */
    function changesBetween(before, after) {
        const a = new Map((before || []).map((f) => [f.path, f.content]));
        const b = new Map((after || []).map((f) => [f.path, f.content]));
        return {
            added: [...b.keys()].filter((p) => !a.has(p)),
            changed: [...b.keys()].filter((p) => a.has(p) && a.get(p) !== b.get(p)),
            removed: [...a.keys()].filter((p) => !b.has(p)),
        };
    }
    /** A space's versions, newest first, each with who or what made it and what it changed from the one before. */
    async function versions(space, limit = VERSIONS_KEPT) {
        const rows = await q.versionList.all(space.id, Math.min(Math.max(Number(limit) || VERSIONS_KEPT, 1), 50) + 1);
        const parsed = rows.map((r) => ({ ...r, list: JSON.parse(r.files) }));
        return parsed.slice(0, limit).map((r, i) => ({
            n: r.n, source: r.source, by: r.by_name || null, note: r.note || null, bytes: r.bytes,
            at: new Date(Number(r.created_at)).toISOString(), changes: changesBetween(parsed[i + 1] ? parsed[i + 1].list : [], r.list),
        }));
    }
    const filesOf = (space) => files(space);
    // ── An agent's change waiting for its maker's OK (plan §AD.15: "an agent's edit can wait for approval") ──
    /** Keep what the agent wrote as a proposal (nothing is written); nothing changed: nothing kept. */
    async function proposeFiles(viewer, space, list, { note = null } = {}) {
        const checked = checkFiles(list);
        const files = snapshot(checked);
        if (files === snapshot(await filesOf(space))) return { proposed: false, files: checked };
        const by = byOf(viewer);
        await store.tx(async () => {
            await q.proposalAdd.run(space.id, files, by && by.subject ? by.subject : null, by && (by.name || by.username) ? String(by.name || by.username).slice(0, 80) : null, note ? String(note).slice(0, 200) : null, store.now());
            await q.proposalPrune.run(space.id, space.id);
        });
        return { proposed: true, files: checked };
    }
    /** The proposals waiting, newest first, each with what it would add, change and remove. */
    async function proposals(space) {
        const rows = await q.proposalList.all(space.id);
        if (!rows.length) return [];
        const now = await filesOf(space);
        return rows.map((r) => ({ id: Number(r.id), by: r.by_name || null, note: r.note || null, at: new Date(Number(r.created_at)).toISOString(), changes: changesBetween(now, JSON.parse(r.files)) }));
    }
    /** Apply one: its files become the space's, as a version the agent made and the maker approved. */
    async function applyProposal(viewer, space, id) {
        const row = await q.proposalGet.get(space.id, Number(id));
        if (!row) throw new ApiError(404, 'space.proposal_not_found', 'no such change waiting');
        const list = checkFiles(JSON.parse(row.files));
        await writeFiles(space, list, store.now(), { by: { subject: row.by_subject, name: row.by_name }, source: 'agent', note: 'approved' });
        await q.proposalRemove.run(space.id, Number(id));
        return list;
    }
    async function discardProposal(space, id) {
        const row = await q.proposalGet.get(space.id, Number(id));
        if (!row) throw new ApiError(404, 'space.proposal_not_found', 'no such change waiting');
        await q.proposalRemove.run(space.id, Number(id));
        return true;
    }

    /** Time travel (plan §AD.15: "scrub a space back to any day and see what it said then"): version n's files, to look at. */
    async function versionFiles(space, n) {
        const row = await q.versionGet.get(space.id, Number(n));
        if (!row) throw new ApiError(404, 'space.version_not_found', 'no such version');
        return { n: Number(row.n), source: row.source, at: new Date(Number(row.created_at)).toISOString(), files: JSON.parse(row.files) };
    }
    /** Undo to version n: its files become the space's, as a new version (so the undo can be undone). */
    async function restoreVersion(viewer, space, n) {
        const row = await q.versionGet.get(space.id, Number(n));
        if (!row) throw new ApiError(404, 'space.version_not_found', 'no such version');
        const list = checkFiles(JSON.parse(row.files));
        await writeFiles(space, list, store.now(), { by: byOf(viewer), source: 'restore', note: `back to version ${row.n}` });
        return list;
    }

    async function uniqueSlug(name) {
        let base = slugBase(name);
        for (let i = 0; i < 8; i++) {
            const tail = crypto.randomBytes(3).toString('hex').slice(0, 4);
            const slug = `${base.slice(0, 34).replace(/-+$/, '')}-${tail}`;
            try { sites.checkName(slug); } catch {
                // A reserved base stays reserved whatever the tail ("OpenVibe Poll" failed all eight tries with a 503,
                // REVIEW-0 11-03): drop the reserved "openvibe" part once, or fall back to a plain "space-…".
                const rest = base.replace(/^openvibe-*/, '');
                base = rest !== base && rest.length >= 3 ? rest : 'space';
                continue;
            }
            if (!(await q.slugUsed.get(slug, slug))) return slug;
        }
        throw new ApiError(503, 'space.slug_unavailable', 'could not find a free address for the space; try another name');
    }

    /** A guest draft's address: a plain name, not something a visitor chose (it is claimed later). */
    async function uniqueGuestSlug() {
        for (let i = 0; i < 8; i++) {
            const slug = `guest-${crypto.randomBytes(3).toString('hex')}`;
            if (!(await q.slugUsed.get(slug, slug))) return slug;
        }
        throw new ApiError(503, 'space.slug_unavailable', 'could not find a free address for the draft; try again');
    }

    /** A slug chosen by the caller (the official examples): the same checks a generated one gets. */
    async function fixedSlug(value) {
        const slug = String(value == null ? '' : value).trim().toLowerCase();
        if (!SLUG_RE.test(slug)) throw new ApiError(422, 'space.invalid_slug', 'a space address is 3 to 40 characters: a–z, 0–9 and single hyphens, starting and ending with a letter or digit');
        try { sites.checkName(slug); } catch (err) { throw new ApiError(422, 'space.slug_reserved', err.message); }
        if (await q.slugUsed.get(slug, slug)) throw new ApiError(409, 'space.slug_taken', `${slug} is already taken`);
        return slug;
    }

    /** A new space owned by the viewer: from given files (a template, a fork, an AI build) and settings. */
    async function create(viewer, input = {}) {
        const person = personOf(viewer);
        const maxOwned = maxOwnedOf(person.subject);
        if ((await q.ownedCount.get(person.subject)).n >= maxOwned) throw new ApiError(429, 'quota.spaces', `you have ${maxOwned} spaces already; delete one to make another`);
        const name = text(input.name, 40) || 'Untitled space';
        const fileList = checkFiles(input.files);
        const now = store.now();
        const id = `spc_${ids.ulid(now)}`;
        const slug = input.slug ? await fixedSlug(input.slug) : await uniqueSlug(name);
        const publishedAudience = sharing ? await sharing.defaultAudience(person.subject) : 'public';
        await store.tx(async () => {
            await q.insert.run(id, slug, person.subject, person.username, person.name, name, text(input.description, 400), String(input.instructions || '').trim().slice(0, 4000),
                JSON.stringify(capsOf(input.capabilities)), input.template ? text(input.template, 40) : null, input.forked_from || null,
                publishedAudience === 'link' ? 'unlisted' : 'public', now, now);
            for (const f of fileList) await q.addFile.run(id, f.path, f.content, now);
            await recordVersion(id, fileList, now, { by: person, source: input.forked_from ? 'copy' : 'created' });
            // A new space is a draft: Only me until its maker shares it or publishes it.
            if (sharing) await sharing.register(viewer, id, 'private');
        });
        return await get(id);
    }

    async function saveFiles(viewer, space, list, { source = 'editor' } = {}) {
        const checked = checkFiles(list);
        await writeFiles(space, checked, store.now(), { by: byOf(viewer), source });
        // The agent wrote it: the open editor shows it now. The person's own saves are already on their page.
        if (source === 'agent') told(space.id);
        return checked;
    }

    // ── Guest drafts (openvibe.website, plan 5.9) ────────────────────────────────────────────────────────
    // A visitor who is not signed in makes a draft: no owner, a random secret of which only the hash is kept,
    // and an address of its own. The secret opens /spaces/<id>/edit?key=…; a signed-in person who holds it can
    // claim the draft, and then it is an ordinary space of theirs.

    /** A guest draft: a space with no owner and a secret of its own. */
    const isGuest = (space) => Boolean(space && !space.owner_subject && space.guest_hash);
    /** The draft is up: seven days after its last edit (the job removes it). */
    const guestExpired = (space, now) => Boolean(space && space.guest_expires_at && Number(space.guest_expires_at) < Number(now));
    /** The key opens the draft. The comparison is in constant time (server/spaces/guest.js). */
    const guestKeyOk = (space, key) => guest.keyMatches(space && space.guest_hash, key);
    /** Push the draft's time up: it lives seven days after its last edit. */
    async function touchGuest(space) {
        const now = store.now();
        await q.touchGuest.run(now, now + limits.guest.ttlDays * DAY, space.id);
        return now;
    }

    /**
     * A new guest draft. The secret is returned once, in the link; only its hash is stored.
     * A guest draft has no capabilities: there is no visitor to ask anything of.
     */
    async function createGuest({ ip = '', name = 'Untitled site', description = '', template = null, files }) {
        const now = store.now();
        const id = `spc_${ids.ulid(now)}`;
        const slug = await uniqueGuestSlug();
        const key = guest.newKey();
        const list = checkFiles(files);
        await store.tx(async () => {
            await q.insertGuest.run(id, slug, text(name, 40), text(description, 400), template, now, now, guest.keyHash(key), String(ip || '').slice(0, 64), now + limits.guest.ttlDays * DAY);
            for (const f of list) await q.addFile.run(id, f.path, f.content, now);
            if (sharing) await sharing.register(null, id, 'private');
        });
        return { space: await get(id), key };
    }

    /**
     * The claim: a signed-in person who holds the secret takes the draft. It becomes theirs, with an address
     * from its name, the secret is cleared, and it follows every rule a signed-in person's space does.
     * Claiming twice, or with the wrong secret, is refused.
     */
    async function claimGuest(space, key, person) {
        if (!isGuest(space)) throw new ApiError(409, 'space.already_claimed', 'this space already belongs to someone');
        if (!guest.keyMatches(space.guest_hash, key)) throw new ApiError(403, 'space.forbidden', 'that is not this draft\'s secret');
        const maxOwned = maxOwnedOf(person.subject);
        if ((await q.ownedCount.get(person.subject)).n >= maxOwned) throw new ApiError(429, 'quota.spaces', `you have ${maxOwned} spaces already; delete one to make another`);
        const now = store.now();
        const slug = await uniqueSlug(space.name);
        const claimed = await store.tx(async () => {
            const r = await q.claimGuest.run(person.subject, person.username, person.name, slug, now, space.id);
            if (!r.changes) return false;
            // The share row follows the draft to its new owner.
            if (sharing) await sharing.adopt(space.id, { subject: person.subject });
            // The claim is a status event: the draft now belongs to a person.
            if (outbox) {
                await outbox.emit({
                    event_type: 'space.app.claimed', actor: { type: 'user', id: person.subject },
                    visibility: 'internal', priority: 'important',
                    subject: { type: 'space', id: space.id },
                    payload: { space_id: space.id, slug, name: space.name, ...(space.template ? { template: space.template } : {}) },
                });
            }
            return true;
        });
        if (!claimed) throw new ApiError(409, 'space.already_claimed', 'this space already belongs to someone');
        if (outbox) outbox.kick();
        return await get(space.id);
    }

    /**
     * The abuse screen's counters (the guest half): what one address may make a day, what the service makes a
     * day, and what one draft may ask the AI. Returns { ok } or { ok: false, reason }.
     */
    async function spendGuestDraft(ip) {
        const g = limits.guest;
        if (!(await spend('guest-draft:day', g.draftsPerDay))) return { ok: false, reason: 'service' };
        if (!(await spend(`guest-draft:ip:${ip}`, g.draftsPerIpPerDay))) return { ok: false, reason: 'ip' };
        return { ok: true };
    }
    async function spendGuestAi(ip, spaceId) {
        const g = limits.guest;
        if (!(await spend(`guest-ai:ip:${ip}`, g.aiBuildsPerIpPerDay))) return { ok: false, reason: 'ip' };
        if (spaceId && !(await spend(`guest-ai:${spaceId}`, g.aiEditsPerDraft))) return { ok: false, reason: 'draft' };
        return { ok: true };
    }

    async function updateSettings(viewer, space, input = {}) {
        const name = input.name !== undefined ? text(input.name, 40) : space.name;
        if (!name) throw new ApiError(422, 'space.invalid_name', 'a space needs a name');
        const visibility = input.visibility !== undefined ? String(input.visibility) : space.visibility;
        if (!['public', 'unlisted'].includes(visibility)) throw new ApiError(422, 'space.invalid_visibility', 'visibility is public (in the gallery) or unlisted (only by its link)');
        await q.settings.run(name, input.description !== undefined ? text(input.description, 400) : space.description,
            input.instructions !== undefined ? String(input.instructions || '').trim().slice(0, 4000) : space.instructions,
            JSON.stringify(input.capabilities !== undefined ? capsOf(input.capabilities) : capsOf(space.capabilities)), visibility,
            // Other sites may embed it (plan §AD.15): the maker's choice, off by default.
            input.embeddable !== undefined ? input.embeddable === true : space.embeddable === true,
            // The person's agent's changes wait for the maker's OK (plan §AD.15).
            input.agent_review !== undefined ? input.agent_review === true : space.agent_review === true, store.now(), space.id);
        if (sharing && input.visibility !== undefined) await sharing.syncAudience(space.id, visibility);
        return await get(space.id);
    }

    /**
     * Whether a space is live right now, the one answer its API (server/spaces/api.js), its page (pages.js,
     * agent-pages.js) and a fork share, decided the way the tenant server decides what it serves (server/http/tenant.js):
     * published, its site and project active, not taken down, and the site pointing at a ready deploy of its own
     * (`deploy`, the authorized revision; a rollback that restored an earlier one makes that one the revision). `site`
     * is the active site (null when unpublished, the site removed or its project gone) and `takedown` the takedown that
     * holds it. A withdrawn space (unpublished, its site removed, taken down, or with no revision to serve) is not live;
     * it is again once its maker republishes it or staff lift the takedown.
     */
    async function publication(space) {
        const none = { live: false, site: null, takedown: null, deploy: null };
        if (!space || !space.site_id) return none;
        const site = await sites.get(space.site_id);
        if (!site || site.status !== 'active') return none;
        const project = await projects.get(site.project_id);
        if (!project || project.status !== 'active') return none;
        const takedown = takedowns ? await takedowns.ofSite(site) : null;
        if (takedown) return { live: false, site, takedown, deploy: null };
        const deploy = site.active_deploy_id ? await deploys.get(site.active_deploy_id) : null;
        const served = deploy && deploy.state === 'ready' && deploy.site_id === site.id && deploy.project_id === site.project_id ? deploy : null;
        return { live: Boolean(served), site, takedown: null, deploy: served };
    }

    /**
     * A fork copies what its maker published, with a trail back to it. A draft someone was shown for review (Specific
     * people, or Everyone with the link) is theirs to look at, not to copy: only its maker forks it before it is
     * published, and nobody else forks a space that is withdrawn or taken down. `pub` is publication(space) when the
     * caller already has it.
     */
    async function canFork(viewer, space, pub = null) {
        if (!space) return false;
        return isOwner(viewer, space) || (pub || await publication(space)).live;
    }

    /**
     * The public files of the revision a live site serves, as a space's text files: exactly what anyone can fetch from
     * it. A space's functions/ are its server code (run at /api/<name>, never served as files: tenant.js), so they are
     * not copied: they may hold what its maker keeps from visitors.
     */
    async function liveFiles(deploy) {
        if (!blobs) throw new ApiError(503, 'space.fork_unavailable', 'forking is not available right now; try again later');
        const rows = (await deploys.filesOf(deploy.id)).filter((r) => !SERVER_ONLY.test(r.path));
        if (rows.length > limits.maxFiles) throw new ApiError(422, 'space.too_many_files', `a space has at most ${limits.maxFiles} files`);
        if (rows.reduce((n, r) => n + Number(r.size || 0), 0) > limits.maxBytes) throw new ApiError(413, 'space.too_large', `a space's files add up to at most ${Math.round(limits.maxBytes / 1024)} KB`);
        const out = [];
        for (const r of rows) {
            const buf = await fs.promises.readFile(await blobs.ensure(deploy.project_id, r.sha256));
            const content = buf.toString('utf8');
            if (!Buffer.from(content, 'utf8').equals(buf)) throw new ApiError(422, 'space.fork_binary', `${r.path} is not a text file; a space is made of text files`);
            out.push({ path: r.path, content });
        }
        return out;
    }

    /**
     * The maker's fork is a full copy of their own space as it is now (draft files, functions/, AI instructions,
     * template). Anyone else's copies only what is public, decided once: the public files of the revision the live site
     * serves (never unpublished edits, never its server code) and what the space page shows (name, description,
     * capabilities), not the maker's AI instructions.
     */
    async function fork(viewer, space) {
        let source;
        if (isOwner(viewer, space)) {
            source = { files: await files(space), instructions: space.instructions, template: space.template };
        } else {
            const unpublished = () => new ApiError(403, 'space.fork_unpublished', 'this space is not published: you can fork it once its maker publishes it');
            const pub = await publication(space);
            if (!pub.live) throw unpublished();
            // Reading the files can be slow (the object store): taken down, unpublished, deleted or rolled back
            // meanwhile, what was read is no longer what the site serves, so nothing of it is copied. A removed
            // site's files are deleted, so a read that failed is asked the same question before it counts as a fault.
            const stillServed = async () => {
                const again = await publication(await get(space.id));
                if (!again.live) throw unpublished();
                if (again.deploy.id !== pub.deploy.id) throw new ApiError(409, 'space.fork_changed', 'this space changed while it was being copied; try again');
            };
            let read;
            try { read = await liveFiles(pub.deploy); } catch (err) { await stillServed(); throw err; }
            await stillServed();
            source = { files: read, instructions: '', template: null };
        }
        const copy = await create(viewer, {
            name: `${space.name}`.slice(0, 33) + ' (fork)', description: space.description, instructions: source.instructions,
            capabilities: capsOf(space.capabilities), files: source.files, template: source.template, forked_from: space.id,
        });
        await q.forked.run(space.id);
        return copy;
    }

    // ── AI builds: a run in progress is remembered on the space, so a reload of the editor keeps waiting for it ──
    async function startBuild(space, runId, prompt) { await q.building.run(runId, text(prompt, 2000), store.now(), space.id); }
    /** The build's output replaces the files and settings, once (only while that run is still the space's build). */
    async function finishBuild(space, runId, out) {
        const list = checkFiles(out.files);
        const now = store.now();
        let applied = false;
        await store.tx(async () => {
            const r = await q.built.run(text(out.name, 40) || space.name, text(out.description, 400), String(out.instructions || '').slice(0, 4000), JSON.stringify(capsOf(out.capabilities)), now, space.id, runId);
            if (!r.changes) return;
            applied = true;
            await q.clearFiles.run(space.id);
            for (const f of list) await q.addFile.run(space.id, f.path, f.content, now);
            await recordVersion(space.id, list, now, { by: { name: 'OpenVibe AI' }, source: 'ai', note: text(space.building_prompt || '', 200) || null });
        });
        return applied;
    }
    async function failBuild(space, runId) { await q.buildFailed.run(store.now(), space.id, runId); }

    /** Count one use of a daily allowance; false when `max` is already used up today. */
    async function spend(scope, max) {
        const day = today();
        const cur = await q.counterGet.get(scope, day);
        if (cur && cur.n >= max) return false;
        await q.counter.get(scope, day);
        return true;
    }
    async function used(scope) { const cur = await q.counterGet.get(scope, today()); return cur ? cur.n : 0; }

    /** How many spaces a person may own: the base scaled by their own standing. */
    const maxOwnedOf = (subject) => standing.scaledFor(subject, limits.maxPerOwner);

    /**
     * The viewer's own room (plan 07 ID-03), for their Your spaces page: the spaces they own and may own, today's AI
     * builds and their own standing's name. It takes no other subject, so it can never read someone else's values.
     * The AI builds a day do not follow the standing; OpenVibe AI's own allowance (Billing) is not read here.
     */
    async function roomOf(viewer) {
        const subject = personOf(viewer).subject;
        const own = standing.describeSubject(subject);
        return {
            spaces: { used: Number((await q.ownedCount.get(subject)).n) || 0, max: maxOwnedOf(subject) },
            aiBuilds: { used: Number(await used(`build:${subject}`)) || 0, max: limits.aiBuildsPerDay },
            standing: own ? own.name : null,
        };
    }

    // ── The person's one agent (plan 2026-10-22 §Z stage Z1) ────────────────────────────────────────────
    // A space may carry the task of the person's agent that builds it. The agent works through the builder API
    // (server/spaces/agent-api.js) as the person, and the task is theirs: Space asked Actor for it with the
    // person in X-OV-Subject.

    /** The person's own space by id. Another person's space is the same 404 as one that does not exist. */
    async function ownedOf(person, id) {
        const space = isSpaceId(id) ? (await q.byId.get(id)) || null : null;
        if (!space || space.owner_subject !== person) return null;
        return space;
    }

    /** The person's own spaces, newest first. */
    async function mineOf(person) {
        if (!person) return [];
        return await q.mine.all(person);
    }

    /** The viewer of a person: what Space's own write paths expect (the owner of a space). */
    function viewerOf(person, space) {
        return {
            kind: 'user',
            subject: person,
            staff: false,
            user: { username: (space && space.owner_username) || '', name: (space && space.owner_name) || '' },
        };
    }

    /** The task of the person's agent that builds this space, and what it is doing. */
    async function setAgentTask(space, taskId, state) {
        await q.setAgentTask.run(String(taskId || ''), String(state || 'queued'), store.now(), space.id);
        told(space.id);
        return await get(space.id);
    }
    /**
     * The state of the space's task `taskId` (the one the caller asked Actor about). Answers false and changes
     * nothing when the space has another task by now: an answer about an older task never ends the new one.
     */
    async function setAgentState(space, state, taskId = space.agent_task_id) {
        const r = await q.setAgentState.run(String(state || ''), store.now(), space.id, String(taskId || ''));
        if (Number(r && r.changes) !== 1) return false;
        told(space.id);
        return true;
    }
    async function setAgentStep(space, stepId) {
        await q.setAgentStep.run(String(stepId || ''), store.now(), space.id);
        return await get(space.id);
    }
    /** The spaces whose agent task is still running: the watcher follows them. */
    async function agentRunning() { return await q.agentTasks.all(); }

    /**
     * The agent asks to publish a space. Nothing goes live: the request waits for the person, who answers it in
     * the Dock ("Needs you") or on the space's page. A request that is already waiting is answered as it is.
     */
    async function askPublish(person, space) {
        const pending = await q.publishPending.get(space.id);
        if (pending) {
            // A request still waiting from an earlier task is this task's question now.
            if (space.agent_publish_id !== pending.id) { await q.setAgentPublish.run(pending.id, store.now(), space.id); told(space.id); }
            return { id: pending.id, state: 'pending', url: null, reason: null };
        }
        const id = `apr_${ids.ulid(store.now())}`;
        await q.addPublish.run(id, space.id, person, store.now());
        await q.setAgentPublish.run(id, store.now(), space.id);
        told(space.id);
        return { id, state: 'pending', url: null, reason: null };
    }

    /** The publish request the person is answering, when it is theirs. */
    async function publishRequest(person, id) {
        const row = await q.publishById.get(String(id || ''));
        if (!row || row.owner_subject !== person) return null;
        return row;
    }

    /**
     * The person's answer to a publish request: approved publishes the space now, declined leaves it as it is.
     * Answering twice is the answer that stands.
     */
    async function decidePublish(person, id, decision) {
        const row = await q.publishById.get(String(id || ''));
        if (!row || row.owner_subject !== person) return { error: 'No such request of yours.', status: 404 };
        if (row.state !== 'pending') return { state: row.state, space: await get(row.space_id) };
        const now = store.now();
        if (decision === 'decline') {
            await q.decidePublish.run('declined', now, row.id);
            told(row.space_id);
            return { state: 'declined', space: await get(row.space_id) };
        }
        const space = await get(row.space_id);
        try {
            const out = await publish(viewerOf(person, space), space);
            await q.decidePublish.run('approved', now, row.id);
            told(row.space_id);
            return { state: 'approved', space: out.space, url: out.url };
        } catch (err) {
            // The person said yes, but the space could not go live (public hosting is not open yet, most of all).
            // The request remembers the answer and why it did not work.
            await q.decidePublish.run('failed', now, row.id);
            told(row.space_id);
            return { state: 'failed', space, reason: (err && err.message) || 'the space could not be published' };
        }
    }

    // ── Publishing: the hosting engine serves a published space ──
    const canPublish = (viewer) => Boolean(config.publicHosting || (viewer && viewer.staff));

    async function spacesProject(viewer, person) {
        const row = await q.project.get(person.subject);
        if (row) {
            const p = await projects.get(row.project_id);
            if (p && p.status !== 'deleted') return p;
        }
        const p = await projects.create(viewer, { name: 'Spaces' });
        await q.addProject.run(person.subject, p.id, store.now());
        return p;
    }

    async function publish(viewer, space, { traceparent } = {}) {
        const person = personOf(viewer);
        if (!isOwner(viewer, space)) throw new ApiError(403, 'space.not_owner', 'only the space\'s maker publishes it');
        if (!canPublish(viewer)) throw new ApiError(403, 'space.not_launched', 'Publishing a space at its own address opens with OpenVibe.Space\'s public hosting. Until then a space runs here, in its editor.');
        if (space.building_run_id) throw new ApiError(409, 'space.building', 'the AI is still changing this space; publish when it is done');
        const project = await spacesProject(viewer, person);
        let site = space.site_id ? await sites.get(space.site_id) : null;
        if (!site || site.status !== 'active') site = await sites.create(viewer, project, { name: space.slug });
        const entries = (await files(space)).map((f) => ({ path: f.path, data: Buffer.from(f.content, 'utf8') }));
        const pre = await deploys.precheck(viewer, site.id);
        const deploy = await deploys.create(viewer, pre, entries, { source: 'files', activate: true, notes: [`space ${space.id}`], traceparent });
        const now = store.now();
        await q.published.run(site.id, space.published_at || now, now, space.id);
        // Publishing makes it Everyone (or the link, when its gallery visibility says unlisted).
        if (sharing) await sharing.syncAudience(space.id, space.visibility);
        return { space: await get(space.id), site, deploy, url: urlOf(space) };
    }

    /** What the site's active deploy serves: [{ path, sha256, size, content_type }], or null when not published. */
    async function publishedFiles(space) {
        if (!space.site_id) return null;
        const site = await sites.get(space.site_id);
        if (!site || site.status !== 'active' || !site.active_deploy_id) return null;
        return await deploys.filesOf(site.active_deploy_id);
    }

    async function unpublish(viewer, space) {
        if (!space.site_id) return await get(space.id);
        const site = await sites.get(space.site_id);
        if (site && site.status === 'active') await sites.remove(viewer, site.id, { deploys });
        await q.unpublished.run(store.now(), space.id);
        if (sharing) await sharing.syncAudience(space.id, 'private');
        return await get(space.id);
    }

    async function remove(viewer, space) {
        if (space.site_id) await unpublish(viewer, space);
        await q.remove.run(space.id);
    }

    async function gallery({ q: query = '', sort = 'new', limit = 48 } = {}) {
        const s = text(query, 80);
        const like = `%${s.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
        const rows = await q.gallery.all(s, like, like, like, sort === 'popular' ? 'popular' : 'new', Math.min(100, Math.max(1, limit)));
        const out = [];
        for (const r of rows) {
            const site = await sites.get(r.site_id);
            if (site && site.status === 'active' && !(takedowns && await takedowns.ofSite(site))) out.push(r);
        }
        return out;
    }
    async function galleryFeed({ before = null, limit = 40 } = {}) {
        const match = before ? /^(\d{10,16}):(spc_[0-9A-HJKMNP-TV-Z]{26})$/.exec(String(before)) : null;
        if (before && !match) throw new ApiError(400, 'space.invalid_cursor', 'invalid gallery cursor');
        const at = match ? Number(match[1]) : null;
        const id = match ? match[2] : '';
        const take = Math.min(100, Math.max(1, Number.parseInt(limit, 10) || 40));
        const rows = await q.galleryFeed.all(at, at, at, id, take + 1);
        const visible = [];
        for (const r of rows.slice(0, take)) {
            const site = await sites.get(r.site_id);
            if (site && site.status === 'active' && !(takedowns && await takedowns.ofSite(site))) visible.push(r);
        }
        const last = rows.length > take ? rows[take - 1] : null;
        return { spaces: visible.map((r) => ({ id: r.id, slug: r.slug, name: r.name, description: r.description,
            url: urlOf(r), owner_name: r.owner_name, owner_username: r.owner_username,
            published_at: Number(r.published_at) })), next_cursor: last ? `${last.published_at}:${last.id}` : null };
    }
    async function peopleFeed(subject, { before = null, limit = 20 } = {}) {
        if (!/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(subject)) throw new ApiError(404, 'space.person_not_found', 'No such person');
        const match = before ? /^(\d{10,16}):(spc_[0-9A-HJKMNP-TV-Z]{26})$/.exec(String(before)) : null;
        if (before && !match) throw new ApiError(400, 'space.invalid_cursor', 'invalid gallery cursor');
        const at = match ? Number(match[1]) : null;
        const take = Math.min(20, Math.max(1, Number.parseInt(limit, 10) || 20));
        const rows = await q.peopleFeed.all(subject, at, at, match?.[2] || '', take + 1);
        const visible = [];
        for (const r of rows.slice(0, take)) {
            const site = await sites.get(r.site_id);
            if (!site || site.status !== 'active' || site.unlisted || (takedowns && await takedowns.ofSite(site))) continue;
            visible.push({ id: r.id, slug: r.slug, name: r.name, description: r.description, url: urlOf(r), published_at: Number(r.published_at) });
        }
        const last = rows.length > take ? rows[take - 1] : null;
        return { spaces: visible, next_cursor: last ? `${last.published_at}:${last.id}` : null };
    }
    async function mine(viewer) { return await q.mine.all(personOf(viewer).subject); }

    return {
        CAPABILITIES, isSpaceId, get, getBySlug, forSite, load, isOwner, files, create, saveFiles, updateSettings, publication, canFork, fork, versions, restoreVersion, versionFiles,
        proposeFiles, proposals, applyProposal, discardProposal,
        startBuild, finishBuild, failBuild, spend, used, roomOf, canPublish, publish, unpublish, publishedFiles, remove, gallery, galleryFeed, peopleFeed, mine, hostnameOf, urlOf,
        personOf, capsOf, checkFiles, DAY, spacesProject, sharingUnavailable,
        // The person's one agent (plan 2026-10-22 §Z stage Z1)
        ownedOf, mineOf, viewerOf, setAgentTask, setAgentState, setAgentStep, agentRunning,
        askPublish, publishRequest, decidePublish,
        // Guest drafts (openvibe.website, plan 5.9)
        isGuest, guestExpired, guestKeyOk, touchGuest, createGuest, claimGuest, spendGuestDraft, spendGuestAi,
    };
}

module.exports = { createSpaces, cleanPath, slugBase, CAPABILITIES };
