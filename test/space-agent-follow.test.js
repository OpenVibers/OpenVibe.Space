'use strict';
/**
 * Follow Space builds from the preview (plan 2026-10-22, "Follow Space builds and publish from the preview").
 *
 * The editor no longer asks every few seconds how the person's agent is doing: Space tells it. GET
 * /spaces/:slug/agent/events is an event stream for the space's maker that sends a snapshot each time the agent
 * writes files, its task changes, or a publish is asked for, and ends when the task ends. Space answers it from
 * what it already knows, so Actor is not asked once per open tab.
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { boot, check, done } = require('./stageb/boot');
const { csrfToken } = require('../server/auth/forms');

const ORIGIN = 'https://openvibe.space';
const TASK = 'tsk_01M4W5JBFEG3QG9ER8W1A2K0RX';
const BUILD_CAPS = ['space.build.read', 'space.build.create', 'space.build.write', 'space.build.publish'];

/** Open the stream as the browser does (cookie, no form token) and read its events as they come. */
function openStream(t, slug, user, headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port: t.port, method: 'GET', path: `/spaces/${slug}/agent/events`,
            headers: { host: 'openvibe.space', accept: 'text/event-stream', cookie: `ov_token=${t.network.userToken(user)}`, ...headers },
        }, (res) => {
            const events = [];
            const waiters = [];
            let buf = '';
            let ended = false;
            const wake = () => { for (const w of [...waiters]) w(); };
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
                buf += chunk;
                let i;
                while ((i = buf.indexOf('\n\n')) >= 0) {
                    const block = buf.slice(0, i); buf = buf.slice(i + 2);
                    const ev = { event: 'message', data: '' };
                    for (const line of block.split('\n')) {
                        if (line.startsWith('event: ')) ev.event = line.slice(7);
                        else if (line.startsWith('data: ')) ev.data += line.slice(6);
                    }
                    if (ev.data) events.push({ event: ev.event, json: JSON.parse(ev.data) });
                }
                wake();
            });
            res.on('end', () => { ended = true; wake(); });
            /** The first event from index `from` on that passes `ok`, within two seconds. */
            const next = (ok, from = 0) => new Promise((done2, fail) => {
                const look = () => {
                    const hit = events.slice(from).find((e) => ok(e.json));
                    if (hit) { cleanup(); done2(hit.json); return true; }
                    return false;
                };
                const timer = setTimeout(() => { cleanup(); fail(new Error(`no such event; got ${JSON.stringify(events.map((e) => e.json.status))}`)); }, 2000);
                const cleanup = () => { clearTimeout(timer); const k = waiters.indexOf(look); if (k >= 0) waiters.splice(k, 1); };
                if (!look()) waiters.push(look);
            });
            let text = '';
            if (res.statusCode !== 200) res.on('data', (c) => { text += c; });
            resolve({ res, status: res.statusCode, headers: res.headers, events, next, ended: () => ended, text: () => text, close: () => req.destroy() });
        });
        req.on('error', reject);
        req.end();
    });
}

