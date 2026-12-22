'use strict';
/**
 * Durable task facade (geo-orchestrator/task)
 * ============================================================================
 * Protocol-neutral background task bookkeeping on top of the existing
 * tengence_geo_geo_tasks table (no new table). A task is persisted `working`
 * before the background work starts; the runner writes back progress snapshots
 * and a terminal result/error.
 *
 * Transport notification is an injected hook, not a hard dependency: the MCP
 * adapter wires `onNotify` to its resources/updated notifier; the HTTP adapter
 * leaves it unset and lets SSE readers poll/derive state from the DB snapshot.
 * ============================================================================
 */

const crypto = require('crypto');
const t = require('@tengence/geo-sdk');

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_POLL_MS = 2000;

/** Resolve the current tenant app_id (workspace site env, else APP_ID, else 1). */
function resolveCurrentAppId() {
  try {
    t.workspace.current();
    const keys = t.site.listSites();
    if (keys.length) {
      const s = t.site.loadSite(keys[0]);
      return t.db.appId.normalizeAppId(process.env.APP_ID || (s && s.env && s.env.APP_ID) || 'tengence');
    }
  } catch (_) { /* fall through */ }
  return t.db.appId.normalizeAppId(process.env.APP_ID);
}

function safeJson(s) {
  try { return JSON.parse(s); } catch (_) { return s; }
}

/** Map a DB row to a plain task object. */
function taskFromRow(row) {
  if (!row) return null;
  const task = {
    taskId: row.task_id,
    status: row.status,
    ttlMs: row.ttl_ms == null ? null : Number(row.ttl_ms),
    pollIntervalMs: row.poll_interval_ms == null ? null : Number(row.poll_interval_ms),
    createdAt: row.created_at,
    lastUpdatedAt: row.updated_at,
  };
  if (row.progress) task.progress = safeJson(row.progress);
  if (row.result) task.result = safeJson(row.result);
  if (row.error) task.error = safeJson(row.error);
  return task;
}

/**
 * Create a durable background task.
 * @param {object} opts
 * @param {number} [opts.appId] defaults to resolveCurrentAppId()
 * @param {string} opts.name task label
 * @param {number} [opts.ttlMs]
 * @param {number} [opts.pollIntervalMs]
 * @param {(taskId:string)=>void} [opts.onNotify] optional notification hook
 *   invoked after every progress write and after terminal state is written.
 * @param {(onProgress:(p:object)=>void, taskId:string)=>Promise<any>} opts.workFn
 *   background work; its resolved value becomes the terminal `result`.
 * @returns {Promise<{taskId:string,status:string,ttlMs:number,pollIntervalMs:number,
 *   createdAt:string,lastUpdatedAt:string}>}
 */
async function createTask(opts) {
  const appId = opts.appId === undefined ? resolveCurrentAppId() : t.db.appId.normalizeAppId(opts.appId);
  const taskId = crypto.randomUUID();
  const ttlMs = opts.ttlMs === undefined ? DEFAULT_TTL_MS : Number(opts.ttlMs);
  const pollIntervalMs = opts.pollIntervalMs === undefined ? DEFAULT_POLL_MS : Number(opts.pollIntervalMs);
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + ttlMs).toISOString();

  await t.db.withConn((conn) =>
    t.db.geoTasks.insert(conn, appId, {
      task_id: taskId,
      name: opts.name,
      status: 'working',
      ttl_ms: ttlMs,
      poll_interval_ms: pollIntervalMs,
      expires_at: expiresAt,
    })
  );

  const notify = typeof opts.onNotify === 'function' ? opts.onNotify : () => {};

  const onProgress = (p) => {
    try {
      t.db
        .withConn((conn) => t.db.geoTasks.update(conn, appId, taskId, { progress: JSON.stringify(p) }))
        .then(() => notify(taskId))
        .catch(() => {});
    } catch { /* progress must never break the run */ }
  };

  setImmediate(async () => {
    try {
      const result = await opts.workFn(onProgress, taskId);
      await t.db.withConn((conn) =>
        t.db.geoTasks.update(conn, appId, taskId, { status: 'completed', result: JSON.stringify(result) })
      );
    } catch (e) {
      const message = e && e.message ? e.message : String(e);
      await t.db.withConn((conn) =>
        t.db.geoTasks.update(conn, appId, taskId, { status: 'failed', error: JSON.stringify({ message }) })
      );
    } finally {
      notify(taskId);
    }
  });

  return {
    taskId,
    status: 'working',
    ttlMs,
    pollIntervalMs,
    createdAt,
    lastUpdatedAt: createdAt,
  };
}

/** Read current task state. */
async function getTask(appId, taskId) {
  const id = appId === undefined ? resolveCurrentAppId() : t.db.appId.normalizeAppId(appId);
  return t.db.withConn((conn) => t.db.geoTasks.getByTaskId(conn, id, String(taskId)));
}

/** Cooperative cancel; terminal states are sticky in the repo. */
async function cancelTask(appId, taskId) {
  const id = appId === undefined ? resolveCurrentAppId() : t.db.appId.normalizeAppId(appId);
  const row = await t.db.withConn((conn) => t.db.geoTasks.getByTaskId(conn, id, String(taskId)));
  if (!row) return null;
  await t.db.withConn((conn) => t.db.geoTasks.update(conn, id, String(taskId), { status: 'cancelled' }));
  return getTask(id, taskId);
}

module.exports = {
  DEFAULT_TTL_MS,
  DEFAULT_POLL_MS,
  resolveCurrentAppId,
  safeJson,
  taskFromRow,
  createTask,
  getTask,
  cancelTask,
};
