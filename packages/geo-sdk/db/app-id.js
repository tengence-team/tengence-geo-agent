'use strict';
/**
 * app_id normalization (db domain)
 * ============================================================================
 * Multi-tenant app_id travels as a STRING slug through the code and the new
 * channel/app/diagnosis/plan/task tables. SQLite TEXT affinity stores an inserted
 * numeric 1 as TEXT "1", and a numeric-bound `app_id = ?` comparison does NOT match
 * a TEXT column value — so every repository entry point normalizes app_id to a
 * string before binding.
 *
 * The legacy INTEGER/BIGINT columns are unaffected: they coerce a string '1' to
 * numeric 1 on both SQLite and MySQL, so a single string representation is
 * compatible with both old and new tables.
 * ============================================================================
 */

const DEFAULT_APP_ID = '1';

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
