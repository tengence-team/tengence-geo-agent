'use strict';
/**
 * HTTP auth + CORS helpers (geo-http/auth)
 * ============================================================================
 * First-phase auth: a single Bearer token from the environment (GEO_HTTP_TOKEN,
 * falling back to GEO_MCP_TOKEN). No IdP/OAuth in this phase. CORS is off unless
 * GEO_HTTP_CORS_ORIGIN is set; in production the fronting gateway owns CORS/TLS/ACL.
 * ============================================================================
 */

const TOKEN = process.env.GEO_HTTP_TOKEN || process.env.GEO_MCP_TOKEN || '';
const CORS_ORIGIN = process.env.GEO_HTTP_CORS_ORIGIN || '';

const CORS = CORS_ORIGIN
  ? {
      'Access-Control-Allow-Origin': CORS_ORIGIN,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Expose-Headers': 'Content-Type',
    }
  : null;

function applyCors(res) {
  if (CORS) Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
}

/** Preflight OPTIONS response. */
function handleOptions(res) {
  applyCors(res);
  res.writeHead(204);
  res.end();
}

/**
 * Authorize a request against the configured token. No token configured = open
 * (local debugging only), matching the MCP HTTP transport behavior.
 */
function isAuthorized(req) {
  if (!TOKEN) return true;
  const auth = req.headers.authorization || '';
  return auth === `Bearer ${TOKEN}`;
}

function unauthorized(res) {
  res.writeHead(401, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Unauthorized: missing or wrong Bearer token' }));
}

module.exports = { TOKEN, CORS, applyCors, handleOptions, isAuthorized, unauthorized };
