'use strict';
/**
 * Site link/language context resolver (geo-sdk/site/context)
 * ============================================================================
 * Multi-tenant helper: derive the on-site domain, available language codes and
 * default language for a site key, from its config/site.yaml.
 *
 * The resolver NEVER throws — a missing site or a malformed config falls back to
 * the original tengence.com three-language default so the legacy tengence
 * behaviour stays byte-identical when no explicit context is supplied.
 *
 * Context shape:
 *   { siteKey, domain, langs: string[], defaultLang }
 * ============================================================================
 */
const config = require('./config');

/** Fallback = the original tengence.com single-tenant default. */
const DEFAULT_CONTEXT = {
  siteKey: 'tengence',
  domain: 'tengence.com',
  langs: ['zh-hans', 'en', 'zh-hant'],
  defaultLang: 'zh-hans',
  /** Per-site article route template (site.yaml `routes.article`); null = legacy `/blog/article/`. */
  articleRoute: null,
};

const _cache = new Map();

/** Normalize a hostname strip (www. prefix) for regex building. */
function normalizeDomain(domain) {
  return String(domain || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/[\/\s].*$/, '');
}

/**
 * Read the site.yaml context for a site key.
 * @param {string} [siteKey]
 * @returns {{siteKey:string, domain:string, langs:string[], defaultLang:string}}
 */
function getSiteContext(siteKey) {
  const key = String(siteKey || '').trim();
  if (!key) return { ...DEFAULT_CONTEXT };
  if (_cache.has(key)) return _cache.get(key);

  let ctx = { ...DEFAULT_CONTEXT, siteKey: key };
  try {
    const S = config.loadSite(key);
    const site = (S.site && S.site.site) || {};
    const langsConf = (S.site && S.site.languages) || {};
    const routes = (S.site && S.site.routes) || {};
    const domain = normalizeDomain(site.domain) || key;
    const available = Array.isArray(langsConf.available)
      ? langsConf.available.map((l) => String(l && l.code || '').trim().toLowerCase()).filter(Boolean)
      : [];
    const defaultLang = String(langsConf.default || 'zh-hans').trim().toLowerCase();
    const articleRoute = routes.article ? String(routes.article).trim() : null;
    ctx = {
      siteKey: key,
      domain,
      langs: available.length ? available : [defaultLang],
      defaultLang,
      articleRoute,
    };
  } catch (_) {
    // site dir not bootstrapped yet (stage 3) or config unreadable → fallback default
    ctx = { ...DEFAULT_CONTEXT, siteKey: key };
  }
  _cache.set(key, ctx);
  return ctx;
}

/**
 * Resolve an argument that may be either a site key (string) or an already-built
 * context object, into a concrete context. Used by the md link rules so callers
 * can pass `siteKey` (preferred) or a context (tests / explicit overrides).
 * @param {string|object} [input]
 * @returns {{siteKey:string, domain:string, langs:string[], defaultLang:string}}
 */
function resolveContext(input) {
  if (!input) return { ...DEFAULT_CONTEXT };
  if (typeof input === 'string') return getSiteContext(input);
  if (typeof input === 'object') {
    const domain = normalizeDomain(input.domain);
    const langs = Array.isArray(input.langs) && input.langs.length
      ? input.langs.map((l) => String(l).trim().toLowerCase()).filter(Boolean)
      : [...DEFAULT_CONTEXT.langs];
    return {
      siteKey: input.siteKey || DEFAULT_CONTEXT.siteKey,
      domain: domain || DEFAULT_CONTEXT.domain,
      langs,
      defaultLang: input.defaultLang || langs[0] || DEFAULT_CONTEXT.defaultLang,
      articleRoute:
        input.articleRoute === undefined ? DEFAULT_CONTEXT.articleRoute : input.articleRoute,
    };
  }
  return { ...DEFAULT_CONTEXT };
}

/** Drop the per-site cache (tests / site.yaml hot reload). */
function clearContextCache() {
  _cache.clear();
}

module.exports = {
  DEFAULT_CONTEXT,
  getSiteContext,
  resolveContext,
  clearContextCache,
};
