'use strict';
/**
 * Tool adapter: registry tools → @openai/agents function tools (geo-mcp/agent/tools)
 * ============================================================================
 * The 98 registry tools are wrapped thinly here. Only the whitelisted tools are
 * exposed to the agent; publish / delete / search-submission / syndication /
 * web-search tools are never mounted, so the loop cannot leave the local draft
 * + gate-check surface.
 *
 * A registry tool's run() returns the MCP envelope
 *   { content: [{ type: 'text', text }], structuredContent?, isError? }
 * The adapter unwraps `content[0].text` (a JSON string) and returns it to the
 * model verbatim, so the agent reads the same structured payload an MCP client
 * would.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const { z } = require('zod');
const { tool } = require('@openai/agents');
const sdk = require('@tengence/geo-sdk');
const { tools: registryTools } = require('../tools/registry');

/**
 * Write-loop whitelist: workspace/site bootstrap, drafting/research, ingest and
 * the two gate checks. Everything else (publish, trash, WP mutations,
 * GSC/IndexNow/Baidu/Bing submission, channel syndication, web search) is
 * deliberately excluded.
 */
const WRITE_TOOLS = [
  // site status (read-only; the workspace/site are already bound by the runner)
  'site_status',
  // drafting & research
  'article_draft',
  'article_export',
  'translation_glossary_get',
  // ingest
  'article_ingest',
  // gate checks
  'check_article',
  'check_translation',
];

/**
 * Diagnose-loop whitelist: one read-only site probe plus a local Markdown report
 * write. No drafting, ingest, publish, deletion, search submission or
 * syndication; AI-visibility monitoring is not mounted here either.
 */
const DIAGNOSE_TOOLS = ['diagnose_site', 'report_write'];

/** Backward-compat alias: the original write-loop whitelist. */
const ALLOWED_TOOLS = WRITE_TOOLS;

/**
 * Local read-only tool: read the in-house research brief already staged in the
 * site inbox (`<site>/data/inbox/<lang>/<slug>.research.md`). The registry has
 * no "read brief file" entry (briefs reach the DB only on ingest), so the loop
 * needs this to see its citation source before drafting. Read-only, local, no
 * network, no mutation.
 */
function buildLocalResearchTool() {
  return tool({
    name: 'research_brief_read',
    description:
      'Read the in-house research brief (*.research.md) already staged in this site inbox for the slug and language. ' +
      'Every fact, figure and citation URL in your body MUST come from this brief — never invent a source, statistic or link.',
    parameters: z.object({
      slug: z.string().describe('article slug'),
      lang: z.string().optional().describe('language (zh-hans|en|zh-hant; default zh-hans)'),
      site: z.string().optional().describe('site key; auto-selected when the workspace holds one site'),
    }),
    execute: async (args) => {
      try {
        const lang = args.lang || 'zh-hans';
        const fallback = sdk.site.listSites()[0] || 'local_loop';
        const S = sdk.site.loadSite(args.site || fallback, { autoInit: false });
        const file = path.join(S.siteDir, 'data/inbox', lang, `${args.slug}.research.md`);
        if (!fs.existsSync(file)) {
          return JSON.stringify({ ok: false, error: `research brief not found: ${path.relative(S.siteDir, file)}` });
        }
        return fs.readFileSync(file, 'utf8');
      } catch (e) {
        console.error('[agent:tool:research_brief_read]', e && e.stack ? e.stack : e);
        throw e;
      }
    },
  });
}

/**
 * Local read-only tool: read an exported body already staged in the site inbox
 * (`<site>/data/inbox/<lang>/<slug>.md`). Used by the English stage to read the
 * ingested Simplified-Chinese source after article_export. Read-only, local.
 */
function buildLocalBodyTool() {
  return tool({
    name: 'article_body_read',
    description:
      'Read the article body Markdown already staged in this site inbox for the slug and language. ' +
      'Call article_export(source_lang) first to materialize the source body, then read it here.',
    parameters: z.object({
      slug: z.string().describe('article slug'),
      lang: z.string().optional().describe('language (zh-hans|en|zh-hant; default zh-hans)'),
      site: z.string().optional().describe('site key; auto-selected when the workspace holds one site'),
    }),
    execute: async (args) => {
      try {
        const lang = args.lang || 'zh-hans';
        const fallback = sdk.site.listSites()[0] || 'local_loop';
        const S = sdk.site.loadSite(args.site || fallback, { autoInit: false });
        const file = path.join(S.siteDir, 'data/inbox', lang, `${args.slug}.md`);
        if (!fs.existsSync(file)) {
          return JSON.stringify({ ok: false, error: `body not found: data/inbox/${lang}/${args.slug}.md` });
        }
        return fs.readFileSync(file, 'utf8');
      } catch (e) {
        console.error('[agent:tool:article_body_read]', e && e.stack ? e.stack : e);
        throw e;
      }
    },
  });
}

/** Unwrap the MCP envelope to the model-visible text payload. */
function extractText(result) {
  if (result == null) return JSON.stringify({ ok: true });
  if (typeof result === 'string') return result;
  const text = result.content && result.content[0] && result.content[0].text;
  if (typeof text === 'string') {
    return result.isError ? `[tool error] ${text}` : text;
  }
  return JSON.stringify(result);
}

/**
 * Build the function tools for the agent, scoped to the loop mode.
 * @param {'write'|'diagnose'} [mode] write = drafting/ingest/gate loop;
 *   diagnose = read-only site probe + report write.
 * @returns {import('@openai/agents').FunctionTool[]}
 */
function buildFunctionTools(mode = 'write') {
  const allowed = mode === 'diagnose' ? DIAGNOSE_TOOLS : WRITE_TOOLS;
  const byName = new Map(registryTools.map((t) => [t.name, t]));
  const wrapped = allowed.map((name) => {
    const def = byName.get(name);
    if (!def) throw new Error(`allowed tool not found in registry: ${name}`);
    return tool({
      name: def.name,
      description: def.description,
      parameters: def.inputSchema,
      execute: async (args) => {
        const argKeys = Object.keys(args || {}).join(',');
        console.log(`[tool] ${def.name}(${argKeys})`);
        try {
          const result = await def.run(args || {});
          let text = extractText(result);
          // Nudge the loop onto the mandatory gate step after a successful ingest,
          // so the model does not treat ingest as the finish line.
          if (def.name === 'article_ingest' && !result.isError) {
            text +=
              '\n[next_action] Call check_article(slug' +
              (args.lang ? `, lang="${args.lang}"` : '') +
              ') now to verify the hard gates; do not finish or re-ingest until that gate report returns.';
          }
          return text;
        } catch (e) {
          // The SDK's default tool error function redacts the underlying message;
          // log the real stack locally so loop failures stay diagnosable.
          console.error(`[agent:tool:${def.name}]`, e && e.stack ? e.stack : e);
          throw e;
        }
      },
    });
  });
  // Local inbox readers only exist for the write loop; the diagnose loop has
  // no staged draft or brief to read.
  const locals = mode === 'diagnose' ? [] : [buildLocalResearchTool(), buildLocalBodyTool()];
  return [...wrapped, ...locals];
}

module.exports = { ALLOWED_TOOLS, WRITE_TOOLS, DIAGNOSE_TOOLS, buildFunctionTools, extractText };
