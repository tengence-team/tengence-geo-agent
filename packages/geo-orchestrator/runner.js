'use strict';
/**
 * Closed-loop runner (geo-orchestrator/runner)
 * ============================================================================
 * Protocol-neutral execution of one agent loop: resolve model/provider, assemble
 * tools and instructions, run the SDK agent, bridge the agent history into normal
 * progress events, and return a normalized report. The runner knows nothing about
 * MCP, HTTP, the CLI or any transport.
 *
 * One call = one loop pass (one language for write mode; one diagnosis for diagnose
 * mode). Multi-language batches are orchestrated by the adapter/CLI shell.
 * ============================================================================
 */

const sdk = require('@tengence/geo-sdk');
const { resolveModelConfig, setupModelProvider } = require('./model');
const { assembleTools } = require('./tools');
const { buildInstructions } = require('./prompts');
const { createAgent, runAgent, finalText } = require('./agent');
const events = require('./events');

function countToolCalls(items) {
  return (items || []).filter(
    (i) => i && (i.type === 'function_call' || i.type === 'function_call_result'),
  ).length;
}

function toolCallNames(items) {
  return (items || [])
    .filter((i) => i && i.type === 'function_call' && i.name)
    .map((i) => i.name);
}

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

/** Parse the diagnose_site result out of history for the loop summary. */
function extractDiagnosis(items) {
  for (const it of items || []) {
    if (!it || it.type !== 'function_call_result' || it.name !== 'diagnose_site') continue;
    const raw = typeof it.output === 'string' ? it.output : it.output && it.output.text;
    if (typeof raw !== 'string') continue;
    let payload;
    try { payload = JSON.parse(raw); } catch { continue; }
    if (payload && Array.isArray(payload.content) && payload.content[0] && payload.content[0].text) {
      try { payload = JSON.parse(payload.content[0].text); } catch { /* keep envelope */ }
    }
    const score = payload && payload.score;
    const checks = Array.isArray(payload && payload.checks) ? payload.checks : [];
    const count = (s) => checks.filter((c) => c && c.status === s).length;
    return {
      score: score ? { total: score.total, grade: score.grade } : null,
      issues: { fail: count('fail'), warn: count('warn'), info: count('info'), total: checks.length },
    };
  }
  return { score: null, issues: null };
}

function parseResultOutput(it) {
  const raw = typeof it.output === 'string' ? it.output : it.output && it.output.text;
  if (typeof raw !== 'string') return { text: raw, parsed: null };
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  let text = raw;
  if (parsed && Array.isArray(parsed.content) && parsed.content[0] && parsed.content[0].text) {
    try { parsed = JSON.parse(parsed.content[0].text); } catch { /* keep envelope */ }
    text = parsed.content ? raw : text;
  }
  return { text, parsed };
}

/**
 * Walk the agent history and emit normalized progress events through the sink.
 * @param {Array} items
 * @param {(event:string, payload:object)=>void} sink
 * @param {string} [taskId]
 */
function bridgeItems(items, sink, taskId) {
  const gateTools = new Set(['check_article', 'check_translation']);
  for (const it of items || []) {
    if (!it) continue;
    if (it.type === 'function_call') {
      sink(events.EVENTS.TOOL_CALL, {
        taskId, tool: it.name, arguments: it.arguments || {},
      });
    } else if (it.type === 'function_call_result') {
      const { text, parsed } = parseResultOutput(it);
      const base = { taskId, tool: it.name, ok: !(parsed && parsed.isError) };
      if (gateTools.has(it.name)) {
        sink(events.EVENTS.GATE_RESULT, { ...base, summary: typeof text === 'string' ? text.slice(0, 500) : text, gate: parsed });
      } else if (it.name === 'report_write') {
        sink(events.EVENTS.REPORT_READY, { ...base, summary: typeof text === 'string' ? text.slice(0, 500) : text });
      } else {
        sink(events.EVENTS.TOOL_RESULT, { ...base, summary: typeof text === 'string' ? text.slice(0, 500) : text });
      }
    }
  }
}

/**
 * Bind the target site (loading its .env so the model key resolves).
 * Diagnose mode derives the site key from the target URL; write mode uses the
 * requested site key (default local_loop).
 * @returns {{site:object, siteKey:string, domain:string}}
 */
