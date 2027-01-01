'use strict';
// The /spaces/new idea buttons use the real renderer and styles, on the existing
// loopback-only static page fixture. Nothing is built or submitted.
const assert = require('node:assert/strict');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const chrome = require('./helpers/chrome');
const { start } = require('./helpers/heading-fixture');

chrome.needChrome('space-idea-chip-targets-chrome');
const key = async (page, key, code, n) => {
    for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: n });
};

(async () => {
    const fixture = await start();
    let browser;
    const tooSmall = [];
    try {
        browser = await chrome.start();
        for (const width of [390, 1280]) for (const id of ['paper', 'vibe']) {
            const context = await browser.newContext();
            const page = await h.openPage(browser, context, { width, height: 900 });
            try {
                await page.send('Emulation.setTouchEmulationEnabled', { enabled: width === 390, maxTouchPoints: 1 });
                await page.goto(fixture.url + '/spaces/new');
                const theme = BUILTIN_THEMES.find(t => t.id === id);
                await page.evaluate(`for (const [k,v] of Object.entries(${JSON.stringify(theme.variables)})) document.documentElement.style.setProperty(k,v);
                    document.documentElement.setAttribute('data-theme-mode',${JSON.stringify(theme.mode)});
                    document.documentElement.setAttribute('data-ov-motion','off');`);
                const layout = await page.evaluate(`(() => {
                    const chips = [...document.querySelectorAll('.sp-ideas .sp-chip')];
                    return { overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                        chips: chips.map(b => { const r = b.getBoundingClientRect(); return { text: b.textContent, type: b.type,
                            w: r.width, h: r.height, fits: r.left >= 0 && r.right <= innerWidth + .5 }; }) };
                })()`);
                const label = width + ' ' + id;
                console.log(label, JSON.stringify(layout));
                assert.equal(layout.chips.length, 4, 'every authored idea is present');
                assert.equal(layout.overflow, 0, label + ': no horizontal overflow');
                for (const chip of layout.chips) {
                    assert.ok(chip.text && chip.type === 'button' && chip.fits, label + ': visible native idea control');
                    if (chip.h < 43.99 || chip.w < 43.99) tooSmall.push({ label, ...chip });
                }
                // Only record ordinary native activation in this static fixture; do not submit a form.
                await page.evaluate(`window.ideaActivations = [];
                    document.querySelectorAll('.sp-chip').forEach(b => b.addEventListener('click', e => {
                        e.preventDefault(); ideaActivations.push(b.textContent);
                    }));
                    document.querySelector('#sp-prompt').focus();`);
                await key(page, 'Tab', 'Tab', 9);
                assert.equal(await page.evaluate('document.activeElement.textContent'), layout.chips[0].text, label + ': Tab reaches the first idea');
                await key(page, ' ', 'Space', 32);
                await h.eventually(async () => assert.deepEqual(await page.evaluate('ideaActivations'), [layout.chips[0].text], label + ': keyboard activates it once'));
                if (width === 390) for (let i = 0; i < layout.chips.length; i++) {
                    const at = await page.evaluate(`(() => { const b=document.querySelectorAll('.sp-chip')[${i}];
                        b.scrollIntoView({block:'center'}); const r=b.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2}; })()`);
                    await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
                    await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                    await h.eventually(async () => assert.equal((await page.evaluate('ideaActivations')).length, i + 2));
                }
                if (width === 390) assert.deepEqual(await page.evaluate('ideaActivations'), [layout.chips[0].text, ...layout.chips.map(c => c.text)], label + ': all four native touch targets activate');
            } finally { await page.close(); await context.dispose(); }
        }
        assert.deepEqual(tooSmall, [], 'every idea chip is at least 44 × 44 px');
    } finally { if (browser) await browser.close(); await fixture.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
