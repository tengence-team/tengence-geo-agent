'use strict';
/**
 * In-process agent loop facade (geo-mcp/agent)
 * ============================================================================
 * Re-exports the model wiring, tool adapter, instructions and agent/run wrapper
 * so callers can `require('@tengence/geo-mcp/agent')`. The loop itself is run
 * by the @openai/agents SDK; this package only assembles it.
 * ============================================================================
 */

module.exports = {
  ...require('./model'),
  ...require('./tools'),
  ...require('./prompts'),
  ...require('./agent'),
};
