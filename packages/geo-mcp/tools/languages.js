'use strict';
/**
 * Shared language-code constants (@tengence/geo-mcp/tools/languages)
 * ============================================================================
 * Single source of truth for the unified language identifiers.
 *
 * The DEFAULT set (tengence.com) stays zh-hans | en | zh-hant. `LANG_KNOWN` is
 * the broader set the engine can recognize; whether a given code is accepted is
 * resolved per site via the site's `languages.available` (see site/context.js),
 * so a tenant only enables de/ja when its own config lists them.
 * ============================================================================
 */

/** Default (tengence.com) language set — the legacy fallback. */
const LANG_LIST = ['zh-hans', 'en', 'zh-hant'];
const LANG_OK = new Set(LANG_LIST);

/** All codes the engine recognizes (superset of the default set). */
const LANG_KNOWN = new Set([...LANG_LIST, 'de', 'ja']);

/** Legacy region codes that must never be written to rows. */
const LANG_LEGACY = new Set(['zh-cn', 'en-us', 'zh-hk', 'zh-tw', 'zh-sg', 'zh-mo']);

module.exports = { LANG_LIST, LANG_OK, LANG_KNOWN, LANG_LEGACY };
