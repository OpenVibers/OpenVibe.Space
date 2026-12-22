'use strict';
// The Markdown twins of OpenVibe.Space's public pages (openvibe-shared/agent-layer): the home and
// the update log.
//
// A twin is the page's own render, signed out: the same builder, the same data, no personalisation.
// The home takes no viewer at all and the update log renders the shared update log, so neither can
// carry a person's view. A path with no twin answers 404.
const TWIN_PATH_RE = /^\/(?:updates|spaces(?:\/[a-z0-9][a-z0-9-]*)?)?$/;

/** The pages that have a twin (the path, without the query). */
function hasTwin(path) {
    const p = String(path || '/').replace(/\/+$/, '') || '/';
    if (p === '/index') return true;
    return TWIN_PATH_RE.test(p);
}

function createAgentPages({ pages, config, spaces: getSpaces = null }) {
    const spacesRender = require('./spaces/render');
    const templates = require('./spaces/templates');
    async function renderPublicPage(path) {
        if (!hasTwin(path)) return null;
        const p = String(path || '/').replace(/\/+$/, '') || '/';
        if (p === '/' || p === '/index') return { html: pages.homePage() };
        if (p === '/updates') return { html: pages.updatesPage({ config }) };
        const spaces = getSpaces ? getSpaces() : null;
        if (p === '/spaces') {
            if (!spaces) return null;
            const rows = await spaces.gallery({ q: '', sort: 'new' });
            return { html: spacesRender.galleryPage({ viewer: null, spaces: rows, templates: templates.list(), q: '', sort: 'new', csrf: '' }) };
        }
        const m = /^\/spaces\/([a-z0-9][a-z0-9-]*)$/i.exec(p);
        if (m) {
            if (!spaces) return null;
            try {
                const { space } = await spaces.load({ kind: 'anonymous' }, m[1], 'read');
                const pub = await spaces.publication(space);
                if (!pub.live || space.visibility !== 'public') return null;
                return { html: spacesRender.spacePage({ viewer: null, space, owner: false, url: spaces.urlOf(space), csrf: '', forkedFrom: null, live: true, canFork: await spaces.canFork(null, space, pub) }) };
            } catch { return null; }
        }
        return null;
    }

    return { renderPublicPage, hasTwin };
}

module.exports = { createAgentPages, hasTwin, TWIN_PATH_RE };
