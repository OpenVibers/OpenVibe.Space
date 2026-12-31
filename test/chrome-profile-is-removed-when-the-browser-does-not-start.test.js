'use strict';
// test/helpers/chrome.js makes its temporary profile directory before it starts the browser, so a start that fails
// (no Chrome, or a Chrome that never came up) leaves that directory in os.tmpdir() with nothing to remove it. This
// holds that a failed start leaves nothing behind, and that a start that works still removes the profile on close().
// It runs against a stand-in for the browser harness, so it needs no Chrome of its own.
//   node test/chrome-profile-is-removed-when-the-browser-does-not-start.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const harnessPath = require.resolve('openvibe-shared/browser-harness');
const helperPath = require.resolve('./helpers/chrome');
const realHarness = require(harnessPath);

(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'space-chrome-leak-check-'));
    const tmpdirBefore = process.env.TMPDIR;
    const calls = [];
    const loadHelper = (launch) => {
        require.cache[harnessPath].exports = Object.assign({}, realHarness, { launch });
        delete require.cache[helperPath];
        return require(helperPath);
    };
    try {
        process.env.TMPDIR = root; // every profile directory this test makes lands in root

        // 1. A start that fails leaves no directory behind and still reports why it failed.
        const failing = loadHelper(async (opts) => { calls.push(opts); throw new Error('Chrome did not start'); });
        let failed = null;
        try { await failing.start(); } catch (e) { failed = e; }
        assert.ok(failed, 'start() answered although the browser did not start');
        assert.strictEqual(failed.message, 'Chrome did not start', 'start() did not report why it failed');
        assert.strictEqual(calls.length, 1, 'start() did not start the browser once');
        const made = calls[0] && calls[0].tmpDir;
        assert.ok(made && made.startsWith(root + path.sep), 'the browser was not given a profile directory under ' + root + ': ' + made);
        assert.strictEqual(fs.existsSync(made), false, 'a failed start left its profile directory behind: ' + made);
        assert.deepStrictEqual(fs.readdirSync(root), [], 'a failed start left something in the temporary directory');

        // 2. A start that works keeps the profile until close() and then removes it.
        const working = loadHelper(async (opts) => { calls.push(opts); return { close: async () => {} }; });
        const browser = await working.start();
        const kept = calls[1].tmpDir;
        assert.strictEqual(fs.existsSync(kept), true, 'a browser that started has no profile directory to use');
        await browser.close();
        assert.strictEqual(fs.existsSync(kept), false, 'close() left the profile directory behind: ' + kept);

        console.log('a Chrome check that fails to start leaves no profile directory behind, and close() still removes one');
    } finally {
        require.cache[harnessPath].exports = realHarness;
        delete require.cache[helperPath];
        if (tmpdirBefore === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmpdirBefore;
        fs.rmSync(root, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
