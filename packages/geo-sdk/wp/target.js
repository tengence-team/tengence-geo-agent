/**
 * WordPress endpoint & credential resolution (the only entry of the wp domain)
 * ============================================================================
 * Consolidation note (batch B): pre-refactor, the `apiUrl` and the `Basic` auth
 * header were assembled in 4 places; now resolved by this module only.
 *
 * Credential source (2026-12-04): the WP channel row in `tengence_geo_channels`
 * is the preferred source (encrypted credentials envelope + config JSON). When
 * the DB row is absent or the channel has not been primed yet, resolution falls
 * back to the site `.env` (WP_URL / WP_USERNAME / WP_PASSWORD) as a transitional
 * fallback. See `wp/credentials.js` for the resolution order.
 *
 * Usage:
 *   const { wpTarget } = require('../wp/target');
 *   const { apiUrl, authHeader, siteKey } = wpTarget();
 * ============================================================================
 */

const { loadSite } = require('../site/config');
const creds = require('./credentials');

/**
 * Resolve the WP API target
 * @param {string} [siteKey] explicit site key. Required for in-process callers that
 *   have no `--site` in argv (e.g. MCP tool calls): without it loadSite() falls back
 *   to the `tengence` default, which does not exist in a multi-site workspace.
 *   Omitting it keeps the previous behavior exactly (geo-cli bins pass --site).
 * @returns {{siteKey:string, wpUrl:string, wpApiUrl:string, apiUrl:string, authHeader:string}}
 * @throws when endpoint / username / password are missing (no plaintext fallback)
 */
function wpTarget(siteKey) {
  const SITE = siteKey ? loadSite(siteKey) : loadSite();
  const c = creds.syncResolve(SITE.siteKey);
  const username = c.username;
  const password = c.password;
  const wpUrl = c.endpoint || '';

  if (!username || !password) {
    throw new Error(
      `Missing WordPress credentials: store the wordpress-main channel in the DB, or set WP_USERNAME / WP_PASSWORD in sites/${SITE.siteKey}/.env`
    );
  }
  if (!wpUrl) {
    throw new Error(
      `Missing WordPress endpoint: set the channel endpoint in the DB, or WP_URL (and optionally WP_API_URL) in sites/${SITE.siteKey}/.env`
    );
  }

  const wpApiUrl = c.apiUrl || `${wpUrl}/wp-json`;
  return {
    siteKey: SITE.siteKey,
    wpUrl,
    wpApiUrl,
    apiUrl: `${wpApiUrl.replace(/\/$/, '')}/wp/v2`,
    authHeader: 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64'),
  };
}

module.exports = { wpTarget };
