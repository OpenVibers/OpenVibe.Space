'use strict';
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { start } = require('./helpers/heading-fixture');

(async () => {
    const fixture = await start();
    let browser;
    try {
        browser = await h.launch({});
        for (const width of [390, 1280]) for (const theme of ['dark', 'light']) {
            const context = await browser.newContext();
            const page = await h.openPage(browser, context, { width, height: 900 });
            await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
            for (const route of ['/', '/spaces', '/spaces/new']) {
                await page.goto(fixture.url + route);
                const selected = BUILTIN_THEMES.find(item => item.id === (theme === 'light' ? 'paper' : 'vibe'));
                await page.evaluate(`for (const [key,value] of Object.entries(${JSON.stringify(selected.variables)})) document.documentElement.style.setProperty(key,value); document.documentElement.setAttribute('data-theme-mode',${JSON.stringify(theme)});`);
                await page.evaluate("document.querySelectorAll('details').forEach(el => el.open = true); document.fonts.ready.then(() => true)");
                const headings = await page.evaluate(`Array.from(document.querySelectorAll('.ovk-titled'), heading => {
                    const r = heading.getBoundingClientRect();
                    if (!r.height) return null;
                    const glyph = heading.querySelector(':scope > .ovk-heading-icon');
                    const label = heading.querySelector(':scope > .sp-heading-label');
                    if (!glyph || !label) return { missing: true };
                    const g = glyph.getBoundingClientRect(), l = label.getBoundingClientRect();
                    return { label: label.textContent, width: g.width, height: g.height,
                        dy: g.y + g.height / 2 - r.y - r.height / 2,
                        gap: l.left - g.right, fits: l.right <= r.right + 1,
                        lines: l.height / parseFloat(getComputedStyle(label).lineHeight),
                        trim: getComputedStyle(label).textBoxTrim,
                        raw: [...heading.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()) };
                }).filter(Boolean)`);
                assert(headings.length >= (route === '/' ? 1 : 2), route + ': actual page headings are visible');
                for (const heading of headings) {
                    assert(!heading.missing && !heading.raw, 'each heading separates its words from the registry drawing');
                    assert.equal(heading.width, 40); assert.equal(heading.height, 40);
                    assert(Math.abs(heading.dy) <= 1, heading.label + ': icon cell follows the middle of wrapped words');
                    assert(heading.gap >= 11 && heading.fits, heading.label + ': words neither overlap the icon nor overflow');
                    assert.equal(heading.trim, 'trim-both', 'leading stays outside the visible heading label');
                }
                if (width === 390 && route === '/spaces/new') assert(headings.some(item => item.lines > 1.5), 'long template name wraps on a phone');
            }
            await page.close(); await context.dispose();
        }
        console.log('Home, gallery and wrapped template headings keep equal centred icon cells at both widths and themes');
    } finally { if (browser) await browser.close(); await fixture.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
