/**
 * WP channel credential resolution — DB-first, env fallback (node:test)
 * ============================================================================
 * Verifies wp/credentials.js: the wordpress-main channel row in the DB is the
 * preferred source (encrypted credentials envelope + config JSON); when the row
 * is absent the resolver falls back to the site .env. Runs against an isolated
 * temp SQLite DB; the real workspace/default DB are not touched.
 * ============================================================================
 */

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const site = require('../packages/geo-sdk/site');
const sqlite = require('../packages/geo-sdk/db/sqlite');
const t = require('../packages/geo-sdk');
const creds = require('../packages/geo-sdk/wp/credentials');
const { withConn } = require('../packages/geo-sdk/db/connection');

const APP_ID = 'wp-app';
const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SITE_KEY = 'wp_test';

let TMP;
const ENV_KEYS = ['WP_URL', 'WP_API_URL', 'WP_USERNAME', 'WP_PASSWORD', 'WP_ORIGIN_HOST'];
const savedEnv = {};

before(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-creds-'));
  site.setSitesRoot(TMP);
  process.env.DB_DRIVER = 'sqlite';
  process.env.DB_PATH = path.join(TMP, 'geo.sqlite');
  process.env.GEO_SECRET_KEY = SECRET;
  process.env.APP_ID = APP_ID;
  site.initSite({ key: SITE_KEY, domain: 'www.tengence.com' });
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

after(() => {
  sqlite.resetDb();
  creds.reset();
  fs.rmSync(TMP, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

beforeEach(async () => {
  creds.reset();
  for (const k of ENV_KEYS) delete process.env[k];
  await withConn(async (conn) => {
    await conn.query(`DELETE FROM ${t.db.TABLES.channels}`);
  });
});

test('DB-first: priming with a channel row resolves credentials/endpoint from the DB', async () => {
  await withConn(async (conn) => {
    await t.db.channels.upsert(conn, APP_ID, {
      channel_key: creds.CHANNEL_KEY,
      name: 'Main WP',
      platform: 'wordpress',
      endpoint: 'https://www.tengence.com',
      auth_type: 'wordpress_password',
      credentials: { username: 'wp-admin', password: 'app-pw-abc' },
      config: { apiUrl: 'https://www.tengence.com/wp-json', originHost: 'host.tengence.com' },
    });

    await creds.prime(conn, SITE_KEY);
    const c = creds.syncResolve(SITE_KEY);

    assert.equal(c.source, 'db');
    assert.equal(c.username, 'wp-admin');
    assert.equal(c.password, 'app-pw-abc');
    assert.equal(c.endpoint, 'https://www.tengence.com');
    assert.equal(c.apiUrl, 'https://www.tengence.com/wp-json');
    assert.equal(c.originHost, 'host.tengence.com');

    // Raw stored column must not carry the plaintext password.
    const [raw] = await conn.query(
      `SELECT credentials FROM ${t.db.TABLES.channels} WHERE app_id=? AND channel_key=?`,
      [APP_ID, creds.CHANNEL_KEY]
    );
    assert.equal(raw[0].credentials.includes('app-pw-abc'), false);
    assert.equal(t.db.crypto.isEncrypted(raw[0].credentials), true);
  });
});

test('env fallback: with no DB row, priming resolves from process.env', async () => {
  process.env.WP_URL = 'https://env.example.com';
  process.env.WP_API_URL = 'https://env.example.com/wp-json';
  process.env.WP_USERNAME = 'env-user';
  process.env.WP_PASSWORD = 'env-pw';
  process.env.WP_ORIGIN_HOST = 'origin.env.example.com';

  await withConn((conn) => creds.prime(conn, SITE_KEY));
  const c = creds.syncResolve(SITE_KEY);

  assert.equal(c.source, 'env');
  assert.equal(c.username, 'env-user');
  assert.equal(c.password, 'env-pw');
  assert.equal(c.endpoint, 'https://env.example.com');
  assert.equal(c.apiUrl, 'https://env.example.com/wp-json');
  assert.equal(c.originHost, 'origin.env.example.com');
});

test('partial DB row falls back to env for missing credential fields', async () => {
  await withConn(async (conn) => {
    // Row exists but carries no credentials object.
    await t.db.channels.upsert(conn, APP_ID, {
      channel_key: creds.CHANNEL_KEY,
      name: 'Main WP',
      platform: 'wordpress',
      endpoint: 'https://db.example.com',
      auth_type: 'wordpress_password',
    });
    process.env.WP_USERNAME = 'env-user';
    process.env.WP_PASSWORD = 'env-pw';

    await creds.prime(conn, SITE_KEY);
    const c = creds.syncResolve(SITE_KEY);

    assert.equal(c.endpoint, 'https://db.example.com');
    assert.equal(c.username, 'env-user');
    assert.equal(c.password, 'env-pw');
  });
});

test('syncResolve without priming returns the env fallback without opening a connection', () => {
  process.env.WP_URL = 'https://sync.example.com';
  process.env.WP_USERNAME = 'sync-user';
  process.env.WP_PASSWORD = 'sync-pw';
  const c = creds.syncResolve(SITE_KEY);
  assert.equal(c.source, 'env');
  assert.equal(c.endpoint, 'https://sync.example.com');
  assert.equal(c.username, 'sync-user');
});
