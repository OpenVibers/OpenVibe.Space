'use strict';
/**
 * Pages of spaces on openvibe.space: the gallery (/spaces), making one (/spaces/new), your spaces (/spaces/mine), a
 * space's page (/spaces/:slug), its editor (/spaces/:slug/edit) and the sign-in a visitor approves (/spaces/:slug/connect).
 * Plain template strings, every value escaped; the editor's behaviour is public/js/space-editor.js.
 */
const sc = require('openvibe-shared/showcase');
const kit = require('openvibe-shared/kit');
const sectionIcon = (name) => kit.icon(name, { cls: 'ovk-heading-icon' });
const { renderPage, escapeHtml: esc, asset } = require('../render/layout');

const CAP_TEXT = {
    profile: { icon: 'user', text: 'Know who you are: your username and display name' },
    data: { icon: 'list', text: 'Add things you write to its shared lists, under your name' },
    kv: { icon: 'archive', text: 'Keep your own private data in this space' },
    ai: { icon: 'wand', text: 'Ask OpenVibe AI for you (it counts against your daily AI allowance)' },
};
const caps = (s) => { try { return JSON.parse(s.capabilities || '[]'); } catch { return []; } };
const ago = (ms) => {
    const s = Math.max(1, (Date.now() - Number(ms)) / 1000);
    const u = [[86400 * 365, 'y'], [86400 * 30, 'mo'], [86400, 'd'], [3600, 'h'], [60, 'm']].find(([n]) => s >= n);
    return u ? `${Math.floor(s / u[0])}${u[1]} ago` : 'just now';
};

function page(o) {
    return renderPage({
        title: o.title, description: o.description, canonicalPath: o.path, robots: o.robots || 'index,follow',
        active: 'spaces', styles: [...new Set(['kit.css', ...(o.showcase ? [sc.STYLESHEET] : []), ...(o.styles || [])])], localStyles: ['css/spaces.css'], body: o.body, jsonLd: o.jsonLd,
        mainAttributes: o.mainAttributes,
    });
}

const signInHref = (next) => `/auth/login?next=${encodeURIComponent(next)}`;
const capList = (list) => `<ul class="sp-caps">${list.filter((c) => CAP_TEXT[c]).map((c) => `<li><i class="ovg-fill" data-ov-icon="${CAP_TEXT[c].icon}" aria-hidden="true"></i> ${esc(CAP_TEXT[c].text)}</li>`).join('')}</ul>`;

function ownerLabel(space, fallback = 'the author') {
    const handle = space.owner_username;
    const label = space.owner_name;
    return (handle && label && label.toLowerCase() === handle.toLowerCase()) ? label
        : handle ? '@' + handle : fallback;
}

/**
 * Views (the owner, 12-25: "add the views feature to everything else"): OpenVibe.Media counts a space under one ref,
 * space:space:<id>, the type and id this site's feed hands Network, so the gallery, its page and Network's feed count
 * the same thing. Only a published public space: a draft, an unlisted or shared one, one withdrawn or taken down is
 * not counted and shows no number. openvibe-shared's ov-views.js (loaded by the navbar) does the counting and the eye.
 */
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const viewRef = (s) => `space:space:${s.id}`;
const viewCreator = (s) => (SUBJECT.test(s.owner_subject || '') ? s.owner_subject : '');
const countsViews = (s, live) => Boolean(live && s.id && s.status === 'active' && s.visibility === 'public');
const viewAttrs = (s) => ` data-ov-view="${esc(viewRef(s))}"${viewCreator(s) ? ` data-ov-view-creator="${esc(viewCreator(s))}"` : ''}`;

function card(s, { mine = false } = {}) {
    const live = Boolean(s.site_id);
    const counted = !mine && countsViews(s, live);
    return `<article class="sp-card"${counted ? viewAttrs(s) : ''}>
  <a class="sp-card-main" href="/spaces/${esc(s.slug)}">
    <span class="sp-card-badge ${live ? 'is-live' : ''}">${live ? (s.visibility === 'unlisted' ? 'Unlisted' : 'Published') : 'Draft'}</span>
    <h3>${esc(s.name)}</h3>
    <p>${esc(s.description || 'No description yet.')}</p>
  </a>
  <footer><span>${mine ? `edited ${esc(ago(s.updated_at))}` : `by ${esc(ownerLabel(s, 'someone'))}`}${counted ? '<span class="sp-views" data-ov-view-count></span>' : ''}</span>${s.forks ? `<span><i class="ovg-fill" data-ov-icon="branch" aria-hidden="true"></i> ${Number(s.forks)}</span>` : ''}</footer>
</article>`;
}

function templateCards(templates, { viewer, csrf, compact = false }) {
    return `<div class="sp-templates ${compact ? 'is-compact' : ''}">${templates.map((t) => `<div class="sp-template" style="--tpl:${esc(t.accent)}">
  <span class="sp-template-icon"><i class="ovg-fill" data-ov-icon="${esc(t.icon)}" aria-hidden="true"></i></span>
  <h3>${esc(t.name)}</h3><p>${esc(t.description)}</p>
  ${viewer ? `<form method="post" action="/spaces/new"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="template" value="${esc(t.id)}"><button class="sp-btn">Start from ${esc(t.name)}</button></form>`
        : `<a class="sp-btn" href="${signInHref('/spaces/new')}">Sign in to start</a>`}
</div>`).join('')}</div>`;
}

