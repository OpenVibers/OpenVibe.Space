'use strict';
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const chrome = require('./helpers/chrome');
chrome.needChrome('heading-labels-stay-centred-chrome');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { start } = require('./helpers/heading-fixture');

(async () => {
    const fixture = await start();
    let browser;
    try {
        browser = await chrome.start();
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
                    const shown = getComputedStyle(label);
                    return { label: label.textContent, width: g.width, height: g.height,
                        visible: shown.display !== 'none' && shown.visibility !== 'hidden' && l.width > 0 && l.height > 0,
                        text: label.innerText.trim(), fold: !!heading.closest('.sp-fold-block > summary'),
                        dy: g.y + g.height / 2 - r.y - r.height / 2,
                        gap: l.left - g.right, fits: l.right <= r.right + 1,
                        lines: (() => { const range = document.createRange(); range.selectNodeContents(label); return new Set([...range.getClientRects()].map(box => Math.round(box.top))).size; })(),
                        trim: getComputedStyle(label).textBoxTrim,
                        raw: [...heading.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()) };
                }).filter(Boolean)`);
                assert(headings.length >= (route === '/' ? 1 : 2), route + ': actual page headings are visible');
                for (const heading of headings) {
                    assert(!heading.missing && !heading.raw, 'each heading separates its words from the registry drawing');
                    assert(heading.visible && heading.text === heading.label.trim() && heading.text, heading.label + ': heading words are drawn with a real box');
                    assert.equal(heading.width, 40); assert.equal(heading.height, 40);
                    assert(Math.abs(heading.dy) <= 1, heading.label + ': icon cell follows the middle of wrapped words');
                    assert(heading.gap >= 11 && heading.fits, heading.label + ': words neither overlap the icon nor overflow');
                    assert.equal(heading.trim, 'trim-both', 'leading stays outside the visible heading label');
                }
                if (route === '/') {
                    const questions = headings.find(item => item.fold);
                    assert(questions && questions.text === 'Questions', width + 'px: the Questions fold title shows its words');
                    const meta = await page.evaluate(`(() => { const m = document.querySelector('#questions > summary > span'); const r = m.getBoundingClientRect();
                        return { text: m.textContent, shown: getComputedStyle(m).display !== 'none' && r.width > 0 }; })()`);
                    assert(/\d+ questions/.test(meta.text), 'the fold counts its questions');
                    assert.equal(meta.shown, width === 390, width + 'px: the count shows only where the fold is a closed row');
                }
                if (width === 390 && route === '/spaces/new') assert(headings.some(item => item.lines > 1), 'long template name wraps on a phone');
            }
            await page.close(); await context.dispose();
        }
        console.log('Home, gallery and wrapped template headings keep equal centred icon cells at both widths and themes');
    } finally { if (browser) await browser.close(); await fixture.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
