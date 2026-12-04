/**
 * Master key bootstrap & keygen CLI tests (node:test)
 * ============================================================================
 * Covers:
 *   - internal-root .env parser: injects new vars, never overwrites existing env
 *   - crypto AES-GCM round-trip, missing/invalid key fail-fast
 *   - db-keygen CLI: generate (64 hex), check (valid / invalid)
 * Runs against an isolated temp dir; the real workspace/DB are not touched.
 * ============================================================================
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const env = require('../packages/geo-sdk/env');
const crypto = require('../packages/geo-sdk/db/crypto');

const REPO = path.resolve(__dirname, '..');
const KEYGEN = path.join(REPO, 'packages/geo-cli/bin/db-keygen.js');
const SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

let TMP;
const saved = {};

before(() => {
  TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'geo-secret-'));
  for (const k of ['GEO_SECRET_KEY', 'BOOTSTRAP_TEST_KEY']) saved[k] = process.env[k];
  delete process.env.GEO_SECRET_KEY;
  delete process.env.BOOTSTRAP_TEST_KEY;
});

after(() => {
  for (const k of Object.keys(saved)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('parseEnvFile injects new vars and never overwrites existing env', () => {
  const envPath = path.join(TMP, '.env');
  fs.writeFileSync(
    envPath,
    ['BOOTSTRAP_TEST_KEY=from-file', 'PRESET=from-file', ''].join('\n')
  );
  process.env.PRESET = 'kept';
  const loaded = env.parseEnvFile(envPath);
  assert.equal(loaded.BOOTSTRAP_TEST_KEY, 'from-file');
  assert.equal(process.env.BOOTSTRAP_TEST_KEY, 'from-file');
  assert.equal(process.env.PRESET, 'kept', 'existing env must win over file');
});

test('crypto round-trip with a valid 64-hex key', () => {
  process.env.GEO_SECRET_KEY = SECRET;
  const plain = { username: 'tengence', password: 'app-password-123' };
  const envelope = crypto.encrypt(plain);
  assert.ok(crypto.isEncrypted(envelope));
  assert.deepEqual(crypto.decrypt(envelope), plain);
});

test('crypto throws loudly when the key is missing', () => {
  crypto.resetKeyCache();
  delete process.env.GEO_SECRET_KEY;
  assert.throws(() => crypto.resolveKey(), /not set/);
});

test('crypto throws loudly when the key is invalid length', () => {
  crypto.resetKeyCache();
  process.env.GEO_SECRET_KEY = 'too-short';
  assert.throws(() => crypto.resolveKey(), /32 bytes/);
});

test('keygen generate prints a 64-char hex key', () => {
  const r = spawnSync(process.execPath, [KEYGEN, 'generate'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout.trim();
  assert.match(out, /^[0-9a-f]{64}$/);
});

test('keygen check passes for a valid key and prints a fingerprint', () => {
  const r = spawnSync(process.execPath, [KEYGEN, 'check'], {
    encoding: 'utf8',
    env: { ...process.env, GEO_SECRET_KEY: SECRET },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /resolves to 32 bytes/);
  assert.match(r.stderr, /fingerprint: [0-9a-f]{8}/);
  assert.ok(!r.stderr.includes(SECRET), 'plaintext secret must not be echoed');
});

test('keygen check fails for an invalid key', () => {
  const r = spawnSync(process.execPath, [KEYGEN, 'check'], {
    encoding: 'utf8',
    env: { ...process.env, GEO_SECRET_KEY: 'nope' },
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /invalid/);
});