function galleryPage({ viewer, spaces, templates, q, sort, csrf }) {
    const makeHref = viewer ? '/spaces/new' : signInHref('/spaces/new');
    const makeLabel = viewer ? 'Make a space' : 'Sign in to make a space';
    const hero = sc.hero({ pageHead: { icon: 'home' },
        title: 'Make a space.',
        accent: 'An app on your OpenVibe account.',
        lede: 'Describe it and OpenVibe AI builds it, or start from a template and change anything in the editor. Spaces sign visitors in with OpenVibe, keep shared lists and private data, talk to OpenVibe AI and run their own server code.',
        actions: [
            { label: makeLabel, href: makeHref, primary: true, icon: 'ov:ai' },
            ...(viewer ? [{ label: 'Your spaces', href: '/spaces/mine', icon: 'ov:space' }] : []),
        ],
    });
    const list = spaces.length ? `<div class="sp-grid">${spaces.map((s) => card(s)).join('')}</div>`
        : kit.empty({ icon: 'grid', text: q ? `No published space matches “${q}”.` : 'Published spaces appear here. Start one from a template below and run it in the editor right away.', action: q ? { href: '/spaces', label: 'Clear search', icon: 'search' } : { href: makeHref, label: makeLabel, icon: 'plus' } });
    const body = `<section class="sp-section sp-gallery-first" aria-labelledby="sp-gallery">
  <div class="sp-head">
    <h1 id="sp-gallery" class="ovk-titled">${sectionIcon('members')}<span class="sp-heading-label">Spaces people made</span></h1>
    <form class="sp-search" method="get" action="/spaces" role="search">
      <input name="q" value="${esc(q || '')}" placeholder="Search spaces" aria-label="Search spaces" maxlength="80" data-ov-trending="off">
      <select name="sort" aria-label="Sort"><option value="new"${sort !== 'popular' ? ' selected' : ''}>Newest</option><option value="popular"${sort === 'popular' ? ' selected' : ''}>Most forked</option></select>
      <button class="sp-btn sp-btn-quiet">Search</button>
    </form>
  </div>
  <p class="sp-make-secondary">Made an app? <a class="sp-btn sp-btn-quiet" href="${makeHref}">${makeLabel}</a> <span class="sp-muted">A small app on your OpenVibe account: describe it and OpenVibe AI builds it, or start from a template.</span></p>
  ${list}
</section>
<section class="sp-section" aria-labelledby="sp-starters">
  <div class="sp-head"><h2 id="sp-starters" class="ovk-titled">${sectionIcon('grid')}<span class="sp-heading-label">Start from a template</span></h2><p>Each one is a working app you can change line by line.</p></div>
  ${templateCards(templates, { viewer, csrf })}
</section>
<section class="sp-section sp-how" aria-labelledby="sp-how">
  <h2 id="sp-how" class="ovk-titled">${sectionIcon('members')}<span class="sp-heading-label">What a space can do</span></h2>
  <div class="sp-how-grid">
    <div><i class="ovg-fill" data-ov-icon="enter" aria-hidden="true"></i><h3>Sign in with OpenVibe</h3><p>Visitors sign in with their OpenVibe account and approve what the space may do, once.</p></div>
    <div><i class="ovg-fill" data-ov-icon="list" aria-hidden="true"></i><h3>Shared lists</h3><p>Guestbooks, polls, leaderboards: things visitors add, under their name, that everyone can read.</p></div>
    <div><i class="ovg-fill" data-ov-icon="archive" aria-hidden="true"></i><h3>Private storage</h3><p>Each visitor's own data in your space: to-dos, saves, settings.</p></div>
    <div><i class="ovg-fill" data-ov-icon="wand" aria-hidden="true"></i><h3>OpenVibe AI</h3><p>Give your space an AI with your own instructions; it answers your visitors.</p></div>
  </div>
  <p class="sp-note">Spaces are plain HTML, CSS and JavaScript with the space SDK (<code>/_openvibe/sdk.js</code>). The AI builder, the editor and the preview work for everyone signed in. Publishing a space at its own address opens together with OpenVibe.Space's public hosting.</p>
</section>`;
    return page({ title: 'Spaces: Small Web Apps Anyone Can Make', description: 'Make a space: a small app on your OpenVibe account — built with OpenVibe AI, started from a template, or made by hand in the editor — with sign-in, shared lists and private storage.', path: '/spaces', showcase: true, styles: ['kit.css'], body });
}

/**
 * Who builds it (2026-11-15, the owner on this page: "should fully use tools like codes or actor, depending on the user
 * selection"): your Actor (it writes the space's files with its tools), a quick build (OpenVibe AI, about a minute),
 * or Codes (a full project with its own repository, then published here). Cards that are radios; no script.
 */
function builderChoice({ agentOn, aiOn, builder }) {
    const opts = [
        agentOn ? ['actor', 'Your Actor', 'Builds it step by step with its tools; you watch it work.', 'spark'] : null,
        aiOn ? ['quick', 'Quick build', 'OpenVibe AI makes it in about a minute.', 'wand'] : null,
        ['codes', 'Codes', 'A full project with its own repository, for bigger apps.', 'code'],
    ].filter(Boolean);
    const pick = opts.some(([id]) => id === builder) ? builder : opts[0][0];
    return `<fieldset class="sp-builders"><legend>Who builds it</legend>${opts.map(([id, t, d, ic]) => `<label class="sp-builder"><input type="radio" name="builder" value="${id}"${id === pick ? ' checked' : ''}><i class="ovg-fill" data-ov-icon="${ic}" aria-hidden="true"></i><span><b>${t}</b><small>${d}</small></span></label>`).join('')}</fieldset>`;
}

// A description handed over from another OpenVibe site: say so, and put the Build button one press away.
const handedOver = (from, prompt) => (prompt && from === 'codes'
    ? '<p class="sp-handover" role="status"><i class="ovg-fill" data-ov-icon="code" aria-hidden="true"></i> From OpenVibe Codes: check what you wrote, then press Build it.</p>'
    : '');

