'use strict';
// The phone's bottom bar (12-09, UI note #382: Space was one of four sites without it). Every page hands the navbar the
// main places, each with a glyph; Community is the forum on OpenVibe.Community, as in the bar's links.
const assert = require('node:assert/strict');
const test = require('node:test');
const { renderPage } = require('../server/render/layout');

test('every page gives the phone app bar Home, Spaces, Hosting and Community, each with a glyph', () => {
    const html = renderPage({ title: 'Spaces', body: '<p>x</p>', canonicalPath: '/spaces', active: 'spaces' });
    const m = html.match(/"appBar":(\[[^\]]*\])/);
    assert.ok(m, 'the navbar is given an app bar');
    const bar = JSON.parse(m[1]);
    assert.deepEqual(bar.map((t) => t.label), ['Home', 'Spaces', 'Hosting', 'Community']);
    assert.match(bar[3].href, /\/forum$/);
    assert.ok(bar.every((t) => /^[a-z][a-z0-9-]*$/.test(t.icon)), 'each place has a glyph');
});
