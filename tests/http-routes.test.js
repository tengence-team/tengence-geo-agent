/**
 * geo-http route unit tests (node:test, no network, no DB, no LLM)
 * ============================================================================
 * Exercises the BFF facade wiring: health open to probes, Bearer auth on
 * protected routes, unknown-task 404, and request validation 400. A real run
 * submission (which would start the orchestrator loop) is covered by manual
 * smoke, not here.
 * ============================================================================
 */

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.TENGENCE_GEO_HOME = process.env.TENGENCE_GEO_HOME || '/tmp/geo-http-test';
process.env.SITES_ROOT = process.env.SITES_ROOT || '/tmp/geo-http-test/sites';
process.env.DB_DRIVER = 'sqlite';
// Auth token must be set before the auth module is required.
process.env.GEO_HTTP_TOKEN = 'route-test-token';

const { createHttpServer } = require('@tengence/geo-http');

let server;
let base;

before(async () => {
  server = createHttpServer({ toolDefsFor: () => [] });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  base = `http://127.0.0.1:${port}`;
});

after(() => server.close());

async function get(path, token) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const res = await fetch(`${base}${path}`, { headers });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

test('health probe is open without a token', async () => {
  const { status, body } = await get('/api/health');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
});

test('protected route rejects missing token', async () => {
  const { status } = await get('/api/agent/runs/any-id');
  assert.equal(status, 401);
});

test('protected route rejects wrong token', async () => {
  const { status } = await get('/api/agent/runs/any-id', 'nope');
  assert.equal(status, 401);
});

test('known-token unknown task returns 404', async () => {
  const { status, body } = await get('/api/agent/runs/does-not-exist', 'route-test-token');
  assert.equal(status, 404);
  assert.match(body.error, /not found/);
});

test('invalid run body returns 400', async () => {
  const res = await fetch(`${base}/api/agent/runs`, {
    method: 'POST',
    headers: { Authorization: 'Bearer route-test-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'diagnose' }), // missing url
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.match(body.error, /invalid run request/);
});