function newPage({ viewer, templates, csrf, error, prompt, aiOn, buildsLeft, pick = null, from = null, agentOn = false, builder = '' }) {
    const picked = pick ? `<section class="sp-pick" style="--tpl:${esc(pick.accent)}" aria-labelledby="sp-pick-h">
  <span class="sp-template-icon"><i class="ovg-fill" data-ov-icon="${esc(pick.icon)}" aria-hidden="true"></i></span>
  <div class="sp-pick-text"><p class="eyebrow">The template you picked</p><h2 id="sp-pick-h" class="ovk-titled">${sectionIcon('grid')}<span class="sp-heading-label">${esc(pick.name)}</span></h2><p>${esc(pick.description)}</p></div>
  <form method="post" action="/spaces/new"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="template" value="${esc(pick.id)}"><button class="sp-btn">Start from ${esc(pick.name)}</button></form>
</section>` : '';
    const body = `<div class="sp-wrap">
  ${kit.pageHead({ title: `${pick ? 'Make it yours' : 'What do you want to make?'}`, icon: 'home', back: { href: '/', label: 'Home' } })}
  ${error ? `<p class="sp-flash is-bad" role="alert">${esc(error)}</p>` : ''}
  ${picked}
  ${handedOver(from, prompt)}
  <form class="sp-ai-form" method="post" action="/spaces/new">
    <input type="hidden" name="csrf" value="${esc(csrf)}">
    <label for="sp-prompt" class="sp-sr">Describe it</label>
    <div class="sp-box"><textarea id="sp-prompt" name="prompt" rows="3" maxlength="4000" placeholder="A trivia quiz about 90s cartoons with a leaderboard…">${esc(prompt || '')}</textarea></div>
    <div class="sp-ideas" aria-label="Ideas">${['A daily mood check-in with a shared chart', 'A pixel art board everyone can paint on', 'A recipe idea generator that asks what is in my fridge', 'A study flashcard deck I can quiz myself with'].map((i) => `<button type="button" class="sp-chip" data-idea="${esc(i)}">${esc(i)}</button>`).join('')}</div>
    ${builderChoice({ agentOn, aiOn, builder })}
    <div class="sp-go-row"><button class="sp-btn sp-go"${prompt ? ' autofocus' : ''}><i class="ovg-fill" data-ov-icon="wand" aria-hidden="true"></i> <span data-sp-go>Build it</span></button>
      <span class="sp-muted">${aiOn || agentOn ? `${Number(buildsLeft)} builds left today. You can change everything after.` : 'Building here is not available right now: Codes or a template still work.'}</span></div>
  </form>
  <h2 class="ovk-titled sp-subtitle">${sectionIcon('grid')}<span class="sp-heading-label">Or start from a template</span></h2>
  ${templateCards(templates, { viewer, csrf, compact: true })}
</div>
<script>(function () { var go = document.querySelector('[data-sp-go]'); var say = function () { var c = document.querySelector('input[name=builder]:checked'); if (go) go.textContent = c && c.value === 'codes' ? 'Continue in Codes' : 'Build it'; }; document.querySelectorAll('input[name=builder]').forEach(function (r) { r.addEventListener('change', say); }); say(); })();
document.querySelectorAll('.sp-chip').forEach(function (b) { b.addEventListener('click', function () { var t = document.getElementById('sp-prompt'); t.value = b.getAttribute('data-idea'); t.focus(); }); });</script>`;
    return page({ title: 'New space', path: '/spaces/new', robots: 'noindex,nofollow', body });
}

/**
 * Your limits on Your spaces (plan 07 ID-03): the spaces you own of the number you may own, today's AI builds and your
 * own standing's name. Only ever the viewer's own room (spaces.roomOf); nothing here names anyone else's.
 */
function roomCard(room, { aiOn = true } = {}) {
    if (!room) return '';
    const { spaces, aiBuilds } = room;
    const left = Math.max(0, aiBuilds.max - aiBuilds.used);
    const row = (label, value, meter) => `<div><dt>${esc(label)}</dt><dd><span>${value}</span>${meter}</dd></div>`;
    const rows = [
        row('Spaces', `<strong>${spaces.used}</strong> of ${spaces.max}`,
            kit.meter({ value: spaces.used, max: spaces.max, tone: 'auto', label: 'Spaces you own', text: `${spaces.used} of ${spaces.max}` })),
        aiOn ? row('AI builds left today', `<strong>${left}</strong> of ${aiBuilds.max}`,
            kit.meter({ value: aiBuilds.used, max: aiBuilds.max, tone: 'auto', label: 'AI builds used today', text: `${aiBuilds.used} of ${aiBuilds.max} used` }))
            : row('AI builds', 'Not available here right now', ''),
    ].join('');
    return `<section class="sp-room" aria-labelledby="sp-room-title">
    <h2 id="sp-room-title" class="ovk-titled sp-room-title">${sectionIcon('gauge')}<span class="sp-heading-label">Your limits</span></h2>
    <dl class="sp-room-list">${rows}</dl>
    <p class="sp-muted">${room.standing ? `Your standing: <b>${esc(room.standing)}</b>. ` : ''}The number of spaces you may have grows with your standing on OpenVibe. AI builds are the same for everyone and start again each day at midnight UTC.</p>
  </section>`;
}

function minePage({ spaces, shareDefault = 'public', csrf = '', room = null, aiOn = true }) {
    const body = `<div class="sp-wrap">
  <div class="sp-head">${kit.pageHead({ title: `Your spaces`, icon: 'home', back: { href: '/', label: 'Home' } })}<a class="sp-btn" href="/spaces/new"><i class="ovg-fill" data-ov-icon="plus" aria-hidden="true"></i> New space</a></div>
  ${roomCard(room, { aiOn })}
  <form method="post" action="/spaces/mine/share-default"><input type="hidden" name="csrf" value="${esc(csrf)}">
    <label>New published spaces <select name="audience"><option value="public"${shareDefault === 'public' ? ' selected' : ''}>Everyone</option><option value="link"${shareDefault === 'link' ? ' selected' : ''}>Anyone with the link</option></select></label>
    <label><input type="checkbox" name="apply" value="1"> Apply to all my published spaces</label>
    <button class="sp-btn sp-btn-quiet" type="submit">Save default</button><p class="sp-muted">Drafts stay Only me until you share or publish them.</p>
  </form>
  ${spaces.length ? `<div class="sp-grid">${spaces.map((s) => card(s, { mine: true })).join('')}</div>` : '<p class="sp-empty">You have not made a space yet. <a href="/spaces/new">Make your first one</a>: describe it, or start from a template.</p>'}
</div>`;
    return page({ title: 'Your spaces', path: '/spaces/mine', robots: 'noindex,nofollow', styles: room ? ['kit-data.css'] : [], body });
}

