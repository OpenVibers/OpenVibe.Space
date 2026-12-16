'use strict';
// A project's overview shows people, not IDs (12-16, Codex's UI note #1467: at 390 px the project ID sat under the role
// badges and Members printed a principal ID). The IDs fold under "IDs" with Copy; your own row says You and your name;
// an app says it is one; anyone else keeps the ID the add form takes.
const assert = require('assert');
const pages = require('../server/render/hosting-pages');
const html = pages.project({
    project: { id: 'prj_01M9MT2YSTXEKS7ZDMQZN3G2SK', name: 'site', environment: 'production', owner_subject: 'usr_me', network_project_id: 'npj_1' },
    role: 'owner', sites: [], quota: { storageBytes: 1, deploysPerDay: 1, sites: 1, customDomains: 1, maxFiles: 1, maxFileBytes: 1 },
    usage: { storageBytes: 0, deploysLast24h: 0, sites: 0, customDomains: 0 },
    members: [{ principal: 'usr_me', role: 'owner' }, { principal: 'app:app_bot', role: 'deployer' }, { principal: 'usr_other', role: 'maintainer' }],
    csrf: 'x', siteUrl: () => 'https://x.openvibe.space', viewer: { kind: 'user', subject: 'usr_me', user: { display_name: 'Alex', username: 'alex' } },
});
const chips = /<p class="hd-chips">[\s\S]*?<\/p>/.exec(html)[0];
assert.ok(!chips.includes('prj_'), 'no project ID among the chips');
assert.match(html, /<details class="hd-ids"><summary>IDs<\/summary><p>Project <code id="hd-project-id">prj_01M9MT2YSTXEKS7ZDMQZN3G2SK<\/code> <button type="button" class="hd-link" data-ovk-copy="#hd-project-id">Copy<\/button><br>Network project <code>npj_1<\/code>/);
assert.match(html, /<td><b>You<\/b> <span class="hd-muted">Alex<\/span><\/td>/, 'your own row');
assert.match(html, /<td>App <code>app_bot<\/code><\/td>/, 'an app');
assert.match(html, /<td><code>usr_other<\/code><\/td>/, 'someone else keeps the ID');
assert.match(html, /<th>Member<\/th>/);
console.log('project-ids-folded: people, not IDs');
