'use strict';
// Render the two public page bodies with the production renderer and locked styles.
// No app boot, external request, tracking, sign-in or tenant code. The preview is a
// fictional static document, and scripts are removed before the browser sees the page.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { galleryPage, spacePage } = require('../server/spaces/render');
const { list } = require('../server/spaces/templates');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { dir: shared } = require('openvibe-shared/files');
const glyphs = require('openvibe-shared/glyphs');
const h = require('openvibe-shared/browser-harness');
const { needChrome, start } = require('./helpers/chrome');

needChrome('spaces-light-theme-chrome');
const pub = path.join(__dirname, '..', 'public');
const space = { id: 'fixture_space', slug: 'fixture-space', name: 'A small garden journal', description: 'A cheerful place to keep a few notes about the garden.',
    owner_username: 'example', owner_name: 'Example', status: 'active', visibility: 'public', site_id: 'fictional-site', capabilities: '[]', forks: 2 };
const spaces = [space, {...space,id:'fixture_two',slug:'fixture-two',name:'A tiny reading list',description:'Books to read this month.'},
    {...space,id:'fixture_three',slug:'fixture-three',name:'An example project',description:'A simple page for a made-up project.'}];
const pages = {
    gallery: galleryPage({viewer:null, spaces,templates:list(),q:'',sort:'new',csrf:''}),
    detail: spacePage({viewer:null,space,owner:false,url:'https://fixture.invalid/',csrf:'',canFork:true,live:true}),
};

// Inline the exact local styles in their printed order; relative imports are all
// from the locked Shared assets. Remove all network-capable script/link sources.
function sheet(file, stack = []) {
    assert.ok(file.startsWith(shared + path.sep) || file.startsWith(pub + path.sep), 'local stylesheet');
    if (stack.includes(file)) return '';
    if (path.basename(file)==='theme-season.css') return require('openvibe-shared/theme-season').css();
    const css = fs.readFileSync(file,'utf8');
    return css.replace(/@import\s+(?:url\()?["']([^"']+)["']\)?[^;]*;/g,(all,href) => {
        if (/^(?:https?:|\/\/)/.test(href)) return '';
        return sheet(path.resolve(path.dirname(file),href.split('?')[0]), [...stack,file]);
    });
}
function documentFor(html, theme) {
    const vars=Object.entries(theme.variables).map(([k,v])=>k+':'+v).join(';');
    html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'')
        .replace(/<link\b[^>]*>/gi,tag=>{
            const href=tag.match(/\bhref="([^"]+)"/)?.[1]?.split('?')[0];
            if (!/\brel="stylesheet"/.test(tag) || !href) return '';
            const file=href.startsWith('/shared/')?path.join(shared,href.slice(8)):href.startsWith('/css/')?path.join(pub,href.slice(1)):null;
            return file ? '<style>'+sheet(file)+'</style>' : '';
        })
        .replace(/<iframe\b[^>]*>/gi,tag=>tag.replace(/\bsrc="[^"]*"/,'srcdoc="&lt;!doctype html&gt;&lt;html&gt;&lt;body style=&quot;font:18px system-ui;margin:32px;color:#284034;background:#f3f8f1&quot;&gt;&lt;h2&gt;Garden notes&lt;/h2&gt;&lt;p&gt;A local fictional preview.&lt;/p&gt;&lt;/body&gt;&lt;/html&gt;"'))
        .replace('<head>', '<head><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; frame-src about:">')
        .replace('<html ', `<html data-theme-mode="${theme.mode}" data-ov-motion="off" style="${vars}" `);
    // Render the same pinned glyph drawings statically instead of running the navbar.
    return html.replace(/<i class="ovg-fill" data-ov-icon="([^"]+)" aria-hidden="true"><\/i>/g, (_, icon) => '<i class="ovg" aria-hidden="true" style="display:inline-flex;width:1.15em;height:1.15em">'+glyphs.svg(icon,{size:20,style:'solid'})+'</i>');
}

