'use strict';
/**
 * Application-level config repository (db domain) — table tengence_geo_app_configs
 * ============================================================================
 * One row per app. An app is the SEO content-production workspace: it owns the
 * keyword matrix, article plans, and the diagnosis/monitor setup, and dispatches
 * finished articles to one or more channels.
 *
 * Multi-tenant isolation basis = app_id (string slug). All writes go through
 * conn.query under a withConn transaction (never direct sqlite access).
 * ============================================================================
 */

const { TABLES } = require('./schema');
const { parseJsonValue } = require('./value');
const { normalizeAppId } = require('./app-id');

const TABLE = TABLES.appConfigs;

/** Normalize a row record: decode JSON columns. */
function normalizeRow(row) {
  if (!row) return null;
  return {
    ...row,
    monitor_config: parseJsonValue(row.monitor_config, {}),
    settings: parseJsonValue(row.settings, {}),
  };
}

/** Read one app config by app_id. */
async function get(conn, appId) {
  appId = normalizeAppId(appId);
  const [rows] = await conn.query(`SELECT * FROM ${TABLE} WHERE app_id = ? LIMIT 1`, [appId]);
  return normalizeRow(rows[0] || null);
}

/** List app configs (optional status filter), newest first. */
async function list(conn, filters = {}) {
  let sql = `SELECT * FROM ${TABLE}`;
  const params = [];
  if (filters.status) {
    sql += ' WHERE status = ?';
    params.push(filters.status);
  }
  sql += ' ORDER BY updated_at DESC';
  const [rows] = await conn.query(sql, params);
  return rows.map(normalizeRow);
}

/**
 * Upsert an app config keyed by app_id: UPDATE the existing row, else INSERT.
 * @param {string} appId
 * @param {object} patch { name?, description?, default_lang?, default_region_market?,
 *   default_region_currency?, default_provider?, monitor_config?, settings?, status? }
 * @returns {Promise<object>} the stored row
 */
async function upsert(conn, appId, patch = {}) {
  appId = normalizeAppId(appId);
  const existing = await get(conn, appId);
  const columns = [
    'name',
    'description',
    'default_lang',
    'default_region_market',
    'default_region_currency',
    'default_provider',
    'monitor_config',
    'settings',
    'status',
  ];
  const serialize = (col, value) =>
    col === 'monitor_config' || col === 'settings'
      ? value == null ? null : JSON.stringify(value)
      : value;

  if (existing) {
    const sets = [];
    const params = [];
    for (const col of columns) {
      if (patch[col] !== undefined) {
        sets.push(`${col} = ?`);
        params.push(serialize(col, patch[col]));
      }
    }
    if (sets.length) {
      params.push(appId);
      await conn.query(
        `UPDATE ${TABLE} SET ${sets.join(', ')}, updated_at = NOW() WHERE app_id = ?`,
        params
      );
    }
    return get(conn, appId);
  }

  const values = columns.map((col) => {
    const raw = patch[col] === undefined ? null : patch[col];
    // `status` is NOT NULL with a default; an explicit NULL on INSERT would bypass
    // the column default in strict mode, so fall back to the active status here.
    if (col === 'status' && (raw === null || raw === '')) return 'active';
    return serialize(col, raw);
  });
  await conn.query(
    `INSERT INTO ${TABLE}
       (app_id, ${columns.join(', ')})
     VALUES (?, ${columns.map(() => '?').join(', ')})`,
    [appId, ...values]
  );
  return get(conn, appId);
}

/** Delete an app config by app_id. */
async function remove(conn, appId) {
  appId = normalizeAppId(appId);
  const [result] = await conn.query(`DELETE FROM ${TABLE} WHERE app_id = ?`, [appId]);
  return { deleted: result.affectedRows || 0 };
}

module.exports = { TABLE, get, list, upsert, remove, normalizeRow };