(async () => {
    const actorCalls = [];
    let taskState = 'running';
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        if (u.host !== 'actor.test') return await fetch(url, init);
        actorCalls.push({ method: init.method || 'GET', path: u.pathname });
        const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        if (init.method === 'POST') return json(201, { id: TASK, state: 'queued' });
        return json(200, { id: TASK, state: taskState, task: 'build it', result: taskState === 'succeeded' ? { answer: 'A quiz.' } : null });
    };

    const t = await boot({ env: { SPACE_BUILDER: 'agent', OV_ACTOR_INTERNAL_URL: 'http://actor.test' }, fetchImpl });
    const alice = t.user('alice'), bob = t.user('bob');
    const csrf = (u) => csrfToken(t.config, { subject: u.subject });
    const agent = (method, p, person, json) => t.api(method, p, { as: t.network.serviceToken('actor', BUILD_CAPS), json, headers: { 'x-ov-subject': person.subject } });

    const made = await t.api('POST', '/spaces/new', { session: alice, form: { csrf: csrf(alice), prompt: 'A trivia quiz about 90s cartoons' }, headers: { origin: ORIGIN } });
    assert.strictEqual(made.status, 303, made.text);
    const slug = String(made.headers.location || '').split('/').slice(-2)[0];
    const page = await t.api('GET', `/spaces/${slug}/edit`, { session: alice });
    const spaceId = JSON.parse(page.text.match(/<script type="application\/json" id="sp-boot">([\s\S]*?)<\/script>/)[1].replace(/\\u003c/g, '<')).space.id;

    let s = null;
    await check('the editor opens one event stream and is told where the build is at once', async () => {
        s = await openStream(t, slug, alice);
        assert.strictEqual(s.status, 200);
        assert.match(String(s.headers['content-type']), /^text\/event-stream/);
        assert.strictEqual(s.headers['x-accel-buffering'], 'no', 'nginx passes each event on as it comes');
        const first = await s.next((j) => j.status === 'running');
        assert.strictEqual(first.task, TASK);
        assert.strictEqual(first.publish, null);
    });

    await check('what the agent writes reaches the open editor without it asking, and without Actor being asked', async () => {
        const asked = actorCalls.filter((c) => c.method === 'GET').length;
        const from = s.events.length;
        const write = await agent('PUT', `/api/v1/builder/spaces/${spaceId}/files`, alice, { files: [{ path: 'index.html', content: '<h1>90s cartoons</h1>' }] });
        assert.strictEqual(write.status, 200, write.text);
        const got = await s.next((j) => j.files && j.files.some((f) => f.content === '<h1>90s cartoons</h1>'), from);
        assert.strictEqual(got.status, 'running');
        assert.strictEqual(actorCalls.filter((c) => c.method === 'GET').length, asked, 'the stream reads what Space knows');
    });

    await check('the agent asking to publish shows beside the preview as it happens', async () => {
        const from = s.events.length;
        const ask = await agent('POST', `/api/v1/builder/spaces/${spaceId}/publish`, alice, {});
        assert.strictEqual(ask.status, 200, ask.text);
        const got = await s.next((j) => j.publish && j.publish.state === 'pending', from);
        assert.strictEqual(got.publish.id, ask.json().approval_id);
    });

    await check('when the task ends the stream says so and closes', async () => {
        const from = s.events.length;
        taskState = 'succeeded';
        await t.ctx.spaceAgentWatch.tick();
        const got = await s.next((j) => j.status === 'done', from);
        assert.strictEqual(got.task, TASK);
        for (let i = 0; i < 20 && !s.ended(); i++) await new Promise((r) => setTimeout(r, 25));
        assert.ok(s.ended(), 'the stream ended with the task');
        assert.strictEqual(t.ctx.spaceLive.count(spaceId), 0, 'nothing is left listening');
    });

    await check('only the maker, on this site, may follow it', async () => {
        const other = await openStream(t, slug, bob);
        assert.strictEqual(other.status, 404, 'another person\'s space is not there');
        other.close();
        const cross = await openStream(t, slug, alice, { 'sec-fetch-site': 'cross-site' });
        assert.strictEqual(cross.status, 403, 'a page elsewhere cannot open it');
        cross.close();
    });

    await check('the editor follows the stream, and asks every few seconds only without one', async () => {
        const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'space-editor.js'), 'utf8');
        assert.ok(js.includes("new EventSource(base + '/agent/events')"), 'the editor opens the stream');
        assert.ok(!/setTimeout\(agentPoll, 1500\)/.test(js), 'the page no longer starts by asking again and again');
        assert.match(js, /if \(!window\.EventSource\) \{ setTimeout\(agentPoll, delay\); return; \}/, 'asking is the fallback');
    });

    s.close();
    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
