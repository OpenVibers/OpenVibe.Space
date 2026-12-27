'use strict';
const assert = require('assert');
const { boot } = require('./stageb/boot');

(async () => {
    const t = await boot();
    try {
        const r = await t.api('GET', '/spaces');
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /<h1 id="sp-gallery"[^>]*>.*<span class="sp-heading-label">Spaces people made<\/span><\/h1>/);
        assert.match(r.text, />Sign in to make a space<\/a>/);
        assert.match(r.text, /<input name="q" value="" placeholder="Search spaces" aria-label="Search spaces" maxlength="80" data-ov-trending="off">/);
        console.log('ui-notes: the guest CTA names sign-in and the search prompt stays stable');
    } finally {
        await t.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
