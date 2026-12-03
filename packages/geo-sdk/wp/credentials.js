'use strict';
/**
 * WordPress channel credential resolution (wp domain)
 * ============================================================================
 * The WP channel is stored as an ordinary row in `tengence_geo_channels`
 * (platform=wordpress, channel_key=wordpress-main). Its secret
 * (username + application password) lives in the AES-GCM encrypted credentials
 * envelope; non-secret connection params (apiUrl, originHost) live in the config
 * JSON.
 *
 * Resolution order (per siteKey, cached for the process lifetime):
 *   1. Database channels row — preferred source once primed.
 *   2. Site `.env` (WP_URL / WP_API_URL / WP_USERNAME / WP_PASSWORD /
 *      WP_ORIGIN_HOST) — transitional fallback kept for this slice; removed in a
 *      later pass once file-based WP config is retired.
 *
 * Concurrency note: the repositories and the channel lookup are async, but the
 * legacy `wpTarget()` entry stays synchronous (the HTTP request layer calls it
 * synchronously). So this module exposes:
 *   - `prime(conn?, siteKey)`  async: load the resolved target from the DB (or
 *     fall back to env) and cache it. Callers that already hold a DB connection
 *     (publish orchestration, CLI, MCP) pass it in; otherwise a short-lived
 *     connection is borrowed lazily.
 *   - `syncResolve(siteKey)`  sync: return the cached target, or the env fallback
 *     when nothing has been primed yet. It never opens a connection or throws.
 * ============================================================================
 */

const { normalizeAppId, DEFAULT_APP_ID } = require('../db/app-id');
const channels = require('../db/channel');
const { withConn } = require('../db/connection');

/** Stable business key for the owned-site WordPress channel. */
const CHANNEL_KEY = 'wordpress-main';
const PLATFORM = 'wordpress';

/** Per-siteKey cached resolved target. */
const _cache = new Map();

/** Current tenant app_id (string slug), sourced from APP_ID env. */
function appId() {
  return normalizeAppId(process.env.APP_ID || DEFAULT_APP_ID);
}

/** Derive the WP REST base URL from the site URL (mirrors the legacy rule). */
function deriveApiUrl(wpUrl) {
  const base = (process.env.WP_API_URL || `${wpUrl}/wp-json` || '').replace(/\/$/, '');
  return base;
}

/** Build the fallback target straight from the site `.env`. */
function fromEnv() {
  const wpUrl = process.env.WP_URL || '';
  return {
    source: 'env',
    platform: PLATFORM,
    endpoint: wpUrl,
    apiUrl: process.env.WP_API_URL || `${wpUrl}/wp-json`,
    username: process.env.WP_USERNAME || '',
    password: process.env.WP_PASSWORD || '',
    originHost: process.env.WP_ORIGIN_HOST || '',
  };
}

/** Build a target from a decrypted channels row. Missing fields fall back to env. */
function fromRow(row) {
  const env = fromEnv();
  const creds = row.credentials || {};
  const config = row.config || {};
  const endpoint = row.endpoint || env.endpoint;
  return {
    source: 'db',
    platform: PLATFORM,
    channelKey: CHANNEL_KEY,
    endpoint,
    apiUrl: config.apiUrl || env.apiUrl || deriveApiUrl(endpoint),
    username: creds.username || env.username,
    password: creds.password || env.password,
    originHost: config.originHost || env.originHost,
  };
}

/**
 * Load the channel row from the DB and cache the resolved target.
 * @param {object} [conn] existing DB connection; omit to borrow a short-lived one.
 * @param {string} [siteKey] site key (cache namespace; undefined → default).
 * @returns {Promise<object>} resolved target (db or env fallback).
 */
async function prime(conn, siteKey) {
  const key = siteKey || '';
  const cached = _cache.get(key);
  if (cached && cached.primed) return cached;

  let target = null;
  try {
    const row = conn
      ? await channels.get(conn, appId(), CHANNEL_KEY)
      : await withConn((c) => channels.get(c, appId(), CHANNEL_KEY));
    if (row && row.platform === PLATFORM) {
      target = fromRow(row);
    }
  } catch (_) {
    // DB unreachable / no master key / legacy schema: fall back to env silently.
    target = null;
  }
  if (!target) target = fromEnv();

  target.primed = true;
  _cache.set(key, target);
  return target;
}

/**
 * Synchronously read the cached target; env fallback when not primed yet.
 * Never opens a connection, never throws.
 * @param {string} [siteKey]
 * @returns {object} resolved target
 */
function syncResolve(siteKey) {
  const key = siteKey || '';
  const cached = _cache.get(key);
  return cached || fromEnv();
}

/** Drop the cached target(s); used by tests and after config rotation. */
function reset(siteKey) {
  if (siteKey === undefined) _cache.clear();
  else _cache.delete(siteKey || '');
}

module.exports = { CHANNEL_KEY, PLATFORM, appId, prime, syncResolve, reset, fromEnv, fromRow };
