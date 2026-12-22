'use strict';
/**
 * The editor follows a space's build as it happens (plan 2026-10-22, "Follow Space builds and publish from the preview").
 *
 * Every change that matters to a space being built by the person's agent (the task's state, the files the agent
 * writes, a publish request and its answer) tells this hub; the editor's event stream
 * (GET /spaces/:slug/agent/events, server/spaces/pages.js) listens for that one space and sends a fresh snapshot.
 * So the page no longer asks every few seconds: it is told.
 *
 * Space runs as one process (unit openvibe-space), and every one of those changes is made in it (the builder API,
 * the watcher, the person's answer), so an in-process hub sees them all. A stream that is cut reconnects on its own
 * (EventSource), and the editor falls back to asking when there is no stream at all.
 */

const MAX_PER_SPACE = 8;   // open editor tabs of one space; more are refused and those tabs ask instead

function createLive() {
    const listeners = new Map();   // space id -> Set<fn>

    /** Listen for one space. Answers the function that stops listening, or null when the space has enough already. */
    function listen(spaceId, fn) {
        const id = String(spaceId || '');
        let set = listeners.get(id);
        if (!set) { set = new Set(); listeners.set(id, set); }
        if (set.size >= MAX_PER_SPACE) return null;
        set.add(fn);
        return () => {
            set.delete(fn);
            if (!set.size && listeners.get(id) === set) listeners.delete(id);
        };
    }

    /** Something changed in this space. A listener that throws never stops the change that told us. */
    function notify(spaceId) {
        const set = listeners.get(String(spaceId || ''));
        if (!set) return;
        for (const fn of [...set]) { try { fn(); } catch { /* a closed stream; it removes itself */ } }
    }

    return { listen, notify, count: (spaceId) => (listeners.get(String(spaceId || '')) || { size: 0 }).size };
}

module.exports = { createLive, MAX_PER_SPACE };
