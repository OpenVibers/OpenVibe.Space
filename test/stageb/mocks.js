'use strict';
/**
 * In-process stand-in for OpenVibe.Network with a real RS256 key pair: JWKS and /oauth/token
 * (client_credentials → service tokens with the requested scope as capabilities; authorization_code and
 * refresh_token → user tokens for issueCode()/refreshToken()).
 * userToken()/serviceToken()/appToken() mint what browsers, services and apps present to Host.
 * GET /api/v1/profiles/:username answers as Network's public profile read does (profile@1): the picture by account id
 * for a public profile, by name for one its owner hid (`u.hidden = true`), a 307 from a name the person had before a
 * rename (`u.username = …` after addUser), 404 for anyone else. `profileAnswer(name, req, res)` may answer instead
 * (a 5xx, something else, a dropped connection): return true when it did.
 */
const http = require('http');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { serviceAuth, ids } = require('openvibe-contracts');

function listen(handler) {
    return new Promise((resolve) => {
        const server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (c) => chunks.push(c));
            req.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
                handler(req, raw, json, res);
            });
        });
        server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) }));
    });
}

async function startNetwork() {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    let issuer = null;
    const srv = await listen((req, raw, json, res) => {
        if (req.url === '/api/.well-known/jwks') return json(200, { public_key: publicPem, algorithm: 'RS256' });
        if (req.url === '/oauth/token' && req.method === 'POST') {
            let body = {};
            if (String(req.headers['content-type'] || '').includes('application/x-www-form-urlencoded')) body = Object.fromEntries(new URLSearchParams(raw));
            else { try { body = JSON.parse(raw); } catch { /* */ } }
            if (body.client_secret !== 'shh-space-secret-value') return json(401, { error: 'invalid_client' });
            if (body.grant_type === 'client_credentials') {
                let scope = body.scope;
                if (scope && typeof scope === 'object') scope = Object.values(scope).join(' ');
                const cap = String(scope || '').split(/\s+/).filter(Boolean);
                return json(200, { access_token: sign({ sub: `svc:${body.client_id}`, actor_type: 'service', aud: [body.audience || 'openvibe.events'], cap }), token_type: 'Bearer', expires_in: 300 });
            }
            // Browser sign-in: a code from issueCode(), a refresh token from refreshToken() (single use, rotated).
            const grant = body.grant_type === 'authorization_code' ? grants.get(`code:${body.code}`) : body.grant_type === 'refresh_token' ? grants.get(`rt:${body.refresh_token}`) : undefined;
            if (grant === undefined && ['authorization_code', 'refresh_token'].includes(body.grant_type)) return json(400, { error: 'invalid_grant' });
            if (grant) {
                grants.delete(body.grant_type === 'authorization_code' ? `code:${body.code}` : `rt:${body.refresh_token}`);
                return json(200, { access_token: userToken(grant), refresh_token: refreshToken(grant), token_type: 'Bearer', expires_in: 3600 });
            }
            return json(400, { error: 'unsupported_grant_type' });
        }
        const profile = /^\/api\/v1\/profiles\/([^/?#]+)$/.exec(req.url || '');
        if (profile && req.method === 'GET') {
            const name = decodeURIComponent(profile[1]).toLowerCase();
            if (api.profileAnswer && api.profileAnswer(name, req, res, json)) return undefined;
            const u = people.findLast((p) => p.username.toLowerCase() === name);
            if (u) {
                const avatar = u.hidden ? `https://openvibe.network/avatar/${encodeURIComponent(name)}?s=160` : `https://openvibe.network/avatar/u/${u.subject}?s=160`;
                return json(200, { profile: { username: name, display_name: u.display_name, avatar_url: avatar, profile_url: `https://openvibe.network/@${name}`, private: Boolean(u.hidden) } });
            }
            const was = people.findLast((p) => p.firstName === name);
            if (was) { res.setHeader('Location', `/api/v1/profiles/${encodeURIComponent(was.username.toLowerCase())}`); return json(307, { moved_to: was.username.toLowerCase() }); }
            return json(404, { error: 'not_found' });
        }
        return json(404, { error: 'not found' });
    });
    issuer = srv.url;
    const people = [];
    function sign({ sub, actor_type = 'service', aud, cap, ...extra }) {
        return serviceAuth.signServiceToken({ iss: issuer, sub, actor_type, aud, cap, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, jti: crypto.randomUUID(), ...extra }, privatePem);
    }
    const grants = new Map();
    const issueCode = (u) => { const c = crypto.randomBytes(12).toString('hex'); grants.set(`code:${c}`, u); return c; };
    const refreshToken = (u) => { const r = crypto.randomBytes(12).toString('hex'); grants.set(`rt:${r}`, u); return r; };
    function addUser(username, extra = {}) {
        const u = { subject: ids.newId('user'), username, display_name: extra.display_name || username, role: extra.role || 'user', ...(extra.stn != null ? { stn: extra.stn } : {}), ...(extra.hidden ? { hidden: true } : {}) };
        Object.defineProperty(u, 'firstName', { value: String(username).toLowerCase() });
        people.push(u);
        return u;
    }
    function userToken(u) {
        return jwt.sign({ sub: String(Math.floor(Math.random() * 1e6)), subject_id: u.subject, username: u.username, display_name: u.display_name, role: u.role || 'user', ...(u.stn != null ? { stn: u.stn } : {}) }, privatePem, { algorithm: 'RS256', issuer, audience: ['openvibe.network', 'openvibe.space'], expiresIn: '1h' });
    }
    /** A FedCM ID assertion as Network's /fedcm/assertion signs it (same key and issuer, aud = the RP origin). */
    function fedcmAssertion(u, origin, nonce = 'n0nce') {
        return jwt.sign({ sub: String(Math.floor(Math.random() * 1e6)), id: 1, subject_id: u.subject, username: u.username, display_name: u.display_name, nonce, typ: 'fedcm', jti: crypto.randomBytes(16).toString('hex') }, privatePem, { algorithm: 'RS256', issuer, audience: origin, expiresIn: 300 });
    }
    function serviceToken(client, cap, extra = {}) {
        return sign({ sub: `svc:${client}`, aud: ['openvibe.space'], cap, ...extra });
    }
    // An app token carries its developer project and env, as Network's do (identity.service-token-claims 1.2.0).
    function appToken(appId, cap, extra = {}) {
        return sign({ sub: `app:${appId}`, actor_type: 'app', aud: ['openvibe.space'], cap, project_id: 'prj_01J8ZQ4Y7N3M2K1H0G9F8E7D6C', env: 'production', ...extra });
    }
    const api = { ...srv, publicPem, addUser, userToken, issueCode, refreshToken, fedcmAssertion, serviceToken, appToken, sign, profileAnswer: null };
    return api;
}

module.exports = { startNetwork, listen };