function bindSite(mode, params) {
  let siteKey = params.site || 'local_loop';
  let domain;
  if (mode === 'diagnose') {
    const parsed = sdk.site.siteKeyFromUrl(params.url);
    siteKey = parsed.key;
    domain = parsed.domain;
    // Load the credential site's .env first (if one was explicitly passed) so a
    // freshly bootstrapped diagnose skeleton does not lose the model key. Existing
    // ambient process.env already wins, so this never overrides an exported key.
    if (params.site) {
      try { sdk.site.loadSite(params.site, { autoInit: false }); } catch { /* rely on ambient env */ }
    }
  }
  // Then load the target site without bootstrap so its own .env keys are picked up.
  try { sdk.site.loadSite(siteKey, { autoInit: false }); } catch { /* rely on ambient env */ }
  const S = sdk.site.loadSite(siteKey, { autoInit: true, domain });
  process.env.APP_ID = process.env.APP_ID || (S.env && S.env.APP_ID) || 'tengence';
  return { site: S, siteKey: S.siteKey, domain };
}

/**
 * Run one closed-loop pass.
 * @param {object} opts
 * @param {'write'|'diagnose'} opts.mode
 * @param {object} opts.params  validated params (WriteRunSchema / DiagnoseRunSchema)
 * @param {Array<object>} opts.toolDefs registry-style tool defs filtered by adapter
 * @param {string} [opts.provider]
 * @param {number} [opts.maxTurns]
 * @param {string} [opts.taskId]
 * @param {(event:string, payload:object)=>void} [opts.eventSink] override the default bus sink
 * @returns {Promise<object>} normalized report
 */
async function runLoop(opts) {
  const { mode, params, toolDefs = [], provider = 'deepseek', maxTurns = 10, taskId } = opts;
  const sink = typeof opts.eventSink === 'function' ? opts.eventSink : events.emit;

  sink(events.EVENTS.STARTED, { taskId, mode, params });

  const { site, siteKey } = bindSite(mode, params);

  const modelConfig = resolveModelConfig(provider);
  const { modelName, modelSettings } = setupModelProvider(modelConfig);
  // Tool-internal phase callbacks (e.g. diagnosis stages) are forwarded to the
  // event bus as PROGRESS events in real time, instead of waiting for the whole
  // loop to finish and replaying history.
  const reportProgress = (phase) => sink(events.EVENTS.PROGRESS, { taskId, ...phase });
  const tools = assembleTools(toolDefs, mode, { onProgress: reportProgress });

  const instructions = mode === 'diagnose'
    ? buildInstructions({ mode, url: params.url, site: siteKey })
    : buildInstructions({ mode: 'write', lang: params.lang, type: params.type, topic: params.topic, slug: params.slug, site: siteKey });

  const agent = createAgent({
    instructions,
    tools,
    modelName,
    modelSettings,
    name: mode === 'diagnose' ? 'geo-diagnose-loop' : `geo-write-${params.lang}`,
  });

  const input = mode === 'diagnose'
    ? `Diagnose the site at ${params.url} and write the report. Pass site="${siteKey}" on every tool call. Follow your instructions and use only the mounted tools.`
    : `Produce the article "${params.topic}" (slug: ${params.slug}, type: ${params.type}) for language ${params.lang}. Follow your instructions and use only the mounted tools.`;

  let out;
  try {
    const result = await runAgent(agent, input, { maxTurns });
    const items = result.history || result.newItems || [];
    bridgeItems(items, sink, taskId);
    out = { status: 'passed', items, finalOutput: finalText(result) };
  } catch (e) {
    const items = (e.state && e.state.history) || [];
    bridgeItems(items, sink, taskId);
    const isMaxTurns = e.name === 'MaxTurnsExceededError';
    out = {
      status: isMaxTurns ? 'max_turns_exceeded' : 'error',
      items,
      finalOutput: historyFinalText(items),
      error: e && e.message ? e.message : String(e),
    };
  }

  const toolSequence = toolCallNames(out.items);
  const report = {
    mode,
    site: siteKey,
    model: modelName,
    status: out.status,
    toolCalls: countToolCalls(out.items),
    toolSequence,
    finalOutput: out.finalOutput,
    ...(mode === 'diagnose' ? extractDiagnosis(out.items) : { lang: params.lang, slug: params.slug }),
    ...(out.error ? { error: out.error } : {}),
  };

  if (out.status === 'error') {
    sink(events.EVENTS.FAILED, { taskId, ...report });
  } else {
    sink(events.EVENTS.FINISHED, { taskId, ...report });
  }
  return report;
}

module.exports = {
  runLoop,
  bridgeItems,
  extractDiagnosis,
  bindSite,
  countToolCalls,
  toolCallNames,
};
