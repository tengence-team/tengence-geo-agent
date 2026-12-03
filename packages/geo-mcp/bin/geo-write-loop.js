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
 *   # write loop: draft → ingest → gate-check (zh-hans,en)
 *   node packages/geo-mcp/bin/geo-write-loop.js \
 *     --slug ai-search-industry-report --topic "AI 搜索行业报告" --type industry \
 *     --lang zh-hans,en --site local_loop --provider deepseek --max-turns 10
 *
 *   # diagnose loop: one read-only probe + Chinese Markdown report
 *   node packages/geo-mcp/bin/geo-write-loop.js \
 *     --mode diagnose --url https://site.example.com/ --site local_loop --provider deepseek
 *
 * Env (isolated by default, never touches the historical ~/.tengence/geo-mcp DB):
 *   TENGENCE_GEO_HOME  internal SQLite/state/logs root (default ~/.tengence/geo-loop-local)
 *   SITES_ROOT         site data root (default <repo>/dev/local-loop/sites)
 *   DB_DRIVER=sqlite
 *
 * Provider key is read from the site .env (loaded via loadSite), e.g.
 * DEEPSEEK_API_KEY for the default deepseek provider.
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
const provider = opt.provider || 'deepseek';
const mode = opt.mode || 'write';
const url = opt.url || '';
const maxTurns = parseInt(opt['max-turns'] || '10', 10);
const langs = String(opt.lang || 'zh-hans,en')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

if (mode === 'diagnose' && !url) {
  console.error('[geo-write-loop] --mode diagnose requires --url <target site url>');
  process.exit(2);
}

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

/** Parse the diagnose_site result out of history for the loop summary JSON. */
function extractDiagnosis(items) {
  for (const it of items || []) {
    if (!it || it.type !== 'function_call_result' || it.name !== 'diagnose_site') continue;
    const raw =
      typeof it.output === 'string' ? it.output : it.output && it.output.text;
    if (typeof raw !== 'string') continue;
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      continue;
    }
    // Tolerate a wrapped MCP envelope.
    if (payload && Array.isArray(payload.content) && payload.content[0] && payload.content[0].text) {
      try {
        payload = JSON.parse(payload.content[0].text);
      } catch {
        /* keep envelope */
      }
    }
    const score = payload && payload.score;
    const checks = Array.isArray(payload && payload.checks) ? payload.checks : [];
    const count = (s) => checks.filter((c) => c && c.status === s).length;
    return {
      score: score ? { total: score.total, grade: score.grade } : null,
      issues: {
        fail: count('fail'),
        warn: count('warn'),
        info: count('info'),
        total: checks.length,
      },
    };
  }
  return { score: null, issues: null };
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
  // Provider keys live in the credential site's .env; load it first so a freshly
  // bootstrapped diagnose site skeleton does not lose the model key. Existing
  // process.env vars win, so this never overrides an already-exported key.
  try {
    sdk.site.loadSite(site, { autoInit: false });
  } catch {
    // credential site not bootstrapped yet; rely on ambient process.env
  }

  // Resolve the bound site. Diagnose mode binds the site derived from the target
  // URL; write mode uses the --site key (local_loop by default).
  let boundSite = site;
  let boundDomain = site;
  if (mode === 'diagnose') {
    const parsed = sdk.site.siteKeyFromUrl(url);
    boundSite = parsed.key;
    boundDomain = parsed.domain;
  }
  const S = sdk.site.loadSite(boundSite, { autoInit: true, domain: boundDomain });
  process.env.APP_ID = process.env.APP_ID || S.env.APP_ID || '1';

  const modelConfig = resolveModelConfig(provider);
  const { modelName, modelSettings } = setupModelProvider(modelConfig);
  const tools = buildFunctionTools(mode);

  console.log(
    `[geo-write-loop] mode=${mode} site=${S.siteKey} provider=${modelConfig.label} ` +
      `model=${modelName} tools=${tools.length} maxTurns=${maxTurns}${mode === 'diagnose' ? ` url=${url}` : ''}`,
  );

  const reports = [];
  let fatal = false;

  if (mode === 'diagnose') {
    const instructions = buildInstructions({ mode, url, site: S.siteKey });
    const agent = createAgent({
      instructions,
      tools,
      modelName,
      modelSettings,
      name: 'geo-diagnose-loop',
    });
    const input =
      `Diagnose the site at ${url} and write the report. Pass site="${S.siteKey}" on every tool call. ` +
      'Follow your instructions and use only the mounted tools.';

    console.log(`\n=== run [diagnose] ${url} ===`);
    const out = await runOne(agent, input);
    const toolCalls = countToolCalls(out.items);
    const toolSequence = toolCallNames(out.items);
    const diag = extractDiagnosis(out.items);
    reports.push({
      mode,
      url,
      site: S.siteKey,
      model: modelName,
      status: out.status,
      toolCalls,
      toolSequence,
      score: diag.score,
      issues: diag.issues,
      finalOutput: out.finalOutput,
      ...(out.error ? { error: out.error } : {}),
    });

    console.log(`--- [diagnose] status=${out.status} tool_calls=${toolCalls} seq=[${toolSequence.join(' → ')}] ---`);
    if (out.finalOutput) console.log(out.finalOutput.slice(0, 2000));
    if (out.error) console.error(`[diagnose] ${out.error}`);
    if (out.status === 'error') fatal = true;
  } else {
    for (const lang of langs) {
      const instructions = buildInstructions({ mode: 'write', lang, type, topic, slug, site: S.siteKey });
      const agent = createAgent({ instructions, tools, modelName, modelSettings });
      const input =
        `Produce the article "${topic}" (slug: ${slug}, type: ${type}) for language ${lang}. ` +
        'Follow your instructions and use only the mounted tools.';

      console.log(`\n=== run [${lang}] ===`);
      const out = await runOne(agent, input);
      const toolCalls = countToolCalls(out.items);
      const toolSequence = toolCallNames(out.items);
      reports.push({
        mode: 'write',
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
  }

  const reportsDir = path.join(S.siteDir, 'data/reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  const reportBase = mode === 'diagnose' ? `${S.siteKey}.diagnose` : slug;
  const reportFile = path.join(reportsDir, `${reportBase}.loop.json`);
  const reportMeta =
    mode === 'diagnose'
      ? { mode, url, site: S.siteKey, provider, model: modelName, maxTurns, reports }
      : { mode, slug, site: S.siteKey, provider, model: modelName, maxTurns, reports };
  fs.writeFileSync(reportFile, JSON.stringify(reportMeta, null, 2), 'utf8');
  console.log(`\n[geo-write-loop] report -> ${reportFile}`);
  process.exit(fatal ? 1 : 0);
}

main().catch((e) => {
  console.error('[geo-write-loop] fatal:', e && e.stack ? e.stack : e);
  process.exit(1);
});
