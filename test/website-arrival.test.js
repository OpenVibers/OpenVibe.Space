'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const script = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'website-arrival.js'), 'utf8');

/** A tiny page: the hero's two actions and note, two template links and the guest prompt link. */
function page() {
    const el = (props) => {
        const node = { classList: classes(props.cls || []), ...props };
        Object.defineProperty(node, 'className', { set(v) { node.classList = classes(String(v).split(/\s+/).filter(Boolean)); } });
        return node;
    };
    function classes(list) {
        const set = new Set(list);
        return { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c), list: () => [...set] };
    }
    const pick = el({ cls: ['sc-btn', 'sc-primary'], href: '#templates', textContent: 'Pick a template' });
    const describe = el({ cls: ['sc-btn'], href: 'https://openvibe.space/spaces/guest#sp-prompt', textContent: 'Describe your site' });
    const bakery = el({ cls: ['wb-btn'], href: 'https://openvibe.space/spaces/guest?template=site-bakery' });
    const other = el({ cls: ['wb-link'], href: 'https://openvibe.space/spaces/guestbook' });
    const children = [pick, describe];
    const actions = {
        children,
        querySelector: (s) => (s === '.wb-mine' ? children.find((c) => c.classList.contains('wb-mine')) || null : null),
        querySelectorAll: (s) => (s === '.sc-primary' ? children.filter((c) => c.classList.contains('sc-primary')) : []),
        prepend: (c) => children.unshift(c),
    };
    const note = { textContent: 'No account needed to start' };
    const root = { classList: classes([]) };
    const document = {
        documentElement: root,
        createElement: (tag) => (tag === 'iframe' ? frame : el({ tag })),
        querySelector: (s) => (s === '.sc-hero-main .sc-actions' ? actions : s === '.sc-hero-main .sc-note' ? note : null),
        querySelectorAll: (s) => (s === 'a[href^="https://openvibe.space/spaces/guest"]' ? [describe, bakery, other] : []),
        body: { appendChild(f) { calls.frames.push(f); } },
    };
    const frame = { contentWindow: {}, setAttribute() {}, style: {}, remove() { calls.removed = true; } };
    const calls = { navigations: [], frames: [], message: null };
    return { document, frame, calls, root, actions, note, describe, bakery, other };
}

function visit(hint) {
    const p = page();
    const window = {
        addEventListener(_type, fn) { p.calls.message = fn; },
        removeEventListener() { p.calls.message = null; },
    };
    window.top = window;
    vm.runInNewContext(script, {
        window, URL, encodeURIComponent, document: p.document,
        localStorage: { getItem() { return hint || null; } },
        location: { origin: 'https://openvibe.website', replace(url) { p.calls.navigations.push(url); }, assign(url) { p.calls.navigations.push(url); } },
        setTimeout() { return 1; }, clearTimeout() {},
    });
    return p;
}

const guest = visit('guest');
assert.strictEqual(guest.calls.frames.length, 0, 'an explicit guest does not check Network');

const checked = visit();
assert.strictEqual(checked.calls.frames.length, 1);
assert.match(checked.frame.src, /^https:\/\/openvibe\.network\/sso\/check\?origin=/);
checked.calls.message({ origin: 'https://other.example', source: checked.frame.contentWindow, data: { type: 'ov-sso', signedIn: true } });
checked.calls.message({ origin: 'https://openvibe.network', source: {}, data: { type: 'ov-sso', signedIn: true } });
assert.strictEqual(checked.root.classList.contains('wb-signed'), false, 'an unrelated sender changes nothing');
checked.calls.message({ origin: 'https://openvibe.network', source: checked.frame.contentWindow, data: { type: 'ov-sso', signedIn: true } });
// 11-29, the owner: "why does openvibe.website just redirect to space". A signed-in person stays on the front door.
assert.deepStrictEqual(checked.calls.navigations, [], 'a Network account stays on openvibe.website');
assert.strictEqual(checked.calls.removed, true);
assert.strictEqual(checked.root.classList.contains('wb-signed'), true);
const lead = checked.actions.children[0];
assert.strictEqual(lead.textContent, 'Your sites', '"Your sites" leads the hero');
assert.ok(lead.classList.contains('sc-primary') && lead.classList.contains('wb-mine'));
assert.strictEqual(lead.href, 'https://openvibe.space/auth/login?next=%2Fspaces%2Fmine');
assert.strictEqual(checked.actions.children.filter((c) => c.classList.contains('sc-primary')).length, 1, 'one primary action');
assert.strictEqual(checked.describe.href, 'https://openvibe.space/auth/login?next=%2Fspaces%2Fnew', 'describing starts a space in the account');
assert.strictEqual(checked.bakery.href, 'https://openvibe.space/auth/login?next=%2Fspaces%2Fnew%3Ftemplate%3Dsite-bakery', 'a template starts in the account, the pick kept');
assert.strictEqual(checked.other.href, 'https://openvibe.space/spaces/guestbook', 'only the guest start page is rewritten');
assert.match(checked.note.textContent, /signed in with OpenVibe/);
checked.calls.message = null;

const negative = visit();
negative.calls.message({ origin: 'https://openvibe.network', source: negative.frame.contentWindow, data: { type: 'ov-sso', signedIn: false } });
assert.deepStrictEqual(negative.calls.navigations, [], 'a Network guest stays on the public front door');
assert.strictEqual(negative.root.classList.contains('wb-signed'), false);
assert.strictEqual(negative.bakery.href, 'https://openvibe.space/spaces/guest?template=site-bakery', 'a guest keeps the guest draft links');

console.log('website arrival: guest, signed-in welcome in place, spoofed sender, and Network guest passed');
