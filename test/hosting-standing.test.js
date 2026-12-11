'use strict';
/**
 * Standing on Space (12-11; the owner: "give them higher limits … if they're a more active user … and also other abuse
 * prevention"): a project's room follows its owner's standing from their session token (stn); a staff override stays
 * exact; a sanctioned owner gets half; a service deploying into the project gets the owner's room, not its own.
 */
const assert = require('assert');
const { boot, check, done } = require('./stageb/boot');

(async () => {
    const t = await boot({});
    const regular = t.user('reggie', { stn: 3 });
    const limited = t.user('lim', { stn: 0 });
    const fresh = t.user('newbie');
    const staff = t.user('root', { role: 'admin' });
    const base = t.config ? t.config.quotas.production : require('../server/hosting-config').load({ NODE_ENV: 'test' }).quotas.production;

    await check('a Regular owner gets four times the room, a sanctioned one half, a token without standing the base', async () => {
        const pr = await t.project(regular, 'Roomy');
        const pl = await t.project(limited, 'Tight');
        const pf = await t.project(fresh, 'Plain');
        const quota = async (who, p) => (await t.api('GET', `/api/v1/projects/${p.id}/quota`, { as: who })).json().quota;
        const qr = await quota(regular, pr);
        assert.strictEqual(qr.deploys_per_day, base.deploysPerDay * 4, JSON.stringify(qr));
        assert.strictEqual(qr.sites, base.sites * 4);
        assert.strictEqual(qr.storage_bytes, base.storageBytes * 4);
        const ql = await quota(limited, pl);
        assert.strictEqual(ql.deploys_per_day, Math.floor(base.deploysPerDay / 2));
        const qf = await quota(fresh, pf);
        assert.strictEqual(qf.deploys_per_day, base.deploysPerDay);
    });

    await check('a staff override stays exact whatever the owner\'s standing', async () => {
        const p = await t.project(regular, 'Override');
        const r = await t.api('PUT', `/api/v1/projects/${p.id}/quota`, { as: staff, json: { deploys_per_day: 7 } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json().quota.deploys_per_day, 7);
    });

    await done();
})().catch((e) => { console.error(e); process.exit(1); });
