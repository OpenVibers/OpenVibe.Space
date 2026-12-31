'use strict';
// Every real-Chrome test in this repo starts its browser through test/helpers/chrome.js, and that browser resolves
// no host but this machine (--host-resolver-rules), so an outside name in a fixture page cannot reach the network
// from the test machine. This holds it there:
//   - no test file starts Chrome itself: a test that needs its own Chrome flags adds them to test/helpers/chrome.js;
//   - the helper still launches Chrome with the rule (every host NOTFOUND, this machine's own two names excepted);
//   - and, in real Chrome, the browser the helper starts carries the rule, still loads a page from 127.0.0.1, and
//     cannot fetch an outside name.
//   node test/chrome-tests-reach-nothing-but-this-machine.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

const RULE = '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost';
const HELPER = path.join(__dirname, 'helpers', 'chrome.js');

const walk = (dir, out = []) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p, out); else if (e.name.endsWith('.test.js')) out.push(p);
    }
    return out;
};

// 1. No test file launches Chrome itself; the helper is the only place that does.
const own = [];
for (const file of walk(__dirname)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const source = lines.join('\n');
    const bound = [...source.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*require\('openvibe-shared\/browser-harness'\)/g)].map((m) => m[1]);
    const taken = /\{[^}]*\blaunch\b[^}]*\}\s*=\s*require\('openvibe-shared\/browser-harness'\)/.test(source);
    lines.forEach((line, i) => {
        const direct = bound.some((name) => new RegExp('\\b' + name + '\\.launch\\s*\\(').test(line))
            || /require\('openvibe-shared\/browser-harness'\)\.launch\s*\(/.test(line)
            || (taken && /\blaunch\s*\(/.test(line));
        if (direct) own.push(path.relative(__dirname, file) + ':' + (i + 1));
    });
}
assert.deepStrictEqual(own, [], 'these tests start Chrome themselves instead of through test/helpers/chrome.js:\n' + own.join('\n'));

// 2. The helper still launches Chrome with the rule.
const helper = fs.readFileSync(HELPER, 'utf8');
const rule = /--host-resolver-rules=([^'"]+)/.exec(helper);
assert.ok(rule, 'test/helpers/chrome.js launches Chrome without a host-resolver rule');
assert.ok(/^MAP \* ~NOTFOUND/.test(rule[1].trim()) && /EXCLUDE 127\.0\.0\.1/.test(rule[1]) && /EXCLUDE localhost/.test(rule[1]),
    'the rule resolves no host but this machine, got: ' + rule[1]);

/** The command line of a running process (/proc on Linux, ps elsewhere). */
const commandLine = (pid) => {
    try { return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').join(' '); }
    catch { try { return require('child_process').execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }); } catch { return ''; } }
};

// 3. In real Chrome: the started browser carries the rule, this machine still answers, an outside name does not.
const chrome = require('./helpers/chrome');
chrome.needChrome('chrome-tests-reach-nothing-but-this-machine');
const h = require('openvibe-shared/browser-harness');

(async () => {
    const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<!doctype html><title>local</title><p id="p">this machine</p>'); });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const browser = await chrome.start();
    try {
        const args = commandLine(browser.pid);
        assert.ok(args.includes(RULE), 'the started Chrome does not carry ' + RULE + ':\n' + args);
        assert.ok(args.includes('--no-proxy-server'), 'the started Chrome can still use a proxy');

        const p = await h.openPage(browser, await browser.newContext(), { width: 800, height: 600 });
        await p.goto('http://127.0.0.1:' + server.address().port + '/');
        assert.strictEqual(await p.evaluate("document.getElementById('p').textContent"), 'this machine', 'this machine still answers');
        const outside = await p.evaluate(`(async () => {
            try { await fetch('http://openvibe.space/', { signal: AbortSignal.timeout(8000) }); return 'reached'; }
            catch (e) { return 'refused'; }
        })()`);
        assert.strictEqual(outside, 'refused', 'the page reached an outside name from the test machine');
        await p.close();
        console.log('every real-Chrome test starts through test/helpers/chrome.js, and that browser reaches nothing but this machine');
    } finally { await browser.close(); server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
