'use strict';
/**
 * OV.user.avatar_url goes by the visitor's account id (/avatar/u/<subject>), not by the username kept at sign-in, so a
 * renamed person keeps their picture (plan card 06 ID-02). The SDK that Space really serves, on a published space's own
 * address and in the editor's preview, runs here in a VM against the booted server: the live sign-in, the preview's
 * "me", a later update heard through OV.on('user'), a sign-in kept from before the id was sent, an unknown or non-person
 * id, a decorated display name and nobody signed in.
 *
 * Network pictures an id, and shows it, only for a public profile (a hidden one keeps its picture by name): Space hands
 * a space the id only when Network's public profile read says so, and every other answer (hidden, a name now someone
 * else's, a 5xx, something that is not a profile, a dropped connection) is no id and the username picture.
 */
const assert = require('assert');
const crypto = require('crypto');
const vm = require('vm');
const { boot, check, done } = require('./stageb/boot');
const { csrfToken } = require('../server/auth/forms');

const ORIGIN = 'https://openvibe.space';
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const tick = () => new Promise((r) => setImmediate(r));

/** Runs an SDK source in a page of its own: sessionStorage, location, fetch and the preview's parent are stubs. */
function page(src, { hash = '', saved = {}, fetchImpl = null, parent = null } = {}) {
    const storage = new Map(Object.entries(saved));
    const listeners = [];
    const ctx = {
        sessionStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
        location: { hash, pathname: '/', search: '', href: '' },
        history: { replaceState() {} },
        document: { head: null, querySelector: () => null },
        crypto: crypto.webcrypto, TextEncoder, URLSearchParams, btoa, setTimeout,
        fetch: fetchImpl,
        addEventListener: (name, fn) => { if (name === 'message') listeners.push(fn); },
    };
    ctx.window = ctx;
    if (parent) {
        ctx.parent = {
            postMessage(msg) {
                Promise.resolve(parent(msg)).then((result) => {
                    for (const fn of listeners) fn({ source: ctx.parent, data: { ovSpacePreview: 1, id: msg.id, ok: true, result } });
                });
            },
        };
    }
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    return { OV: ctx.OV, storage };
}

