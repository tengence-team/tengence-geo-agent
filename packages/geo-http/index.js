'use strict';
/**
 * geo-http — HTTP/BFF adapter factory
 * ============================================================================
 * Builds a Node http.Server exposing the REST + SSE facade over the orchestrator.
 * The tool-definition source is injected via `deps.toolDefsFor(mode)` so this
 * package stays free of the MCP registry; the bin entry wires it to the adapter.
 *
 *   GET  /api/health                 (internal liveness probe, not exposed)
 *   POST /geo/runs
 *   GET  /geo/runs/:taskId
 *   GET  /geo/runs/:taskId/events  (SSE)
 * ============================================================================
 */

const http = require('http');
const auth = require('./auth');
const { createHandler } = require('./routes');

/**
 * @param {object} deps
 * @param {(mode:'write'|'diagnose')=>Array<object>} deps.toolDefsFor
 * @returns {http.Server}
 */
function createHttpServer(deps = {}) {
  const { handleRequest } = createHandler(deps);

  return http.createServer((req, res) => {
    auth.applyCors(res);

    if (req.method === 'OPTIONS') {
      return auth.handleOptions(res);
    }

    // Liveness probe stays open for gateway health checks, matching the MCP HTTP transport.
    const isHealth = req.method === 'GET' && req.url === '/api/health';
    if (!isHealth && !auth.isAuthorized(req)) {
      return auth.unauthorized(res);
    }

    handleRequest(req, res).catch((e) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message || String(e) }));
      }
    });
  });
}

module.exports = { createHttpServer };
