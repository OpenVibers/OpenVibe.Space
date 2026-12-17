'use strict';
/**
 * The channel site (plan L.5 item 4, 11-29: openvibe.website "for streamers first: a channel site … in one step"):
 * OV.channel reads a channel's public face from OpenVibe.Live over loopback (a stand-in Live here), cut to what a site
 * shows, cached a minute; the Channel site template fills itself from it. Private recordings, hidden or non-https
 * links never reach a site.
 */
const assert = require('assert');
const http = require('http');

const CHANNEL = {
    channel: {
        username: 'alice', display_name: 'Alice Streams', title: 'Cozy builds, twice a week', bio: 'I build tiny worlds.', category: 'games',
        follower_count: 1204, avatar_url: 'https://openvibe.media/o/med_ALICE', profile_color: '#e5254b', stream_key: 'NEVER-SHOWN',
        social_links: [
            { kind: 'youtube', name: 'YouTube', url: 'https://youtube.com/@alice', handle: '@alice', hidden: false },
            { kind: 'twitch', name: 'Twitch', url: 'https://twitch.tv/alice', hidden: true },
            { kind: 'site', name: 'Old site', url: 'http://alice.example', hidden: false },
        ],
    },
    stream: { title: 'Building a lighthouse', viewer_count: 42, started_at: '2026-11-29 18:00:00', thumbnail_url: 'https://openvibe.media/t/live.jpg', is_live: 1 },
    last_session: { title: 'Yesterday', ended_at: '2026-11-28 21:00:00' },
    recent_starts: ['2026-11-28 20:01:00', '2026-11-25 20:03:00', '2026-11-21 19:58:00'],
    vods: [
        { title: 'A public stream', watch_id: 'ABC123', thumbnail_url: 'https://openvibe.media/t/a.jpg', duration_seconds: 7200, created_at: '2026-11-28T20:00:00Z', unique_views: 31, visibility: 'public', is_public: 1, file_path: '/srv/secret.mp4' },
        { title: 'A private stream', watch_id: 'PRIV1', visibility: 'private', is_public: 0 },
    ],
    clips: [{ title: 'The lighthouse falls', watch_id: 'CLIP1', thumbnail_url: 'javascript:alert(1)', duration_seconds: 30, created_at: '2026-11-28T20:30:00Z', unique_views: 9 }],
};

(async () => {
    const asked = [];
    let alice;
    const live = http.createServer((req, res) => {
        asked.push(req.url);
        if (req.url === `/api/streams/channel/by-subject/${alice.subject}`) {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ ...CHANNEL, channel: { ...CHANNEL.channel, subject_id: alice.subject, username: 'renamed_alice', display_name: 'Renamed_Alice' } }));
        }
        const m = /^\/api\/streams\/channel\/([^/?]+)$/.exec(req.url);
        if (m && decodeURIComponent(m[1]) === 'alice') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(CHANNEL)); }
        res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"Channel not found"}');
    });
    await new Promise((r) => live.listen(0, '127.0.0.1', r));
    const { boot, check, done } = require('./stageb/boot');
    const t = await boot({ env: { OV_LIVE_INTERNAL_URL: `http://127.0.0.1:${live.address().port}` } });
    const { csrfToken } = require('../server/auth/forms');
    const ORIGIN = 'https://openvibe.space';
    alice = t.user('alice');
    const csrf = (u) => csrfToken(t.config, { subject: u.subject });
    const form = (u, path, fields) => t.api('POST', path, { session: u, form: { csrf: csrf(u), ...fields }, headers: { origin: ORIGIN } });
    const op = (u, slug, o, args) => t.api('POST', `/spaces/${slug}/preview`, { session: u, json: { op: o, args }, headers: { origin: ORIGIN, 'x-csrf-token': csrf(u) } });
    let slug = null;

    await check('a person starts a Channel site; it loads the SDK and fills itself with OV.channel', async () => {
        const r = await form(alice, '/spaces/new', { template: 'site-channel' });
        assert.strictEqual(r.status, 303, r.text);
        slug = /^\/spaces\/([a-z0-9-]+)\/edit$/.exec(r.headers.location)[1];
        const html = require('../server/spaces/templates').files('site-channel')[0].content;
        assert.ok(html.includes('<script src="/_openvibe/sdk.js"></script>') && html.includes('OV.channel('), 'the page asks for its channel');
        assert.ok(!/innerHTML/.test(html), 'channel text goes in as text, never as markup');
    });

    await check('OV.channel: the maker\'s channel by default, cut to what a site shows', async () => {
        const r = await op(alice, slug, 'network.channel', {});
        assert.strictEqual(r.status, 200, r.text);
        const c = r.json().result;
        assert.strictEqual(asked[0], `/api/streams/channel/by-subject/${alice.subject}`, 'the maker\'s own channel');
        assert.deepStrictEqual([c.username, c.name, c.followers, c.url, c.color], ['renamed_alice', 'Renamed_Alice', 1204, `https://openvibe.live/u/${alice.subject}`, '#e5254b']);
        assert.deepStrictEqual(c.live, { title: 'Building a lighthouse', viewers: 42, started_at: '2026-11-29T18:00:00.000Z', thumbnail: 'https://openvibe.media/t/live.jpg' });
        assert.strictEqual(c.recent_starts.length, 3);
        assert.deepStrictEqual(c.videos.map((v) => v.url), ['https://openvibe.video/watch?v=ABC123'], 'private recordings never reach a site');
        assert.strictEqual(c.clips[0].thumbnail, null, 'only https pictures');
        assert.deepStrictEqual(c.links.map((l) => l.name), ['YouTube'], 'hidden and non-https links stay out');
        const text = JSON.stringify(c);
        assert.ok(!text.includes('NEVER-SHOWN') && !text.includes('/srv/secret'), 'nothing past the public face');
    });

    await check('another channel by name; no such channel is null; a bad name is refused; a minute\'s cache', async () => {
        const before = asked.length;
        assert.strictEqual((await op(alice, slug, 'network.channel', {})).json().result.username, 'renamed_alice');
        assert.strictEqual(asked.length, before, 'cached');
        assert.strictEqual((await op(alice, slug, 'network.channel', { username: 'alice' })).json().result.username, 'alice');
        assert.strictEqual((await op(alice, slug, 'network.channel', { username: 'alice' })).json().result.username, 'alice');
        assert.strictEqual(asked.length, before + 2, 'name lookups are not cached');
        assert.strictEqual((await op(alice, slug, 'network.channel', { username: 'nobody_here' })).json().result, null);
        const bad = await op(alice, slug, 'network.channel', { username: '../admin' });
        assert.strictEqual(bad.status, 422);
    });

    await check('the SDK has OV.channel, and it checks the name before calling', async () => {
        const { sdkSource } = require('../server/spaces/sdk');
        const src = sdkSource({ mode: 'live', space: { id: 'spc_X', slug: 'x', name: 'X' }, api: ORIGIN, avatar: '' });
        assert.ok(src.includes("OV.channel = guard(function (username)") && src.includes("call('network.channel'"));
    });

    live.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
