'use strict';
/**
 * app_id normalization (db domain)
 * ============================================================================
 * Multi-tenant app_id travels as a STRING slug (e.g. `tengence`, `greatemat`)
 * through the code and every table. SQLite TEXT affinity stores an inserted
 * numeric 1 as TEXT "1", and a numeric-bound `app_id = ?` comparison does NOT match
 * a TEXT column value — so every entry point normalizes app_id to a trimmed
 * string before binding.
 *
 * v14 (2026-12-22): legacy INTEGER/BIGINT app_id columns were rebuilt to TEXT and
 * the former default tenant `1` was renamed `tengence` by the one-off script
 * scripts/migrate-appid-text-2026-12-22.js.
 * ============================================================================
 */

/**
 * Default legacy tenant slug. The former numeric tenant `1` was renamed
 * `tengence` by scripts/migrate-appid-text-2026-12-22.js, so the safety-net
 * fallback matches the renamed legacy tenant rather than the obsolete `1`.
 * @type {string}
 */
const DEFAULT_APP_ID = 'tengence';

/**
 * Normalize a tenant app_id to its canonical string form.
 * @param {*} value raw app_id (env var, call arg, or row value)
 * @param {string} [fallback] fallback when the value is null/undefined/empty
 * @returns {string} non-empty trimmed string app_id
 */
function normalizeAppId(value, fallback = DEFAULT_APP_ID) {
  if (value === null || value === undefined) return fallback;
  const v = String(value).trim();
  return v === '' ? fallback : v;
}

module.exports = { DEFAULT_APP_ID, normalizeAppId };
