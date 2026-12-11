'use strict';
/**
 * A person's standing on Space (12-11; the owner: "give them higher limits … if they're a more active user … and also
 * other abuse prevention"). OpenVibe.Network signs one level into every session token (`stn`, openvibe-sdk/standing:
 * 0 Limited ×0.5 after a sanction, 1 New ×1, 2 Member ×2, 3 Regular ×4, 4 Trusted ×8). Space remembers the level each
 * person's own token last carried, so a project's room follows its OWNER, whoever deploys into it (a maintainer, a
 * service like svc:powerchat). Kept in this process: after a restart a person counts as New until their token is seen
 * again. The host's own guards (upload size, concurrency, free disk) never scale.
 */
const { levelOf, scale, describe } = require('openvibe-sdk/standing');

const seen = new Map();   // usr_… → level
const MAX = 100000;

/** Called with every verified person token. */
function note(subject, claims) {
    const level = levelOf(claims);
    if (!subject || level == null) return;
    seen.delete(subject);
    seen.set(subject, level);
    if (seen.size > MAX) seen.delete(seen.keys().next().value);
}

/** The level a person's token last carried, or null. */
function levelOfSubject(subject) {
    return subject && seen.has(subject) ? seen.get(subject) : null;
}

/** A limit scaled by a person's standing (the base when it is unknown). */
function scaledFor(subject, base, opts) {
    return scale(base, levelOfSubject(subject), opts);
}

/** { level, name, factor } for a page, or null. */
function describeSubject(subject) {
    return describe(levelOfSubject(subject));
}

module.exports = { note, levelOfSubject, scaledFor, describeSubject, _reset: () => seen.clear() };