(async () => {
    const t = await boot({});
    const net = t.network.url;
    const alice = t.user('alice');
    const bob = t.user('bob');
    const csrf = (u) => csrfToken(t.config, { subject: u.subject });
    const edit = (u, method, path, json) => t.api(method, path, { session: u, json, headers: { origin: ORIGIN, 'x-csrf-token': csrf(u) } });

    const made = await t.api('POST', '/spaces/new', { session: alice, form: { csrf: csrf(alice), template: 'guestbook' }, headers: { origin: ORIGIN } });
    const slug = /^\/spaces\/([^/]+)\/edit$/.exec(made.headers.location)[1];
    const space = await t.ctx.spaces.getBySlug(slug);
    const host = `${slug}.openvibe.website`;
    const url = (await edit(alice, 'POST', `/spaces/${slug}/publish`)).json().url;
    const liveSdk = (await t.get(host, '/_openvibe/sdk.js')).text;
    const previewSdk = (await t.api('GET', '/_openvibe/sdk.js')).text;
    const KEY = `ov_space_${space.id}`;

    /** The space's page calling Space's API from its own origin. */
    const fetchImpl = async (to, init) => {
        const r = await t.api(init.method, new URL(to).pathname, { json: init.body ? JSON.parse(init.body) : undefined, headers: { origin: url, ...(init.headers.Authorization ? { authorization: init.headers.Authorization } : {}) } });
        return { ok: r.status < 400, status: r.status, json: async () => r.json() };
    };

    await check('a visitor who signs in on the space\'s own address is pictured by account id, and still is after a rename', async () => {
        const verifier = b64url(crypto.randomBytes(32));
        const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
        const r = await t.api('POST', `/spaces/${slug}/connect`, { session: bob, form: { csrf: csrf(bob), challenge, state: 'st4te-one', return: '/', decision: 'allow' }, headers: { origin: ORIGIN } });
        const hash = r.headers.location.slice(url.length + 1);
        assert.match(hash, /^#ov_code=/);
        bob.username = 'robert'; // renamed on Network after approving: the sign-in still holds "bob"
        const p = page(liveSdk, { hash, saved: { [`${KEY}:verifier`]: verifier, [`${KEY}:state`]: 'st4te-one' }, fetchImpl });
        await p.OV.ready;
        assert.deepStrictEqual({ ...p.OV.user }, { username: 'bob', display_name: 'bob', avatar_url: `${net}/avatar/u/${bob.subject}` });
        const kept = JSON.parse(p.storage.get(`${KEY}:user`));
        assert.strictEqual(kept.subject, bob.subject, 'the kept sign-in carries the id for the next page');
        const next = page(liveSdk, { saved: { [`${KEY}:token`]: p.storage.get(`${KEY}:token`), [`${KEY}:user`]: p.storage.get(`${KEY}:user`) }, fetchImpl });
        await next.OV.ready;
        assert.strictEqual(next.OV.user.avatar_url, `${net}/avatar/u/${bob.subject}`, 'the next page of the space too');
        const me = (await next.OV.me());
        assert.strictEqual(me.subject, bob.subject, 'OV.me() says who it is by id');
    });

    await check('a sign-in kept from before the id was sent falls back to the username, harmlessly', async () => {
        const p = page(liveSdk, { saved: { [`${KEY}:token`]: 'x'.repeat(43), [`${KEY}:user`]: JSON.stringify({ username: 'bob', display_name: 'Bob' }) }, fetchImpl });
        await p.OV.ready;
        assert.deepStrictEqual({ ...p.OV.user }, { username: 'bob', display_name: 'Bob', avatar_url: `${net}/avatar/bob` });
    });

    await check('in the editor\'s preview the maker is pictured by id, on the first render and each update', async () => {
        const seen = [];
        const p = page(previewSdk, { parent: async (msg) => (await edit(alice, 'POST', `/spaces/${slug}/preview`, { op: msg.op, args: msg.args })).json().result });
        p.OV.on('user', (u) => seen.push(u && u.avatar_url));
        await p.OV.ready;
        assert.deepStrictEqual({ ...p.OV.user }, { username: 'alice', display_name: 'alice', avatar_url: `${net}/avatar/u/${alice.subject}` });
        await p.OV.signOut();
        await p.OV.signIn();
        assert.deepStrictEqual(seen, [`${net}/avatar/u/${alice.subject}`, null, `${net}/avatar/u/${alice.subject}`], 'the first render and each update');
    });

    await check('a decorated display name is kept as it is, pictured by id, with no handle added', async () => {
        const p = page(previewSdk, { parent: () => ({ username: 'zoe', display_name: '✨ Zoe ✨', subject: bob.subject }) });
        await p.OV.ready;
        assert.deepStrictEqual({ ...p.OV.user }, { username: 'zoe', display_name: '✨ Zoe ✨', avatar_url: `${net}/avatar/u/${bob.subject}` });
    });

    await check('an unknown or non-person id is no id: the username picture, and nobody is nobody', async () => {
        for (const subject of [undefined, null, 'space:spc_01J8ZQ4Y7N3M2K1H0G9F8E7D6C', 'usr_nope', `${bob.subject}/../x`]) {
            const p = page(previewSdk, { parent: () => ({ username: 'ghost', display_name: 'Ghost', subject }) });
            await p.OV.ready;
            assert.strictEqual(p.OV.user.avatar_url, `${net}/avatar/ghost`, String(subject));
        }
        const nobody = page(previewSdk, { parent: () => null });
        await nobody.OV.ready;
        assert.strictEqual(nobody.OV.user, null);
        await tick();
    });

    /** A sign-in on the space's own address: the page after the visitor approved, and its token. */
    async function signIn(who) {
        const verifier = b64url(crypto.randomBytes(32));
        const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
        const state = `st4te-${crypto.randomBytes(4).toString('hex')}`;
        const r = await t.api('POST', `/spaces/${slug}/connect`, { session: who, form: { csrf: csrf(who), challenge, state, return: '/', decision: 'allow' }, headers: { origin: ORIGIN } });
        const p = page(liveSdk, { hash: r.headers.location.slice(url.length + 1), saved: { [`${KEY}:verifier`]: verifier, [`${KEY}:state`]: state }, fetchImpl });
        await p.OV.ready;
        return { p, token: p.storage.get(`${KEY}:token`), kept: JSON.parse(p.storage.get(`${KEY}:user`)) };
    }
    const meOf = async (token) => (await t.api('POST', `/api/v1/apps/${space.id}/run`, { json: { op: 'me', args: {} }, headers: { origin: url, authorization: `Bearer ${token}` } })).json().result;
    const later = () => t.clock.advance(61_000);

    await check('a visitor who hid their profile is pictured by name, and the space is not told their id', async () => {
        const carol = t.user('carol', { hidden: true });
        const { p, token, kept } = await signIn(carol);
        assert.deepStrictEqual({ ...p.OV.user }, { username: 'carol', display_name: 'carol', avatar_url: `${net}/avatar/carol` });
        assert.strictEqual(kept.subject, null, 'the token reply has no id');
        assert.strictEqual((await meOf(token)).subject, null, 'nor has "me"');
        assert.ok(!JSON.stringify(p.storage.get(`${KEY}:user`)).includes(carol.subject));
    });

    await check('a maker who hid their profile: the editor\'s preview pictures them by name and shows no id', async () => {
        const dave = t.user('dave', { hidden: true });
        const r = await t.api('POST', '/spaces/new', { session: dave, form: { csrf: csrf(dave), template: 'blank' }, headers: { origin: ORIGIN } });
        const own = /^\/spaces\/([^/]+)\/edit$/.exec(r.headers.location)[1];
        const p = page(previewSdk, { parent: async (msg) => (await edit(dave, 'POST', `/spaces/${own}/preview`, { op: msg.op, args: msg.args })).json().result });
        await p.OV.ready;
        assert.strictEqual(p.OV.user.avatar_url, `${net}/avatar/dave`);
        assert.strictEqual((await p.OV.me()).subject, null);
    });

    await check('whatever else Network answers is no id, and a failure is asked again rather than kept', async () => {
        const erin = t.user('erin');
        const { token, kept } = await signIn(erin);
        assert.strictEqual(kept.subject, erin.subject, 'a public profile: the id');
        const other = t.user('frank');
        const answers = {
            'a 503': (res, json) => json(503, { error: 'unavailable' }),
            'not JSON': (res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('<html>'); },
            'a dropped connection': (res) => res.socket.destroy(),
            'the name now someone else\'s': (res, json) => json(200, { profile: { username: 'erin', avatar_url: `https://openvibe.network/avatar/u/${other.subject}?s=160`, private: false } }),
            'private, whatever the picture says': (res, json) => json(200, { profile: { username: 'erin', avatar_url: `https://openvibe.network/avatar/u/${erin.subject}?s=160`, private: true } }),
            'no profile at all': (res, json) => json(200, { ok: true }),
        };
        for (const [what, answer] of Object.entries(answers)) {
            later();
            t.network.profileAnswer = (name, req, res, json) => (name === 'erin' ? (answer(res, json), true) : false);
            assert.strictEqual((await meOf(token)).subject, null, what);
            t.network.profileAnswer = null;
        }
        assert.strictEqual((await meOf(token)).subject, erin.subject, 'Network back: the id again, at once');
    });

    await check('a visitor who hides their profile after signing in stops being shown by id within the minute', async () => {
        const gina = t.user('gina');
        const { token, kept } = await signIn(gina);
        assert.strictEqual(kept.subject, gina.subject);
        gina.hidden = true;
        later();
        assert.strictEqual((await meOf(token)).subject, null);
        const next = page(liveSdk, { saved: { [`${KEY}:token`]: token, [`${KEY}:user`]: JSON.stringify({ username: 'gina', display_name: 'gina', subject: null }) }, fetchImpl });
        await next.OV.ready;
        assert.strictEqual(next.OV.user.avatar_url, `${net}/avatar/gina`);
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
