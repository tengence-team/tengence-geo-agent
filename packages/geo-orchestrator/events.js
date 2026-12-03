'use strict';
/**
 * In-process event bus (geo-orchestrator/events)
 * ============================================================================
 * Neutral publish/subscribe channel for closed-loop progress. Adapters (MCP
 * notifications, HTTP SSE stream, CLI console) subscribe to the same bus;
 * the orchestrator emits normalized events without knowing who consumes them.
 *
 * This is a single-process bus by design (first phase, one deployed instance).
 * Terminal state and progress snapshots are also persisted to mcp_tasks so a
 * late-connecting SSE reader can replay the latest snapshot instead of missing
 * earlier events.
 * ============================================================================
 */

const { EventEmitter } = require('events');

const EVENTS = {
  STARTED: 'run_started',
  TOOL_CALL: 'tool_call',
  TOOL_RESULT: 'tool_result',
  GATE_RESULT: 'gate_result',
  PROGRESS: 'progress',
  REPORT_READY: 'report_ready',
  FINISHED: 'run_finished',
  FAILED: 'run_failed',
};

const bus = new EventEmitter();
// Long-running loops fan out a handful of listeners per run; drop the cap.
bus.setMaxListeners(0);

/**
 * Subscribe to every loop event.
 * @param {(event: {event:string, payload:object, at:string}) => void} handler
 * @returns {() => void} unsubscribe
 */
function subscribe(handler) {
  bus.on('event', handler);
  return () => bus.off('event', handler);
}

/**
 * Emit a normalized event to all current subscribers.
 * @param {string} event one of EVENTS
 * @param {object} payload
 */
function emit(event, payload = {}) {
  bus.emit('event', { event, payload, at: new Date().toISOString() });
}

module.exports = { EVENTS, subscribe, emit, bus };
