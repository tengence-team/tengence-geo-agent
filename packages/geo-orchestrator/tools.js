'use strict';
/**
 * Agent tool assembly (geo-orchestrator/tools)
 * ============================================================================
 * Protocol-neutral tool wiring. The orchestrator does NOT own the MCP registry:
 * registry tool definitions are passed in by the adapter (MCP server), while this
 * package supplies the local inbox readers and the @openai/agents tool wrapping.
 *
 * A registry-style tool def is:
 *   { name, description, inputSchema, run(args) → MCP envelope }
 * The adapter chooses which defs to expose per mode; this layer wraps them thinly.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const { z } = require('zod');
const { tool } = require('@openai/agents');
const sdk = require('@tengence/geo-sdk');

/** Write-loop whitelist names (kept here so adapters and tests share the list). */
const WRITE_TOOLS = [
  'site_status',
  'article_draft',
  'article_export',
  'translation_glossary_get',
  'article_ingest',
  'check_article',
  'check_translation',
];

/** Diagnose-loop whitelist names: one read-only probe + a local report write. */
const DIAGNOSE_TOOLS = ['diagnose_site', 'report_write'];

/**
 * Local read-only tool: read the in-house research brief staged in the site inbox.
 * Read-only, local, no network, no mutation.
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
        console.error('[orchestrator:tool:research_brief_read]', e && e.stack ? e.stack : e);
        throw e;
      }
    },
  });
}

/**
 * Local read-only tool: read an exported body staged in the site inbox.
 */
function buildLocalBodyTool() {
  return tool({
    name: 'article_body_read',
    description:
      'Read the article body Markdown already staged in the site inbox for the slug and language. ' +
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
        console.error('[orchestrator:tool:article_body_read]', e && e.stack ? e.stack : e);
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
 * Build the ctx.onProgress callback handed to a registry def.
 * @param {{name:string}} def
 * @param {object} hooks
 */
function buildOnProgress(def, hooks) {
  return (phase) => {
    if (typeof hooks.onProgress === 'function') {
      hooks.onProgress({ tool: def.name, ...phase });
    }
  };
}

/**
 * Pure execution of one registry def (no SDK wrapping), so the progress
 * contract can be unit-tested without going through the agents SDK invoke path.
 * @param {{name:string,run:Function}} def
 * @param {object} args
 * @param {object} [hooks]
 */
async function executeTool(def, args, hooks = {}) {
  const onProgress = buildOnProgress(def, hooks);
  const argKeys = Object.keys(args || {}).join(',');
  console.log(`[tool] ${def.name}(${argKeys})`);
  try {
    const result = await def.run(args || {}, { onProgress });
    let text = extractText(result);
    // Nudge the loop onto the mandatory gate step after a successful ingest.
    if (def.name === 'article_ingest' && !result.isError) {
      text +=
        '\n[next_action] Call check_article(slug' +
        (args.lang ? `, lang="${args.lang}"` : '') +
        ') now to verify the hard gates; do not finish or re-ingest until that gate report returns.';
    }
    return text;
  } catch (e) {
    console.error(`[orchestrator:tool:${def.name}]`, e && e.stack ? e.stack : e);
    throw e;
  }
}

/**
 * Wrap one registry-style def as an @openai/agents function tool.
 * @param {{name:string,description:string,inputSchema:object,run:Function}} def
 * @param {object} [hooks]
 * @param {(phase:object)=>void} [hooks.onProgress] forwarded to def.run as ctx.onProgress
 */
function wrapTool(def, hooks = {}) {
  return tool({
    name: def.name,
    description: def.description,
    parameters: def.inputSchema,
    execute: (args) => executeTool(def, args, hooks),
  });
}

/**
 * Assemble the agent tools for a loop mode.
 * @param {Array<{name:string,description:string,inputSchema:object,run:Function}>} defs
 *   registry-style defs already filtered to the mode whitelist by the adapter.
 * @param {'write'|'diagnose'} [mode]
 * @param {object} [hooks]
 * @param {(phase:object)=>void} [hooks.onProgress] progress callback forwarded to tools
 */
function assembleTools(defs = [], mode = 'write', hooks = {}) {
  const wrapped = defs.map((def) => wrapTool(def, hooks));
  const locals = mode === 'diagnose' ? [] : [buildLocalResearchTool(), buildLocalBodyTool()];
  return [...wrapped, ...locals];
}

module.exports = {
  WRITE_TOOLS,
  DIAGNOSE_TOOLS,
  assembleTools,
  wrapTool,
  executeTool,
  extractText,
  buildLocalResearchTool,
  buildLocalBodyTool,
};
