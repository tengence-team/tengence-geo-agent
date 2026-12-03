'use strict';
/**
 * MCP ↔ orchestrator tool adapter (geo-mcp/agent/adapter)
 * ============================================================================
 * Thin protocol-side bridge: select the registry tool definitions that belong
 * to a loop mode and hand them to the protocol-neutral orchestrator. The
 * orchestrator owns wrapping/assembly; this file only knows the registry and
 * the mode whitelist.
 * ============================================================================
 */

const { registry } = require('../tools/registry');
const { WRITE_TOOLS, DIAGNOSE_TOOLS } = require('@tengence/geo-orchestrator');

/**
 * Resolve the registry tool definitions for a loop mode.
 * @param {'write'|'diagnose'} mode
 * @returns {Array<{name:string,description:string,inputSchema:object,run:Function}>}
 */
function selectToolDefs(mode) {
  const allowed = mode === 'diagnose' ? DIAGNOSE_TOOLS : WRITE_TOOLS;
  return allowed.map((name) => {
    const def = registry.get(name);
    if (!def) throw new Error(`allowed tool not found in registry: ${name}`);
    return def;
  });
}

module.exports = { selectToolDefs, WRITE_TOOLS, DIAGNOSE_TOOLS };
