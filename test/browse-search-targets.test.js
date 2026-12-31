'use strict';
// Browse Spaces on a phone (12-09, UI note #381: the search box measured 242 x 37 px, Sort and Search 39 px): on a touch
// screen every control in the search form is a 44 px target and the box takes its own row. Since the light-theme pass
// (#683) the 44 px rule holds at every width, so it may sit outside any @media as well as inside the touch-screen one.
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

test('the browse search form is made of 44 px targets on a touch screen', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'spaces.css'), 'utf8');
    const coarse = css.match(/@media \(pointer: coarse\) \{([\s\S]*?)\n\}/g) || [];
    const block = coarse.find((b) => b.includes('.sp-search'));
    assert.ok(block, 'a touch-screen rule for the search form');
    const outside = css.replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*[^{}]*\}/g, '');
    const target = /\.sp-search input, \.sp-search select, \.sp-search button[^{]*\{[^}]*min-height: 44px/;
    assert.ok(target.test(block) || target.test(outside), 'the search box, Sort and Search are 44 px on a touch screen');
    assert.match(block, /\.sp-search input \{[^}]*flex: 1 1 100%/, 'the box takes its own row');
});
