'use strict';
/**
 * Agent construction and run wrapper (geo-mcp/agent/agent)
 * ============================================================================
 * Thin facade over the @openai/agents Agent + Runner. The loop itself
 * (response → tool call → result fed back → continue until final output or
 * maxTurns) is provided by the SDK; this file only wires instructions, tools,
 * model name and settings, then runs a single non-streaming pass.
 * ============================================================================
 */

const { Agent, run } = require('@openai/agents');

/**
 * @param {object} opts
 * @param {string} opts.instructions system prompt
 * @param {Array}  opts.tools        function tools
 * @param {string} opts.modelName    model name passed to the default provider
 * @param {object} opts.modelSettings temperature / maxTokens / timeoutMs
 * @param {string} [opts.name]
 */
function createAgent({ instructions, tools, modelName, modelSettings, name = 'geo-write-loop' }) {
  return new Agent({
    name,
    instructions,
    model: modelName,
    modelSettings,
    tools,
  });
}

/**
 * Run one non-streaming agent pass.
 * @param {import('@openai/agents').Agent} agent
 * @param {string} input user / stage prompt
 * @param {object} [opts]
 * @param {number} [opts.maxTurns=10]
 * @param {unknown} [opts.context]
 */
async function runAgent(agent, input, { maxTurns = 10, context } = {}) {
  return run(agent, input, { maxTurns, context });
}

/** Extract a readable final-text string from a RunResult. */
function finalText(result) {
  const out = result && result.finalOutput;
  if (out == null) return '';
  if (typeof out === 'string') return out;
  if (typeof out === 'object' && typeof out.output === 'string') return out.output;
  return JSON.stringify(out);
}

module.exports = { createAgent, runAgent, finalText };
