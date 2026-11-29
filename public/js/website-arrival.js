/* The Website front door has no cookies or account actions. A Network-signed-in person stays on it (11-29, the owner:
 * "why does openvibe.website just redirect to space"): the page turns to them in place. "Your sites" leads the hero,
 * and every start link makes the site in their account on Space (/spaces/new) instead of a week-long guest draft. */
(function () {
    'use strict';
    if (window.top !== window) return;
    try { if (localStorage.getItem('ov_sso_hint') === 'guest') return; } catch { /* no stored hint */ }
    const SPACE = 'https://openvibe.space';
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    frame.style.cssText = 'position:absolute;width:0;height:0;border:0;opacity:0;pointer-events:none';

    /** A guest start link (/spaces/guest?template=id or #sp-prompt) as the signed-in one: /spaces/new?template=id
     *  through Space's sign-in (a Network session passes straight through; Space's own gate would drop the query). */
    function signedHref(href) {
        let u;
        try { u = new URL(href); } catch { return null; }
        if (u.origin !== SPACE || u.pathname !== '/spaces/guest') return null;
        const id = u.searchParams.get('template');
        const next = `/spaces/new${id ? `?template=${encodeURIComponent(id)}` : ''}`;
        return `${SPACE}/auth/login?next=${encodeURIComponent(next)}`;
    }

    function welcome() {
        document.documentElement.classList.add('wb-signed');
        for (const a of document.querySelectorAll('a[href^="https://openvibe.space/spaces/guest"]')) {
            const next = signedHref(a.href);
            if (next) a.href = next;
        }
        const actions = document.querySelector('.sc-hero-main .sc-actions');
        if (actions && !actions.querySelector('.wb-mine')) {
            const mine = document.createElement('a');
            mine.className = 'sc-btn sc-primary wb-mine';
            mine.href = `${SPACE}/auth/login?next=${encodeURIComponent('/spaces/mine')}`;
            mine.textContent = 'Your sites';
            for (const b of actions.querySelectorAll('.sc-primary')) b.classList.remove('sc-primary');
            actions.prepend(mine);
        }
        const note = document.querySelector('.sc-hero-main .sc-note');
        if (note) note.textContent = 'You are signed in with OpenVibe: what you start here is kept in your account on openvibe.space. Publishing at your own address opens with public hosting.';
    }

    const finish = (signedIn) => {
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        frame.remove();
        if (signedIn) welcome();
    };
    const onMessage = (event) => {
        if (event.origin !== 'https://openvibe.network' || event.source !== frame.contentWindow || event.data?.type !== 'ov-sso') return;
        finish(event.data.signedIn === true);
    };
    window.addEventListener('message', onMessage);
    const timer = setTimeout(() => finish(false), 4000);
    frame.src = `https://openvibe.network/sso/check?origin=${encodeURIComponent(location.origin)}`;
    document.body.appendChild(frame);
})();
