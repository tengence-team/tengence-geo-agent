#!/usr/bin/env node
'use strict';
/**
 * geo-http standalone entry (geo-http/bin/geo-http.js)
 * ============================================================================
 * Boots the HTTP/BFF adapter over the orchestrator. First phase: same process as
 * the MCP server, independent bin entry. Tool definitions are selected through
 * the MCP adapter (shared registry whitelist); the runner itself is protocol-neutral.
 *
 * Usage:
 *   GEO_HTTP_PORT=8788 GEO_HTTP_TOKEN=sk-xxx SITES_ROOT=~/tengence/sites \
 *     node packages/geo-http/bin/geo-http.js
 *
 * Env:
 *   GEO_HTTP_PORT     listen port (default 8788)
 *   GEO_HTTP_TOKEN    Bearer token (falls back to GEO_MCP_TOKEN; unset = open, local only)
 *   GEO_HTTP_CORS_ORIGIN  enable scoped CORS for this origin (off by default)
 *   SITES_ROOT / DB_DRIVER / DB_PATH  SDK storage config (inherited from environment)
 * ============================================================================
 */

const sdk = require('@tengence/geo-sdk');
const { createHttpServer } = require('..');
const { selectToolDefs } = require('@tengence/geo-mcp/agent/adapter');

const PORT = parseInt(process.env.GEO_HTTP_PORT || '8788', 10);
const TOKEN = process.env.GEO_HTTP_TOKEN || process.env.GEO_MCP_TOKEN || '';

function main() {
  const server = createHttpServer({
    toolDefsFor: (mode) => selectToolDefs(mode),
  });

  server.listen(PORT, () => {
    console.error(`[geo-http] HTTP listening on http://127.0.0.1:${PORT}/`);
    console.error('[geo-http] routes: GET /api/health · POST /api/agent/runs · GET /api/agent/runs/:id · GET /api/agent/runs/:id/events');
    if (TOKEN) {
      console.error(`[geo-http] Auth: Bearer ${TOKEN.slice(0, 4)}…`);
    } else {
      console.error('[geo-http] ⚠️ no token configured; no auth (local debugging only)');
    }
    try {
      const workspace = sdk.workspace.current();
      console.error(`[geo-http] workspace=${workspace || '(not bound)'} sites=${sdk.site.listSites().join(', ') || '(none)'} driver=${sdk.db.driver()}`);
    } catch (_) { /* startup info is best-effort */ }
  });

  const shutdown = () => { server.close(() => process.exit(0)); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
