'use strict';
/**
 * Per-site article route helper (geo-sdk/site/route)
 * ============================================================================
 * 文章 URL 的前缀随站点路由配置变化：
 *   - tengence（legacy）：`/blog/article/<slug>/`（发布回退不带语言段）
 *   - greatemat：`/{locale}/resources/article/<slug>/`
 *
 * 站点在 site.yaml `routes.article` 配置模板（占位符 `{locale}` / `{slug}`）；
 * 未配置时回退 legacy `/blog/article/`。本模块把模板解析集中在一处，供
 * plan / syndicate / search / publish / CLI 复用，避免各模块各自写死前缀。
 *
 * 入参接受站点 key（字符串）或 context 对象；解析失败回退 tengence 默认上下文。
 * ============================================================================
 */

const context = require('./context');

/** Legacy tengence article route (fallback when no `routes.article` is set). */
const LEGACY_TEMPLATE = '/{locale}/blog/article/{slug}/';

/** Resolve the input to a concrete context object (never throws). */
function resolveCtx(input) {
  return context.resolveContext(input);
}

/**
 * The configured article route template, or null when the site falls back to legacy.
 * @param {string|object} [input] site key or context
 * @returns {string|null}
 */
function articleRouteTemplate(input) {
  const ctx = resolveCtx(input);
  return ctx.articleRoute || null;
}

/**
 * Static article path prefix without locale/slug, e.g. `blog/article` or `resources/article`.
 * @param {string|object} [input] site key or context
 * @returns {string}
 */
function articlePrefix(input) {
  const tpl = articleRouteTemplate(input) || LEGACY_TEMPLATE;
  return tpl
    .replace(/\{locale\}/g, '')
    .replace(/\{slug\}/g, '')
    .split('/')
    .filter(Boolean)
    .join('/');
}

/**
 * Build the absolute article URL for one language/slug.
 * 配置了路由模板时按模板替换 `{locale}` / `{slug}`；未配置回退 legacy 前缀
 * （legacy 发布 URL 不带语言段，保持 tengence 既有行为）。
 * @param {string|object} [input] site key or context
 * @param {string} lang article language code
 * @param {string} slug article slug
 * @returns {string}
 */
function buildArticleUrl(input, lang, slug) {
  const ctx = resolveCtx(input);
  const tpl = ctx.articleRoute;
  if (tpl) {
    const path = tpl
      .replace(/\{locale\}/g, lang || ctx.defaultLang || '')
      .replace(/\{slug\}/g, slug || '');
    return `https://www.${ctx.domain}${path}`;
  }
  return `https://www.${ctx.domain}/blog/article/${slug}/`;
}

/**
 * Whether a URL points at an on-site article page under the site's configured
 * prefix (or the legacy `/blog/article/` prefix).
 * @param {string|object} [input] site key or context
 * @param {string} url absolute URL to inspect
 * @returns {boolean}
 */
function isArticleUrl(input, url) {
  if (!url) return false;
  const prefixes = [articlePrefix(input), 'blog/article'];
  return prefixes.some((p) => url.includes(`/${p}/`));
}

module.exports = {
  LEGACY_TEMPLATE,
  articleRouteTemplate,
  articlePrefix,
  buildArticleUrl,
  isArticleUrl,
};
