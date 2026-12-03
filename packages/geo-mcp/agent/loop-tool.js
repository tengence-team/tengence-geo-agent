'use strict';
/**
 * MCP closed-loop tool (geo-mcp/agent/loop-tool)
 * ============================================================================
 * Registers the single `agent_run_loop` tool that triggers a whole orchestrated
 * agent loop through the protocol-neutral geo-orchestrator. This is the MCP
 * surface counterpart to the HTTP/BFF `POST /api/agent/runs` endpoint; both call
 * the same runner.
 *
 * When the client declares the Tasks extension, the loop is handed to a durable
 * background task (reusing mcp_tasks + the existing notifier); otherwise it runs
 * synchronously and returns the final report.
 * ============================================================================
 */

const { z } = require('zod');
const orchestrator = require('@tengence/geo-orchestrator');
const { selectToolDefs } = require('./adapter');

const inputSchema = z.object({
  mode: z.enum(['write', 'diagnose']).default('write'),
  // write loop
  slug: z.string().optional().describe('article slug (write mode)'),
  topic: z.string().optional().describe('working topic / focus keyword'),
  type: z.string().optional().describe('T1–T7 body type, default guide'),
  lang: z.enum(['zh-hans', 'en']).optional().describe('draft/translation language'),
  // diagnose loop
  url: z.string().optional().describe('target site URL (diagnose mode)'),
  // shared
  site: z.string().optional().describe('site key; auto-derived from the URL in diagnose mode'),
  provider: z.string().optional().describe('LLM provider key, default deepseek'),
  deep: z.boolean().optional().describe('diagnose: run the full probe set (default false)'),
  maxTurns: z.coerce.number().int().min(1).max(50).optional().describe('max agent turns, default 10'),
});

/**
 * @param {import('@modelcontextprotocol/server').McpServer} server
 * @param {object} tasks  existing tasks facade from tools/tasks.js
 */
function registerLoopTool(server, tasks) {
  server.registerTool(
    'agent_run_loop',
    {
      title: 'Run agent closed loop',
      description:
        'Trigger one orchestrated GEO agent loop end-to-end: draft → ingest → gate-check (write mode) or ' +
        'read-only site diagnosis → report write (diagnose mode). The runner mounts only the mode-scoped ' +
        'whitelist tools; publishing, deletion, search submission, syndication and web search are never ' +
        'available. Returns the loop report (status, tool sequence, gate/diagnosis summary, final output). ' +
        'With the Tasks extension it runs as a durable background task and returns a task handle.',
      inputSchema,
    },
    async (args, ctx) => {
      const { mode, params } = orchestrator.normalizeRunRequest(args || {});
      const toolDefs = selectToolDefs(mode);
      const run = () =>
        orchestrator.runLoop({
          mode,
          params,
          toolDefs,
          provider: params.provider,
          maxTurns: params.maxTurns,
        });

      if (tasks.clientDeclaresTasks(ctx)) {
        return await tasks.createTask(
          tasks.resolveCurrentAppId(),
          { name: 'agent_run_loop' },
          () => run(),
        );
      }
      const report = await run();
      return { content: [{ type: 'text', text: JSON.stringify(report, null, 2) }] };
    }
  );
}

module.exports = { registerLoopTool, inputSchema };
