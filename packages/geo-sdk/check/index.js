/**
 * Article gate-check domain (tengence-geo-sdk/check)
 * ============================================================================
 * Sunk down from commands/check-article.js on 2026-09-20: **check rules, copy, and
 * pass/fail thresholds all preserved verbatim**. The CLI
 * (packages/geo-cli/bin/check-article.js) is now just "parse args → call
 * checkArticle → render the report → exit with the right code".
 *
 * Check dimensions:
 *   word count (per article type via TYPE_RANGES / DIR_TYPE) · banned words ·
 *   Tengence misdescribed as a "search engine" · FAQ answers with an A: prefix ·
 *   front-matter seo four fields · featured-image hard check ·
 *   meta_description length · takeaways/FAQ item counts and materialization · bold
 *   questions · class=/<details> · citation-source dual channel
 *   (body reverse-parsed citations + body data-source block; homepage/level-1
 *   channel pages hard-checked) · pre-writing research brief (AGENTS.md §9 mandatory
 *   gate) · H2 numbering continuity / H3 affiliation · opening summary blockquote ·
 *   trailing bold remnant (soft warning) · G18 tag/category topic semantics
 *   (2026-11-05: always-hard — a tag that describes another product line, a
 *   category slug used as a tag, or a product category contradicting the
 *   article's primary domain must never reach WordPress).
 *
 * Conventions:
 *   - Requiring this file has zero side effects; checkArticle lazily loadSite()s.
 *   - No process.exit: exit codes and rendering are the caller's (CLI) job.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');

const {
  buildPostHtml,
  parseGeoBlocks,
  parseFrontMatter,
  h2List,
  isTakeawaysHeading,
  isFaqHeading,
  // 2026-10-06: internal-link prefix + CTA layout rules (same predicates as the
  // translation gate T10/T11 — SSOT lives in content/md.js)
  internalLinkLanguageIssues,
  extractArticleSlugs,
  malformedLinkSyntax,
  malformedHtmlLinks,
  bodyLanguageIssue,
  ctaPipeIssues,
} = require('../content/md');
const { checkTagSemantics } = require('./tag-semantics');
// meta_description band fitting (same function the WP publish exit uses)
const { fitMetaDescription } = require('../content/meta');
// G21 plain-language / style gate (jargon, filler, translationese, length, double layer)
const { analyzeStyle, THRESH: STYLE_THRESH } = require('../content/style');

// Latin-script languages measured in whitespace-separated words. zh-hans/zh-hant and
// Japanese (CJK) stay on character counts — Japanese is not whitespace-separated, so a
// whitespace word count would under-count it the same way it under-counts Chinese.
const WORD_LANGS = new Set(['en', 'de']);
const isWordLang = (lang) => WORD_LANGS.has(lang);
const wordCount = (s) => (s ? s.trim().split(/\s+/).filter(Boolean).length : 0);

// ===== substantive-content metrics (G17-4/5/6, 2026-11-04) =====
// Pure functions (no DB, no site) so the gate rules are unit-testable and the
// checkArticle row computation below is a thin wrapper.
const CHANNEL_SEGS = new Set(['blog','news','articles','resources','wiki','docs','topics','category','categories','tag','tags','insights','learn','product','products','services','about','help','support','pricing','contact','search','geo']);
// B2 (2026-11-04 accident): citations must point to a specific article that carries
// the claim. Previously only homepage / level-1 channel pages were blocked; the
// accident's citations (developers.google.com/search/docs, openai.com/chatgpt/overview/)
// sailed through as "≥2-segment deep pages". Level-2 landing pages (docs / overview /
// features / pricing / help …) are channels, not specific articles — now hard-blocked.
const LANDING_SEGS = new Set(['docs','documentation','overview','features','pricing','help','support','learn','about','contact','faq','getting-started','search','tags','categories','products','services','solutions','start','home','tutorials','guides']);
// Non-specific-page judgment (hard violation):
//  1) homepage: pathname empty or '/' and no specific-post query like ?p=/?page_id=;
//  2) level-1 channel/category page: pathname of exactly 1 segment and a known
//     channel name (blog/news/wiki/...), and no specific-post query;
//  3) level-2 landing page (docs/overview/features/...): second segment is a known
//     landing keyword and no specific-post query (B2).
// Deep specific pages (with ?p= specific post, /slug guide, /Organization, etc.)
// count as specific pages and are not blocked.
function isNonSpecificPage(u) {
  try {
    const p = new URL(u);
    const seg = p.pathname.replace(/^\/+|\/+$/g, '');
    const segs = seg === '' ? [] : seg.split('/');
    const specificPost = ['p','page_id','id','post','slug','shareId','share_id','search','q'].some((k) => p.searchParams.has(k));
    if (segs.length === 0) return !specificPost;                     // homepage (no specific-post query)
    if (segs.length === 1) return CHANNEL_SEGS.has(segs[0]) && !specificPost; // level-1 channel
    if (segs.length === 2) return LANDING_SEGS.has(segs[1]) && !specificPost; // level-2 landing page (B2)
    return false;                                                    // deep specific page
  } catch { return false; }
}
// Fixed blocks excluded from "content sections": they are skeleton scaffolding
// (Key Takeaways / FAQ / About / Related Reading / Data Sources / Get Started /
// References / 总结 / 摘要 / 目录 …), not developed content.
const BLOCK_HEAD = /^(?:Key Takeaways|Kernaussagen|重要なポイント|FAQ|Häufig gestellte Fragen|よくある質問|About|Related Reading|Data Sources|Get Started|References|關鍵要點|常見問題|关于|關於|相關閱讀|資料來源|立即行动|立即行動|参考文献|关键要点|常见问题|相关阅读|数据来源|资料来源|摘要|总结|结语|结论|Conclusion|Summary|Table of Contents|目录|快速开始|Quick Start|Related Resources)/;
// G17-6 (2026-11-04): "generic-platform padding" — an item that is a Wikipedia
// article (any depth) or a non-specific page (homepage / level-1/2 landing) on a
// generic platform domain (openai.com, perplexity.ai, docs.anthropic.com,
// huggingface.co, developers.google.com). The 2026-11-04 batch padded its citation
// block with exactly this pattern — 7/7 items were Wikipedia articles plus platform
// homepages / landing docs, identical across 14 topics. Depth alone is NOT the
// signal: a deep on-topic page on those domains (e.g. docs.perplexity.ai/guides/
// perplexitybot) is a specific citation and must NOT be counted as padding
// (user: "引用的文章都没具体到文章" — the defect is links that don't point to a
// specific page carrying the claim).
const GENERIC_SOURCE_DOMS = ['wikipedia.org', 'openai.com', 'perplexity.ai', 'docs.anthropic.com', 'huggingface.co', 'developers.google.com'];
function isGenericPadding(u) {
  let host = '';
  try { host = new URL(u).hostname.toLowerCase(); } catch { return false; }
  const isWiki = host === 'wikipedia.org' || host.endsWith('.wikipedia.org');
  if (isWiki) return true; // Wikipedia articles are never topic-primary research
  const onGenericDom = GENERIC_SOURCE_DOMS.some((d) => host === d || host.endsWith('.' + d));
  return onGenericDom && isNonSpecificPage(u); // platform homepage / landing docs
}
/**
 * Substantive-content metrics for G17-4/5/6.
 * @param {string} md   article body markdown
 * @param {string} lang article language (zh-hans | zh-hant | en)
 * @returns {{contentTotal:number, contentOk:number, itemTotal:number,
 *            itemsNoLink:number, nonSpecItems:number, genericItems:number}}
 *   - content sections: H2 sections minus the fixed blocks (BLOCK_HEAD)
 *   - contentOk: sections whose net content (list markers / heading lines stripped)
 *     reaches the floor — zh-hans/zh-hant >= 150 chars, en >= 80 words
 *   - data-source items: list items in the 数据来源/資料來源/资料来源/Data Sources/
 *     引用来源/引用來源/References block
 */
