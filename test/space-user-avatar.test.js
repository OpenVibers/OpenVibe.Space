'use strict';
/**
 * OV.user.avatar_url goes by the visitor's account id (/avatar/u/<subject>), not by the username kept at sign-in, so a
 * renamed person keeps their picture (plan card 06 ID-02). The SDK that Space really serves, on a published space's own
 * address and in the editor's preview, runs here in a VM against the booted server: the live sign-in, the preview's
 * "me", a later update heard through OV.on('user'), a sign-in kept from before the id was sent, an unknown or non-person
 * id, a decorated display name and nobody signed in.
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

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
