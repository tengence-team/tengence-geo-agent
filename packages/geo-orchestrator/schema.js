'use strict';
/**
 * Run request validation (geo-orchestrator/schema)
 * ============================================================================
 * Zod schemas for the two closed-loop modes. Adapters (MCP tool, HTTP body,
 * CLI argv) normalize their input through these same schemas so validation and
 * defaults live in exactly one place.
 * ============================================================================
 */

const { z } = require('zod');

const ProviderKey = z.string().min(1).default('deepseek');
const MaxTurns = z.coerce.number().int().min(1).max(50).default(10);

/** Drafting / translation gate loop. */
const WriteRunSchema = z.object({
  mode: z.literal('write').default('write'),
  slug: z.string().min(1),
  topic: z.string().optional().default(''),
  type: z.string().optional().default('guide'),
  lang: z.enum(['zh-hans', 'en']).default('zh-hans'),
  site: z.string().optional(),
  provider: ProviderKey,
  maxTurns: MaxTurns,
});

/** Read-only site diagnosis + local report write. */
const DiagnoseRunSchema = z.object({
  mode: z.literal('diagnose').default('diagnose'),
  url: z.string().url(),
  site: z.string().optional(),
  provider: ProviderKey,
  deep: z.boolean().default(false),
  maxTurns: MaxTurns,
});

/**
 * Validate and normalize a raw run request.
 * @param {object} input { mode: 'write'|'diagnose', ...mode-specific fields }
 * @returns {{mode:'write'|'diagnose', params:object}}
 * @throws {z.ZodError} on invalid input
 */
function normalizeRunRequest(input) {
  const mode = input && input.mode === 'diagnose' ? 'diagnose' : 'write';
  const schema = mode === 'diagnose' ? DiagnoseRunSchema : WriteRunSchema;
  const parsed = schema.parse({ ...input, mode });
  return { mode, params: parsed };
}

module.exports = { WriteRunSchema, DiagnoseRunSchema, normalizeRunRequest };
