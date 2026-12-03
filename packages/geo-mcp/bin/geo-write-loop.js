#!/usr/bin/env node
'use strict';
/**
 * Local in-process write loop (geo-mcp/bin/geo-write-loop.js)
 * ============================================================================
 * Runs the @openai/agents closed loop locally: draft → ingest → gate-check,
 * iterating until the hard gates pass (or maxTurns). No packaging, no deploy,
 * no publish / search submission / web search.
 *
 * Usage:
 *   node packages/geo-mcp/bin/geo-write-loop.js \
 *     --slug ai-search-industry-report --topic "AI 搜索行业报告" --type industry \
 *     --lang zh-hans,en --site local_loop --provider qwen --max-turns 10
 *
 * Env (isolated by default, never touches the historical ~/.tengence/geo-mcp DB):
 *   TENGENCE_GEO_HOME  internal SQLite/state/logs root (default ~/.tengence/geo-loop-local)
 *   SITES_ROOT         site data root (default <repo>/dev/local-loop/sites)
 *   DB_DRIVER=sqlite
 *
 * Provider key is read from the site .env (loaded via loadSite), e.g.
 * DASHSCOPE_API_KEY for the default qwen provider.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// ---- minimal argv parse (must run before requiring the SDK, which reads paths once) ----
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const eq = a.indexOf('=');
  let key;
  let value;
  if (eq > -1) {
    key = a.slice(2, eq);
    value = a.slice(eq + 1);
  } else {
    key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      value = next;
      i += 1;
    } else {
      value = true;
    }
  }
  opt[key] = value;
}

const slug = opt.slug || 'ai-search-industry-report';
const topic = opt.topic || slug;
const type = opt.type || 'industry';
const site = opt.site || 'local_loop';
const provider = opt.provider || 'qwen';
const maxTurns = parseInt(opt['max-turns'] || '10', 10);
const langs = String(opt.lang || 'zh-hans,en')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

// ---- isolated runtime environment (before SDK require) ----
const repoRoot = path.resolve(__dirname, '../../../');
process.env.TENGENCE_GEO_HOME =
  opt.home || path.join(os.homedir(), '.tengence/geo-loop-local');
process.env.SITES_ROOT =
  opt['sites-root'] || path.join(repoRoot, 'dev/local-loop/sites');
process.env.DB_DRIVER = 'sqlite';

const sdk = require('@tengence/geo-sdk');
sdk.site.setSitesRoot(process.env.SITES_ROOT);

const {
  resolveModelConfig,
  setupModelProvider,
  buildFunctionTools,
  buildInstructions,
  createAgent,
  runAgent,
  finalText,
} = require('../agent');

function countToolCalls(items) {
  return (items || []).filter(
    (i) => i && (i.type === 'function_call' || i.type === 'function_call_result'),
  ).length;
}

/** Ordered tool names invoked in the run (function_call entries only). */
function toolCallNames(items) {
  return (items || [])
    .filter((i) => i && i.type === 'function_call' && i.name)
    .map((i) => i.name);
}

/** Recover the last assistant text from history (used when the run errors out). */
function historyFinalText(items) {
  for (let k = (items || []).length - 1; k >= 0; k -= 1) {
    const it = items[k];
    if (!it || it.type !== 'message_output_item') continue;
    const content = (it.rawItem && it.rawItem.content) || [];
    const text = content
      .filter((c) => c && c.type === 'output_text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n');
    if (text.trim()) return text;
  }
  return '';
}

/** Run one language pass; capture max-turns / errors so partial progress is retained. */
async function runOne(agent, input) {
  try {
    const result = await runAgent(agent, input, { maxTurns });
    // history covers input + new items; newItems alone may hold only result
    // entries (function_call_result) after the SDK converts calls.
    const items = result.history || result.newItems || [];
  return {
    status: 'passed',
    items,
    finalOutput: finalText(result),
  };
  } catch (e) {
    // MaxTurnsExceededError carries the RunState; keep the items produced so the
    // draft / failing gates can be inspected afterwards instead of crashing out.
    const items = (e.state && e.state.history) || [];
    const isMaxTurns = e.name === 'MaxTurnsExceededError';
    return {
      status: isMaxTurns ? 'max_turns_exceeded' : 'error',
      items,
      finalOutput: historyFinalText(items),
      error: e && e.message ? e.message : String(e),
    };
  }
}

async function main() {
  // Load the site (auto-bootstrap if absent) and inject its .env into process.env,
  // so the provider key (DASHSCOPE_API_KEY / ZHIPU_API_KEY / …) resolves below.
  const S = sdk.site.loadSite(site, { autoInit: true, domain: site });
  process.env.APP_ID = process.env.APP_ID || S.env.APP_ID || '1';

  const modelConfig = resolveModelConfig(provider);
  const { modelName, modelSettings } = setupModelProvider(modelConfig);
  const tools = buildFunctionTools();

  console.log(`[geo-write-loop] site=${S.siteKey} provider=${modelConfig.label} model=${modelName} tools=${tools.length} maxTurns=${maxTurns}`);

  const reports = [];
  let fatal = false;

  for (const lang of langs) {
    const instructions = buildInstructions({ lang, type, topic, slug, site });
    const agent = createAgent({ instructions, tools, modelName, modelSettings });
    const input =
      `Produce the article "${topic}" (slug: ${slug}, type: ${type}) for language ${lang}. ` +
      'Follow your instructions and use only the mounted tools.';

    console.log(`\n=== run [${lang}] ===`);
    const out = await runOne(agent, input);
    const toolCalls = countToolCalls(out.items);
    const toolSequence = toolCallNames(out.items);
    reports.push({
      lang,
      slug,
      model: modelName,
      status: out.status,
      toolCalls,
      toolSequence,
      finalOutput: out.finalOutput,
      ...(out.error ? { error: out.error } : {}),
    });

    console.log(`--- [${lang}] status=${out.status} tool_calls=${toolCalls} seq=[${toolSequence.join(' → ')}] ---`);
    if (out.finalOutput) console.log(out.finalOutput.slice(0, 2000));
    if (out.error) console.error(`[${lang}] ${out.error}`);
    if (out.status === 'error') fatal = true;
  }

  const reportsDir = path.join(S.siteDir, 'data/reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  const reportFile = path.join(reportsDir, `${slug}.loop.json`);
  fs.writeFileSync(
    reportFile,
    JSON.stringify({ slug, site: S.siteKey, provider, model: modelName, maxTurns, reports }, null, 2),
    'utf8',
  );
  console.log(`\n[geo-write-loop] report -> ${reportFile}`);
  process.exit(fatal ? 1 : 0);
}

main().catch((e) => {
  console.error('[geo-write-loop] fatal:', e && e.stack ? e.stack : e);
  process.exit(1);
});