/**
 * The page a person who is not on the list sees (design 2026-11-06): the audience, never the space's
 * name, description or files. OVShare.gate offers "Ask for access" when signed in.
 */
function sharedGate({ id, signedInAs = null, signInUrl = '/auth/login' }) {
    const body = `<div class="sp-wrap">
  <p class="eyebrow">A space on OpenVibe.Space</p>
  ${kit.pageHead({ title: `This is shared with specific people.`, icon: 'home', back: { href: '/', label: 'Home' } })}
  <div id="share-gate" data-ov-share-gate data-kind="space" data-id="${esc(String(id))}" data-signed-in-as="${esc(signedInAs || '')}" data-sign-in-url="${esc(signInUrl)}">
    <p class="sp-muted">This space is shared with specific people on OpenVibe.Space.</p>
    <p><a class="sp-btn" href="${esc(signInUrl)}">Sign in</a></p>
  </div>
  <link rel="stylesheet" href="/shared/ov-share.css">
  <script src="/shared/ov-share.js" defer></script>
</div>`;
    return page({ title: 'A space on OpenVibe.Space', description: 'A space shared with specific people on OpenVibe.Space.', path: '/spaces', robots: 'noindex,nofollow', body });
}

function authorOf(space) {
    const label = esc(ownerLabel(space));
    return SUBJECT.test(space.owner_subject || '')
        ? `<a href="https://openvibe.network/u/${esc(space.owner_subject)}">${label}</a>`
        : label;
}

/**
 * live: spaces.publication(space).live, the caller's answer (a space whose site is removed, taken down or has no
 * revision has a site_id but nothing to open: no Open, no frame, no address to share). takenDown: staff hold it.
 */
