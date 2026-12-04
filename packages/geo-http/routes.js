'use strict';
/**
 * HTTP routes (geo-http/routes)
 * ============================================================================
 * Thin BFF facade over the orchestrator. No business rules here: validation,
 * runner, task state and the event bus live in @tengence/geo-orchestrator.
 *
 *   GET  /api/health                 liveness probe (internal, not exposed)
 *   POST /geo/runs                   submit a loop run → task handle
 *   GET  /geo/runs/:taskId           task snapshot (status/progress/result/error)
 *   GET  /geo/runs/:taskId/events    SSE stream of loop events
 * ============================================================================
 */

const orchestrator = require('@tengence/geo-orchestrator');
const sse = require('./sse');

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) { reject(new Error('request body too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

/** Match "/geo/runs/:taskId" and optional suffix ("/events"). */
function matchRunPath(pathname) {
  const m = pathname.match(/^\/geo\/runs\/([^/]+)(\/events)?\/?$/);
  if (!m) return null;
  return { taskId: decodeURIComponent(m[1]), events: !!m[2] };
}

/**
 * @param {object} deps
 * @param {(mode:'write'|'diagnose')=>Array<object>} deps.toolDefsFor
 */
function createHandler(deps) {
  const toolDefsFor = typeof deps.toolDefsFor === 'function' ? deps.toolDefsFor : () => [];

  async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, status: 'UP', service: 'tengence-geo-http', version: require('./package.json').version });
    }

    if (req.method === 'POST' && pathname === '/geo/runs') {
      let body;
      try {
        body = await readBody(req);
      } catch (e) {
        return sendJson(res, 400, { error: `invalid JSON body: ${e.message}` });
      }
      let normalized;
      try {
        normalized = orchestrator.normalizeRunRequest(body);
      } catch (e) {
        return sendJson(res, 400, { error: `invalid run request: ${e.message}` });
      }
      const toolDefs = toolDefsFor(normalized.mode);
      try {
        const handle = await orchestrator.submitRun({ input: body, toolDefs });
        return sendJson(res, 201, handle);
      } catch (e) {
        return sendJson(res, 500, { error: e.message || String(e) });
      }
    }

    const runMatch = matchRunPath(pathname);
    if (runMatch) {
      const { taskId, events } = runMatch;

      if (req.method === 'GET' && !events) {
        const run = await orchestrator.getRun(taskId);
        if (!run) return sendJson(res, 404, { error: `task ${taskId} not found` });
        return sendJson(res, 200, run);
      }

      if (req.method === 'GET' && events) {
        return streamEvents(req, res, taskId);
      }
    }

    sendJson(res, 404, { error: 'not found' });
  }

  /** SSE: replay the current snapshot, then stream bus events until terminal. */
  async function streamEvents(req, res, taskId) {
    const run = await orchestrator.getRun(taskId);
    if (!run) return sendJson(res, 404, { error: `task ${taskId} not found` });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const detach = sse.subscribe(taskId, res);
    const writeFrame = (event, payload) => {
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`); } catch { /* closed */ }
    };

    // Replay latest snapshot for late-connecting readers.
    writeFrame('snapshot', run);

    if (TERMINAL.has(run.status)) {
      writeFrame(run.status === 'completed' ? orchestrator.EVENTS.FINISHED : orchestrator.EVENTS.FAILED, run);
      res.end();
      detach();
      return;
    }

    const unsubscribe = orchestrator.events.subscribe(({ event, payload, at }) => {
      if (!payload || payload.taskId !== taskId) return;
      sse.broadcast(taskId, event, { ...payload, at });
      if (event === orchestrator.EVENTS.FINISHED || event === orchestrator.EVENTS.FAILED) {
        unsubscribe();
        res.end();
        detach();
      }
    });

    req.on('close', () => { unsubscribe(); detach(); });
  }

  return { handleRequest };
}

module.exports = { createHandler };
