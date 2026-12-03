/**
 * geo-orchestrator unit tests (node:test, no network, no DB, no LLM)
 * ============================================================================
 * Covers the protocol-neutral pieces: request schema normalization, the in-process
 * event bus, history-to-event bridging, and tool assembly. The runner's actual
 * agent execution is exercised by the CLI/MCP/HTTP integration smoke, not here.
 * ============================================================================
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.TENGENCE_GEO_HOME = process.env.TENGENCE_GEO_HOME || '/tmp/geo-orch-test';
process.env.SITES_ROOT = process.env.SITES_ROOT || '/tmp/geo-orch-test/sites';
process.env.DB_DRIVER = 'sqlite';

const o = require('@tengence/geo-orchestrator');

test('normalizeRunRequest: write defaults and coercion', () => {
  const { mode, params } = o.normalizeRunRequest({ slug: 'my-slug', topic: 'T' });
  assert.equal(mode, 'write');
  assert.equal(params.lang, 'zh-hans');
  assert.equal(params.provider, 'deepseek');
  assert.equal(params.maxTurns, 10);
  assert.equal(params.type, 'guide');
});

test('normalizeRunRequest: diagnose requires a valid url', () => {
  assert.throws(() => o.normalizeRunRequest({ mode: 'diagnose' }));
  const { mode, params } = o.normalizeRunRequest({ mode: 'diagnose', url: 'https://site.example.com/' });
  assert.equal(mode, 'diagnose');
  assert.equal(params.deep, false);
});

test('event bus: subscribers receive normalized events', () => {
  const received = [];
  const off = o.subscribe((evt) => received.push(evt));
  o.emit(o.EVENTS.TOOL_CALL, { taskId: 't1', tool: 'check_article' });
  off();
  o.emit(o.EVENTS.TOOL_CALL, { taskId: 't2' }); // after unsubscribe, ignored
  assert.equal(received.length, 1);
  assert.equal(received[0].event, o.EVENTS.TOOL_CALL);
  assert.equal(received[0].payload.tool, 'check_article');
  assert.ok(received[0].at);
});

test('bridgeItems: maps calls, results, gates and report writes', () => {
  const items = [
    { type: 'function_call', name: 'diagnose_site', arguments: { url: 'https://x/' } },
    { type: 'function_call_result', name: 'diagnose_site', output: JSON.stringify({ score: { total: 72, grade: 'C' }, checks: [] }) },
    { type: 'function_call', name: 'check_article', arguments: { slug: 's' } },
    { type: 'function_call_result', name: 'check_article', output: JSON.stringify({ ok: true, passed: true }) },
    { type: 'function_call', name: 'report_write', arguments: { content: '# R' } },
    { type: 'function_call_result', name: 'report_write', output: JSON.stringify({ ok: true }) },
  ];
  const events = [];
  o.bridgeItems(items, (event, payload) => events.push({ event, payload }), 'task-9');
  const calls = events.filter((e) => e.event === o.EVENTS.TOOL_CALL).map((e) => e.payload.tool);
  assert.deepEqual(calls, ['diagnose_site', 'check_article', 'report_write']);
  assert.ok(events.some((e) => e.event === o.EVENTS.GATE_RESULT && e.payload.tool === 'check_article'));
  assert.ok(events.some((e) => e.event === o.EVENTS.REPORT_READY && e.payload.tool === 'report_write'));
  assert.ok(events.every((e) => e.payload.taskId === 'task-9'));
});

test('assembleTools: write mode mounts local readers; diagnose does not', () => {
  const writeTools = o.assembleTools([], 'write');
  const writeNames = writeTools.map((t) => t.name);
  assert.ok(writeNames.includes('research_brief_read'));
  assert.ok(writeNames.includes('article_body_read'));

  const diagTools = o.assembleTools([], 'diagnose');
  const diagNames = diagTools.map((t) => t.name);
  assert.ok(!diagNames.includes('research_brief_read'));
  assert.ok(!diagNames.includes('article_body_read'));
});

test('tool onProgress: stage callback carries tool name and phase through to the hook', async () => {
  const phases = [];
  const def = {
    name: 'diagnose_site',
    description: 'probe',
    inputSchema: {},
    async run(args, ctx) {
      ctx.onProgress({ step: 1, total: 8, stage: '抓取首页', detail: 'ok', percent: 13 });
      return { content: [{ type: 'text', text: '{}' }] };
    },
  };
  await o.executeTool(def, { url: 'https://x/' }, { onProgress: (p) => phases.push(p) });

  assert.equal(phases.length, 1);
  assert.equal(phases[0].tool, 'diagnose_site');
  assert.equal(phases[0].step, 1);
  assert.equal(phases[0].total, 8);
  assert.equal(phases[0].stage, '抓取首页');
  assert.equal(phases[0].percent, 13);
});
