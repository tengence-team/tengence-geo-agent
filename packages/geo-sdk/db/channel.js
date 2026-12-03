'use strict';
/**
 * Distribution channel repository (db domain) — table tengence_geo_channels
 * ============================================================================
 * A channel is any ordinary distribution destination; the owned WordPress site is
 * just one channel. Channels are grouped under an app (multi-tenant by app_id).
 *
 * Credentials (WP application password, platform cookie / API key / app secret) are
 * persisted as an AES-GCM encrypted envelope; plaintext never lands in the column.
 * The repository encrypts on write and decrypts on read, so callers work with the
 * plaintext credential object in memory only.
 *
 * All writes go through conn.query under a withConn transaction (never direct sqlite).
 * ============================================================================
 */

const { TABLES } = require('./schema');
const { parseJsonValue } = require('./value');
const { normalizeAppId } = require('./app-id');
const crypto = require('./crypto');

const TABLE = TABLES.channels;

/** Normalize a row record: decode JSON config and decrypt credentials. */
function normalizeRow(row) {
  if (!row) return null;
  let credentials = null;
  try {
    credentials = crypto.decrypt(row.credentials);
  } catch (_) {
    credentials = null;
  }
  return {
    ...row,
    config: parseJsonValue(row.config, {}),
    credentials,
  };
}

/** Read one channel by (app_id, channel_key). */
async function get(conn, appId, channelKey) {
  appId = normalizeAppId(appId);
  const [rows] = await conn.query(
    `SELECT * FROM ${TABLE} WHERE app_id = ? AND channel_key = ? LIMIT 1`,
    [appId, channelKey]
  );
  return normalizeRow(rows[0] || null);
}

/** List channels for an app (optional platform / status filter), name order. */
async function list(conn, appId, filters = {}) {
  appId = normalizeAppId(appId);
  let sql = `SELECT * FROM ${TABLE} WHERE app_id = ?`;
  const params = [appId];
  if (filters.platform) {
    sql += ' AND platform = ?';
    params.push(filters.platform);
  }
  if (filters.status) {
    sql += ' AND status = ?';
    params.push(filters.status);
  }
  sql += ' ORDER BY name ASC';
  const [rows] = await conn.query(sql, params);
  return rows.map(normalizeRow);
}

/**
 * Upsert a channel keyed by (app_id, channel_key).
 * @param {string} appId
 * @param {object} row { channel_key, name, platform, endpoint?, auth_type?,
 *   credentials?, config?, status? }
 * @returns {Promise<object>} the stored row (credentials decrypted)
 */
async function upsert(conn, appId, row = {}) {
  appId = normalizeAppId(appId);
  if (!row.channel_key) throw new Error('channel upsert requires channel_key');
  if (!row.name) throw new Error('channel upsert requires name');
  if (!row.platform) throw new Error('channel upsert requires platform');

  const existing = await get(conn, appId, row.channel_key);
  const credentialsEnvelope =
    row.credentials === undefined || row.credentials === null
      ? existing
        ? existing.credentials // keep previous envelope when omitted
        : null
      : crypto.encrypt(row.credentials);
  const configJson = row.config === undefined ? null : JSON.stringify(row.config);

  if (existing) {
    const sets = [];
    const params = [];
    const patch = {
      name: row.name,
      platform: row.platform,
      endpoint: row.endpoint,
      auth_type: row.auth_type,
      config: configJson,
      status: row.status,
    };
    for (const [col, value] of Object.entries(patch)) {
      if (value !== undefined) {
        sets.push(`${col} = ?`);
        params.push(value);
      }
    }
    sets.push('credentials = ?');
    params.push(credentialsEnvelope);
    params.push(appId, row.channel_key);
    await conn.query(
      `UPDATE ${TABLE} SET ${sets.join(', ')}, updated_at = NOW() WHERE app_id = ? AND channel_key = ?`,
      params
    );
    return get(conn, appId, row.channel_key);
  }

  await conn.query(
    `INSERT INTO ${TABLE}
       (app_id, channel_key, name, platform, endpoint, auth_type, credentials, config, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      appId,
      row.channel_key,
      row.name,
      row.platform,
      row.endpoint == null ? null : row.endpoint,
      row.auth_type == null ? null : row.auth_type,
      credentialsEnvelope,
      configJson,
      row.status || 'active',
    ]
  );
  return get(conn, appId, row.channel_key);
}

/** Delete a channel by (app_id, channel_key). */
async function remove(conn, appId, channelKey) {
  appId = normalizeAppId(appId);
  const [result] = await conn.query(
    `DELETE FROM ${TABLE} WHERE app_id = ? AND channel_key = ?`,
    [appId, channelKey]
  );
  return { deleted: result.affectedRows || 0 };
}

module.exports = { TABLE, get, list, upsert, remove, normalizeRow };
