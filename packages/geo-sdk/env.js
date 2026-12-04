'use strict';
/**
 * Internal runtime env bootstrap (geo-sdk/env)
 * ============================================================================
 * The master key and other service-level runtime config live OUTSIDE the per-site
 * workspace: site `.env` files hold per-site credentials, while the shared,
 * service-wide secret lives in the internal runtime root (`TENGENCE_GEO_HOME`,
 * default `~/.tengence/geo-mcp/`).
 *
 * Precedence (highest first):
 *   1. process.env already set by the launcher / container / shell — never overwritten
 *   2. <internalHome>/.env  (local development bootstrap)
 *   3. per-site .env         (loaded later by site.loadSite)
 *
 * This module deliberately has no heavy deps so it can run at the SDK entry top
 * level before any lazy domain is required.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const paths = require('./paths');

/** Absolute path of the internal-root env file. */
function internalEnvPath() {
  return path.join(paths.internalHome(), '.env');
}

/**
 * Minimal .env parser (same grammar as site/config.js loadEnvFile).
 * Existing process.env vars win and are never overwritten by the file.
 * @param {string} envPath
 * @returns {Object} key-value pairs read from this call
 */
function parseEnvFile(envPath) {
  const loaded = {};
  if (!fs.existsSync(envPath)) return loaded;

  const text = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const eq = line.indexOf('=');
    if (eq === -1) continue;

    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    loaded[key] = value;
    if (!(key in process.env)) process.env[key] = value;
  }
  return loaded;
}

let _loaded = false;

/**
 * Load the internal-root .env into process.env once per process.
 * Missing file is a silent no-op (production injects via the container env).
 * @returns {Object} the pairs loaded this call ({} when absent)
 */
function loadInternalEnv() {
  if (_loaded) return {};
  _loaded = true;
  return parseEnvFile(internalEnvPath());
}

module.exports = { internalEnvPath, parseEnvFile, loadInternalEnv };