function spacePage({ viewer, space, owner, url, csrf, forkedFrom, canFork = false, live = false, takenDown = false }) {
    const withdrawn = !live && Boolean(space.site_id);
    const counted = countsViews(space, live);
    const share = kit.share({ title: space.name, url: live && url ? url : null, text: space.description || '', kind: 'space', id: space.id });
    const actions = [
        live ? `<a class="sp-btn" href="${esc(url)}" rel="noopener"><i class="ovg-fill" data-ov-icon="open" aria-hidden="true"></i> Open</a>` : '', share,
        owner ? `<a class="sp-btn ${live ? 'sp-btn-quiet' : ''}" href="/spaces/${esc(space.slug)}/edit"><i class="ovg-fill" data-ov-icon="pencil" aria-hidden="true"></i> Edit</a>` : '',
        // Only a live space, or the maker's own, can be forked: the caller asks spaces.canFork, the rule the fork itself applies.
        !canFork ? '' : viewer ? `<form method="post" action="/spaces/${esc(space.slug)}/fork"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="sp-btn sp-btn-quiet"><i class="ovg-fill" data-ov-icon="branch" aria-hidden="true"></i> Fork</button></form>`
            : `<a class="sp-btn sp-btn-quiet" href="${signInHref(`/spaces/${space.slug}`)}"><i class="ovg-fill" data-ov-icon="branch" aria-hidden="true"></i> Sign in to fork</a>`,
    ].join('');
    const body = `<div class="sp-wrap">
  <p class="eyebrow">${live || withdrawn ? 'Space' : 'Draft space'}</p>
  <div class="sp-head">${kit.pageHead({ title: `${space.name}`, icon: 'home', back: { href: '/', label: 'Home' } })}<div class="sp-actions">${actions}</div></div>
  <p class="sp-lede">${esc(space.description || 'No description yet.')}</p>
  <p class="sp-muted">by ${authorOf(space)}${counted ? `<span class="sp-views" data-ov-view-count="${esc(viewRef(space))}"></span>` : ''}${forkedFrom ? ` · forked from <a href="/spaces/${esc(forkedFrom.slug)}">${esc(forkedFrom.name)}</a>` : ''}${space.forks ? ` · ${Number(space.forks)} fork${space.forks === 1 ? '' : 's'}` : ''}${live ? ` · <a href="${esc(url)}">${esc(url.replace(/^https?:\/\//, ''))}</a>` : ''}</p>
  ${live ? `<div class="sp-frame"><iframe src="${esc(url)}" title="${esc(space.name)}" loading="lazy" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-top-navigation-by-user-activation"></iframe></div>`
        : takenDown ? `<p class="sp-flash">This space is unavailable: OpenVibe.Space staff took it down after a report.</p>`
        : withdrawn ? `<p class="sp-flash">This space is not online right now.</p>`
        : `<p class="sp-flash">This space is a draft: only its maker can open it, in the editor.</p>`}
  <h2 class="ovk-titled sp-subtitle">${sectionIcon('members')}<span class="sp-heading-label">What it can do when you sign in</span></h2>
  ${capList(caps(space)) || '<p class="sp-muted">Nothing: it does not use your account.</p>'}
</div>`;
    return page({
        // Neutral provenance: a space may come from a template, the editor or the AI builder, and the row does
        // not record which — so the title/description never claim AI authorship. The name (at most 40 chars)
        // plus this suffix always fits the 60-char title budget with the suffix intact.
        title: `${space.name} on OpenVibe.Space`, description: space.description || (live ? `${space.name}: a web app on OpenVibe.Space by ${ownerLabel(space)}. Open it live in your browser.` : `${space.name}: a space on OpenVibe.Space by ${ownerLabel(space)}.`), path: `/spaces/${space.slug}`,
        styles: ['kit.css'], robots: live && space.visibility === 'public' ? 'index,follow' : 'noindex,nofollow', body,
        // The page that shows it says so (openvibe-shared 4.532.0): opened once, also after a Boost move, stopped when left.
        mainAttributes: counted ? { 'data-ov-view-open': viewRef(space), 'data-ov-view-creator': viewCreator(space) } : undefined,
        jsonLd: live ? { '@context': 'https://schema.org', '@type': 'WebApplication', name: space.name, url, description: space.description || undefined, applicationCategory: 'WebApplication', author: { '@type': 'Person', name: ownerLabel(space) } } : undefined,
    });
}

/** A published space's schedules and how each last ran (schedules.json; plan §AD.15). */
function schedulesHtml(runs) {
    if (!Array.isArray(runs) || !runs.length) return '';
    const every = (s) => (s % 86400 === 0 ? `${s / 86400} d` : s % 3600 === 0 ? `${s / 3600} h` : `${Math.round(s / 60)} min`);
    const when = (r) => (/^on /.test(r.trigger || '') ? r.trigger : `every ${every(r.every_s)}`);
    const row = (r) => `<li class="sp-ed-sched-${r.last_status === 'ok' ? 'ok' : 'err'}"><b>${esc(r.function)}</b><span class="sp-muted">${esc(when(r))}</span>`
        + `<span>${r.last_run_at ? `<time datetime="${esc(r.last_run_at)}">${esc(r.last_run_at.slice(0, 16).replace('T', ' '))} UTC</time> · ${r.last_status === 'ok' ? 'ok' : 'failed'} · ${esc(String(r.last_ms || 0))} ms` : 'not run yet'}</span>`
        + `${r.last_error ? `<code>${esc(r.last_error)}</code>` : ''}</li>`;
    return `<details class="sp-ed-fnlog sp-ed-sched" id="ed-schedules"><summary><i class="ovg-fill" data-ov-icon="clock" aria-hidden="true"></i> Schedules and events <span class="sp-muted">${runs.length} · schedules.json, events.json</span></summary><ol>${runs.map(row).join('')}</ol></details>`;
}

/** What the space keeps (ov.store), each fact with when it changed and Forget (plan §AD.15: memory you can see). */
function memoryHtml(facts) {
    if (!Array.isArray(facts) || !facts.length) return '';
    const shown = (v) => { const t = typeof v === 'string' ? v : JSON.stringify(v); return t.length > 160 ? `${t.slice(0, 159)}…` : t; };
    const row = (m) => `<li><b>${esc(m.key)}</b><code>${esc(shown(m.value))}</code><span class="sp-muted">${m.updated_at ? esc(m.updated_at.slice(0, 16).replace('T', ' ')) + ' UTC' : ''}</span>`
        + `<button type="button" class="sp-btn sp-btn-quiet sp-btn-sm" data-forget="${esc(m.key)}">Forget</button></li>`;
    return `<details class="sp-ed-fnlog sp-ed-memory" id="ed-memory"><summary><i class="ovg-fill" data-ov-icon="brain" aria-hidden="true"></i> Memory <span class="sp-muted">${facts.length} · what the space keeps</span></summary>`
        + `<ol>${facts.map(row).join('')}</ol><p class="sp-ed-memory-all"><button type="button" class="sp-btn sp-btn-quiet sp-btn-sm" data-forget-all>Forget everything</button></p></details>`;
}

/** Every change as a version: when, who or what, what it changed, and Restore (plan §AD.15: see, compare and undo). */
function versionsHtml(list) {
    if (!Array.isArray(list) || list.length < 2) return '';
    const WHO = { editor: 'saved', ai: 'OpenVibe AI', agent: 'your agent', restore: 'restored', created: 'created', copy: 'copied', official: 'updated' };
    const paths = (c) => [...c.added.map((p) => `+ ${p}`), ...c.changed.map((p) => `~ ${p}`), ...c.removed.map((p) => `− ${p}`)];
    const row = (v, i) => `<li data-n="${esc(String(v.n))}" data-at="${esc(v.at)}" data-who="${esc(WHO[v.source] || v.source)}"><b>#${esc(String(v.n))}</b><span>${esc(WHO[v.source] || v.source)}${v.by && v.source !== 'ai' ? ` · ${esc(v.by)}` : ''}</span>`
        + `<time class="sp-muted" datetime="${esc(v.at)}">${esc(v.at.slice(0, 16).replace('T', ' '))} UTC</time>`
        + (i === 0 ? '<span class="sp-muted">now</span>' : `<button type="button" class="sp-btn sp-btn-quiet sp-btn-sm" data-view="${esc(String(v.n))}">View</button><button type="button" class="sp-btn sp-btn-quiet sp-btn-sm" data-restore="${esc(String(v.n))}">Restore</button>`)
        + `${v.note ? `<small>${esc(v.note)}</small>` : ''}<code>${esc(paths(v.changes).join('  ') || 'no file changes')}</code></li>`;
    return `<details class="sp-ed-fnlog sp-ed-versions" id="ed-versions"><summary><i class="ovg-fill" data-ov-icon="history" aria-hidden="true"></i> Versions <span class="sp-muted">${list.length} · every change, undoable</span></summary><ol>${list.map(row).join('')}</ol></details>`;
}

/** An agent's change waiting for the maker's OK (plan §AD.15): what it would do, Apply and Discard. */
function proposalsHtml(list) {
    if (!Array.isArray(list) || !list.length) return '';
    const paths = (c) => [...c.added.map((p) => `+ ${p}`), ...c.changed.map((p) => `~ ${p}`), ...c.removed.map((p) => `− ${p}`)];
    const row = (x) => `<li data-proposal="${esc(String(x.id))}"><b>${esc(x.by || 'Your agent')}</b><time class="sp-muted" datetime="${esc(x.at)}">${esc(x.at.slice(0, 16).replace('T', ' '))} UTC</time>`
        + `${x.note ? `<small>${esc(x.note)}</small>` : ''}<code>${esc(paths(x.changes).join('  ') || 'no file changes')}</code>`
        + `<span class="sp-ed-prop-acts"><button type="button" class="sp-btn sp-btn-sm" data-apply="${esc(String(x.id))}">Apply</button><button type="button" class="sp-btn sp-btn-quiet sp-btn-sm" data-discard="${esc(String(x.id))}">Discard</button></span></li>`;
    return `<details class="sp-ed-fnlog sp-ed-props" id="ed-proposals" open><summary><i class="ovg-fill" data-ov-icon="robot" aria-hidden="true"></i> Waiting for your OK <span class="sp-muted">${list.length} · your agent's change${list.length === 1 ? '' : 's'}</span></summary><ol>${list.map(row).join('')}</ol></details>`;
}

function editorPage({ space, files, csrf, canPublish, url, aiOn, buildsLeft, templates, guest = null, schedules = null, memory = null, versions = null, proposals = null, live = null }) {
    const boot = {
        space: { id: space.id, slug: space.slug, name: space.name, description: space.description, instructions: space.instructions, capabilities: caps(space), visibility: space.visibility, embeddable: space.embeddable === true, agent_review: space.agent_review === true, published: Boolean(space.site_id), url, building: Boolean(space.building_run_id), building_prompt: space.building_prompt || '' },
        files, csrf, canPublish, aiOn, buildsLeft, templates: templates.map((t) => ({ id: t.id, name: t.name })),
        // Where the editor's calls go: a guest draft is edited by its id (its address is a secret link), an
        // owned space by its slug. A guest carries its secret with every call.
        base: `/spaces/${guest ? space.id : space.slug}`,
        guest: guest ? { id: space.id, key: guest.key } : null,
        // The task of the person's own agent that builds this space (plan 2026-10-22 §Z, stage Z1): the editor
        // opens the Dock at it and follows it until it ends.
        agent: space.agent_task_id ? { task: space.agent_task_id, state: space.agent_task_state || 'running' } : null,
        // A published space: whether its own address served it when the page was made (server/spaces/live-at.js).
        live: live && live.url ? { live: live.live === true, url: live.url } : null,
    };
    // The claim (openvibe.website, plan 5.9): a signed-in person who holds the secret keeps the draft.
    const claim = guest ? (guest.signedIn
        ? `<form method="post" action="/spaces/${esc(guest.id)}/claim"><input type="hidden" name="key" value="${esc(guest.key)}"><input type="hidden" name="csrf" value="${esc(guest.claimCsrf || '')}"><button class="sp-btn" type="submit"><i class="ovg-fill" data-ov-icon="book" aria-hidden="true"></i> Keep this site</button></form>`
        : `<p class="sp-muted">This draft is yours until you sign in. <a class="sp-btn sp-btn-quiet" href="${esc(`/auth/login?next=${encodeURIComponent(`/spaces/${guest.id}/edit?key=${guest.key}`)}`)}">Sign in to keep it</a></p>`) : '';
    const body = `<div class="sp-editor" id="sp-editor" data-view="preview">
  <header class="sp-ed-bar">
    <a class="sp-ed-back" href="${guest ? '/spaces/guest' : `/spaces/${esc(space.slug)}`}" aria-label="Back"><i class="ovg-fill" data-ov-icon="arrow-left" aria-hidden="true"></i></a>
    <h1 class="sp-ed-name" id="ed-name">${esc(space.name)}</h1>
    <span class="sp-ed-status" id="ed-status" role="status"></span>
    <div class="sp-ed-actions">
      <button class="sp-btn sp-btn-quiet" id="ed-settings" type="button"><i class="ovg-fill" data-ov-icon="sliders" aria-hidden="true"></i> Settings</button>
      <button class="sp-btn sp-btn-quiet" id="ed-save" type="button"><i class="ovg-fill" data-ov-icon="save" aria-hidden="true"></i> Save</button>
      ${guest ? '' : `<button class="sp-btn" id="ed-publish" type="button"><i class="ovg-fill" data-ov-icon="globe" aria-hidden="true"></i> ${space.site_id ? 'Update' : 'Publish'}</button>`}
    </div>
  </header>
  ${claim ? `<div class="sp-ed-claim"><p><strong>Keep this site</strong> — sign in and it becomes yours, with an address of its own.</p>${claim}</div>` : ''}
  <div class="sp-ed-ai">
    <form id="ed-ai-form"><label class="sr-only" for="ed-ai">Ask OpenVibe AI to change this space</label>
      <i class="ovg-fill" data-ov-icon="wand" aria-hidden="true"></i>
      <input id="ed-ai" maxlength="4000" autocomplete="off" placeholder="${aiOn ? 'Ask AI to change it: “make the buttons bigger and add a dark mode toggle”' : 'OpenVibe AI is not available right now'}" ${aiOn ? '' : 'disabled'}>
      <button class="sp-btn" ${aiOn ? '' : 'disabled'}>Change</button></form>
    <div class="sp-ed-agent" id="ed-agent" role="status" aria-live="polite" data-state="running" hidden>
      <span class="sp-ed-agent-dot" aria-hidden="true"></span>
      <span class="sp-ed-agent-words"><b id="ed-agent-title">Your agent is building this</b> <span class="sp-muted" id="ed-agent-text"></span></span>
      <button class="sp-btn sp-btn-quiet sp-btn-sm" id="ed-agent-open" type="button"><i class="ovg-fill" data-ov-icon="steps" aria-hidden="true"></i> <span id="ed-agent-open-label">Watch in your Dock</span></button>
      <button class="sp-ed-agent-x" id="ed-agent-x" type="button" aria-label="Hide" hidden>×</button>
    </div>
  </div>
  <div class="sp-ed-switch" role="tablist" aria-label="Show"><button type="button" role="tab" data-view="preview" aria-selected="true"><i class="ovg-fill" data-ov-icon="eye" aria-hidden="true"></i> Preview</button><button type="button" role="tab" data-view="code" aria-selected="false"><i class="ovg-fill" data-ov-icon="code" aria-hidden="true"></i> Code</button></div>
  <div class="sp-ed-main">
    <section class="sp-ed-code" aria-label="Files">
      <div class="sp-ed-tabs" data-ovk-scroll id="ed-tabs" role="tablist"></div>
      <textarea id="ed-code" spellcheck="false" aria-label="File contents"></textarea>
    </section>
    <section class="sp-ed-preview" aria-label="Preview">
      <div class="sp-ed-preview-bar"><span><i class="ovg-fill" data-ov-icon="eye" aria-hidden="true"></i> Preview <span class="sp-muted">(runs as you)</span></span><button class="sp-btn sp-btn-quiet sp-btn-sm" id="ed-run" type="button"><i class="ovg-fill" data-ov-icon="retry" aria-hidden="true"></i> Run</button></div>
      <iframe id="ed-frame" title="Preview of the space" sandbox="allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock"></iframe>
      <details class="sp-ed-fnlog" id="ed-fnlog" hidden><summary><i class="ovg-fill" data-ov-icon="terminal" aria-hidden="true"></i> Function log <span class="sp-muted" id="ed-fnlog-last"></span></summary><ol id="ed-fnlog-list"></ol></details>${proposalsHtml(proposals)}${schedulesHtml(schedules)}${memoryHtml(memory)}${versionsHtml(versions)}
    </section>
  </div>
  <div class="sp-ed-building" id="ed-building" hidden><div><i class="ovg-fill" data-ov-icon="busy" data-ovg="busy" aria-hidden="true"></i><h2 id="ed-building-title" class="ovk-titled">${sectionIcon('grid')}<span class="sp-heading-label">OpenVibe AI is building…</span></h2><p id="ed-building-text"></p><p class="sp-muted">This usually takes under a minute or two. You can leave and come back.</p></div></div>
  <dialog class="sp-ed-dialog" id="ed-dialog">
    <form method="dialog" id="ed-settings-form">
      <h2 class="ovk-titled">${sectionIcon('grid')}<span class="sp-heading-label">Settings</span></h2>
      <label>Name<input name="name" maxlength="40" required></label>
      <label>Description<textarea name="description" rows="2" maxlength="400" placeholder="What it does, for the gallery"></textarea></label>
      <label>Its AI's instructions<textarea name="instructions" rows="4" maxlength="4000" placeholder="Who the space's AI is and how it answers (used by OV.ai.ask)"></textarea></label>
      ${guest ? '' : `<fieldset><legend>What it may ask visitors for</legend>
        <label class="sp-check"><input type="checkbox" name="cap" value="profile"> Their username</label>
        <label class="sp-check"><input type="checkbox" name="cap" value="data"> Adding to shared lists (OV.items)</label>
        <label class="sp-check"><input type="checkbox" name="cap" value="kv"> Their private storage (OV.kv)</label>
        <label class="sp-check"><input type="checkbox" name="cap" value="ai"> OpenVibe AI for them (OV.ai)</label>
      </fieldset>
      <fieldset><legend>Who can find it</legend>
        <label class="sp-check"><input type="radio" name="visibility" value="public"> Public: in the gallery</label>
        <label class="sp-check"><input type="radio" name="visibility" value="unlisted"> Unlisted: only with its link</label>
      </fieldset>
      <fieldset><legend>Your agent</legend>
        <label class="sp-check"><input type="checkbox" name="agent_review" value="1"> Its changes wait for my OK</label>
      </fieldset>
      <fieldset><legend>Other sites</legend>
        <label class="sp-check"><input type="checkbox" name="embeddable" value="1"> Let any site embed it</label>
        <div class="sp-embed" id="ed-embed" hidden><p class="sp-muted">Paste this where it should show (it works once the space is published):</p>
          <div class="sp-embed-row"><code id="ed-embed-code"></code><button class="sp-btn sp-btn-quiet sp-btn-sm" type="button" id="ed-embed-copy">Copy</button></div></div>
      </fieldset>`}
      <div class="sp-row sp-dialog-actions"><button class="sp-btn" value="save">Save settings</button><button class="sp-btn sp-btn-quiet" value="cancel" formnovalidate>Cancel</button></div>
      <hr>
      <div class="sp-row">${guest ? '' : `<button class="sp-btn sp-btn-quiet sp-btn-sm" id="ed-unpublish" type="button" ${space.site_id ? '' : 'hidden'}>Unpublish</button>`}<button class="sp-btn sp-btn-danger sp-btn-sm" id="ed-delete" type="button">Delete this space</button></div>
    </form>
  </dialog>
</div>
<script type="application/json" id="sp-boot">${JSON.stringify(boot).replace(/</g, '\\u003c')}</script>
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/codemirror.min.css" crossorigin="anonymous" referrerpolicy="no-referrer">
<script src="https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/codemirror.min.js" crossorigin="anonymous" referrerpolicy="no-referrer"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/mode/xml/xml.min.js" crossorigin="anonymous" referrerpolicy="no-referrer"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/mode/javascript/javascript.min.js" crossorigin="anonymous" referrerpolicy="no-referrer"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/mode/css/css.min.js" crossorigin="anonymous" referrerpolicy="no-referrer"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/codemirror/5.65.16/mode/htmlmixed/htmlmixed.min.js" crossorigin="anonymous" referrerpolicy="no-referrer"></script>
<script src="${asset('js/space-editor.js')}" defer></script>`;
    return page({ title: `Edit ${space.name}`, path: guest ? `/spaces/${space.id}/edit` : `/spaces/${space.slug}/edit`, robots: 'noindex,nofollow', body });
}

/**
 * The start page of a guest draft (openvibe.website, plan 5.9): no account, a template or a sentence, and a
 * private link to edit it. Plain forms in the spaces markup; the design is the orchestrator's.
 */
function guestPage({ templates, error, prompt, aiOn, pick = null, from = null }) {
    const picked = pick ? `<section class="sp-pick" style="--tpl:${esc(pick.accent)}" aria-labelledby="sp-pick-h">
  <span class="sp-template-icon"><i class="ovg-fill" data-ov-icon="${esc(pick.icon)}" aria-hidden="true"></i></span>
  <div class="sp-pick-text"><p class="eyebrow">The template you picked</p><h2 id="sp-pick-h" class="ovk-titled">${sectionIcon('grid')}<span class="sp-heading-label">${esc(pick.name)}</span></h2><p>${esc(pick.description)}</p></div>
  <form method="post" action="/spaces/guest"><input type="hidden" name="template" value="${esc(pick.id)}"><button class="sp-btn">Start from ${esc(pick.name)}</button></form>
</section>` : '';
    const cards = templates.map((t) => `<div class="sp-template" style="--tpl:${esc(t.accent)}">
  <span class="sp-template-icon"><i class="ovg-fill" data-ov-icon="${esc(t.icon)}" aria-hidden="true"></i></span>
  <h3>${esc(t.name)}</h3><p>${esc(t.description)}</p>
  <form method="post" action="/spaces/guest"><input type="hidden" name="template" value="${esc(t.id)}"><button class="sp-btn">Start from this</button></form>
</div>`).join('');
    const body = `<div class="sp-wrap">
  ${kit.pageHead({ title: `Make a site.`, icon: 'home', back: { href: '/', label: 'Home' } , lede: `No account needed. Start from a template or describe what you want and OpenVibe AI writes it. You get a private link to edit it; sign in later to keep it.` })}
  ${error ? `<p class="sp-flash is-bad" role="alert">${esc(error)}</p>` : ''}
  ${picked}
  ${handedOver(from, prompt)}
  <form class="sp-ai-form" method="post" action="/spaces/guest">
    <label for="sp-prompt">Describe it and OpenVibe AI builds it</label>
    <textarea id="sp-prompt" name="prompt" rows="4" maxlength="4000" placeholder="A bakery site with today&rsquo;s hours, where to find us and how to order…" ${aiOn ? '' : 'disabled'}>${esc(prompt || '')}</textarea>
    <div class="sp-row"><button class="sp-btn" ${aiOn ? '' : 'disabled'}${prompt && aiOn ? ' autofocus' : ''}><i class="ovg-fill" data-ov-icon="wand" aria-hidden="true"></i> Build it</button>
      <span class="sp-muted">${aiOn ? 'It takes about a minute; you can change everything after.' : 'OpenVibe AI is not available right now; start from a template instead.'}</span></div>
  </form>
  <h2 class="ovk-titled sp-subtitle">${sectionIcon('grid')}<span class="sp-heading-label">Or start from a template</span></h2>
  <div class="sp-templates is-compact">${cards}</div>
</div>`;
    return page({ title: 'Make a site', path: '/spaces/guest', robots: 'noindex,nofollow', body });
}

function connectPage({ viewer, space, csrf, challenge, state, returnPath }) {
    const u = viewer.user || {};
    const body = `<div class="sp-wrap sp-connect">
  <div class="sp-connect-card">
    <p class="eyebrow">Sign in to a space</p>
    ${kit.pageHead({ title: `${space.name}`, icon: 'home', back: { href: '/', label: 'Home' } })}
    <p class="sp-muted">by ${esc(ownerLabel(space))} · ${esc(`${space.slug}`)}.openvibe.website</p>
    <p>Signed in as <strong>${esc(u.display_name || u.username || 'you')}</strong>. If you continue, this space may:</p>
    ${capList(caps(space).length ? caps(space) : ['profile'])}
    <p class="sp-muted">It never sees your password or your OpenVibe session, and the sign-in lasts a day. Spaces are made by people on OpenVibe, not by OpenVibe.</p>
    <form method="post" action="/spaces/${esc(space.slug)}/connect" class="sp-row">
      <input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="challenge" value="${esc(challenge)}">
      <input type="hidden" name="state" value="${esc(state)}"><input type="hidden" name="return" value="${esc(returnPath)}">
      <button class="sp-btn" name="decision" value="allow">Continue</button>
      <button class="sp-btn sp-btn-quiet" name="decision" value="deny">Cancel</button>
    </form>
  </div>
</div>`;
    return page({ title: `Sign in to ${space.name}`, path: `/spaces/${space.slug}/connect`, robots: 'noindex,nofollow', body });
}

/**
 * A gated page's answer on this origin (audit SEO-7): noindex, a canonical to the page itself, and a link
 * to Network sign-in. Never a redirect to sign-in, which handed a crawler openvibe.network's canonical.
 */
function signInPage({ path, next, title = 'Sign in to continue' }) {
    const body = `<div class="sp-wrap">
  ${kit.pageHead({ title: `${title}`, icon: 'home', back: { href: '/', label: 'Home' } , lede: `Spaces are made with your OpenVibe account. Sign in and you come straight back here.` })}
  <p><a class="sp-btn" href="${esc(signInHref(next))}">Sign in with OpenVibe</a></p>
</div>`;
    return page({ title, path, robots: 'noindex,nofollow', body });
}

function errorBody(status, message) {
    return page({ title: status === 404 ? 'Space not found' : 'Spaces', path: '/spaces', robots: 'noindex,nofollow', body: `<div class="sp-wrap"><p class="eyebrow">Error ${Number(status)}</p>${kit.pageHead({ title: `${status === 404 ? 'No such space' : 'That did not work'}`, icon: 'home', back: { href: '/', label: 'Home' } , lede: `${message}` })}<p><a class="sp-btn" href="/spaces">Back to spaces</a></p></div>` });
}

module.exports = { sharedGate, galleryPage, newPage, minePage, spacePage, editorPage, guestPage, connectPage, signInPage, errorBody, CAP_TEXT };
