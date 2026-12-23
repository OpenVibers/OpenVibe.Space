'use strict';
/**
 * Is a published space live at its own address? (plan 2026-10-22, "Follow Space builds and publish from the preview")
 *
 * The editor says "Live at <address>" only when this says yes. Being allowed to publish (the hosting switch, or staff)
 * and having a site row is not proof: the address has to lead to this space's site, its active deploy has to be a
 * ready one with the space's index.html, and staff must not have taken it down. The address is resolved by the tenant
 * server's own resolve(), the lookup a visitor's request to that Host goes through, so the answer is what a visitor
 * would get from Space. (Whether DNS and the edge reach Space at all is not checked here.)
 */
function createLiveAt({ tenant, deploys, takedowns = null, spaces }) {
    /** -> { live, url }: url is the space's own address, live true only when that address serves its active deploy. */
    async function check(space) {
        if (!space || !space.site_id) return { live: false, url: null };
        const url = spaces.urlOf(space);
        const no = { live: false, url };
        const found = await tenant.resolve(spaces.hostnameOf(space));
        if (!found || found.kind !== 'site' || found.site.id !== space.site_id) return no;
        const site = found.site;
        if (site.status !== 'active' || !site.active_deploy_id) return no;
        const deploy = await deploys.get(site.active_deploy_id);
        if (!deploy || deploy.state !== 'ready' || deploy.site_id !== site.id) return no;
        if (takedowns && await takedowns.ofSite(site)) return no;
        const files = await deploys.filesOf(deploy.id);
        if (!files.some((f) => f.path === 'index.html')) return no;
        return { live: true, url };
    }
    return { check };
}

module.exports = { createLiveAt };
