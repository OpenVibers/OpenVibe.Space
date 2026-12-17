'use strict';
// Task BI: Space MCP discovery, command-line recipes executed on fixtures, and llms agent links.
const assert = require('assert');
const { execFileSync } = require('child_process');
const { boot, check, done } = require('./stageb/boot');
const { csrfToken } = require('../server/auth/forms');

const jq = (selector, body) => JSON.parse(execFileSync('jq', ['-c', selector], { input: body, encoding: 'utf8' }).trim());
const ORIGIN = 'https://openvibe.space';

(async () => {
    const t = await boot();
    const alice = t.user('alice');
    const bob = t.user('bob');
    const csrf = (u) => csrfToken(t.config, { subject: u.subject });
    const form = (u, path, fields) => t.api('POST', path, { session: u, form: { csrf: csrf(u), ...fields }, headers: { origin: ORIGIN } });
    const edit = (u, method, path, json) => t.api(method, path, { session: u, json, headers: { origin: ORIGIN, 'x-csrf-token': csrf(u) } });
    const create = async (user, name, description) => {
        const r = await form(user, '/spaces/new', { template: 'guestbook' });
        assert.strictEqual(r.status, 303, r.text);
        const slug = /^\/spaces\/([^/]+)\/edit$/.exec(r.headers.location)[1];
        assert.strictEqual((await edit(user, 'PUT', `/spaces/${slug}/files`, { files: [{ path: 'index.html', content: `<!doctype html><title>${name}</title>` }] })).status, 200);
        assert.strictEqual((await edit(user, 'PUT', `/spaces/${slug}/settings`, { name, description, capabilities: ['profile', 'data'], visibility: 'public' })).status, 200);
        return slug;
    };
    const publish = async (user, slug) => {
        const r = await edit(user, 'POST', `/spaces/${slug}/publish`);
        assert.strictEqual(r.status, 200, r.text);
    };

    try {
        const pub = await create(alice, 'Lighthouse Notes', 'A public fixture space.');
        await publish(alice, pub);
        const hidden = await create(bob, 'Hidden Draft', 'Not in the gallery.');
        await publish(bob, hidden);
        assert.strictEqual((await edit(bob, 'PUT', `/spaces/${hidden}/settings`, { visibility: 'unlisted' })).status, 200);

        await check('MCP card and agent descriptor advertise the network MCP server', async () => {
            const agent = await t.api('GET', '/.well-known/agent.json');
            assert.strictEqual(agent.status, 200);
            const manifest = agent.json();
            assert.strictEqual(manifest.id, 'space');
            assert.deepStrictEqual(manifest.mcp, { transport: 'streamable-http', url: 'https://openvibe.services/mcp' });

            for (const path of ['/.well-known/mcp.json', '/.well-known/mcp']) {
                const mcp = await t.api('GET', path);
                assert.strictEqual(mcp.status, 200, path);
                assert.match(mcp.headers['content-type'] || '', /^application\/json/);
                assert.strictEqual(mcp.headers['cache-control'], 'public, max-age=3600');
                const card = mcp.json();
                assert.strictEqual(card.site, 'openvibe.space');
                assert.ok(card.servers.some((s) => s.url === 'https://openvibe.services/mcp' && s.transport === 'streamable-http'), path);
                assert.strictEqual(card.agentCard, 'https://openvibe.space/.well-known/agent.json');
                assert.strictEqual(card.llms, 'https://openvibe.space/llms.txt');
                assert.strictEqual(card.network_map, 'https://openvibe.network/llms.txt');
            }
        });

        await check('documented CLI recipes run on gallery, OpenAPI, release fixtures plus home Markdown', async () => {
            const galleryRes = await t.api('GET', '/api/v1/apps/gallery?limit=5');
            assert.strictEqual(galleryRes.status, 200, galleryRes.text);
            const gallery = galleryRes.json();
            const spacesOut = jq('.spaces | map({slug, name})', galleryRes.text);
            assert.deepStrictEqual(spacesOut, gallery.spaces.map(({ slug, name }) => ({ slug, name })), 'gallery selector matches fixture');
            assert.ok(spacesOut.some((s) => s.slug === pub && s.name === 'Lighthouse Notes'));
            assert.ok(!spacesOut.some((s) => s.slug === hidden), 'unlisted space stays out');

            const open = await t.api('GET', '/openapi.json');
            assert.strictEqual(open.status, 200);
            const pathCount = jq('.paths | keys | length', open.text);
            assert.strictEqual(pathCount, Object.keys(open.json().paths || {}).length, 'OpenAPI selector matches fixture');
            assert.ok(pathCount > 0);

            const release = await t.api('GET', '/release.json');
            assert.strictEqual(release.status, 200);
            assert.deepStrictEqual(jq('{service, release}', release.text), { service: release.json().service, release: release.json().release }, 'release selector matches fixture');

            const md = await t.api('GET', '/', { headers: { accept: 'text/markdown' } });
            assert.strictEqual(md.status, 200);
            assert.match(md.headers['content-type'] || '', /^text\/markdown/);
            assert.ok(md.text.includes('canonical: "https://openvibe.space/"'), 'home Markdown twin names its canonical');
            assert.ok(md.text.includes('OpenVibe.Space'), 'home Markdown twin answers with the public page');
            const html = await t.api('GET', '/', { headers: { accept: 'text/html' } });
            assert.strictEqual(html.status, 200);
            assert.match(html.headers['content-type'] || '', /^text\/html/);
        });

        await check('llms.txt has one Command line block, agent links and Optional last; llms-full keeps recipes first', async () => {
            const r = await t.api('GET', '/llms.txt');
            assert.strictEqual(r.status, 200);
            const text = r.text;
            assert.strictEqual((text.match(/## Command line/g) || []).length, 1, 'one Command line section');
            assert.ok(text.includes('curl -fsS "https://openvibe.space/api/v1/apps/gallery?limit=5" | jq \'.spaces | map({slug, name})\''), 'gallery recipe');
            assert.ok(text.includes('curl -fsS "https://openvibe.space/openapi.json" | jq \'.paths | keys | length\''), 'OpenAPI recipe');
            assert.ok(text.includes('curl -fsS "https://openvibe.space/release.json" | jq \'{service, release}\''), 'release recipe');
            assert.ok(text.includes('curl -fsS -H "Accept: text/markdown" "https://openvibe.space/" | head -20'), 'Markdown recipe');
            assert.ok(text.includes('https://openvibe.space/.well-known/agent.json'), 'agent descriptor linked');
            assert.ok(text.includes('https://openvibe.space/.well-known/mcp.json'), 'MCP card linked');
            assert.ok(text.includes('https://openvibe.space/openapi.json'), 'OpenAPI linked');
            assert.ok(text.includes('https://openvibe.network/agents'), 'network front door linked');
            assert.ok(text.includes('```\n\n## Optional\n'), 'Command line ends before Optional');
            assert.ok(text.includes('\n## Optional\n') && text.lastIndexOf('\n## ') === text.indexOf('\n## Optional\n'), 'Optional remains last');
            for (const p of ['https://openvibe.space/dashboard', 'https://openvibe.space/projects/', 'https://openvibe.space/sites/', 'https://openvibe.space/deploys/', 'https://openvibe.space/domains/', 'https://openvibe.space/preview/', 'https://openvibe.space/auth/']) {
                assert.ok(!text.includes(p), `private path absent: ${p}`);
            }

            const full = await t.api('GET', '/llms-full.txt');
            assert.strictEqual(full.status, 200);
            assert.ok(Buffer.byteLength(full.text, 'utf8') <= 512 * 1024, 'within maxBytes');
            assert.strictEqual((full.text.match(/## Command line/g) || []).length, 1, 'one Command line section in full text');
            assert.ok(full.text.indexOf('## Command line') < full.text.indexOf('## OpenVibe.Space'), 'recipes come before page content');
            assert.ok(full.text.includes('curl -fsS "https://openvibe.space/api/v1/apps/gallery?limit=5" | jq \'.spaces | map({slug, name})\''), 'full text carries recipes');
            assert.ok(full.text.includes('https://openvibe.space/openapi.json'), 'public API remains in full text');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
