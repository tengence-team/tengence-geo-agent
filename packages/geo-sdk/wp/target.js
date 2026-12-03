/**
 * WordPress endpoint & credential resolution (the only entry of the wp domain)
 * ============================================================================
 * Consolidation note (batch B): pre-refactor, the `apiUrl` and the `Basic` auth
 * header were assembled in 4 places:
 *   - publish-from-db.js   CONFIG.wp + AUTH_HEADER
 *   - wp/media.js          resolveWpUploadTarget()
 *   - taxonomy.js          authHeader()
 *   - wordpress-update-article.py create_auth_header()
 * Now resolved by this module only; everything is read from sites/<site>/.env
 * (injected into process.env by loadSite), no hard-coding, no plaintext fallback.
 *
 * Usage:
 *   const { wpTarget } = require('../wp/target');
 *   const { apiUrl, authHeader, siteKey } = wpTarget();
 * ============================================================================
 */

const { loadSite } = require('../site/config');

/**
 * Resolve the WP API target
 * @param {string} [siteKey] explicit site key. Required for in-process callers that
 *   have no `--site` in argv (e.g. MCP tool calls): without it loadSite() falls back
 *   to the `tengence` default, which does not exist in a multi-site workspace.
 *   Omitting it keeps the previous behavior exactly (geo-cli bins pass --site).
 * @returns {{siteKey:string, wpUrl:string, wpApiUrl:string, apiUrl:string, authHeader:string}}
 * @throws when WP_URL / WP_USERNAME / WP_PASSWORD are missing (no fallback)
 */
function wpTarget(siteKey) {
  const SITE = siteKey ? loadSite(siteKey) : loadSite();
  // Site-scoped first: a long-lived MCP process serves many sites, and loadSite()
  // never overwrites already-set process.env values, so reading process.env here
  // would silently keep credentials of whichever site was loaded first.
  const env = SITE.env || {};
  const username = env.WP_USERNAME;
  const password = env.WP_PASSWORD;
  const wpUrl = env.WP_URL || '';

  if (!username || !password) {
    throw new Error(
      `Missing WordPress credentials: set WP_USERNAME / WP_PASSWORD in sites/${SITE.siteKey}/.env`
    );
  }
  if (!wpUrl) {
    throw new Error(
      `Missing WordPress endpoint: set WP_URL (and optionally WP_API_URL) in sites/${SITE.siteKey}/.env`
    );
  }

  const wpApiUrl = env.WP_API_URL || `${wpUrl}/wp-json`;
  return {
    siteKey: SITE.siteKey,
    wpUrl,
    wpApiUrl,
    apiUrl: `${wpApiUrl.replace(/\/$/, '')}/wp/v2`,
    authHeader: 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64'),
  };
}

module.exports = { wpTarget };
