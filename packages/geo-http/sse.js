'use strict';
/**
 * SSE connection registry (geo-http/sse)
 * ============================================================================
 * In-process fan-out: the orchestrator event bus emits normalized events; this
 * registry routes them to the open EventSource connections for that task.
 * Single-process by design (first phase); late-connecting readers replay the DB
 * snapshot in the route handler before subscribing.
 * ============================================================================
 */

const HEARTBEAT_MS = 15000;

/** @type {Map<string, Set<import('http').ServerResponse>>} */
const connections = new Map();

function write(res, frame) {
  try { res.write(frame); } catch { /* socket already closed */ }
}

/**
 * Attach a response to a task's SSE fan-out.
 * @param {string} taskId
 * @param {import('http').ServerResponse} res
 * @returns {() => void} detach
 */
function subscribe(taskId, res) {
  let set = connections.get(taskId);
  if (!set) {
    set = new Set();
    connections.set(taskId, set);
  }
  set.add(res);

  const heartbeat = setInterval(() => write(res, ': ping\n\n'), HEARTBEAT_MS);

  return () => {
    clearInterval(heartbeat);
    set.delete(res);
    if (set.size === 0) connections.delete(taskId);
  };
}

/** Push one event frame to every open connection for the task. */
function broadcast(taskId, event, payload) {
  const set = connections.get(taskId);
  if (!set) return;
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of set) write(res, frame);
}

/** Count open connections for a task (test/observability). */
function count(taskId) {
  const set = connections.get(taskId);
  return set ? set.size : 0;
}

module.exports = { subscribe, broadcast, count, HEARTBEAT_MS };
