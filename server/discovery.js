'use strict';

/**
 * What Space tells crawlers and language models: the robots.txt disallow set, the /llms.txt and
 * /llms-full.txt sections and the sitemap rows. Only data lives here; openvibe-shared/seo writes
 * every format (server/app.js).
 *
 * Space is where people make spaces (small apps on their OpenVibe account, server/spaces/) and serves static hosting
 * (staff until the public launch). The forum is
 * OpenVibe.Community's (owner decision, 2026-10-08), so nothing forum
 * shaped appears here: no /s entries, no feeds.
 */
const config = require('./config');
const { abs } = require('./render/layout');

const ROBOTS_DISALLOW = ['/api/', '/auth/', '/dashboard', '/projects/', '/sites/', '/deploys/', '/domains/', '/preview/', '/*?sso=', '/spaces/new', '/spaces/mine', '/spaces/*/edit', '/spaces/*/connect', '/_openvibe/'];
const SUMMARY = 'OpenVibe.Space is where people make spaces: small apps on their OpenVibe account, built by OpenVibe AI from a description or started from a template and changed in a browser editor, that sign visitors in with OpenVibe, keep shared lists and private data, and talk to OpenVibe AI. It also serves tested static hosting (immutable deploys, rollback, previews, Git ingest, verified custom domains), open to OpenVibe staff until the public launch. The forum that used to live here is on OpenVibe.Community.';

/** The public command line: the gallery, the API manifest and release, and the home Markdown twin. */
function commandLine() {
    const u = String(config.baseUrl).replace(/\/+$/, '');
    return `## Command line

Public spaces, API paths, release and Markdown with curl and jq:

\`\`\`sh
curl -fsS "${u}/api/v1/apps/gallery?limit=5" | jq '.spaces | map({slug, name})'
curl -fsS "${u}/openapi.json" | jq '.paths | keys | length'
curl -fsS "${u}/release.json" | jq '{service, release}'
curl -fsS -H "Accept: text/markdown" "${u}/" | head -20
\`\`\``;
}

// ── llms.txt / llms-full.txt (llmstxt.org) ───────────────────
// AGT-5: each of Space's own pages is linked at its Markdown twin (llmsTxt's markdown: true, base: baseUrl).
// /spaces and /spaces/new have no twin yet (llms-twins-probe, 11-03), so they keep their URL and say (HTML).
function llmsSections() {
    const u = config.baseUrl;
    return [
        { title: 'This site', links: [
            { title: 'Home', url: `${u}/`, note: 'make a web app with AI from a description or template, in your browser; static hosting with immutable deploys and rollback (staff until the public launch)' },
            { title: 'Spaces', url: `${u}/spaces`, html: true, note: 'the gallery of published spaces and the templates' },
            { title: 'Make a space', url: `${u}/spaces/new`, html: true, note: 'describe it to the AI builder, or start from a template (sign-in required)' },
        ] },
        { title: 'The network', links: [
            { title: 'The forum', url: `${config.communityUrl}/forum`, note: 'OpenVibe.Community hosts the forum' },
            { title: 'OpenVibe.Network', url: config.networkUrl, note: 'identity, accounts and sign-in' },
        ] },
        { title: 'API and agents', links: [
            { title: 'OpenAPI 3.1 document', url: `${u}/openapi.json`, note: 'the public Space API' },
            { title: 'Agent descriptor', url: `${u}/.well-known/agent.json`, note: 'API, OpenAPI, docs and policy' },
            { title: 'MCP servers', url: `${u}/.well-known/mcp.json`, note: 'the OpenVibe network MCP server' },
            { title: 'The OpenVibe network for agents', url: 'https://openvibe.network/agents', note: 'every site and tool, MCP tools and CLI recipes' },
        ] },
    ];
}

/** llmstxt.org's "## Optional": what an agent may skip when it needs a shorter context. */
function llmsOptional() {
    const u = config.baseUrl;
    return [
        { title: 'Sitemap', url: `${u}/sitemap.xml` },
        { title: 'Feeds', url: `${u}/feed.xml`, note: `RSS, Atom (${u}/feed.atom) and JSON Feed (${u}/feed.json) for the newest public spaces` },
        { title: 'Full text for language models', url: `${u}/llms-full.txt` },
    ];
}

async function llmsFullSections() {
    return [
        // Recipes first so the 512 KiB truncation drops pages, never the command line.
        { title: 'Command line', pages: [{ title: 'curl and jq recipes', url: abs('/llms.txt'), text: commandLine().replace(/^## Command line\n\n/, '') }] },
        { title: 'OpenVibe.Space', pages: [{ title: 'What Space does', url: '/', text: SUMMARY }] },
    ];
}

// ── sitemap.xml rows ─────────────────────────────────────────
/** The home page, the spaces gallery, the update log and every published public space's page. */
async function sitemapRows(releaseLastmod, db = null) {
    const rows = [
        { loc: abs('/'), lastmod: releaseLastmod, changefreq: 'weekly', priority: '1.0' },
        { loc: abs('/spaces'), lastmod: releaseLastmod, changefreq: 'daily', priority: '0.9' },
        // 12-15 (the owner: "anything not offered to search engines is offered"): the update log is indexed and was in no sitemap.
        { loc: abs('/updates'), lastmod: releaseLastmod, changefreq: 'daily', priority: '0.4' },
    ];
    let spaces = [];
    try {
        spaces = await (db || require('./db').getDb()).prepare(`SELECT a.slug, a.updated_at FROM space_apps a JOIN space_sites s ON s.id = a.site_id
            WHERE a.status = 'active' AND a.visibility = 'public' AND s.status = 'active' AND NOT EXISTS (SELECT 1 FROM space_takedowns t WHERE t.lifted_at IS NULL AND ((t.target_kind = 'site' AND t.target_id = s.id) OR (t.target_kind = 'project' AND t.target_id = s.project_id)))
            ORDER BY a.published_at DESC LIMIT 5000`).all();
    } catch { spaces = []; }
    for (const r of spaces) rows.push({ loc: abs(`/spaces/${r.slug}`), lastmod: new Date(Number(r.updated_at)).toISOString(), changefreq: 'weekly', priority: '0.6' });
    return rows;
}

module.exports = { ROBOTS_DISALLOW, SUMMARY, commandLine, llmsSections, llmsOptional, llmsFullSections, sitemapRows };