function computeSubstance(md, lang) {
  let contentTotal = 0;
  let contentOk = 0;
  {
    let curHead = null;
    const secs = [];
    for (const line of md.split('\n')) {
      const m = line.match(/^##\s+(.+)$/);
      if (m) { if (curHead) secs.push(curHead); curHead = { t: m[1].trim(), body: [] }; }
      else if (curHead) curHead.body.push(line);
    }
    if (curHead) secs.push(curHead);
    for (const s of secs) {
      if (BLOCK_HEAD.test(s.t)) continue;
      contentTotal++;
      const body = s.body.join('\n').replace(/^[-*>#\d.\s]+/gm, '').replace(/\s+/g, isWordLang(lang) ? ' ' : '');
      const n = isWordLang(lang) ? wordCount(body) : body.length;
      if ((isWordLang(lang) && n >= 80) || (!isWordLang(lang) && n >= 150)) contentOk++;
    }
  }
  const srcIdx = md.search(/\*\*(数据来源|資料來源|资料来源|Data Sources)\*\*|\*\*(引用来源|引用來源|References)\*\*|^##\s*(数据来源|資料來源|资料来源|Data Sources|引用来源|引用來源|References)/m);
  let itemTotal = 0;
  let itemsNoLink = 0;
  let nonSpecItems = 0;
  let genericItems = 0;
  const nonSpecUrls = [];
  if (srcIdx >= 0) {
    const tail = md.slice(srcIdx);
    const end = tail.search(/\n## |\n---+|\n\*\*(相关阅读|Related Reading)\*\*/);
    const block = end >= 0 ? tail.slice(0, end) : tail;
    // a list item's link: Markdown [text](https://...) or HTML <a href>
    // (AGENTS.md says body links are written in Markdown and the publish script adds
    // target=_blank; both notations count)
    const linkUrl = (ln) => {
      const m = ln.match(/\[[^\]]+\]\((https?:\/\/[^)\s]+)\)/) ||
                ln.match(/<a\s+[^>]*href=["'](https?:\/\/[^"'\s]+)["']/i);
      return m ? m[1] : null;
    };
    for (const ln of block.split('\n')) {
      // ordered-list (1. ) and unordered-list (- / *) items both count as citation
      // items (2026-09-16 addition: previously only 1. was recognized, missing `- `)
      if (/^\s*(?:\d+\.|[-*])\s/.test(ln) || /<li>/.test(ln)) {
        itemTotal++;
        const u = linkUrl(ln);
        if (!u) itemsNoLink++;
        else {
          if (isNonSpecificPage(u)) { nonSpecItems++; nonSpecUrls.push(u); }
          if (isGenericPadding(u)) genericItems++;
        }
      }
    }
  }
  return { contentTotal, contentOk, itemTotal, itemsNoLink, nonSpecItems, genericItems, nonSpecUrls };
}

/**
 * Article gate check
 * @param {{slug:string, dir?:string, type?:string|null, lang?:string, site?:string|null}} opts
 *   - slug  article slug (articles table / data/inbox fallback)
 *   - dir   directory name (word-count range inferred from the directory when --type
 *           is not explicit; default industry-insights)
 *   - type  T1..T7 (hard word-count check by type range when explicitly declared)
 *   - lang  article language (defaults to the site default). Multi-language articles
 *           must pass the gate with their own lang so the DB lookup is unambiguous.
 * @returns {Promise<{ok:boolean, slug:string, rows:Array<[string,string,boolean,boolean]>,
 *                    warns:string[], research:boolean, researchSource:string|null, counts:object}>}
 *   each rows item [label, value, ok, soft]: soft=true means it's informational only
 *   and does not affect the exit code.
 */
async function checkArticle({ slug, dir = 'industry-insights', type = null, lang = null, site = null, overrides = null } = {}) {
  const t = require('../index');
  // site context: SITES_ROOT injected via env; app_id from the site .env's APP_ID
  // (default 1); lang from the site's default language. An explicit `site` key (e.g.
  // resolved by the MCP `withSite` helper) wins; when omitted, fall back to the
  // default key so the CLI's single-site convention still works.
  const S = t.site.loadSite(site || undefined);
  const APP_ID = require('../db/app-id').normalizeAppId(process.env.APP_ID);
  const LANG = lang || ((S.site && S.site.languages && S.site.languages.default) || 'zh-hans');

  if (!slug) {
    throw new Error('checkArticle requires slug');
  }

  // ===== input: DB is the single authority (content ingested 2026-09-20;
  // <site>/data/inbox is a workspace fallback only) =====
  // mysql2 auto-parses JSON columns into objects; SQLite returns JSON strings — use
  // parseJson uniformly for both shapes
  const parseJson = (s, fb) => { try { if (s && typeof s === 'object') return s; return (s && String(s).trim()) ? JSON.parse(s) : fb; } catch { return fb; } };
  let fm = {};
  let md = '';
  let meta = {}; // meta.json retired (kept for legacy compatibility, always empty)
  let dbArticle = null;
  try {
    dbArticle = await t.db.withConn(async (conn) => {
      const [rows] = await conn.query(
        `SELECT a.content_longtext, a.research_md, a.featured_image, a.seo, a.geo, a.status,
              a.wp_post_id,
              p.focus_keyword AS plan_focus_keyword
           FROM tengence_geo_articles a
           LEFT JOIN tengence_geo_article_plan p
                  ON p.app_id = a.app_id AND p.slug = a.slug AND p.lang = a.lang
          WHERE a.app_id = ? AND a.slug = ? AND a.lang = ? LIMIT 1`,
        [APP_ID, slug, LANG]
      );
      return rows[0] || null;
    });
  } catch (e) { dbArticle = null; }

  // ===== G18 taxonomy context (2026-11-05) =====
  // The editorial gate never used to look at tags/categories at all, so a batch
  // that generated tags from category templates shipped `ai-ask` (Insight) on an
  // Algolia site-search comparison and used `search-recommend` (a CATEGORY slug)
  // as a tag. Keep this lookup in its own try/catch: a schema/connection fault is
  // infrastructure, not an editorial defect, and must not silently re-enable the
  // whole gate's DB path (the main query above owns the body).
  let taxRows = [];
  let taxonomyResolved = false;
  try {
    taxRows = await t.db.withConn(async (conn) => {
      const [rows] = await conn.query(
        `SELECT a.lang, a.title AS article_title, a.excerpt AS article_excerpt,
                a.content_longtext AS tax_body,
                p.title AS plan_title, p.focus_keyword, p.tags AS plan_tags,
                p.category AS plan_category
           FROM tengence_geo_articles a
           LEFT JOIN tengence_geo_article_plan p
                  ON p.app_id = a.app_id AND p.slug = a.slug AND p.lang = a.lang
          WHERE a.app_id = ? AND a.slug = ? AND a.lang IN (?, 'zh-hans')`,
        [APP_ID, slug, LANG]
      );
      return rows || [];
    });
    taxonomyResolved = true;
  } catch (e) { taxonomyResolved = false; }

  if (dbArticle && String(dbArticle.content_longtext || '').trim()) {
    md = dbArticle.content_longtext;
  } else {
    const fallback = path.join(S.siteDir, 'data', 'inbox', LANG, slug + '.md');
    if (fs.existsSync(fallback)) {
      const parsed = parseFrontMatter(fs.readFileSync(fallback, 'utf8'));
      fm = parsed.data || {};
      md = parsed.content || '';
    }
  }
  // 2026-11-13 — 渠道改写稿优先：闸门必须校验"真正要发出去的那份正文"。
  // 否则一篇靠改写才合格的文章，永远过不了 DB 原文的闸（改写与闸门互相打脸）。
  if (overrides && typeof overrides.contentMd === 'string' && overrides.contentMd.trim()) {
    md = overrides.contentMd;
    if (typeof overrides.title === 'string' && overrides.title.trim()) fm = { ...fm, title: overrides.title };
  }

  if (!String(md || '').trim()) {
    throw new Error(`Body not found: articles.content_longtext is empty and data/inbox/${LANG}/${slug}.md does not exist`);
  }

  // ===== G21 plain-language / style (2026-12-31) =====
  // Hard: banned jargon/marketing words. Soft: filler, formulaic openings,
  // translationese, over-long sentences/paragraphs, lead-and-restate double layer.
  // Pure functions live in content/style.js; this row assembly stays a thin wrapper.
  const style = analyzeStyle(md, LANG);
  const styleThresh = isWordLang(LANG) ? STYLE_THRESH.en : STYLE_THRESH.zh;
  const styleWordLabel = isWordLang(LANG) ? 'words' : 'chars';

  // ===== G18 tag/category topic semantics (2026-11-05, ALWAYS HARD) =====
  const taxCur = taxRows.find((r) => String(r.lang) === LANG) || null;
  const taxSrc = taxRows.find((r) => String(r.lang) === 'zh-hans') || null;
  const planTags = (v) => { const x = parseJson(v, []); return Array.isArray(x) ? x.map(String) : []; };
  // Translation rows historically inherit the zh-hans source taxonomy (blank
  // translation plan rows are filled by the publish path), so fall back to it.
  const curTags = planTags(taxCur && taxCur.plan_tags);
  const effTags = curTags.length ? curTags : planTags(taxSrc && taxSrc.plan_tags);
  // Headline material always comes from the zh-hans source when available: the
  // three languages share a slug, a topic and a tag set, and the Chinese source
  // has the richest evidence vocabulary.
  const semHead = taxSrc || taxCur || {};
  // No plan row at all = data gap (the publish pipeline needs the row anyway);
  // report it as advisory rather than pretending it is an editorial failure.
  const hasPlanRow = Boolean(taxCur || taxSrc);
  const sem = checkTagSemantics({
    tags: effTags,
    title: semHead.plan_title || semHead.article_title || '',
    keyword: semHead.focus_keyword || '',
    excerpt: semHead.article_excerpt || '',
    // Cross-domain rebuttal evidence comes from the zh-hans SOURCE body when it
    // exists. Translations share the slug/topic/tag set, and the Chinese source
    // has the richest evidence vocabulary — judging an English translation by
    // its own sparser term list produced 3 false positives in the 570-row
    // regression (2026-11-05).
    body: (taxSrc && taxSrc.tax_body) || md,
    category: (taxCur && taxCur.plan_category) || (taxSrc && taxSrc.plan_category) || '',
    taxonomyResolved: taxonomyResolved && hasPlanRow,
  });

  // ===== Brand-cluster source exemption (2026-12-22, greatemat) =====
  // Vendor company-overview pages derive their facts from the vendor's own official
  // channels rather than third-party deep articles. For this cluster only, the own-site
  // About / Contact / Inquiry official pages are an allowed source; how-to / industry /
  // comparison articles keep the original deep-page rule. Isolation is by plan category
  // slug, so other tenants that do not use this category are unaffected.
  const planCategory = (taxCur && taxCur.plan_category) || (taxSrc && taxSrc.plan_category) || '';
  const BRAND_CATEGORIES = new Set(['brand-manufacturer']);
  const isBrandCluster = BRAND_CATEGORIES.has(String(planCategory));
  const ownCtx = t.site.getSiteContext(S.siteKey);
  const ownHost = String(ownCtx.domain || '').toLowerCase().replace(/^www\./, '');
  const isOwnOfficialPage = (u) => {
    try {
      const h = new URL(String(u).trim()).hostname.toLowerCase().replace(/^www\./, '');
      return Boolean(ownHost) && h === ownHost;
    } catch { return false; }
  };

  // effective GEO: body reverse-parse is authoritative; articles.geo is the fallback
  // (for legacy bodies that don't write the three blocks)
  const geo = dbArticle ? parseJson(dbArticle.geo, {}) : (meta.geo || {});
  const qaPairs = (geo && geo.qa_pairs) || [];

  // ===== already-published article → legacy-formatting rows become advisory =====
  // Publishing for the first time must pass every hard rule. An article already on
  // WP (wp_post_id > 0) cannot be "un-published" by a formatting convention that
  // postdates its body, so those rows are reported but do not block a re-publish
  // (which is what adds the trilingual translation_group / metadata fixes).
  // Content-completeness rows are NOT part of that exemption (see the demotion loop
  // at the end of the row list): a thin live page is a defect now, not a legacy
  // artifact. `status` is NOT a usable signal here — the production DB has zh-hans
  // rows still marked `draft` that already carry a wp_post_id, so status alone
  // would hard-block live articles. Drafts (no wp_post_id) keep the full hard gate.
  const isPublished = Boolean(dbArticle && Number(dbArticle.wp_post_id) > 0);

  // ===== G19 WP-side taxonomy (2026-11-24 rewrite: WP is the judge) =====
  // G18 validates plan-table tag/category *semantics* (are they correct for the topic).
  // The 2026-11-10 version of G19 compared plan against WP and hard-failed on any
  // difference. That inverted the source of truth: the plan row is only the local
  // staging of the editorial intent, WP is what readers actually see, and the WP
  // side is routinely re-edited (editor / plugin) after publish. The 2026-11-17
  // batch rewrite of ~775 plan rows left 63 live posts "missing" a category and 96
  // "missing" tags purely because the plan moved and WP did not.
  // New rule:
  //   hard     — the live post carries at least one category and at least one tag
  //              (the defect that shipped 288 live posts with empty WP tags);
  //   advisory — whether the locally staged plan taxonomy happens to match WP.
  //              Reported only: never blocks, never written back to WP.
  let wpTax = {
    checked: false,
    wpCats: [],
    wpTags: [],
    wpCatCount: 0,
    wpTagCount: 0,
    missingCats: [],
    missingTagCount: 0,
    missingPlanTags: [],
    extraCats: [],
    extraTags: [],
    advisoryError: '',
  };
  if (isPublished) {
    try {
      const postId = Number(dbArticle.wp_post_id);
      const WP_OPTS = { siteKey: S.siteKey };
      const wpPost = await t.wp.api(`/posts/${postId}?_fields=id,categories,tags`, WP_OPTS);
      const wpCatIds = new Set(wpPost.categories || []);
      const wpTagIds = new Set(wpPost.tags || []);

      wpTax = {
        ...wpTax,
        checked: true,
        wpCats: [...wpCatIds],
        wpTags: [...wpTagIds],
        wpCatCount: wpCatIds.size,
        wpTagCount: wpTagIds.size,
      };

      // Advisory only: resolve the plan taxonomy inside WP. Each lookup is isolated
      // in its own try/catch so a taxonomy-endpoint hiccup can never turn the hard
      // "post carries taxonomy" rows red as a side effect.
      const planCat = (taxCur && taxCur.plan_category) || (taxSrc && taxSrc.plan_category) || '';
      const planTagSlugs = effTags;
      wpTax.planCat = planCat;
      wpTax.planTagCount = planTagSlugs.length;
      try {
        let planCatId = null;
        if (planCat) {
          const wpCats = await t.wp.api(`/categories?slug=${encodeURIComponent(planCat)}&_fields=id,slug`, WP_OPTS);
          if (wpCats && wpCats.length) planCatId = wpCats[0].id;
        }

        const missingPlanTags = [];
        const planTagIds = [];
        if (planTagSlugs.length) {
          const wpTagsAll = await t.wp.api(`/tags?per_page=100&_fields=id,slug`, WP_OPTS);
          const slugToId = {};
          (wpTagsAll || []).forEach((x) => { slugToId[x.slug] = x.id; });
          for (const s of planTagSlugs) {
            if (slugToId[s]) planTagIds.push(slugToId[s]);
            else missingPlanTags.push(s);
          }
        }

        wpTax = {
          ...wpTax,
          planCatId,
          planTagIds,
          missingCats: planCatId && !wpCatIds.has(planCatId) ? [planCat] : [],
          missingPlanTags,
          missingTagCount: missingPlanTags.length,
        };
      } catch (e) {
        wpTax.advisoryError = e.message;
      }
    } catch (e) {
      wpTax = { checked: false, error: e.message };
    }
  }

  const cn = (md.match(/[一-龥぀-ヿ]/g) || []).length;
  const wc = wordCount(md);
  const BAD = ['我国', '国内', '海外', '本土', '国外'];
  const hits = BAD.filter((w) => md.includes(w));
  // product-line red line (precise, 2026-09-16): only blocks copy that misdescribes
  // "Tengence product as a search engine"; industry terms like "traditional search
  // engines" / "SEO (search engine optimization)" in GEO/SEO articles are not violations
  const prodAsEngine = (md.match(/Tengence[^。\n，,]{0,12}搜索引擎/g) || []).length;
  const badA = qaPairs.filter((q) => /^A[：:]/.test(String(q.answer || '').trim())).length;

  // seo: articles.seo column wins (front matter retired; legacy fm supported on the
  // file fallback path)
  const fmSeo = (fm && fm.seo && typeof fm.seo === 'object') ? fm.seo : {};
  const seo = Object.keys(fmSeo).length ? fmSeo : (dbArticle ? parseJson(dbArticle.seo, {}) : (meta.seo || {}));
  // 2026-12-08 — 闸门测「实际会发出去的那份描述」：WP 发布出口（buildSeoGeoMeta）会在
  // 上线前用 fitMetaDescription 把 meta_description 按语言带确定性补足/截断，DB 里却
  // 还是原始值，于是已上线的稿子（线上描述在带内）仍被判 "meta_description chars"。
  // 这里对原始描述套同一套 fit（只用本文 ai_summary / keywords 补足，不臆造事实），
  // 只影响闸门判定与渠道变体的 description，DB/原文一律不动。
  const fittedDesc = (seo && seo.meta_description)
    ? fitMetaDescription(
        seo.meta_description,
        LANG,
        [
          (fm && fm.geo && fm.geo.ai_summary) || '',
          Array.isArray(seo.keywords) ? seo.keywords.join(' ') : '',
        ].filter(Boolean).join(' ')
      )
    : '';
  seo.meta_description = fittedDesc || seo.meta_description || '';
  const mdl = (seo.meta_description || '').length;
  const hasSeoTitle = Boolean((seo.title || '').trim());
  // primary keyword: plan.focus_keyword is authoritative (the articles column
  // retired; seo.focus_keyword is a legacy fallback only)
  const hasFocusKeyword = Boolean(String((dbArticle && dbArticle.plan_focus_keyword) || seo.focus_keyword || '').trim());
  const hasKeywords = Array.isArray(seo.keywords) && seo.keywords.length > 0;
  // featured image (AGENTS.md §5-② completeness gate): the articles.featured_image
  // column is authoritative; no featured image = incomplete, hard publish block
  // (since 2026-09-19, triggered by WP1031).
  // 2026-12-31: do NOT fall back to seo.featured_image. The publish chain only reads
  // articles.featured_image (db/config.getFull), so a cover URL living only inside
  // the seo JSON was treated as "present" by the gate but published as no cover.
  // The gate and publish must share the same source column; fm.featured_image stays
  // as the draft-time front-matter counterpart to the DB column.
  const hasFeaturedImage = Boolean(String((dbArticle && dbArticle.featured_image) || fm.featured_image || '').trim());

  // Plan C (since 2026-09-15, §2 "FAQ conventions"): key takeaways / FAQ are
  // **written directly into the body**, md authoritative; when the body omits them,
  // meta + composeBody materialize them (legacy articles). Effective value = body
  // when the body writes it, meta otherwise.
  const parsedBlocks = parseGeoBlocks(md);
  const bodyTakeaways = parsedBlocks.takeaways;
  const bodyFaq = parsedBlocks.faq;
  const effTakeaways = bodyTakeaways.length ? bodyTakeaways : (geo.key_takeaways || []);
  const effFaq = bodyFaq.length ? bodyFaq : qaPairs;

  // Count the blocks with the SSOT predicates, not with re-declared regexes: a
  // Simplified-only pattern reported `take = 0` for a zh-hant body whose heading is
  // 關鍵要點, i.e. the gate itself would have flagged correct Traditional pages
  // (same defect family as the duplicate-block incident, 2026-10-06).
  const html = buildPostHtml(md, geo, LANG, S.siteKey);
  const htmlHeadings = h2List(html);
  const take = htmlHeadings.filter((h) => isTakeawaysHeading(h.text)).length;
  const faq = htmlHeadings.filter((h) => isFaqHeading(h.text)).length;
  const boldQ = (html.match(/<p><strong>(问|問|Q)[：:]/g) || []).length;
  const cls = (html.match(/class="/g) || []).length;
  const det = (html.match(/<details/gi) || []).length;

  // ===== citation-source link completeness =====
  // Channel 1: citations reverse-parsed from the body "数据来源" block — every one
  // must have a url (guaranteed by the reverse-parse)
  // Channel 2: the body "数据来源 / 引用来源" block source text — every list item
  // must carry a link (hard check, user-visible); links to homepage/level-1 channel
  // pages are a hard block (AGENTS.md hard requirement: citations must point to a
  // specific page carrying the data)
  const bodyCitations = parsedBlocks.citations || [];
  const legacyCites = (meta.geo && meta.geo.citations) || [];
  const cites = bodyCitations.length ? bodyCitations : legacyCites;
  const missCit = cites.filter((c) => !c || !String(c.url || '').trim()); // hard: missing url
  const nonSpecCit = cites.filter((c) => { const u = String(c.url || '').trim(); return u && !(isBrandCluster && isOwnOfficialPage(u)) && isNonSpecificPage(u); }); // hard: homepage/channel-level

  // Channel 2: the body "数据来源 / 資料來源 / Data Sources" block (compatible with both
  // the bold legacy notation and the new ## heading)
  // B1 (2026-11-04 accident): the published body titled its block `## 资料来源` /
  // `## 資料來源`; the old whitelist (数据来源|Data Sources|引用来源|References) missed it
  // entirely, so the whole citation block was invisible to the gate
  // ("citations: none / data-source no block" while 4 links sat in the body).
  // G17-4/5/6 metrics (content-section expansion + generic-source padding) come from
  // the same pure computeSubstance() — see its definition at the top of this file.
  const sub = computeSubstance(md, LANG);
  const srcItemTotal = sub.itemTotal;
  const srcItemsNoLink = sub.itemsNoLink;   // hard: list item without any link
  // Brand cluster: own-site official pages are excluded from the non-specific count.
  const srcNonSpecItems = isBrandCluster
    ? sub.nonSpecUrls.filter((u) => !isOwnOfficialPage(u)).length
    : sub.nonSpecItems; // hard: list item pointing to a homepage/level-1 channel
  const srcGenericItems = sub.genericItems; // G17-6: generic-platform padding item
  const contentTotal = sub.contentTotal;
  const contentOk = sub.contentOk;

  // ===== word count: checked by article type (2026-09-18) =====
  // Type ranges are consistent with sites/tengence/docs/templates/TEMPLATES.md.
  // Explicit --type → hard check on that type's range; not declared → inferred from
  // dir (soft notice only, no block).
  // 2026-09-20 range revision: T4 (case roundups) and T7 (product docs) previously
  // capped at 3500 / 2500 — measured too narrow: multi-industry roundups need
  // "four-section per industry + cross-industry patterns + FAQ", and docs need lists
  // and tables. Deleting whole sections to fit the cap breaks the argument chain and
  // leaves dangling citations (body data deleted but its sources not). Hence widened
  // to T4 [2800,4500] and T7 [1800,3500]; writing prioritizes logical completeness.
  const TYPE_RANGES = {
    T1: [2200, 3200], T2: [3000, 4200], T3: [3200, 4500], T4: [2800, 4500],
    T5: [2600, 3800], T6: [2200, 3200], T7: [1800, 3500],
  };
  const DIR_TYPE = {
    'case-studies': { label: 'T4 case roundup', range: TYPE_RANGES.T4 },
    'product-guides': { label: 'T7 product doc', range: TYPE_RANGES.T7 },
    'industry-insights': { label: 'T1/T5/T6', range: [2200, 3800] },
    'product-solutions': { label: 'T1/T2/T3/T6', range: [2200, 4500] },
  };
  const typeArg = String(type || '').trim().toUpperCase();
  const typeExplicit = Boolean(TYPE_RANGES[typeArg]);
  const typeInfo = typeExplicit
    ? { label: typeArg, range: TYPE_RANGES[typeArg] }
    : (DIR_TYPE[dir] || { label: 'generic', range: [2200, 4500] });
  const wcOk = (isWordLang(LANG) ? wc : cn) >= typeInfo.range[0] && (isWordLang(LANG) ? wc : cn) <= typeInfo.range[1];
  const wcLabel = (isWordLang(LANG) ? 'Word count (' : 'Chinese char count (') + typeInfo.label + ' ' + typeInfo.range[0] + '–' + typeInfo.range[1] + ')';

  // ===== internal-link language prefix + CTA layout (2026-10-06, hardened 2026-11-14) =====
  // SSOT rule (content/md.js internalLinkLanguageIssues): every on-site link must carry
  // the ARTICLE'S OWN language prefix —
  //   · article links (…/blog/article/<slug>) with no prefix (bare URL falls through to
  //     the default language) or with another language's prefix → hard violation
  //     (a zh-hans article must never link to /en/blog/article/… or to a bare /blog/…);
  //   · other on-site pages carrying another language prefix → hard violation;
  //   · other on-site pages without any language prefix → advisory (may be language-agnostic).
  // The same function drives the translation gate (T10) and the historical repair CLI,
  // so the writing gate and the publish gate can never drift apart.
  const linkLang = internalLinkLanguageIssues(md, LANG, S.siteKey);
  const linkIssues = linkLang.hard;
  const badLinks = malformedLinkSyntax(md).concat(malformedHtmlLinks(md));
  const bodyLang = bodyLanguageIssue(md, LANG);
  const ctaIssues = ctaPipeIssues(md);
  // target existence (WP entity check): every own-language-prefixed article link's
  // target (slug+lang) must have an articles row with wp_post_id > 0. Draft targets
  // count as existing (draft-time 404 is accepted); phantom slugs fail.
  let missingTargets = [];
  try {
    const ownSlugs = extractArticleSlugs(md, S.siteKey);
    if (ownSlugs.length) {
      const uniq = [...new Set(ownSlugs)];
      missingTargets = await t.db.withConn(async (conn) => {
        const q = `SELECT DISTINCT slug FROM tengence_geo_articles
                   WHERE app_id = ? AND lang = ? AND wp_post_id > 0
                     AND slug IN (${uniq.map(() => '?').join(',')})`;
        const [rows] = await conn.query(q, [APP_ID, LANG, ...uniq]);
        const have = new Set(rows.map((r) => r.slug));
        return uniq.filter((s) => !have.has(s));
      });
    }
  } catch { missingTargets = []; }

  // duplicate internal-link targets within the 相关阅读 block (2026-10-08):
  // a link-replacement pass that swaps slugs can silently map two entries onto
  // the same target (bi-tools-comparison incident: E03 + E07 both ended up
  // pointing at funnel-analysis-methodology). The same slug listed twice in
  // the block renders as a visible duplicate row on the page.
  let relatedDups = [];
  {
    // ⚠️ lookahead must NOT use `$`: with the /m flag `$` matches *any* line end,
    // so the lazy capture would stop empty right at the heading's own line end
    // (found live 2026-10-08: rel[1] was '' and the check silently passed).
    // `(?![\s\S])` = true end of string, the /m-flag-safe equivalent of \z.
    const rel = md.match(/^##\s*(?:相关阅读|相關閱讀|相关文章|相關文章|Related Reading)[^\n]*\n([\s\S]*?)(?=\n##\s|\n---+|(?![\s\S]))/m);
    if (rel) {
      const slugs = [];
      const re = /(?:https?:)?\/\/(?:www\.)?tengence\.com\/(?:[a-z-]+\/)?blog\/article\/([a-z0-9][a-z0-9-]*)\/?/gi;
      let mm;
      while ((mm = re.exec(rel[1])) !== null) slugs.push(mm[1]);
      const counts = new Map();
      for (const s of slugs) counts.set(s, (counts.get(s) || 0) + 1);
      relatedDups = [...counts.entries()].filter(([, n]) => n > 1).map(([s, n]) => `${s}×${n}`);
    }
  }

  // ===== research brief — early load (G17 citation-ledger + B6 validity need the text) =====
  // Current-lang brief first (file → DB), then the zh-hans brief as the translation-group
  // ledger: translations cite the same sources as the zh-hans body, so en/zh-hant rows
  // without their own brief resolve against the zh-hans one (B7 cascade).
  let researchText = '';
  let researchSource = null;
  const researchPath = path.join(S.siteDir, 'data', 'inbox', LANG, slug + '.research.md');
  const brief = await (async () => {
    if (fs.existsSync(researchPath)) return { text: fs.readFileSync(researchPath, 'utf8'), source: 'file' };
    for (const lf of [...new Set([LANG, 'zh-hans'])]) {
      try {
        const got = await t.db.withConn(async (conn) => {
          const [rows] = await conn.query(
            `SELECT research_md FROM tengence_geo_articles WHERE app_id = ? AND slug = ? AND lang = ? AND research_md IS NOT NULL LIMIT 1`,
            [APP_ID, slug, lf]
          );
          return rows.length ? String(rows[0].research_md) : null;
        });
        if (got) return { text: got, source: 'articles.research_md' + (lf !== LANG ? '(' + lf + ')' : '') };
      } catch { /* try next */ }
    }
    return null;
  })();
  const hasResearch = Boolean(brief);
  if (brief) { researchText = brief.text; researchSource = brief.source; }

  // G17 composite inputs (2026-11-04): comparison-type articles (case roundups /
  // product solutions / T3-T4) must contain at least one markdown table; every body
  // citation URL must trace back to the research brief (B2 ledger).
  const isComparison = /(?:case-studies|product-solutions)/.test(dir) || /^T[34]$/.test(typeArg);
  const hasTable = /\n\|[^\n]+\|\n\|[\s:\-|]+\|/.test(md);
  const ledgerMiss = researchText
    ? cites.filter((c) => c && String(c.url || '').trim() && !researchText.includes(String(c.url).trim())).map((c) => c.url)
    : [];
  // B3: related-reading block — every list item must be an own-site article URL
  // (tengence.com/<lang>/blog/article/<slug>); external or top-level links are hard
  // violations (only the Data Sources section may reference external pages).
  let relBad = [];
  {
    const relM = md.match(/^##\s*(?:相关阅读|相關閱讀|相关文章|相關文章|Related Reading)[^\n]*\n([\s\S]*?)(?=\n##\s|\n---+|(?![\s\S]))/m);
    if (relM) {
      for (const ln of relM[1].split('\n')) {
        if (!/^\s*[-*]\s/.test(ln) && !/<li>/.test(ln)) continue;
        const m = ln.match(/\[[^\]]+\]\((https?:\/\/[^)\s]+)\)/) || ln.match(/<a\s+[^>]*href=["'](https?:\/\/[^"'\s]+)["']/i);
        if (!m) { relBad.push('item without link: ' + ln.trim().slice(0, 40)); continue; }
        const u = m[1];
        if (!/^https?:\/\/(?:www\.)?tengence\.com\/(?:zh-hans|zh-hant|en)\/blog\/article\/[a-z0-9][a-z0-9-]*\/?$/.test(u)) relBad.push(u);
      }
    }
  }

  // ===== G17-4/5/6 semantic substance (2026-11-04, user-confirmed) =====
  // The three G17 rows below prove "has citations / long enough / has a table" — NOT
  // that the sections are actually developed: the 2026-11-04 batch of 42 skeleton
  // articles (8 H2, each 1–2 sentences, zero data, 7 templated generic links) passed
  // citations 7/7 and the length floor. The semantic standard (user verbatim): an
  // article that "只列了框架没有详细写内容 / 内容空洞无味 / 没有实质性的见解或观点"
  // = no substantive content → hard block + forced rewrite (publish-from-db B5 branch).
  //
  // Section-expansion gate, calibrated on the full 549-article corpus (see experience
  // substance-gate-section-ratio-calibration):
  //   content H2 = H2 sections minus the fixed blocks (Key Takeaways / FAQ / About /
  //   Related Reading / Data Sources / Get Started / References / 总结 / 摘要 / 目录 …)
  //   G17-4: content sections >= 2 (structural floor; corpus min is 2 — the legacy
  //          en API-doc page — so no published legacy article trips it; the body-length
  //          floor already blocks degenerate 1–2-section shells)
  //   G17-5: when content sections >= 3, the fraction of sections whose net content
  //          reaches the floor (zh-hans/zh-hant >= 150 chars, en >= 80 words) must be
  //          >= 50%. The 42 skeleton articles score 0.00–0.40; normal articles p10 ~0.89.
  //   G17-6: when the data-source block has >= 3 items, generic-platform padding
  //          (Wikipedia articles + platform homepage/landing pages) must stay below
  //          70% — the skeleton batch's 7/7 such links are padding, not research
  //          (user: "引用的文章都没具体到文章").

  // ===== G20: the cover must be USABLE, not merely present (2026-11-13) =====
  // "present" only proves the column holds a string; a 404 / non-image URL passes it
  // and then explodes when the 公众号 draft downloads the cover (ai-marketing incident).
  // Probe the exact URL that will be uploaded once. Network flakes / disabled probe
  // are reported as skipped and pass — never kill a good article over a blip.
  const coverUrl = String((dbArticle && dbArticle.featured_image) || fm.featured_image || '').trim();
  const coverProbe = hasFeaturedImage ? await require('../util').probeCover(coverUrl) : null;

  const rows = [
    // 4th element soft=true means the row is informational only and doesn't affect
    // the exit code (word count inferred from dir when --type is not explicit)
    [wcLabel, isWordLang(LANG) ? wc : cn, wcOk, !typeExplicit],
    // 2026-11-22 (thin-content incident): the LOWER bound is content completeness, not a
    // legacy formatting convention — a live article below its type minimum is thin
    // content no matter when it was written, so it is always hard, even for a published
    // row. The upper bound stays in the informational row above: legacy long-form is
    // over the ceiling but still substantive, so it must not block a re-publish.
    // en is measured in words (the zh T1–T7 ranges are Chinese char counts, so they
    // cannot apply): 1200 words is the "判废" floor of the writing standard.
    ['body length lower bound (hard)', (isWordLang(LANG) ? wc : cn) + ' >= ' + (isWordLang(LANG) ? 1200 : typeInfo.range[0]), (isWordLang(LANG) ? wc : cn) >= (isWordLang(LANG) ? 1200 : typeInfo.range[0]), false, true],
    ['Banned words hit', hits.length ? hits.join('/') : '0', hits.length === 0],
    // ===== G21 plain-language / style gate (2026-12-31) =====
    // G21-1 hard: pure jargon / marketing terms must be rewritten before publish
    // (alwaysHard, same tier as the banned-words row). The rest are advisory: they
    // point at wording to review and never block a publish. Pure implementation
    // lives in content/style.js.
    ['style (G21): banned jargon / marketing terms (hard)',
      style.hardHits.length ? style.hardHits.map((h) => h.word + '×' + h.count).join(', ') : 'none',
      style.hardHits.length === 0, false, true],
    ['style (G21): formulaic opening / closing (advisory)',
      style.formulaicHits.length ? style.formulaicHits.map((h) => h.word).join(', ') : 'ok',
      true, true],
    ['style (G21): hollow intensifiers (advisory)',
      style.softHits.length ? style.softHits.map((h) => h.word + '×' + h.count).join(', ') : 'ok',
      true, true],
    ['style (G21): translationese patterns (advisory)',
      style.translationeseHits.length ? style.translationeseHits.map((h) => h.word).join(', ') : 'ok',
      true, true],
    ['style (G21): average sentence length (advisory)',
      style.stats.avgSentenceLen + ' ' + styleWordLabel + ' / sentence',
      style.stats.avgSentenceLen <= styleThresh.avgSentence, true],
    ['style (G21): over-long sentences (advisory)',
      style.stats.longSentences + ' over ' + styleThresh.longSentence + ' ' + styleWordLabel,
      style.stats.longSentences === 0, true],
    ['style (G21): over-long paragraphs without bullets (advisory)',
      style.stats.longParagraphs + ' over ' + styleThresh.longParagraph + ' ' + styleWordLabel,
      style.stats.longParagraphs === 0, true],
    ['style (G21): lead-and-restate double layer (advisory)',
      style.doubleLayer.length ? style.doubleLayer.length + ' section(s): ' + style.doubleLayer.slice(0, 3).map((d) => d.head).join(' | ') : 'ok',
      style.doubleLayer.length === 0, true],
    ['Tengence misdescribed as "search engine"', prodAsEngine, prodAsEngine === 0],
    ['FAQ answers with A: prefix', badA, badA === 0],
    ['front-matter seo four fields', [hasSeoTitle, hasFocusKeyword, hasKeywords, mdl > 0].filter(Boolean).length + '/4', hasSeoTitle && hasFocusKeyword && hasKeywords && mdl > 0],
    // 5th element alwaysHard: the featured image is a content-completeness gate, not a
    // legacy-format rule — a missing featured image means the live page has no cover.
    // Re-publishing an article that already sits on WP must NOT let this row go soft
    // (previously it was demoted with every editorial row when isPublished was true,
    // which let plan-driven articles publish without a featured image). See the
    // isPublished demotion loop below, which skips rows with the alwaysHard marker.
    ['front-matter featured_image (featured-image hard check, §5-②)', hasFeaturedImage ? 'present' : 'missing', hasFeaturedImage, hasFeaturedImage, true],
    // G20 (2026-11-13): present ≠ usable. alwaysHard, and deliberately NOT demoted when
    // isPublished is true (the demotion loop only touches rows without the marker) —
    // a live post whose cover 404s is still a defect, and a draft must not be built
    // with a dead cover either ("即使是 draft，建稿也要严格检查配图").
    [
      'featured_image reachable (G20, HEAD probe)',
      !hasFeaturedImage ? 'n/a (no cover)' : coverProbe.skipped ? 'probe skipped' : coverProbe.ok ? 'ok' : coverProbe.reason,
      !hasFeaturedImage ? false : coverProbe.ok === true,
      false,
      true,
    ],
    // meta_description length is language-specific (aligned with translation gate T8
    // and the published-article convention): zh-hans/ja 165-175, en/de 150-160, zh-hant 60-80.
    // A universal 165-175 range would make en/de/zh-hant forever fail the publish gate
    // (and contradict T8), so the range is derived from LANG.
    ['meta_description chars', mdl, (LANG === 'en' || LANG === 'de' ? (mdl >= 150 && mdl <= 160) : LANG === 'zh-hant' ? (mdl >= 60 && mdl <= 80) : (mdl >= 165 && mdl <= 175)), false, true],
    // 2026-11-22: the takeaways/FAQ rows stay advisory for a published row — they are
    // rendering conventions of the body format (legacy en bodies keep them in meta),
    // not the thin-content defect this gate is fixing.
    ['takeaway count (body/meta effective)', effTakeaways.length, effTakeaways.length >= 5],
    ['FAQ pair count (body/meta effective)', effFaq.length, effFaq.length >= 5],
    ['materialized takeaways block', take, take === 1],
    ['materialized FAQ block', faq, faq === 1],
    ['bold question count', boldQ, boldQ === effFaq.length],
    ['class= / <details>', cls + ' / ' + det, cls === 0 && det === 0],
    ['citations (body reverse-parsed) with links', cites.length ? (cites.length - missCit.length) + '/' + cites.length : 'none', cites.length === 0 || missCit.length === 0],
    ['body data-source items each with a link', srcItemTotal ? (srcItemTotal - srcItemsNoLink) + '/' + srcItemTotal : 'no block', srcItemTotal === 0 || srcItemsNoLink === 0],
    ['citations banned homepage/channel-level (hard)', cites.length ? (nonSpecCit.length ? nonSpecCit.length + ' violations' : 'none') : 'none', nonSpecCit.length === 0],
    ['body data-source banned homepage/channel-level (hard)', srcItemTotal ? (srcNonSpecItems ? srcNonSpecItems + ' violations' : 'none') : 'no block', srcNonSpecItems === 0],
    // ===== G17 substantive-content gate (2026-11-04 accident: an article with zero
    // citations and zero data-source block — and no geo-mcp content at all — passed the
    // gate and went live). Every G17 row is ALWAYS hard: an empty article must never be
    // (re-)published, no manual exemption (user-confirmed). =====
    // Decisive trigger: no citations AND no data-source block → the body carries no
    // source material at all; composite with a length floor and (for comparison types)
    // a mandatory table.
    ['substantive content (G17): citations or data-source block present', cites.length + '/' + srcItemTotal, cites.length > 0 || srcItemTotal > 0, false, true],
    ['substantive content (G17): body length floor', (isWordLang(LANG) ? (wc + ' words') : (cn + ' cn chars')), (isWordLang(LANG) ? wc >= 600 : cn >= 800), false, true],
    ['substantive content (G17): comparison type contains a table', hasTable ? 'table' : 'missing', !isComparison || hasTable, false, true],
    // ===== G17-4/5/6 semantic substance (2026-11-04): always hard, no manual exemption =====
    ['substantive content (G17-4): content sections >= 2 (structural floor)', contentTotal + ' content H2', contentTotal >= 2, false, true],
    ['substantive content (G17-5): ' + (isWordLang(LANG) ? '≥80 words' : '≥150 chars') + ' per content section, ≥50% expanded', contentTotal >= 3 ? (contentOk + '/' + contentTotal + ' = ' + Math.round((100 * contentOk) / contentTotal) + '%') : 'n/a (<3 content sections)', contentTotal < 3 || contentOk / contentTotal >= 0.5, false, true],
    ['substantive content (G17-6): data-source block topic-specific (generic platform sources < 70%)', srcItemTotal >= 3 ? (srcGenericItems + '/' + srcItemTotal + ' generic') : 'n/a (<3 items)', srcItemTotal < 3 || srcGenericItems / srcItemTotal < 0.7, false, true],
    // ===== G18 tag/category topic semantics (2026-11-05 incident) =====
    // Always hard (5th element true): a mismatched tag is a live taxonomy defect,
    // not a legacy editorial artifact, so even re-publishing an article that is
    // already on WordPress must not demote these rows to advisory. The value
    // strings name the offending tag/category so the self-heal loop can fix them.
    ['tag semantics (G18): tags configured (hard)', sem.resolved ? effTags.length + ' tags: ' + effTags.join(', ') : 'n/a (taxonomy lookup unavailable)', !sem.resolved || !sem.tagsEmpty, !sem.resolved, true],
    ['tag semantics (G18): no category slug used as a tag (hard)', sem.pseudoTags.length ? sem.pseudoTags.join(', ') : 'none', sem.pseudoTags.length === 0, false, true],
    ['tag semantics (G18): strong-domain tags match article topic (hard)',
      sem.mismatches.length
        ? sem.mismatches.length + ' mismatch: ' + sem.mismatches.map((m) => m.tag + '[' + m.tagDomain + '≠' + m.articleDomain + ']').join(', ') + ' — ' + sem.reason
        : (sem.domain ? sem.domain + ' / ok' : 'domain ambiguous (cross-domain check n/a)'),
      sem.mismatches.length === 0, false, true],
    ['tag semantics (G18): product category matches article topic (hard)', sem.categoryConflict || 'ok', !sem.categoryConflict, false, true],
    // ===== G19 WP-side taxonomy (2026-11-24: WP is the judge) =====
    // Rows are built by wpTaxRows() so the wording/verdict is unit-testable without
    // a site/DB/WP harness.
    ...wpTaxRows(wpTax, isPublished),
    // B2 citation ledger (2026-11-04): every body citation URL must appear in the
    // research brief. Hard when a brief exists (always-hard: re-publishing with a
    // citation that no research supports is a substantive defect); n/a when no brief.
    ...(researchText
      ? [['citation URLs present in research brief (B2 ledger)', ledgerMiss.length ? ledgerMiss.length + ' missing: ' + ledgerMiss.slice(0, 3).join(' ') : 'all ' + cites.length + ' cited in brief', ledgerMiss.length === 0, false, true]]
      : [['citation URLs present in research brief (B2 ledger)', 'no brief (ledger n/a)', true, true]]),
    // B6 (2026-11-04): a hollow research brief ("industry blogs", zero URLs) must not
    // count as research. The brief has to carry actual source URLs (≥2). 2026-11-22:
    // always hard — a live article whose "research" carries no source URL is an
    // unverifiable claim set, which is exactly the thin-content defect this gate
    // exists to catch.
    ['research brief contains source URLs (G17/B6)', researchText ? ((researchText.match(/https?:\/\//g) || []).length + ' urls') : 'no brief', !hasResearch || (researchText.match(/https?:\/\//g) || []).length >= 2, false, true],
    // B3 related reading (2026-11-04 accident): the block linked external site homepages
    // (perplexity.ai / docs.anthropic.com / huggingface.co). Only own-site article URLs
    // are allowed here; external references live exclusively in the Data Sources section.
    ['related-reading links own-site article only (hard)', relBad.length ? relBad.join(', ') : 'ok', relBad.length === 0, false, true],
    // 2026-10-06 new publishing requirements (hard for first-time publishes; advisory
    // once the article is already on WP, like every other editorial row below)
    // 2026-11-14 internal-link language is ALWAYS hard (5th element): a live page whose
    // zh-hans body sends readers to /en/blog/article/… is a reader-facing defect, not a
    // legacy-format artifact, so an already-published row must not demote it either.
    [
      'internal links carry own-language prefix (hard)',
      linkIssues.length
        ? linkIssues.length + ' violations: ' + linkIssues.slice(0, 3).map((x) => (x.slug ? '/' + x.slug : x.path) + '→' + x.found).join(', ') + (linkIssues.length > 3 ? ' …' : '')
        : 'ok',
      linkIssues.length === 0,
      false,
      true,
    ],
    [
      'internal page links without language prefix (advisory)',
      linkLang.soft.length ? linkLang.soft.length + ' bare: ' + linkLang.soft.slice(0, 3).map((x) => x.path).join(', ') : 'ok',
      true,
      true,
    ],
    ['internal-link targets exist in WP (hard)', missingTargets.length ? missingTargets.join(', ') : 'ok', missingTargets.length === 0],
    // 2026-11-15 malformed markdown links: `了解[通智搜索]( https://…）` renders the raw
    // English URL as the link text and may carry a 404 anchor. ALWAYS hard — a reader
    // sees the defect on the live page, so an already-published row must not demote it.
    ['markdown links well-formed (hard)', badLinks.length ? badLinks.length + ' malformed: ' + badLinks.slice(0, 3).map((x) => x.kind + ' ' + x.snippet).join(' | ') : 'ok', badLinks.length === 0, false, true],
    // 2026-11-15 body language must match the declared language: a zh-hans post carrying
    // the English body makes every same-language internal link land on English content
    // (voice-search-optimization-2026 incident). ALWAYS hard, same reasoning as above.
    ['body language matches declared language (hard)', bodyLang.ok ? 'ok (' + bodyLang.han + ' Han / ' + bodyLang.en + ' latin / ' + bodyLang.tr + ' hant)' : bodyLang.reason, bodyLang.ok, false, true],
    ['related-reading duplicate internal links (hard)', relatedDups.length ? relatedDups.join(', ') : 'ok', relatedDups.length === 0],
    ['CTA block single link per line (hard)', ctaIssues.length ? ctaIssues.length + ' violations' : 'ok', ctaIssues.length === 0],
  ];

  // Already on WordPress → only rows about *legacy formatting conventions* become
  // advisory. Content-completeness rows (alwaysHard, 5th element) stay hard even when
  // isPublished: body length lower bound, meta_description length, the research brief
  // and its source-URL ledger. 2026-11-22 incident: a
  // 1409-char live article returned ok:true because every editorial row was demoted,
  // so "the gate passed" said nothing about whether the page had content.
  if (isPublished) {
    for (const row of rows) {
      if (!row[4]) row[3] = true;
    }
  }

  // Soft warnings (no publish block, cleanup advice only; homepage/channel-level
  // citations were upgraded to a hard check on 2026-09-20, see the "banned
  // homepage/channel-level (hard)" rows)
  const warns = [];
  // G18: a failed taxonomy lookup (or a missing plan row) must be visible — the
  // semantic rows go advisory in that case, which is an infrastructure/data gap
  // and must never be mistaken for a green editorial check.
  if (!sem.resolved) {
    warns.push('G18 advisory: taxonomy lookup failed or no plan row for this (slug, lang) — tag/category semantics were NOT checked; fix the data gap before publishing');
  }
  // legacy-compatibility notice: citations still only in meta.json, no body
  // "数据来源" block (post-publish, the body will be authoritative and it will be lost)
  if (legacyCites.length && !bodyCitations.length) {
    warns.push('citations still only live in meta.json (body has no "数据来源" block); after migration, publish uses the body — consider writing the block');
  }

  // ===== pre-writing research brief (AGENTS.md §9: the mandatory research gate
  // before writing the body; upgraded from soft warning to hard check 2026-09-18) =====
  // Loaded early (see the G17/B2/B6 rows); translations resolve to the zh-hans brief
  // as the group ledger (B7). Missing brief = warning + hard row for drafts.
  if (!hasResearch) {
    warns.push('No pre-writing research brief found (file or articles.research_md; AGENTS.md §9: the mandatory pre-writing research gate — missing blocks publish)');
  }
  // Same rule for an already-published row was dropped on 2026-11-22: the brief is the
  // provenance ledger for every claim in the body, and a live article without one has
  // no traceable evidence chain. It now stays hard for published rows too; the
  // zh-hans brief still satisfies the translation rows through the B7 cascade.
  rows.push(['pre-writing research brief (AGENTS.md §9 mandatory gate)', hasResearch ? (researchSource || 'present') : 'missing', hasResearch, false, true]);

  // ===== heading-level soft checks (added 2026-09-16 plan A, no publish block) =====
  // 1. H2 Chinese-numbered continuity (一、二、三… must be continuous, no skipped or
  // repeated numbers)
  const CN_NUM = {
    一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
    十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15, 十六: 16, 十七: 17, 十八: 18, 十九: 19, 二十: 20,
  };
  const h2Nums = [];
  for (const line of md.split('\n')) {
    const m = line.match(/^##\s*([一二三四五六七八九十]+)、/);
    if (m && CN_NUM[m[1]] != null) h2Nums.push(CN_NUM[m[1]]);
  }
  if (h2Nums.length) {
    const expected = h2Nums.map((_, i) => i + 1);
    if (JSON.stringify(h2Nums) !== JSON.stringify(expected)) {
      warns.push(
        'H2 numbering not continuous / out of order: ' + h2Nums.join('→') +
        ' (expected 1→…→' + h2Nums.length + ', ' + h2Nums.length + ' numbered sections)'
      );
    }
  }

  // 1b. H3 numbering affiliation (X.Y's X must equal the enclosing H2 number,
  // added 2026-09-18, non-blocking)
  {
    let curH2 = null;
    const h3bad = [];
    for (const line of md.split('\n')) {
      const h2m = line.match(/^##\s*([一二三四五六七八九十]+)、/);
      if (h2m && CN_NUM[h2m[1]] != null) { curH2 = CN_NUM[h2m[1]]; continue; }
      if (/^##\s/.test(line)) { curH2 = null; continue; }
      const h3m = line.match(/^#{3,4}\s*(\d+)\.(\d+)/);
      if (h3m && (curH2 == null || parseInt(h3m[1], 10) !== curH2)) {
        h3bad.push(line.trim());
      }
    }
    if (h3bad.length) {
      warns.push('H3 numbering not affiliated with its enclosing H2 (X.Y\'s X should be the current H2 number): ' + h3bad.join(' | '));
    }
  }

  // 1c. merged-heading guard (2026-12-23 incident): a section heading that still
  // carries its intro paragraph renders as a large heading (h2 26px / h3 19px) on
  // the detail page. H1 (article title) is excluded; only ## / ### / #### body
  // sections are scanned.
  //   - HARD: a heading carries a CJK period 。 mid-title (the lead sentence was
  //     glued onto the title) — unambiguous merge, blocks publishing.
  //   - SOFT: internal ！/？ not at the trailing edge, CJK > 30 chars, or a
  //     colon-guided title with > 18 CJK chars (likely glued; flagged for review).
  {
    const gluedPeriod = [];
    const softGlue = [];
    for (const line of md.split('\n')) {
      const m = line.match(/^(#{2,4})\s+(.*)$/);
      if (!m) continue;
      const title = m[2]
        .replace(/\*\*/g, '')
        .replace(/\[[^\]]*\]\([^)]*\)/g, '$1')
        .replace(/^\d+(\.\d+)?[.、]?\s*/, '')
        .trim();
      const cjk = (title.match(/[一-龥ぁ-んァ-ヶ]/g) || []).length;
      const internalMark = /[！？]/.test(title.replace(/[！？]\s*$/, ''));
      const colonLead = /：\s*$/.test(title) && cjk > 18;
      if (/[。]/.test(title)) {
        gluedPeriod.push(title);
      } else if (internalMark || cjk > 30 || colonLead) {
        softGlue.push(title);
      }
    }
    if (gluedPeriod.length) {
      rows.push([
        'headings: no intro paragraph glued into the title (CJK 。 inside a heading)',
        gluedPeriod.length + ' merged heading(s): ' + gluedPeriod.join(' | ').slice(0, 300),
        false,
        false,
        true,
      ]);
    }
    if (softGlue.length) {
      warns.push('Heading looks glued to its intro paragraph: ' + softGlue.join(' | ').slice(0, 300) + ' — keep the title short and move the lead sentence to the paragraph below');
    }
  }

  // 2. opening summary blockquote (the first non-empty content after the H1 should
  // be `> **摘要**：…`, the authoring source of the GEO ai_summary)
  const firstContent = md
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('#') && !l.startsWith('<!--'));
  // The documented convention (block-conventions.md / article-writing-standards.md)
  // is `> **Summary:**` with the colon INSIDE the bold; align the warning to that
  // form (also tolerates the colon outside the bold).
  if (!/^>\s*\*\*(摘要|Summary)\s*[：:]\*\*\s*[：:]?/.test(firstContent || '')) {
    warns.push('First content after the H1 is not a "> **摘要**：" blockquote (the authoring source of the GEO ai_summary; consider adding it)');
  }

  // 3. legacy bold remnant at the end of the body (should be upgraded to ## headings;
  // templates / site conventions already upgraded)
  const legacyBold = (md.match(/\*\*(相关阅读|数据来源|資料來源|资料来源|立即行动|引用来源|引用來源|Related Reading|Data Sources|Get Started|References)\*\*/g) || []).length;
  if (legacyBold) {
    warns.push('End-of-body blocks still use the bold notation in ' + legacyBold + ' places (should be upgraded to ## Related Reading / ## Data Sources / ## Get Started)');
  }

  // hard-check summary (soft rows don't affect the result)
  let ok = true;
  for (const [, , rowOk, soft] of rows) {
    if (!rowOk && !soft) ok = false;
  }
  if (isPublished) {
    warns.push('Already published (wp_post_id=' + dbArticle.wp_post_id + '): legacy-formatting rows are advisory for this re-publish; content-completeness rows (body length lower bound, meta description, research brief) remain HARD.');
  }

  return {
    ok,
    slug,
    rows,
    warns,
    research: hasResearch,
    researchSource,
    isPublished,
    counts: { cn, wc },
    // G18 machine-readable verdict (consumed by MCP check_article and by the
    // publish self-heal loop — it names the exact tag/category to fix)
    tagSemantics: {
      ok: sem.ok,
      resolved: sem.resolved,
      domain: sem.domain,
      scores: sem.scores,
      tags: effTags,
      pseudoTags: sem.pseudoTags,
      mismatches: sem.mismatches,
      categoryConflict: sem.categoryConflict,
      reason: sem.reason,
    },
    // internal-link language verdict (consumed by the repair CLI / MCP tooling):
    // hard = must be rewritten before publishing, soft = advisory bare page links
    linkLang: {
      expected: (require('../content/md').langToPrefix(LANG)),
      hard: linkIssues.map((x) => ({ kind: x.kind, slug: x.slug || null, path: x.path || null, href: x.href, found: x.found })),
      softCount: linkLang.soft.length,
    },
    // unknown --type notice (CLI rendering; byte-identical to pre-sink-down)
    unknownType: typeArg && !typeExplicit ? typeArg : null,
  };
}

/**
 * G19 report rows (2026-11-24 rewrite: WP is the judge).
 *
 * Hard rows judge the live post: it must carry at least one category and at least
 * one tag. Advisory rows compare the locally staged plan taxonomy against WP —
 * informational only, because WP is re-edited after publish and the plan is intent,
 * not fact. Row shape matches the gate: [name, value, ok, advisory, alwaysHard].
 *
 * @param {object} wpTax wpTax accumulator from checkArticle
 * @param {boolean} isPublished whether the article already carries a wp_post_id
 * @returns {Array<Array>} four rows
 */
function wpTaxRows(wpTax, isPublished) {
  if (!wpTax.checked) {
    const why = isPublished ? 'lookup failed: ' + (wpTax.error || 'unknown') : 'n/a (draft, not yet on WP)';
    const ok = !isPublished;
    return [
      ['WP taxonomy (G19): WP post carries a category (hard)', why, ok, false, true],
      ['WP taxonomy (G19): WP post carries tags (hard)', why, ok, false, true],
      ['WP taxonomy (G19): plan category matched in WP (advisory)', why, true, true],
      ['WP taxonomy (G19): plan tags matched in WP (advisory)', why, true, true],
    ];
  }

  const catValue = wpTax.wpCatCount
    ? wpTax.wpCatCount + ' cat ID: ' + wpTax.wpCats.join(', ')
    : 'EMPTY (no category on WP post)';
  const tagValue = wpTax.wpTagCount
    ? wpTax.wpTagCount + ' tag ID: ' + wpTax.wpTags.join(', ')
    : 'EMPTY (no tags on WP post)';

  let planCatValue;
  if (wpTax.advisoryError) planCatValue = 'advisory unavailable: ' + wpTax.advisoryError;
  else if (!wpTax.planCat) planCatValue = 'no plan category (n/a)';
  else if (wpTax.planCatId) {
    planCatValue = 'plan "' + wpTax.planCat + '" → cat ID ' + wpTax.planCatId +
      ((wpTax.missingCats || []).length ? ' (not on this post)' : '');
  } else planCatValue = 'plan "' + wpTax.planCat + '" not found in WP';

  let planTagValue;
  if (wpTax.advisoryError) planTagValue = 'advisory unavailable: ' + wpTax.advisoryError;
  else if (!wpTax.planTagCount) planTagValue = 'no plan tags (n/a)';
  else {
    const missing = wpTax.missingPlanTags || [];
    planTagValue = (wpTax.planTagCount - (wpTax.missingTagCount || 0)) + '/' + wpTax.planTagCount + ' plan tags in WP' +
      (missing.length
        ? ' (missing: ' + missing.slice(0, 3).join(', ') + (missing.length > 3 ? ' …' : '') + ')'
        : '');
  }

  return [
    ['WP taxonomy (G19): WP post carries a category (hard)', catValue, wpTax.wpCatCount > 0, false, true],
    ['WP taxonomy (G19): WP post carries tags (hard)', tagValue, wpTax.wpTagCount > 0, false, true],
    ['WP taxonomy (G19): plan category matched in WP (advisory)', planCatValue, true, true],
    ['WP taxonomy (G19): plan tags matched in WP (advisory)', planTagValue, true, true],
  ];
}

module.exports = { checkArticle, computeSubstance, isNonSpecificPage, isGenericPadding, wpTaxRows };
