'use strict';
/**
 * geo-orchestrator — protocol-neutral application layer
 * ============================================================================
 * Consumed by the MCP adapter, the HTTP/BFF adapter and the local CLI shell.
 * This package must NOT require @tengence/geo-mcp or @tengence/geo-cli; it only
 * depends on the SDK and the @openai/agents SDK.
 *
 * Public surface:
 *   - schema:        normalizeRunRequest / WriteRunSchema / DiagnoseRunSchema
 *   - events:       subscribe / emit / EVENTS
 *   - runner:       runLoop (one synchronous loop pass)
 *   - task facade: submitRun / getRun / cancelRun / taskFromRow
 *   - assembly:     assembleTools / WRITE_TOOLS / DIAGNOSE_TOOLS
 * ============================================================================
 */

const events = require('./events');
const task = require('./task');
const runner = require('./runner');
const schema = require('./schema');
const tools = require('./tools');

/**
 * Submit a background loop run. Persists a durable task, starts the loop in the
 * background, and returns the task handle. Progress + terminal state are written
 * back to mcp_tasks; subscribers can listen on the in-process event bus or poll
 * the task snapshot.
 *
 * @param {object} opts
 * @param {object} opts.input  raw request { mode, ...mode-specific fields }
 * @param {Array<object>} opts.toolDefs registry-style defs filtered by the adapter
 * @param {number} [opts.appId]
 * @param {string} [opts.name] task label
 * @param {(taskId:string)=>void} [opts.onNotify] transport notification hook
 * @param {number} [opts.ttlMs]
 * @param {number} [opts.pollIntervalMs]
 * @returns {Promise<{taskId:string,status:string,ttlMs:number,pollIntervalMs:number,
 *   createdAt:string,lastUpdatedAt:string}>}
 */
async function submitRun(opts) {
  const { mode, params } = schema.normalizeRunRequest(opts.input || {});
  const provider = params.provider;
  const maxTurns = params.maxTurns;
  const label = opts.name || `${mode}-loop`;

  return task.createTask({
    appId: opts.appId,
    name: label,
    ttlMs: opts.ttlMs,
    pollIntervalMs: opts.pollIntervalMs,
    onNotify: opts.onNotify,
    workFn: async (onProgress, taskId) => {
      const report = await runner.runLoop({
        mode,
        params,
        toolDefs: opts.toolDefs || [],
        provider,
        maxTurns,
        taskId,
        eventSink: (event, payload) => {
          events.emit(event, payload);
          if (typeof onProgress === 'function' && event === events.EVENTS.PROGRESS) {
            onProgress(payload);
          }
        },
      });
      // Persist a coarse progress snapshot alongside the detailed event stream.
      if (typeof onProgress === 'function') {
        onProgress({ status: report.status, toolSequence: report.toolSequence });
      }
      return report;
    },
  });
}

/** Read a task snapshot by handle. */
async function getRun(taskId, appId) {
  const row = await task.getTask(appId, taskId);
  return task.taskFromRow(row);
}

/** Cooperative cancel. */
async function cancelRun(taskId, appId) {
  const row = await task.cancelTask(appId, taskId);
  return task.taskFromRow(row);
}

module.exports = {
  // schema
  normalizeRunRequest: schema.normalizeRunRequest,
  WriteRunSchema: schema.WriteRunSchema,
  DiagnoseRunSchema: schema.DiagnoseRunSchema,
  // events
  events,
  subscribe: events.subscribe,
  emit: events.emit,
  EVENTS: events.EVENTS,
  // runner
  runLoop: runner.runLoop,
  bridgeItems: runner.bridgeItems,
  // task facade
  submitRun,
  getRun,
  cancelRun,
  taskFromRow: task.taskFromRow,
  resolveCurrentAppId: task.resolveCurrentAppId,
  // assembly
  assembleTools: tools.assembleTools,
  executeTool: tools.executeTool,
  buildInstructions: require('./prompts').buildInstructions,
  WRITE_TOOLS: tools.WRITE_TOOLS,
  DIAGNOSE_TOOLS: tools.DIAGNOSE_TOOLS,
};
