'use strict';
const assert = require('node:assert/strict');
const { connectPage, spacePage } = require('../server/spaces/render');
const subject = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3';
const space = { id: 'space_1', slug: 'example', name: 'Example', owner_subject: subject, owner_username: 'mixed_case', owner_name: 'Mixed_Case' };
const connect = (s) => connectPage({ viewer: { user: { username: 'visitor', display_name: 'Visitor' } }, space: s, csrf: 'test', challenge: 'challenge', state: 'state', returnPath: '/' });
assert.match(connect(space), /by Mixed_Case · example\.openvibe\.website/);
assert.match(connect({ ...space, owner_name: 'Old custom label' }), /by @mixed_case · example\.openvibe\.website/);
const page = spacePage({ viewer: null, space, owner: false, url: null, csrf: 'test' });
assert.ok(page.includes('<a href="https://openvibe.network/u/' + subject + '">Mixed_Case</a>'));
assert.doesNotMatch(page, /openvibe\.network\/@mixed_case/);
for (const owner_subject of [null, 'invalid']) {
    const legacy = spacePage({ viewer: null, space: { ...space, owner_subject }, owner: false, url: null, csrf: 'test' });
    assert.match(legacy, /<p class="sp-muted">by Mixed_Case<\/p>/);
}
assert.match(page, /a space on OpenVibe\.Space by Mixed_Case/);
console.log('Space owner casing: consent, verified subject link and old-label fallback');
