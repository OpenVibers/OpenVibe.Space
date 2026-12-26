'use strict';

/**
 * Page shell — every page on the site is server-rendered through openvibe-shared/shell: full <head>
 * SEO (description, canonical, robots, Open Graph, Twitter card, JSON-LD and the ai-summary page
 * summary), the shared OpenVibe Frame (theme-loader first so there is no flash, navbar.js +
 * footer.js from the Network, the SSR footer), plus this site's small stylesheet.
 */
const crypto = require('crypto');
const ovServe = require('openvibe-shared/serve');
/** Shared's transfer engine (deploys in pieces), once the pinned openvibe-shared has it (4.416.0); hosting-upload.js asks. */
const transferTag = () => { try { return `<script src="${ovServe.url('ov-transfer.js')}" defer></script>`; } catch { return ''; } };
const shell = require('openvibe-shared/shell');
const seo = require('openvibe-shared/seo');
const appIcon = require('openvibe-shared/app-icon');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const social = require('openvibe-shared/social');

/** Escape a value for HTML text or a quoted attribute. */
function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const SITE_NAME = 'OpenVibe.Space';
const NETWORK_URL = 'https://openvibe.network';
const DEFAULT_DESCRIPTION = 'OpenVibe.Space — make a web app with AI in your browser, plus static hosting with immutable deploys, previews and rollback.';
// The site's content-hashed share card (openvibe-shared/social), served from this site's own /shared copy.
const DEFAULT_OG_IMAGE = `${config.baseUrl}${social.url('space')}`;

// Content-hashed asset URLs so browsers and nginx can cache them for a year and still pick up
// every deploy (the same scheme Live uses in server/web/assets.js).
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const _hashes = new Map();
function assetVersion(rel) {
    if (_hashes.has(rel)) return _hashes.get(rel);
    let v = 'dev';
    try { v = crypto.createHash('md5').update(fs.readFileSync(path.join(PUBLIC_DIR, rel))).digest('hex').slice(0, 10); } catch { /* */ }
    if (config.isProduction) _hashes.set(rel, v);
    return v;
}
function asset(rel) { return `/${rel}?v=${assetVersion(rel)}`; }

// The deployed release (app.js sets it from openvibe-shared/release): openvibe-shared/boost swaps a page in place only
// between pages of the same release, and does a normal load across a deploy.
let RELEASE = 'dev';
function setRelease(id) { if (id) RELEASE = String(id); }

