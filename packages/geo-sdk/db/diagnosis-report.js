'use strict';
/**
 * Diagnosis report repository (db domain) — table tengence_geo_diagnosis_reports
 * ============================================================================
 * One row per diagnosis run. Reports are app + url scoped and carry NO channel:
 * an app may diagnose several websites; the diagnosis outcome (coverage, scores,
 * issues, findings, full Markdown report) is persisted here instead of a local
 * data/reports/*.md file.
 *
 * Multi-tenant isolation basis = app_id (string slug). All writes go through
 * conn.query under a withConn transaction (never direct sqlite access).
 * ============================================================================
 */

const { TABLES } = require('./schema');
const { parseJsonValue } = require('./value');
const { normalizeAppId } = require('./app-id');

const TABLE = TABLES.diagnosisReports;

const JSON_COLUMNS = ['sample_pages', 'issues', 'dimensions', 'tool_sequence'];

/** Normalize a row record: decode JSON columns. */
function normalizeRow(row) {
  if (!row) return null;
  const out = { ...row };
  for (const col of JSON_COLUMNS) out[col] = parseJsonValue(row[col], []);
  return out;
}

/** Insert a new diagnosis report; returns the stored row. */
async function create(conn, appId, row = {}) {
  appId = normalizeAppId(appId);
  if (!row.url) throw new Error('diagnosis report create requires url');
  const columns = [
    'task_id',
    'url',
    'sample_pages',
    'model',
    'deep',
    'status',
    'score_total',
    'score_grade',
    'issues',
    'dimensions',
    'findings',
    'report_md',
    'tool_sequence',
    'error',
    'duration_ms',
  ];
  const serialize = (col, value) =>
    JSON_COLUMNS.includes(col) && value != null ? JSON.stringify(value) : value;
  const values = columns.map((col) => serialize(col, row[col] === undefined ? null : row[col]));

  const [result] = await conn.query(
    `INSERT INTO ${TABLE} (app_id, ${columns.join(', ')})
     VALUES (?, ${columns.map(() => '?').join(', ')})`,
    [appId, ...values]
  );
  return get(conn, Number(result.insertId));
}

/** Read one report by primary key. */
async function get(conn, id) {
  const [rows] = await conn.query(`SELECT * FROM ${TABLE} WHERE id = ? LIMIT 1`, [id]);
  return normalizeRow(rows[0] || null);
}

/** Read the latest report linked to a background task id. */
async function getByTaskId(conn, taskId) {
  const [rows] = await conn.query(
    `SELECT * FROM ${TABLE} WHERE task_id = ? ORDER BY created_at DESC LIMIT 1`,
    [taskId]
  );
  return normalizeRow(rows[0] || null);
}

/** List reports for an app (optional url filter), newest first. */
async function list(conn, appId, filters = {}) {
  appId = normalizeAppId(appId);
  let sql = `SELECT * FROM ${TABLE} WHERE app_id = ?`;
  const params = [appId];
  if (filters.url) {
    sql += ' AND url = ?';
    params.push(filters.url);
  }
  sql += ' ORDER BY created_at DESC';
  if (filters.limit) sql += ' LIMIT ?';
  const [rows] = await conn.query(sql, params);
  return rows.map(normalizeRow);
}

/**
 * Update terminal fields of an existing report (score/status/issues/.../report_md).
 * @returns {Promise<object|null>} the updated row, or null if not found
 */
async function updateTerminal(conn, id, patch = {}) {
  const existing = await get(conn, id);
  if (!existing) return null;
  const updatable = [
    'task_id',
    'sample_pages',
    'model',
    'deep',
    'status',
    'score_total',
    'score_grade',
    'issues',
    'dimensions',
    'findings',
    'report_md',
    'tool_sequence',
    'error',
    'duration_ms',
  ];
  const sets = [];
  const params = [];
  for (const col of updatable) {
    if (patch[col] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(JSON_COLUMNS.includes(col) && patch[col] != null ? JSON.stringify(patch[col]) : patch[col]);
    }
  }
  if (!sets.length) return existing;
  params.push(id);
  await conn.query(
    `UPDATE ${TABLE} SET ${sets.join(', ')}, updated_at = NOW() WHERE id = ?`,
    params
  );
  return get(conn, id);
}

module.exports = { TABLE, create, get, getByTaskId, list, updateTerminal, normalizeRow };
