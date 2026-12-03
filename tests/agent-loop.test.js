/**
 * Agent loop assembly — unit tests (node:test, zero dependencies; no network, no DB)
 * ============================================================================
 * Pins the mode-scoped tool whitelist and instruction boundaries of the local
 * in-process loop:
 *   - write    : drafting / ingest / gate tools + local inbox readers only
 *   - diagnose : read-only diagnose_site + report_write only
 *
 * Tool definitions are selected by the MCP adapter from the registry; the
 * orchestrator wraps/assembles them. Changing the whitelist or the
 * diagnose/write boundary requires changing the expectations here first.
 *
 *   npm test
 * ============================================================================
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

// Isolated state root before the SDK/site module reads paths once.
process.env.TENGENCE_GEO_HOME = process.env.TENGENCE_GEO_HOME || '/tmp/geo-agent-test';
process.env.SITES_ROOT = process.env.SITES_ROOT || '/tmp/geo-agent-test/sites';
process.env.DB_DRIVER = 'sqlite';

const orchestrator = require('@tengence/geo-orchestrator');
const { selectToolDefs } = require('../packages/geo-mcp/agent/adapter');

const { WRITE_TOOLS, DIAGNOSE_TOOLS, assembleTools, buildInstructions } = orchestrator;

function toolNames(tools) {
  return tools.map((t) => t.name);
}

test('write mode: whitelist = drafting/ingest/gate tools + local readers', () => {
  const names = toolNames(assembleTools(selectToolDefs('write'), 'write'));
  for (const tool of WRITE_TOOLS) assert.ok(names.includes(tool), `missing ${tool}`);
  assert.ok(names.includes('research_brief_read'));
  assert.ok(names.includes('article_body_read'));
  assert.equal(names.length, WRITE_TOOLS.length + 2);
  // Diagnose tools must not leak into the write loop.
  for (const tool of DIAGNOSE_TOOLS) assert.ok(!names.includes(tool), `write loop must not mount ${tool}`);
});

test('diagnose mode: whitelist = diagnose_site + report_write only', () => {
  const names = toolNames(assembleTools(selectToolDefs('diagnose'), 'diagnose'));
  assert.deepEqual(names.sort(), [...DIAGNOSE_TOOLS].sort());
  // No drafting, ingest, gate or local inbox reader in the diagnose loop.
  for (const tool of WRITE_TOOLS) assert.ok(!names.includes(tool), `diagnose loop must not mount ${tool}`);
  assert.ok(!names.includes('research_brief_read'));
  assert.ok(!names.includes('article_body_read'));
});

test('diagnose instructions: target URL, deep=false, report write and boundary', () => {
  const instructions = buildInstructions({
    mode: 'diagnose',
    url: 'https://site.example.com/',
    site: 'site_example_com',
  });
  assert.ok(instructions.includes('https://site.example.com/'));
  assert.ok(instructions.includes('deep=false'));
  assert.ok(instructions.includes('report_write'));
  assert.ok(instructions.includes('diagnose_site'));
  // Boundary: no publish / submission / syndication / monitoring / site mutation.
  assert.ok(/Do NOT publish/.test(instructions));
  assert.ok(/monitoring/.test(instructions));
  // Write-loop tools must not be referenced by the diagnose prompt.
  assert.ok(!instructions.includes('article_draft'));
  assert.ok(!instructions.includes('article_ingest'));
});

test('write instructions: gate workflow, no diagnose tool referenced', () => {
  const instructions = buildInstructions({
    mode: 'write',
    lang: 'zh-hans',
    type: 'industry',
    topic: 'AI 搜索行业报告',
    slug: 'ai-search-industry-report',
    site: 'local_loop',
  });
  assert.ok(instructions.includes('check_article'));
  assert.ok(!instructions.includes('diagnose_site'));
  assert.ok(!instructions.includes('report_write'));
});