const measure = `(() => {
    const root=document.documentElement, main=document.querySelector('main');
    const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    function rgba(col){ctx.clearRect(0,0,1,1);ctx.fillStyle=col;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data].map((x,i)=>i===3?x/255:x/255)}
    function merge(a,b){return [0,1,2].map(i=>a[i]*a[3]+b[i]*(1-a[3])).concat(1)}
    function background(el){const layers=[];while(el){layers.unshift(rgba(getComputedStyle(el).backgroundColor));el=el.parentElement;}return layers.reduce((bg,c)=>merge(c,bg),[1,1,1,1])}
    function lum(c){return [0,1,2].reduce((v,i)=>v+[.2126,.7152,.0722][i]*(c[i]<=.04045?c[i]/12.92:((c[i]+.055)/1.055)**2.4),0)}
    function ratio(a,b){const n=[lum(a),lum(b)].sort((x,y)=>x-y);return (n[1]+.05)/(n[0]+.05)}
    const visible=e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0;
    const color=(sel,threshold)=>[...main.querySelectorAll(sel)].filter(visible).map(e=>{
        const bg=background(e),fg=merge(rgba(getComputedStyle(e).color),bg);
        return {label:e.textContent.trim().slice(0,65)||e.className, ratio:ratio(fg,bg),threshold,fg:getComputedStyle(e).color,bg:getComputedStyle(e).backgroundColor};
    });
    const controls=[...main.querySelectorAll('.sp-actions .sp-btn,.sp-actions .ovk-btn,.sp-make-secondary .sp-btn,.sp-search input,.sp-search select,.sp-search button,.sp-template .sp-btn,.sp-card-main')].filter(visible).map(e=>{
        const b=e.getBoundingClientRect();return {label:e.textContent.trim().slice(0,50)||e.getAttribute('aria-label'),w:b.width,h:b.height};
    });
    const home=main.querySelector('.ovk-page-back');
    let back=null;
    if(home){const b=home.getBoundingClientRect(),x=b.x+b.width/2,y=b.y+b.height/2;
      const hit=y=>{const e=document.elementFromPoint(x,y);return e===home||home.contains(e)};
      let top=y,bottom=y;while(hit(top-.5))top-=.5;while(hit(bottom+.5))bottom+=.5;back={h:b.height,hit:bottom-top};}
    return {back,overflow:root.scrollWidth-root.clientWidth,colors:[...color('.sp-wrap>.eyebrow,.sp-card-badge,.sp-card p,.sp-card footer,.sp-lede,.sp-muted,.sp-btn,.sp-search input,.sp-search select',4.5),
        ...color('.sp-template-icon',3)],controls};
})()`;
(async()=>{
    const browser=await start();
    try {
        for(const width of [390,1280]) for(const id of ['paper','vibe']) for(const [route,html] of Object.entries(pages)) {
            const theme=BUILTIN_THEMES.find(t=>t.id===id);
            const page=await h.openPage(browser,await browser.newContext(),{width,height:900});
            try {
                if(width===390)await page.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                await page.goto('data:text/html;base64,'+Buffer.from(documentFor(html,theme)).toString('base64'));
                const m=await page.evaluate(measure);
                const low=m.colors.filter(x=>x.ratio<x.threshold-.01);
                const small=m.controls.filter(x=>x.h<43.99||x.w<43.99);
                console.log(JSON.stringify({width,id,route,overflow:m.overflow,back:m.back,minText:Math.min(...m.colors.filter(x=>x.threshold===4.5).map(x=>x.ratio)),minGlyph:m.colors.some(x=>x.threshold===3)?Math.min(...m.colors.filter(x=>x.threshold===3).map(x=>x.ratio)):null,minTarget:Math.min(...m.controls.map(x=>x.h)),low,small}));
                if(id==='paper'&&process.env.SPACE_LIGHT_SCREENSHOTS) {
                    const bytes=await page.send('Page.captureScreenshot',{format:'png',captureBeyondViewport:false});
                    fs.writeFileSync(path.join(process.env.SPACE_LIGHT_SCREENSHOTS,route+'-'+width+'.png'),Buffer.from(bytes.data,'base64'));
                }
                assert.equal(m.overflow,0,'no horizontal page overflow');
                assert.deepEqual(low,[],route+' text and glyph contrast');
                assert.deepEqual(small,[],route+' targets at least 44px');
                if(m.back)assert.ok(m.back.hit>=44,'Home back chip reaches at least 44px under the finger');
                // Start from the main region, then use native Tab rather than assigning focus to the control.
                await page.evaluate("document.querySelector('main').tabIndex=-1;document.querySelector('main').focus()");
                for(const type of ['keyDown','keyUp'])await page.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                assert.ok(await page.evaluate(route==='gallery' ? "document.activeElement.matches('.sp-search input')" : "document.activeElement.matches('.ovk-page-back')"),route+' first keyboard target');
                if(width===390){
                    const sel=route==='gallery'?'.sp-make-secondary .sp-btn':'.ovk-page-back';
                    const at=await page.evaluate(`(() => {const a=document.querySelector('${sel}');a.scrollIntoView({block:'center'});a.addEventListener('click',e=>{e.preventDefault();window.tapped=true},{once:true});const b=a.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()`);
                    await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[at]});
                    await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                    await h.eventually(async()=>assert.equal(await page.evaluate('window.tapped'),true));
                }
                if(width===1280&&route==='gallery'){
                    const point=await page.evaluate("(() => {const c=document.querySelector('.sp-card');c.scrollIntoView({block:'center'});const b=c.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()");
                    await page.send('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
                    assert.equal(await page.evaluate("getComputedStyle(document.querySelector('.sp-card')).transform"),'none','Off does not move the card');
                    await page.evaluate("document.documentElement.setAttribute('data-ov-motion','full')");
                    await h.eventually(async()=>assert.match(await page.evaluate("getComputedStyle(document.querySelector('.sp-card')).transform"),/matrix\(1, 0, 0, 1, 0, -2\)/));
                    await page.evaluate("document.documentElement.setAttribute('data-ov-motion','reduced')");
                    await h.eventually(async()=>assert.match(await page.evaluate("getComputedStyle(document.querySelector('.sp-card')).transform"),/matrix\(1, 0, 0, 1, 0, -0.7\)/));
                }
            } finally {await page.close();}
        }
    } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
