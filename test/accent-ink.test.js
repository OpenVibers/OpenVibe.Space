'use strict';
// Words on the accent use the theme's own ink (12-13, UI note #943: the home's game-night demo drew Add my name white on
// Abyss's silver accent, 2.36:1). A rule that paints the accent behind its words takes the theme's strong accent and the
// ink made for it (openvibe-shared: --accent-strong / --on-accent-strong, 4.5:1 or better in every built-in theme), never a
// fixed white.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const files = [];
const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (!/node_modules|vendor/.test(p)) walk(p); } else if (/\.(css|html)$/.test(e.name)) files.push(p);
    }
};
walk(path.join(root, 'public'));
const rule = /([^{}]*)\{([^{}]*?)\}/gs;
const accentBg = /background(?:-color)?\s*:\s*var\(--(?:accent|ov-accent)\b/i;
const fixedWhite = /(?<![-\w])color\s*:\s*(?:#fff\b|#ffffff\b|white\b)/i;
const bad = [];
for (const f of files) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(rule)) if (accentBg.test(m[2]) && fixedWhite.test(m[2])) bad.push(`${path.relative(root, f)}: ${m[1].trim().slice(-60)}`);
}
assert.deepStrictEqual(bad, [], `white words on the accent:\n${bad.join('\n')}`);

const css = fs.readFileSync(path.join(root, 'public/css/space.css'), 'utf8');
const btn = (/\.sp-scene-btn \{[^}]*\}/.exec(css) || [''])[0];
assert.match(btn, /background: var\(--accent-strong, var\(--accent, #3b82f6\)\);/, 'the demo button paints the strong accent');
assert.match(btn, /color: var\(--on-accent-strong, var\(--on-accent, #fff\)\);/, 'with the ink made for it');

// The pair reads in every built-in theme that sets it.
let themes = [];
try { themes = require('openvibe-shared/builtin-themes').BUILTIN_THEMES || []; } catch { themes = []; }
const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const Y = (hex) => { const h = hex.replace('#', ''); const f = h.length === 3 ? h.split('').map((c) => c + c).join('') : h; return 0.2126 * lin(parseInt(f.slice(0, 2), 16)) + 0.7152 * lin(parseInt(f.slice(2, 4), 16)) + 0.0722 * lin(parseInt(f.slice(4, 6), 16)); };
const low = [];
for (const t of themes) {
    const v = t.variables || {};
    const bg = v['--accent-strong'], ink = v['--on-accent-strong'];
    if (!/^#[0-9a-f]{3,6}$/i.test(bg || '') || !/^#[0-9a-f]{3,6}$/i.test(ink || '')) continue;
    const [a, b] = [Y(bg), Y(ink)];
    const r = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (r < 4.5) low.push(`${t.id} ${r.toFixed(2)}:1`);
}
assert.deepStrictEqual(low, [], `the strong accent pair under 4.5:1:\n${low.join('\n')}`);
console.log(`accent ink: no white words on the accent; the demo button wears the strong accent pair (${themes.length} built-in themes checked)`);
