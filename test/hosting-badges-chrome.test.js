'use strict';
// The hosting dashboard's badges read on every theme (12-13, UI note #961, Bright: "production" was the accent mixed 65 %
// with white, 2.71:1; ok/warn/bad badges, the danger heading, button and links used the status FILL colours as words). In
// real Chrome with hosting.css and each built-in theme applied on <html> as openvibe-shared's loader does: every badge and
// danger word at 4.5:1 or better against its own tint over the theme's card.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

let h, themes;
try { h = require('openvibe-shared/browser-harness'); themes = require('openvibe-shared/builtin-themes').BUILTIN_THEMES; } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('hosting-badges-chrome: skipped'); process.exit(0); }

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'hosting.css'), 'utf8');
assert.ok(!/(?:^|[;{\s])color:\s*var\(--hd-(ok|warn|bad)\)/m.test(css), 'no words in the hosting status fill colours');
const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const isLight = (v) => { const m = /^#([0-9a-f]{6})$/i.exec(v || ''); if (!m) return false; const c = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)); return 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]) > 0.4; };
const items = ['<span class="hd-badge hd-badge--accent w">production</span>', '<span class="hd-badge hd-badge--ok w">live</span>',
    '<span class="hd-badge hd-badge--warn w">sandbox</span>', '<span class="hd-badge hd-badge--bad w">failed</span>',
    '<div class="hd-card hd-card--danger"><h2 class="w">Delete</h2></div>', '<a class="hd-link hd-link--danger w" href="#">Remove</a>'];
let current = '';
const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(current); });
const measure = `(() => {
  const g = document.getElementById('c').getContext('2d', { willReadFrequently: true });
  const rgba = (c) => { g.clearRect(0, 0, 1, 1); g.fillStyle = c; g.fillRect(0, 0, 1, 1); const d = g.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (t, u) => [0, 1, 2].map((i) => t[i] * t[3] + u[i] * (1 - t[3]));
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const Y = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
  return [...document.querySelectorAll('.w')].map((e) => {
    const layers = []; for (let n = e; n; n = n.parentElement) { const c = rgba(getComputedStyle(n).backgroundColor); if (c[3] > 0) { layers.push(c); if (c[3] >= 0.999) break; } }
    let bg = [255, 255, 255]; for (const l of layers.reverse()) bg = over(l, bg);
    const fg = over(rgba(getComputedStyle(e).color), bg);
    const [a, b] = [Y(fg), Y(bg)].sort((x, y) => y - x);
    return [e.textContent, +((a + 0.05) / (b + 0.05)).toFixed(2)];
  });
})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'space-badges-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 800, height: 600 });
        const low = []; let worst = 99, n = 0;
        for (const t of themes) {
            const v = t.variables || {};
            const mode = isLight(v['--bg-primary']) ? 'light' : 'dark';
            const vars = Object.entries(v).map(([k, x]) => `${k}:${String(x).replace(/"/g, '&quot;')}`).join(';');
            current = `<!doctype html><html data-theme-mode="${mode}" style="${vars}"><head><style>body{margin:0;background:var(--bg-primary)}${css}</style></head>
<body class="hosting-dashboard"><main class="page" style="background:var(--bg-card);padding:12px">${items.join(' ')}</main><canvas id="c" width="1" height="1"></canvas></body></html>`;
            await p.goto(`http://127.0.0.1:${server.address().port}/${t.id}`, { maxMs: 6000 });
            for (const [word, r] of await p.evaluate(measure)) { n++; worst = Math.min(worst, r); if (r < 4.5) low.push(`${t.id} (${mode}) "${word}" ${r}:1`); }
        }
        assert.deepStrictEqual(low, [], `hosting words under 4.5:1:\n${low.slice(0, 30).join('\n')}`);
        console.log(`hosting-badges-chrome: ${n} badges and danger words on ${themes.length} themes, ${worst}:1 or better`);
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
