/**
 * app/channel/diagnosis-report model — repository round-trip tests (node:test)
 * ============================================================================
 * P1 MySQL-ification: app_configs / channels / diagnosis_reports repositories,
 * channel credential AES-GCM envelope, and app_id string normalization.
 * Runs against an isolated temp SQLite DB; the real workspace/default DB are not
 * touched. MySQL DDL/round-trip is verified separately against the dev instance.
 * ============================================================================
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const site = require('../packages/geo-sdk/site');
const sqlite = require('../packages/geo-sdk/db/sqlite');
const t = require('../packages/geo-sdk');
const { withConn } = require('../packages/geo-sdk/db/connection');

const APP_ID = 'demo-app';
const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

let TMP;

before(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-app-model-'));
  site.setSitesRoot(TMP);
  process.env.DB_DRIVER = 'sqlite';
  process.env.DB_PATH = path.join(TMP, 'geo.sqlite');
  process.env.GEO_SECRET_KEY = SECRET;
  site.initSite({ key: 'tengence_test', domain: 'www.tengence.com' });
});

after(() => {
  sqlite.resetDb();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('normalizeAppId: null/undefined/empty fall back to the legacy tenant; numbers and strings normalize', () => {
  const { normalizeAppId, DEFAULT_APP_ID } = t.db.appId;
  assert.equal(DEFAULT_APP_ID, 'tengence');
  assert.equal(normalizeAppId(null), 'tengence');
  assert.equal(normalizeAppId(undefined), 'tengence');
  assert.equal(normalizeAppId(''), 'tengence');
  assert.equal(normalizeAppId(1), '1');
  assert.equal(normalizeAppId('  demo-slug '), 'demo-slug');
  assert.equal(normalizeAppId(7), '7');
});

test('crypto: encrypt → decrypt round-trips the plaintext object; envelope hides plaintext', () => {
  const creds = { username: 'demo', application_password: 'secret-123' };
  const envelope = t.db.crypto.encrypt(creds);
  assert.equal(t.db.crypto.isEncrypted(envelope), true);
  assert.equal(envelope.includes('secret-123'), false);
  assert.deepEqual(t.db.crypto.decrypt(envelope), creds);
});

test('app-config: upsert/get round-trips; JSON columns decode; status defaults to active', async () => {
  await withConn(async (conn) => {
    const upserted = await t.db.appConfigs.upsert(conn, APP_ID, {
      name: 'Demo App',
      description: 'desc',
      default_lang: 'en',
      monitor_config: { brand: 'Demo' },
      settings: { difficulty: 'intermediate' },
    });
    assert.equal(upserted.app_id, APP_ID);
    assert.equal(upserted.status, 'active');
    assert.deepEqual(upserted.monitor_config, { brand: 'Demo' });
    assert.deepEqual(upserted.settings, { difficulty: 'intermediate' });

    const got = await t.db.appConfigs.get(conn, APP_ID);
    assert.equal(got.name, 'Demo App');
    assert.deepEqual(got.monitor_config, { brand: 'Demo' });

    const list = await t.db.appConfigs.list(conn, {});
    assert.ok(list.some((a) => a.app_id === APP_ID));
  });
});

test('channel: upsert stores encrypted credentials; get decrypts them; raw column hides plaintext', async () => {
  await withConn(async (conn) => {
    const creds = { username: 'demo', application_password: 'secret-123' };
    const stored = await t.db.channels.upsert(conn, APP_ID, {
      channel_key: 'wp-main',
      name: 'Main WP',
      platform: 'wordpress',
      endpoint: 'https://www.example.com',
      auth_type: 'wordpress_password',
      credentials: creds,
      config: { per_day: 3 },
    });
    assert.equal(stored.app_id, APP_ID);
    assert.deepEqual(stored.credentials, creds);
    assert.deepEqual(stored.config, { per_day: 3 });

    const [raw] = await conn.query(
      `SELECT credentials FROM ${t.db.TABLES.channels} WHERE app_id=? AND channel_key=?`,
      [APP_ID, 'wp-main']
    );
    assert.equal(raw[0].credentials.includes('secret-123'), false);
    assert.equal(t.db.crypto.isEncrypted(raw[0].credentials), true);

    const byKey = await t.db.channels.get(conn, APP_ID, 'wp-main');
    assert.deepEqual(byKey.credentials, creds);

    const byPlatform = await t.db.channels.list(conn, APP_ID, { platform: 'wordpress' });
    assert.equal(byPlatform.length, 1);
    const other = await t.db.channels.list(conn, APP_ID, { platform: 'wechat' });
    assert.equal(other.length, 0);
  });
});

test('diagnosis-report: create persists sample_pages/issues/dimensions; get decodes; list isolates by app', async () => {
  await withConn(async (conn) => {
    const rep = await t.db.diagnosisReports.create(conn, APP_ID, {
      url: 'https://www.example.com',
      sample_pages: [{ url: '/a', status: 200 }],
      model: 'deepseek-flash',
      deep: 0,
      status: 'passed',
      score_total: 82,
      score_grade: 'B',
      issues: { fail: 1, warn: 3, info: 2, total: 6 },
      dimensions: [{ key: 'coverage', score: 80 }],
      findings: 'ok',
      report_md: '# Report',
      tool_sequence: ['diagnose_site'],
      duration_ms: 1234,
    });
    const back = await t.db.diagnosisReports.get(conn, rep.id);
    assert.equal(back.url, 'https://www.example.com');
    assert.deepEqual(back.sample_pages, [{ url: '/a', status: 200 }]);
    assert.equal(back.issues.total, 6);
    assert.deepEqual(back.dimensions, [{ key: 'coverage', score: 80 }]);

    const list = await t.db.diagnosisReports.list(conn, APP_ID);
    assert.ok(list.some((r) => r.id === rep.id));
    const otherApp = await t.db.diagnosisReports.list(conn, 'no-such-app');
    assert.equal(otherApp.length, 0);
  });
});

test('app_id affinity: a numeric 1 passed to a TEXT-affinity new-table repo still matches', async () => {
  // Regression: SQLite TEXT affinity stores inserted numeric 1 as "1"; a numeric-bound
  // `app_id = ?` must not miss. The repository entry point normalizes to string.
  await withConn(async (conn) => {
    await t.db.channelPlan.upsert(conn, 1, {
      platform: 'wordpress',
      slug: 'affinity-check',
      lang: 'en',
      topic: 'T',
      status: 'todo',
    });
    const rows = await t.db.channelPlan.list(conn, 1, { platform: 'wordpress' });
    assert.ok(rows.some((r) => r.slug === 'affinity-check'));
    const byKey = await t.db.channelPlan.getByKey(conn, 1, 'wordpress', 'affinity-check', 'en');
    assert.equal(byKey.slug, 'affinity-check');
  });
});
