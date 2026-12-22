'use strict';
/**
 * The watcher (plan 2026-10-22 §Z stage Z1): Space follows the task of the person's agent that builds a space.
 *
 * Every few seconds it asks OpenVibe.Actor how the task is doing, and it publishes the step into the network's
 * agent namespace (server/spaces/steps.js), so the person sees it in the one timeline behind the Dock. The space's
 * own page asks Actor the same question while it is open, and shows the space's live preview.
 *
 * The watcher is the safety net: when the person closes the page, the task keeps running and the Dock still shows
 * what it is doing.
 */

/** Actor's task states, and the ones Space keeps (running, waiting, done, failed). */
const { STATE } = require('./agent');

function createAgentWatcher({ config, spaces, agent, steps = null, log = console }) {
    const enabled = Boolean(agent && agent.enabled) && config.builder.mode === 'agent';
    const intervalMs = config.builder.pollMs;
    let timer = null;
    let busy = false;

    /**
     * One space: ask Actor about its task. Only an answer about the task the space still has changes the space: a
     * person may start a new task while Actor is being asked about the old one. Actor not answering is not an
     * ending (agent.task throws): the space keeps its state and the next round asks again.
     */
    async function follow(space) {
        const person = space.owner_subject;
        const taskId = space.agent_task_id;
        let t;
        try {
            t = await agent.task({ person, id: taskId });
        } catch (err) {
            log.warn('[Spaces agent] asking again next round:', (err && err.message) || err);
            return;
        }
        // The space's state changes only while the space still has this task (setAgentState answers false when a
        // new task took its place meanwhile); the Dock's step is this task's own (its id), so it is told either way.
        if (!t) {
            // Actor says the task is not there (a confirmed ending).
            await spaces.setAgentState(space, 'failed', taskId);
            if (steps) await steps.ended({ space, person, taskId, ok: false, reason: 'the task is gone' });
            return;
        }
        const state = STATE[t.state] || 'running';
        if (state !== space.agent_task_state) {
            const current = await spaces.setAgentState(space, state, taskId);
            if (current && state === 'running' && steps) await steps.working({ space, person, taskId });
        }
        if (state === 'done' || state === 'failed') {
            if (steps) {
                await steps.ended({
                    space, person, taskId, ok: state === 'done',
                    reason: state === 'done' ? null : (t.error && (t.error.detail || t.error.code)) || t.error || t.state || 'the task did not finish',
                });
            }
        }
    }

    /** One round: every space whose agent task is still open, asked about its task. */
    async function tick() {
        if (busy) return;
        busy = true;
        try {
            const rows = await spaces.agentRunning();
            for (const space of rows) {
                try { await follow(space); } catch (err) { log.warn('[Spaces agent]', (err && err.message) || err); }
            }
        } catch (err) {
            log.warn('[Spaces agent]', (err && err.message) || err);
        } finally {
            busy = false;
        }
    }

    return {
        enabled,
        tick,
        /** The watcher runs only when the agent is the builder; otherwise the old AI loop stays in charge. */
        start() {
            if (!enabled || timer) return;
            timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
            if (timer.unref) timer.unref();
        },
        stop() {
            if (timer) clearInterval(timer);
            timer = null;
        },
    };
}

module.exports = { createAgentWatcher, STATE };