const abs = (p) => (/^https?:\/\//i.test(p) ? p : `${config.baseUrl}${p.startsWith('/') ? '' : '/'}${p}`);

// openvibe-shared/seo cuts descriptions at 160 characters on a word; a longer one loses whole
// trailing sentences here first, so a cut never leaves half a phrase ("… Free…").
const DESCRIPTION_MAX = 160;
function fitDescription(text) {
    if (text.length <= DESCRIPTION_MAX) return text;
    let out = '';
    for (const sentence of text.split(/(?<=[.!?])\s+/)) {
        const next = out ? `${out} ${sentence}` : sentence;
        if (next.length > DESCRIPTION_MAX) break;
        out = next;
    }
    return out || text;
}

function navbarInit(opts) {
    const cfg = {
        service: 'space',
        apiBase: NETWORK_URL,
        // Space's own navigation is the home page; the forum lives on OpenVibe.Community now (owner
        // decision, 2026-10-08), so its link points there rather than at a /s that redirects.
        links: [
            { label: 'Home', href: '/', active: opts.active === 'home' },
            { label: 'Spaces', href: '/spaces', active: opts.active === 'spaces' },
            { label: 'Hosting', href: '/dashboard' },
            { label: 'Community', href: `${config.communityUrl}/forum` },
        ],
        // The phone's bottom bar (12-09, UI note #382: Space was one of four sites without it, so a phone reached its
        // places only through the menu).
        appBar: [
            { label: 'Home', href: '/', icon: 'home' },
            { label: 'Spaces', href: '/spaces', icon: 'grid' },
            { label: 'Hosting', href: '/dashboard', icon: 'server' },
            { label: 'Community', href: `${config.communityUrl}/forum`, icon: 'chat' },
        ],
        menu: { after: [{ label: 'OpenVibe.Network', href: NETWORK_URL, icon: 'globe' }] },
        history: { type: opts.historyType || 'page', title: opts.historyTitle || opts.title },
        silentLogin: `${config.baseUrl}/auth/login?silent=1&next={url}`,
        sessionUrl: '/auth/me',
        loginUrl: '/auth/login?next={path}',           // filled from the current page (boost moves between pages)
        logoutUrl: '/auth/logout?next={path}',   // Sign out in the shared navbar ends this site's session too
        notificationsRealtime: true,             // the bell hears new notifications over OpenVibe.Events (Shared 1.22.0)
    };
    return cfg;
}

function footerInit(opts) {
    return {
        service: 'space',
        variant: opts.footerVariant || 'full',
        mount: '#ov-footer',
        brandName: SITE_NAME,
        updates: '/updates',
        tagline: 'Static hosting for the people of OpenVibe.',
        legalBase: config.liveUrl,
        links: [{
            heading: 'Space',
            items: [
                { name: 'Home', url: '/' },
                { name: 'The forum', url: `${config.communityUrl}/forum` },
                { name: 'OpenVibe.Community', url: config.communityUrl },
                { name: 'Source code', url: 'https://github.com/OpenVibers/OpenVibe.Space' },
            ],
        }],
    };
}

/**
 * @param {object} o
 *   title, description, canonicalPath, robots ('index,follow'), ogType ('website'|'article'),
 *   ogImage, imageAlt, jsonLd (array), alternates ([{ hreflang, href }]), body (main HTML), active ('home'),
 *   feeds ([{ title, href }] RSS alternates; default: none),
 *   historyType, historyTitle, footerVariant ('full'|'compact'), bodyClass,
 *   styles (Shared stylesheets by name, linked before space.css so this site's rules win),
 *   localStyles (this site's page-only stylesheets, e.g. 'css/hosting.css', linked after space.css),
 *   published/modified (ISO, for article:*), noFrame (error pages during outages),
 *   mainAttributes ({ name: value } on <main>, e.g. data-ov-view-open for a public item's page; Boost carries them over)
 */
function renderPage(o) {
    const description = fitDescription((o.description || DEFAULT_DESCRIPTION).replace(/\s+/g, ' ').trim().slice(0, 300));
    const canonical = abs(o.canonicalPath || '/');
    const nav = navbarInit(o);
    const foot = footerInit(o);
    const feedLinks = seo.feedLinkTags({ rss: '/feed.xml', atom: '/feed.atom', json: '/feed.json', title: `${SITE_NAME}: newest public spaces` });
    const image = o.ogImage || DEFAULT_OG_IMAGE;

    // shell.page writes the document, the SEO head and ai-summary, the theme-loader, navbar.js/footer.js
    // with the navbar init, the noscript nav and the SSR footer; the rest of the head is this site's own.
    const html = shell.page({
        name: SITE_NAME, service: 'space', lang: 'en',
        title: o.title || `${SITE_NAME} — spaces and static hosting`,
        titleSuffix: o.title ? ` · ${SITE_NAME}` : undefined,
        siteName: SITE_NAME, description, canonical, robots: o.robots || 'index,follow',
        agentLayer: o.agentLayer,
        llms: o.llms,
        type: o.ogType || 'website', image, imageAlt: o.imageAlt,
        jsonLd: o.jsonLd, alternates: o.alternates,
        summary: description, url: canonical, updated: o.modified,
        navbar: nav, home: '/', navLinks: nav.links.map(({ label, href }) => ({ label, href })),
        footer: { service: 'space', variant: 'auto', path: o.canonicalPath, updates: '/updates' },   // full on the front page only (Shared 4.19)
        head: [`<script src="${ovServe.url('kit-web.js')}" defer></script>`,
            o.uploadKit ? `<script src="${ovServe.url('ov-upload.js')}" defer></script>${transferTag()}<script src="${asset('js/deploy-receipt.js')}" defer></script><script src="${asset('js/hosting-upload.js')}" defer></script>` : '',
            o.published ? `<meta property="article:published_time" content="${escapeHtml(o.published)}">` : '',
            o.modified ? `<meta property="article:modified_time" content="${escapeHtml(o.modified)}">` : '',
            // Space's own icon file is the one the tab shows (public/assets/logo.svg, built by
            // scripts/build-icons.js): the shared head would otherwise inline the network's default copy, and the
            // file this site ships would never be the one a person sees.
            appIcon.headTags({ site: 'space', iconBase: '/assets' }).split('\n').filter((line) => !line.startsWith('<link rel="icon"')).join('\n'),
            '<link rel="icon" type="image/svg+xml" href="/assets/logo.svg">',
            // The shared card is 1200×630; a page's own image carries its own dimensions.
            image === DEFAULT_OG_IMAGE ? '<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">' : '',
            feedLinks,
            ...[...new Set(['kit.css', ...(o.styles || [])])].map((name) => `<link rel="stylesheet" href="${ovServe.url(name)}">`),
            `<link rel="stylesheet" href="${asset('css/space.css')}">`,
            // Page-only stylesheets of this site (the dashboard's hosting.css), after space.css; the home page loads none.
            ...(o.localStyles || []).map((rel) => `<link rel="stylesheet" href="${asset(rel)}">`),
            `<meta name="ov-boost" content="space@${escapeHtml(RELEASE)}">`,
            `<script src="${ovServe.url('boost.js')}" data-main="#main" defer></script>`,
            // The rules that show the picked part of a pick block are written for the page, because there is one per part.
            ...(o.inlineStyles || []).map((css) => `<style>${css}</style>`),
        ].filter(Boolean).join('\n'),
        bodyClass: o.bodyClass,
        bodyAttributes: { 'data-page': o.active || 'page' },
        body: `<div id="navbar-mount"></div>
<main id="main" class="page"${Object.entries(o.mainAttributes || {}).filter(([k, v]) => /^data-[a-z0-9-]+$/.test(k) && v != null && v !== '').map(([k, v]) => ` ${k}="${escapeHtml(String(v))}"`).join('')}>
${o.body || ''}
</main>
<script>
window.__OV_PAGE = ${JSON.stringify({ navbar: nav, footer: foot }).replace(/</g, '\\u003c')};
document.addEventListener('DOMContentLoaded', function () {
  try { if (window.OpenVibeFooter) OpenVibeFooter.init(window.__OV_PAGE.footer); } catch (e) { /* the SSR footer stays */ }
});
</script>`,
    });
    return html;
}

module.exports = { renderPage, asset, assetVersion, abs, setRelease, escapeHtml, SITE_NAME, DEFAULT_DESCRIPTION, DEFAULT_OG_IMAGE, navbarInit };
