/**
 * Publish domain (tengence-geo-sdk/publish)
 * ============================================================================
 * Sunk down from commands/publish-from-db.js on 2026-09-20: **step order, judgment
 * thresholds and log copy all preserved verbatim**. The CLI
 * (packages/geo-cli/bin/publish-from-db.js) is now just "parse args → open a
 * connection → call publishArticle → print a summary".
 *
 * Responsibility: the full orchestration of publishing a DB article to WordPress
 * (8 steps + 3 inclusion-submission hooks):
 *   0    slug duplicate check (idempotence gate)
 *   1    read the article from the DB
 *   1.5  slug conflict check (inside the DB)
 *   2    read config; category/tags per the article plan table (config fallback when
 *        no plan row)
 *   3    image processing (dedupe detection / download / upload / first-image
 *        promotion / front-matter featured_image)
 *   3.5  GEO blocks written back to the DB with Markdown authoritative
 *   4    → HTML (the single buildPostHtml exit)
 *   5    fetch category and tag IDs (canonical allow-list)
 *   6    find/create the WP article (--force updates)
 *   7    publish/update (postData + SEO/GEO meta via the plugin API)
 *   8    write back to the DB (wp_post_id / featured image / plan status)
 *   9-11 post-publish inclusion submissions (GSC sitemap / IndexNow / Baidu normal
 *        inclusion; all soft-fail)
 *
 * Conventions:
 *   - Lazy state: requiring this file has zero side effects; loadSite + config load
 *     happen on the first publishArticle call (SDK-wide convention).
 *   - Repositories don't open connections: publishArticle receives the caller's conn
 *     (either t.db.withConn or createConnection).
 *   - Logging: progress goes through the internal logger (default console.log,
 *     injectable via publishArticle options.log or setLogger); errors/warnings keep
 *     console.error/warn (stderr).
 *   - No exit: input validation like missing credentials is the caller's (CLI) job.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');

const promote = require('./promote');
const wpCreds = require('../wp/credentials');

/** Max tags per article (was taxonomy.yaml rules.max_tags_per_article; now a constant) */
const MAX_TAGS_PER_ARTICLE = 3;

/** Module-level lazy state (require has zero side effects; initialized on first business call) */
let state = null;

/**
 * Initialize and cache publish-domain state: site config (.env injected) / WP
 * endpoints / log paths. Idempotent: repeated calls return the same instance.
 */
function getState() {
  if (state) return state;
  const t = require('../index');
  const SITE = t.site.loadSite();
  const WP_URL = process.env.WP_URL || '';
  const WP_API_URL = process.env.WP_API_URL || `${WP_URL}/wp-json`;
  const SITE_DOMAIN =
    process.env.SITE_DOMAIN ||
    (SITE.site && SITE.site.site && SITE.site.site.domain) ||
    '';
  const SITE_ORIGIN = SITE_DOMAIN ? `https://www.${SITE_DOMAIN}` : '';
  // Optional per-site article route template (site.yaml `routes.article`). Placeholders:
  // {locale} → article language, {slug} → article slug. Unset keeps the legacy
  // tengence `/blog/article/` prefix below.
  const articleRoute = (SITE.site && SITE.site.routes && SITE.site.routes.article) || null;
  const CONFIG = {
    // WordPress config (endpoints and credentials all from the site .env)
    wp: {
      url: WP_URL,
      apiUrl: `${WP_API_URL.replace(/\/$/, '')}/wp/v2`,
      username: process.env.WP_USERNAME,
      password: process.env.WP_PASSWORD,
    },
    // URL-prefix config (derived from the site domain, not hard-coded)
    urls: {
      article: `${SITE_ORIGIN}/blog/article/`,
      articleRoute,
      image: `${SITE_ORIGIN}/blog/static/images`,
    },
    app_id: require('../db/app-id').normalizeAppId(process.env.APP_ID),
    // category mapping (single source of truth: the DB categories table; filled by
    // loadTaxonomyWhitelist)
    categories: {},
    // temp directory
    tempDir: path.join('/tmp', 'wp-images'),
  };
  // site-level runtime data dir (was the repo-root data/; with the open-sourcing it
  // follows the site for multi-site isolation)
  const GSC_DATA_DIR = path.join(SITE.siteDir, 'data');
  const GSC_LOG_PATH = path.join(GSC_DATA_DIR, 'submit-log.jsonl');
  state = {
    t,
    SITE,
    SITE_DOMAIN,
    SITE_ORIGIN,
    CONFIG,
    GSC_DATA_DIR,
    GSC_LOG_PATH,
    WHITELIST: null,
    logger: (...a) => console.log(...a),
  };
  return state;
}

/** Replace the progress-log sink (default console.log; tests / future frameworks can inject) */
function setLogger(fn) {
  getState().logger = fn;
}

/** Append one GSC/IndexNow/Baidu submission log (never throws; warns only) */
function appendGscLog(entry) {
  const s = getState();
  try {
    fs.mkdirSync(s.GSC_DATA_DIR, { recursive: true });
    fs.appendFileSync(
      s.GSC_LOG_PATH,
      JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n'
    );
  } catch (e) {
    console.warn(`  ⚠️ Failed to write the GSC submission log (does not affect publishing): ${e.message}`);
  }
}

// ==================== category/tag allow-list (DB categories / tags tables) ====================

/** Load the allow-list from the DB categories / tags tables (slug ↔ display name ↔ description) */
async function loadTaxonomyWhitelist() {
  const s = getState();
  const cats = await s.t.plan.categoryWhitelist();
  const tags = await s.t.plan.tagWhitelist();
  s.CONFIG.categories = Object.fromEntries(cats.map((c) => [c.slug, c.name]));
  s.WHITELIST = {
    categories: Object.fromEntries(cats.map((c) => [c.slug, c])),
    tagsBySlug: Object.fromEntries(tags.map((t) => [t.slug, t])),
    tagsByName: Object.fromEntries(tags.map((t) => [t.name, t])),
  };
  return s.WHITELIST;
}

/**
 * Parse the per-language display names stored on a DB term row's `description`
 * column as a `{lang: name}` map. The seed writes the four-lang names JSON there
 * (categories keep arrays, tags keep plain strings); normalize both to strings.
 * Returns null when the description holds no usable names.
 * @param {string|null|undefined} description
 * @returns {Record<string,string>|null}
 */
function parseTermNames(description) {
  if (!description) return null;
  let obj;
  try {
    obj = JSON.parse(description);
  } catch (_) {
    return null;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out = {};
  for (const [lang, val] of Object.entries(obj)) {
    const name = Array.isArray(val) ? val.filter(Boolean).join(', ') : val;
    if (name !== null && name !== undefined && String(name).trim()) out[lang] = String(name).trim();
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Sync the canonical terms' multilingual display names to the WP plugin's
 * term-names table (batch UPSERT). Soft-fails: a sync problem must not block the
 * article publish. Terms must already exist in WP (getCategory/getTag ran first).
 * @param {string} categorySlug
 * @param {Array<{slug:string, description?:string}>} tagEntries
 */
async function syncTermNames(categorySlug, tagEntries) {
  const s = getState();
  const category = s.WHITELIST.categories[categorySlug];
  const categoryNames = category ? parseTermNames(category.description) : null;
  const postTag = {};
  for (const entry of tagEntries || []) {
    const names = entry ? parseTermNames(entry.description) : null;
    if (names && entry.slug) postTag[entry.slug] = names;
  }
  const payload = { category: {}, post_tag: postTag };
  if (categoryNames) payload.category[categorySlug] = categoryNames;
  if (!Object.keys(payload.category).length && !Object.keys(payload.post_tag).length) return;
  try {
    await s.t.wp.termnames.batchTermNames(payload);
    const nCat = Object.keys(payload.category).length;
    const nTag = Object.keys(payload.post_tag).length;
    s.logger(`  ✓ Term display names synced via plugin (category ${nCat}, tag ${nTag})`);
  } catch (e) {
    s.logger(`  ⚠️ Term-name sync failed (non-blocking): ${e.message}`);
  }
}

/**
 * Build the canonical public article URL for one language. Uses the per-site
 * route template (site.yaml `routes.article`, `{locale}` / `{slug}` placeholders)
 * when configured; otherwise falls back to the legacy tengence `/blog/article/`
 * prefix without a locale segment.
 * @param {string} lang article language code
 * @param {string} slug article slug
 * @returns {string}
 */
function buildArticleUrl(lang, slug) {
  const s = getState();
  const tpl = s.CONFIG.urls.articleRoute;
  if (tpl) {
    const path = tpl
      .replace(/\{locale\}/g, lang || '')
      .replace(/\{slug\}/g, slug);
    return `${s.SITE_ORIGIN}${path}`;
  }
  return `${s.CONFIG.urls.article}${slug}/`;
}

// ==================== HTTP requests ====================
// Unified through the SDK t.wp.api (same signature as the original wpAPI(endpoint,
// method, data), so call sites stay unchanged)

function wpAPI(endpoint, method = 'GET', data = null) {
  return getState().t.wp.api(endpoint, { method, body: data });
}

// ==================== image processing ====================

/**
 * Convert a WordPress-returned URL into the production URL
 * Supports two inputs: a URL string or a wp_media_id
 */
function convertToProductionUrl(wpUrlOrId) {
  const s = getState();
  // if a numeric ID was passed, build the URL
  if (typeof wpUrlOrId === 'number') {
    // build the production URL from the ID (the WordPress media library stores by
    // date); simplified here — a DB lookup may be needed for the real path
    return `${s.CONFIG.urls.image}/wp-${wpUrlOrId}.jpg`;
  }

  // WordPress returns: <WP_URL>/wp-content/uploads/2026/06/image.jpg
  // convert to: <SITE_ORIGIN>/blog/static/images/2026/06/image.jpg
  const uploadsBase = `${s.CONFIG.wp.url.replace(/\/$/, '')}/wp-content/uploads/`;
  return wpUrlOrId
    .replace(uploadsBase, s.CONFIG.urls.image + '/')
    .replace(uploadsBase.replace(/^http:\/\//, 'https://'), s.CONFIG.urls.image + '/');
}

/**
 * Fetch the real media URL by WP media ID and convert it to the production URL
 * (falls back to a guessed path on failure).
 */
async function resolveMediaProductionUrl(wpMediaId) {
  const s = getState();
  if (!wpMediaId) {
    return `${s.CONFIG.urls.image}/wp-${wpMediaId}.jpg`;
  }
  try {
    const mediaInfo = await wpAPI(`/media/${wpMediaId}`);
    const wpUrl = mediaInfo.source_url || mediaInfo.guid?.rendered || mediaInfo.url;
    return convertToProductionUrl(wpUrl);
  } catch (e) {
    console.error(`    ⚠️ Failed to fetch the media URL: ${e.message}`);
    return `${s.CONFIG.urls.image}/wp-${wpMediaId}.jpg`;
  }
}

/**
 * Read the article's existing featured image from the DB (used when the article has
 * no Unsplash image, keeping the existing featured image)
 */
async function getExistingFeaturedImage(articleId) {
  const s = getState();
  return s.t.db.withConn(
    async (connection) => {
      const [rows] = await connection.query(
        `SELECT i.wp_media_id
         FROM ${s.t.db.TABLES.articleImages} ai
         JOIN ${s.t.db.TABLES.images} i ON ai.image_id = i.id
         WHERE ai.article_id = ? AND ai.app_id = ? AND ai.position = 'featured'
         LIMIT 1`,
        [articleId, s.CONFIG.app_id]
      );
      if (rows.length === 0 || !rows[0].wp_media_id) {
        return null;
      }
      const wpMediaId = rows[0].wp_media_id;
      return {
        id: wpMediaId,
        productionUrl: await resolveMediaProductionUrl(wpMediaId),
      };
    },
    { connectTimeout: 60000 }
  );
}

/**
 * Whether an image URL is external (not the site's own media).
 */
function isExternalImageUrl(url) {
  const s = getState();
  try {
    const host = new URL(url).hostname.toLowerCase();
    return !(host === s.SITE_DOMAIN || host.endsWith(`.${s.SITE_DOMAIN}`));
  } catch (e) {
    return true; // unparseable counts as external; route to download-migrate
  }
}

/**
 * Resolve the WP media ID for an already-owned (site-domain) image URL.
 * Implementation converged into the SDK t.images.resolveWpMediaIdByUrl (DB lookup +
 * WP /media fallback).
 */
async function resolveWPMediaId(prodUrl) {
  return getState().t.images.resolveWpMediaIdByUrl(prodUrl);
}

/**
 * Resolve the front-matter featured_image (canonical URL) into a featured-image
 * object { id, productionUrl }.
 * Owned URLs: look up the media ID by URL (id=0 when not found, keeping the URL for
 * display, consistent with the "first image owned-URL" behavior);
 * external links: download → ingest (position=featured) → media ID (no download on dry-run).
 */
async function resolveFeaturedFromUrl(url, articleId, dryRun = false) {
  const s = getState();
  if (isExternalImageUrl(url)) {
    if (dryRun) return { id: 0, productionUrl: url };
    const localPath = path.join(s.CONFIG.tempDir, `featured-${Date.now()}.jpg`);
    await s.t.util.retry(
      () => s.t.content.http.download(url, localPath, { timeout: 30000 }),
      { retries: 3, delay: 2000 }
    );
    const r = await s.t.util.retry(
      () => s.t.images.ingestExternalImage(localPath, {
        originalUrl: url,
        alt: 'featured',
        articleId,
        position: 'featured',
        order: 0,
      }),
      { retries: 3, delay: 2000 }
    );
    fs.unlinkSync(localPath, () => {});
    return {
      id: r.wpMediaId,
      productionUrl: r.wpUrl
        ? convertToProductionUrl(r.wpUrl)
        : await resolveMediaProductionUrl(r.wpMediaId),
    };
  }
  const wpMediaId = await resolveWPMediaId(url);
  // 2026-10-30 fix: register the owned featured image into the dedupe library so it
  // is no longer invisible to perceptual dedupe (root cause of the cross-article
  // featured-image duplication). Dry-run and missing-media degrade gracefully.
  if (!dryRun && wpMediaId) {
    try {
      await s.t.images.registerOwnedFeaturedImage(url, wpMediaId, articleId, { alt: 'featured' });
    } catch (e) {
      s.logger(`  ⚠️ owned featured registration skipped (non-fatal): ${e.message}`);
    }
  }
  return { id: wpMediaId, productionUrl: url };
}

/**
 * Process all images in an article (with dedupe detection)
 * @param {string} content
 * @param {number} articleId
 * @param {boolean} [dryRun]
 * @param {string|null} [featuredImageUrl] front-matter featured_image (canonical URL):
 *   when present it is the featured-image source, and body images are all kept (no
 *   first-image promotion)
 */
async function processImages(content, articleId, dryRun = false, featuredImageUrl = null) {
  const s = getState();
  const t = s.t;
  const { extractImageUrls, extractFirstImage, removeFirstImage, removeImageByUrl } = t.content.md;
  const {
    getImageByUrl,
    getImageByCleanUrl,
    ingestExternalImage,
    incrementImageUsage,
    saveArticleImage,
  } = t.images;
  const { retry } = t.util;

  const urls = extractImageUrls(content);
  const firstBodyImg = extractFirstImage(content);
  if (urls.length === 0) {
    // no Unsplash external links in the body: when a canonical featured-image URL
    // exists, resolve the featured image from it and keep ALL body images (the
    // first body image may be a genuine content figure, never auto-promote it).
    if (featuredImageUrl) {
      const featuredImage = await resolveFeaturedFromUrl(featuredImageUrl, articleId, dryRun);
      // the URL comes from articles.featured_image (DB column, populated at ingest);
      // the logger used to say "from front matter" — stale wording, misleading.
      s.logger(`  Featured image from articles.featured_image (DB): ${featuredImageUrl.substring(0, 60)}...`);
      return { content, uploadedImages: [], featuredImage };
    }
  // no canonical featured URL and no external images: if the first image is an
  // owned URL, set it as the featured image and remove it from the body
  if (firstBodyImg && !isExternalImageUrl(firstBodyImg.url)) {
    const wpMediaId = await resolveWPMediaId(firstBodyImg.url);
    const updated = removeFirstImage(content, firstBodyImg);
    s.logger(`  First body image is an owned URL; set as featured image (media ID ${wpMediaId}) and removed from the body`);
    return { content: updated, uploadedImages: [], featuredImage: { id: wpMediaId, productionUrl: firstBodyImg.url } };
  }
    // no body image, or first image external without an Unsplash marker: keep the
    // DB's existing featured image so it's never overwritten/lost
    const featuredImage = await getExistingFeaturedImage(articleId);
    return { content, uploadedImages: [], featuredImage };
  }

  s.logger(`  Found ${urls.length} images, starting dedupe detection...`);

  // dry-run only detects and previews: no download, no upload, no DB writes, no vectors
  if (dryRun) {
    const first = extractFirstImage(content);
    for (let i = 0; i < urls.length; i++) {
      const img = urls[i];
      const existing = await getImageByUrl(img.originalUrl) || await getImageByCleanUrl(img.originalUrl);
      if (existing && existing.wp_media_id) {
        s.logger(`  [${i + 1}/${urls.length}] will reuse the existing image (media ID ${existing.wp_media_id})`);
      } else {
        s.logger(`  [${i + 1}/${urls.length}] will download and upload: ${img.originalUrl.substring(0, 60)}...`);
      }
    }
    if (featuredImageUrl) {
      s.logger(`  [featured] will come from front matter: ${featuredImageUrl.substring(0, 60)}...`);
    } else if (first) {
      s.logger(`  [first image] will become the featured image${isExternalImageUrl(first.url) ? ' (external→download/upload)' : ' (owned URL)'}: ${first.url.substring(0, 60)}...`);
    } else {
      s.logger('  [first image] no body image; no featured image will be set');
    }
    s.logger('  [Dry Run] skipping image download/upload/ingest/dedupe writes');
    const featuredImage = featuredImageUrl
      ? { id: 0, productionUrl: featuredImageUrl }
      : (first ? { id: 0, productionUrl: first.url } : await getExistingFeaturedImage(articleId));
    return { content, uploadedImages: [], featuredImage };
  }

  // make sure the temp dir exists
  if (!fs.existsSync(s.CONFIG.tempDir)) {
    fs.mkdirSync(s.CONFIG.tempDir, { recursive: true });
  }

  const uploadedImages = [];
  const failedImages = []; // images that failed processing and keep their external links
  let updatedContent = content;
  const contentImageUrls = []; // body image URLs, for featured-image dedupe
  let firstMigrated = null;    // first-image migration result (to become the featured image)

  for (let i = 0; i < urls.length; i++) {
    const img = urls[i];

    try {
      // 1. URL dedupe: exact URL → parameter-stripped URL fast path
      const existing = await getImageByUrl(img.originalUrl) || await getImageByCleanUrl(img.originalUrl);

      let productionUrl;
      let wpMediaId;

      if (existing && existing.wp_media_id) {
        // image already exists and is uploaded to WordPress; reuse directly (real
        // media URL → production URL)
        s.logger(`  [${i + 1}/${urls.length}] ✓ reusing the existing image: ${img.originalUrl.substring(0, 50)}...`);
        wpMediaId = existing.wp_media_id;
        productionUrl = await resolveMediaProductionUrl(wpMediaId);

        // bump the usage count + save the article-image link
        await incrementImageUsage(existing.id);
        await saveArticleImage(articleId, existing.id, 'content', i);

      } else {
        // 2. download the image (pHash is pixel-based, so it must be downloaded
        // first; keeps the 30s timeout and retry)
        const localPath = path.join(s.CONFIG.tempDir, `image${Date.now()}-${i}.jpg`);
        s.logger(`  [${i + 1}/${urls.length}] downloading: ${img.originalUrl.substring(0, 60)}...`);
        await retry(
          () => t.content.http.download(img.originalUrl, localPath, { timeout: 30000 }),
          { retries: 3, delay: 2000 }
        );

        // 3. ingest (pHash dedupe / upload / register, unified into the SDK
        // t.images.ingestExternalImage, shared with image-acquire's acquire,
        // eliminating duplicated implementations)
        const r = await retry(
          () => ingestExternalImage(localPath, {
            originalUrl: img.originalUrl,
            alt: img.alt,
            articleId,
            position: 'content',
            order: i,
          }),
          { retries: 3, delay: 2000 }
        );
        wpMediaId = r.wpMediaId;
        productionUrl = r.wpUrl
          ? convertToProductionUrl(r.wpUrl)
          : await resolveMediaProductionUrl(r.wpMediaId);

        // clean up the temp file
        fs.unlinkSync(localPath, () => {});
      }

      // first image: set as featured image and remove from the body (avoid
      // duplicating the featured image); the rest: rewrite the URL and keep in body.
      // When a front-matter featured_image exists, the first body image is neither
      // promoted nor removed (the featured image has another source).
      if (firstBodyImg && !featuredImageUrl && img.originalUrl === firstBodyImg.url) {
        firstMigrated = { wpMediaId, productionUrl };
        // ⚠️ Must delete the **whole** <img …> tag. Previously `<img src="${url}"`
        // (up to the src closing quote) was replaced with an empty string, leaving
        // ` alt="…">` behind; after markdown escaping the body showed visible
        // mojibake `<p> alt=&quot;…&quot;&gt;</p>` (proven by WP 289/294/299,
        // fixed 2026-09-16).
        updatedContent = removeImageByUrl(updatedContent, {
          url: img.originalUrl,
          alt: img.alt,
          format: img.format,
        });
      } else if (img.format === 'html') {
        updatedContent = updatedContent.replace(`<img src="${img.originalUrl}"`, `<img src="${productionUrl}"`);
      } else {
        updatedContent = updatedContent.replace(`![${img.alt}](${img.originalUrl})`, `![${img.alt}](${productionUrl})`);
      }

      uploadedImages.push({
        id: wpMediaId,
        productionUrl: productionUrl,
      });

      // record the body image URL (for featured-image dedupe)
      contentImageUrls.push(img.originalUrl);

    } catch (err) {
      console.error(`  [${i + 1}/${urls.length}] ✗ processing failed: ${err.message}`);
      // degrade: keep the original external link so the image doesn't vanish
      console.error(`    → degraded: original URL kept (not migrated to the media library; handle manually)`);
      console.error(`      ${img.originalUrl}`);
      failedImages.push({ url: img.originalUrl, alt: img.alt, reason: err.message });
    }
  }

  if (failedImages.length > 0) {
    console.warn(`\n  ⚠️ ${failedImages.length} image(s) not migrated to the media library, still external links:`);
    failedImages.forEach((f) => console.warn(`    - ${f.url}  (${f.reason})`));
  }

  // featured image: front-matter featured_image > first body image (migrated/owned)
  // > existing DB value
  let featuredImage = null;
  if (featuredImageUrl) {
    featuredImage = await resolveFeaturedFromUrl(featuredImageUrl, articleId);
    s.logger(`  ✓ Featured image from front matter: ${featuredImage.productionUrl || featuredImage.id}`);
  } else if (firstMigrated) {
    featuredImage = { id: firstMigrated.wpMediaId, productionUrl: firstMigrated.productionUrl };
    s.logger(`  ✓ Featured image = first body image: ${firstMigrated.productionUrl}`);
  } else {
    // first-image migration failed or no body image: keep the DB's existing featured
    // image, never overwrite/lose it
    console.error('  ⚠️ First image not migrated; featured image falls back to the DB value (if any)');
    featuredImage = await getExistingFeaturedImage(articleId);
  }

  return { content: updatedContent, uploadedImages, featuredImage };
}

// ==================== categories and tags ====================

/**
 * Get or create a category
 */
async function getCategory(categorySlug) {
  const s = getState();
  try {
    const categories = await wpAPI('/categories?slug=' + categorySlug);
    if (categories && categories.length > 0) {
      s.logger(`  Category "${categorySlug}" already exists (ID: ${categories[0].id})`);
      return categories[0].id;
    }
  } catch (e) {
    console.warn(`  Category lookup failed: ${e.message}`);
  }

  // create the category
  try {
    const catName = s.CONFIG.categories[categorySlug] || categorySlug;
    s.logger(`  Creating category: ${categorySlug} (${catName})`);

    const newCategory = await wpAPI('/categories', 'POST', {
      name: catName,
      slug: categorySlug,
      description: '',
    });

    s.logger(`  ✓ Category created (ID: ${newCategory.id})`);
    return newCategory.id;
  } catch (e) {
    console.error(`  ✗ Category creation failed: ${e.message}`);
    return null;
  }
}

/**
 * Get or create a tag
 * Only canonical tags defined in the DB tags table are allowed (taxonomy.yaml retired).
 * @param {{slug:string, name:string, description?:string}} tagEntry tag entry
 * Queries and creations use the English slug to avoid same-name tags and paginated
 * lookups missing.
 */
async function getTag(tagEntry) {
  const s = getState();
  const slug = tagEntry.slug;
  if (!slug) {
    throw new Error(`Tag "${tagEntry.name}" is not in the canonical tag allow-list`);
  }

  try {
    const existing = await wpAPI('/tags?slug=' + encodeURIComponent(slug));
    if (existing && existing.length > 0) {
      return existing[0].id;
    }
  } catch (e) {
    console.warn(`  Tag lookup failed: ${e.message}`);
  }

  try {
    s.logger(`  Creating tag: ${tagEntry.name} (slug: ${slug})`);
    const newTag = await wpAPI('/tags', 'POST', {
      name: tagEntry.name,
      slug,
      description: tagEntry.description || '',
    });

    s.logger(`  ✓ Tag created (ID: ${newTag.id})`);
    return newTag.id;
  } catch (e) {
    console.error(`  ✗ Tag creation failed: ${e.message}`);
    return null;
  }
}

// ==================== publishing articles ====================

/**
 * Check whether the slug already exists in the DB
 * @returns {object|null} the duplicate article record, or null when none
 */
function checkSlugExistsInDB(connection, slug, excludeId = null, lang = null) {
  const s = getState();
  return s.t.db.articles.checkSlugExists(connection, slug, excludeId, s.CONFIG.app_id, lang);
}

/**
 * Smart WordPress article lookup (per language)
 * Supports exact and fuzzy matching (handles slugs with numeric suffixes).
 * Multi-language: the plugin multilingual query API (slug+lang) is authoritative.
 * Translations (lang not zh-hans) never fall back to the ambiguous native slug
 * lookup. zh-hans falls back to the legacy exact/fuzzy slug path only when the
 * plugin query itself is unavailable (threw); a definitive empty result means
 * "no own-language post" and creates a new article instead of borrowing another
 * language's post.
 * @param {string} slug
 * @param {string|null} lang geo language code (default null → legacy behavior)
 */
async function findPostBySlugSmart(slug, lang = null) {
  const s = getState();
  try {
    // 0. multi-language disambiguation: all three languages share the same slug
    // on the WP side, so the native slug lookup is ambiguous for every language
    // (not just translations). The plugin multilingual query API (slug+lang) is
    // authoritative; no fuzzy matching.
    if (lang) {
      let byLang = null;
      let pluginUnavailable = false;
      try {
        byLang = await s.t.wp.posts.findPostByLanguage(slug, lang);
      } catch (e) {
        pluginUnavailable = true;
        s.logger(`  - Plugin language query unavailable for ${slug} (${lang}): ${e.message}`);
      }
      if (byLang && (byLang.id || byLang.wp_post_id)) {
        s.logger(`  ✓ Language match: WP post for ${slug} (${lang})`);
        return byLang;
      }
      // translations: never fall back to the ambiguous slug lookup (would risk
      // matching another language's post) — absence means "create new".
      if (lang !== 'zh-hans') return null;
      // zh-hans: an empty authoritative answer means this language has no post
      // yet → create new. The legacy exact/fuzzy slug lookup below is ambiguous
      // across languages and is only retained when the plugin query itself threw
      // (unavailable); a definitive empty result must never borrow another
      // language's post. The DB wp_post_id override at the call site still takes
      // precedence either way.
      if (!pluginUnavailable) {
        s.logger(`  - No own-language post for ${slug} (${lang}); creating a new article`);
        return null;
      }
      s.logger(`  - Plugin unavailable; falling back to legacy slug lookup for ${slug} (${lang})`);
    }
    // 1. exact match
    const exact = await s.t.wp.posts.findBySlug(slug);
    if (exact) {
      s.logger(`  ✓ Exact match: WP ID ${exact.id}`);
      return exact;
    }

    // 2. fetch all posts for fuzzy matching
    const posts = await wpAPI('/posts?per_page=100&_fields=id,slug,status');

    // extract the base slug (strip a possible numeric suffix)
    const baseSlug = slug.replace(/-\d+$/, '');

    // find the matching post
    const matched = posts.find((p) => {
      const pSlug = p.slug || '';
      const pBase = pSlug.replace(/-\d+$/, '');

      // exact match
      if (pSlug === slug) return true;

      // base-slug match
      if (pBase === baseSlug && pBase !== '') return true;

      // original-slug match (the other side may carry a suffix)
      if (pBase === slug) return true;

      return false;
    });

    if (matched) {
      s.logger(`  ✓ Fuzzy match: WP ID ${matched.id} (slug: ${matched.slug})`);
      return matched;
    }

    s.logger(`  - No matching article found`);
    return null;
  } catch (e) {
    console.warn(`  Article lookup failed: ${e.message}`);
    return null;
  }
}

/**
 * Find an existing article (kept for backward compatibility)
 */
async function findExistingPost(slug) {
  return await findPostBySlugSmart(slug);
}

/**
 * Publish an article to WordPress
 * @param {import('mysql2').Connection} connection caller-provided connection (repositories don't open one)
 * @param {number} articleId
 * @param {object} [options]
 *   - status        draft|publish (default draft)
 *   - force         force-update when it already exists
 *   - dryRun        validation mode, no real publishing
 *   - skipDuplicateCheck  skip the slug duplicate check (when the caller already ran
 *                         the idempotence gate)
 *   - featuredMedia force a specific WP media ID as the featured image
 *   - syncSourceDates  inherit the zh-hans source article's publish/update time
 *                       (default true; only applies to en / zh-hant rows, needs the
 *                       plugin dates API because wp/v2 cannot write post_modified)
 *   - skipGsc / skipIndexnow / skipBaidu  skip the corresponding post-publish
 *                                         inclusion submission
 *   - log           override the progress-log sink
 * @returns {Promise<object>} the WP article object; dry-run returns
 *   { dryRun: true, slug, htmlLength }
 */
async function publishArticle(connection, articleId, options = {}) {
  const s = getState();
  if (options.log) s.logger = options.log;
  // Prefer the DB channel credentials; fall back to the site .env when the row is absent.
  await wpCreds.prime(connection, s.SITE.siteKey);
  const wc = wpCreds.syncResolve(s.SITE.siteKey);
  s.CONFIG.wp = {
    url: wc.endpoint,
    apiUrl: `${(wc.apiUrl || '').replace(/\/$/, '')}/wp/v2`,
    username: wc.username,
    password: wc.password,
  };
  const { status = 'draft', force = false, dryRun = false, skipDuplicateCheck = false, featuredMedia = null, translationGroup = null } = options;

  s.logger(`\n========================================`);
  s.logger(`Publishing article ID: ${articleId}`);
  s.logger(`========================================\n`);

  // 0. check slug duplication (legacy behavior: slug not yet read here; the real
  // check is step 1.5)
  if (!skipDuplicateCheck) {
    s.logger('[0/8] Checking slug duplication...');
    await checkSlugExistsInDB(connection, null, articleId);
  }

  // 1. read the article from the DB
  s.logger('[1/8] Reading the article from the DB...');
  const article = await s.t.db.articles.getById(connection, articleId, s.CONFIG.app_id);
  s.logger(`  ✓ Title: ${article.title}`);
  s.logger(`  ✓ Slug: ${article.slug}`);

  // 1.5 check whether the slug is used by another article (per language: the same
  // slug may exist in other languages under the multilingual model)
  if (!skipDuplicateCheck) {
    const dbDuplicate = await checkSlugExistsInDB(connection, article.slug, article.id, article.lang);
    if (dbDuplicate) {
      console.error(`\n✗ Slug "${article.slug}" is already used by article ID ${dbDuplicate.id}`);
      console.error(`  Change the current article's slug before publishing`);
      throw new Error(`Duplicate slug: "${article.slug}" is already used by article ID ${dbDuplicate.id}`);
    }
    s.logger(`  ✓ Slug not used by any other article`);
  }

  // 2. fetch the article config; category/tags per the article plan table (config
  // fallback when no plan row, for legacy compatibility)
  s.logger('\n[2/8] Reading the article config...');
  const config = await s.t.db.config.getFull(connection, articleId, s.CONFIG.app_id);
  const planRow = await s.t.plan.getByArticleId(articleId, { lang: article.lang });
  let category;
  let tagEntries; // [{slug, name, description}]

  // Translations (lang !== 'zh-hans') inherit BOTH the source (zh-hans) article's
  // category AND tags when their own plan/config values are empty. Without this,
  // every translation silently lands in the default category with no tags
  // (see 2026-10-09 site-wide translation tag/category incident).
  let srcPlan = null;
  let inheritedTags = false;
  if (article.lang && article.lang !== 'zh-hans') {
    try {
      srcPlan = await s.t.plan.get(article.slug, { lang: 'zh-hans' });
    } catch (e) {
      s.logger(`  ⚠️ source plan lookup failed: ${e.message}`);
    }
  }

  if (planRow && planRow.category) {
    category = planRow.category;
    let tagSlugs = planRow.tags || [];
    if (tagSlugs.length === 0 && srcPlan && srcPlan.tags && srcPlan.tags.length) {
      tagSlugs = srcPlan.tags;
      inheritedTags = true;
      s.logger('  ℹ️ tags inherited from zh-hans source (own plan tags empty)');
    }
    tagEntries = tagSlugs.map((slug) => s.WHITELIST.tagsBySlug[slug]).filter(Boolean);
    s.logger('  ℹ️ category/tag source: article plan table');
  } else {
    let resolvedCategory = config.category || 'product-solutions';
    if (srcPlan && srcPlan.category) {
      resolvedCategory = srcPlan.category;
      s.logger(`  ℹ️ category inherited from zh-hans source "${resolvedCategory}" (translation had no category)`);
    } else {
      s.logger('  ℹ️ category/tag source: config (legacy fallback)');
    }
    category = resolvedCategory;
    let tagNames = config.tags || [];
    if (tagNames.length === 0 && srcPlan && srcPlan.tags && srcPlan.tags.length) {
      // source plan tags are slugs, not display names
      tagEntries = srcPlan.tags.map((slug) => s.WHITELIST.tagsBySlug[slug]).filter(Boolean);
      inheritedTags = true;
      s.logger('  ℹ️ tags inherited from zh-hans source (config tags empty)');
    } else {
      tagEntries = tagNames.map((name) => s.WHITELIST.tagsByName[name]).filter(Boolean);
    }
  }

  if (!s.CONFIG.categories[category]) {
    throw new Error(`Category "${category}" is not in the canonical category allow-list`);
  }
  if (tagEntries.length > MAX_TAGS_PER_ARTICLE) {
    throw new Error(`Each article allows at most ${MAX_TAGS_PER_ARTICLE} tags`);
  }
  // Canonical-tag check: when NOT inheriting, every requested tag must resolve to a
  // known slug. (Inherited source tags are already canonical plan slugs, so we skip
  // the count guard in that case.)
  if (!inheritedTags) {
    const requested = (planRow && planRow.category) ? (planRow.tags || []) : (config.tags || []);
    if (requested.length > 0 && tagEntries.length !== requested.length) {
      throw new Error(`Non-canonical tags found: ${requested.join(', ')}`);
    }
  }
  s.logger(`  ✓ Category: ${category}`);
  s.logger(`  ✓ Tags: ${tagEntries.map((t) => t.name).join(', ')}`);

  // 3. process images (with dedupe detection); featured_image from front matter
  // (config), takes priority over the first body image. When --featured-media is an
  // explicit media ID, skip the featured_image URL download entirely: the same
  // featured image is shared across languages and must not be re-downloaded/re-uploaded
  // on every language publish. Same-slug reuse: if another language of this article is
  // already published on this WP site with a featured image, reuse that media ID
  // directly (multilingual articles share one featured image; no re-upload).
  s.logger('\n[3/8] Processing images (dedupe detection)...');
  const explicitFmId = featuredMedia ? parseInt(featuredMedia, 10) : NaN;
  let reusedFeaturedId = null;
  if (isNaN(explicitFmId) && config.featured_image) {
    try {
      const sameSlugPosts = await wpAPI(`/posts?slug=${encodeURIComponent(article.slug)}&status=any&per_page=100`);
      const withFm = (Array.isArray(sameSlugPosts) ? sameSlugPosts : []).find((p) => p && p.featured_media && Number(p.featured_media) > 0);
      if (withFm) {
        reusedFeaturedId = Number(withFm.featured_media);
        s.logger(`  ♻️  Reusing the featured image (media ID ${reusedFeaturedId}) from the already-published same-slug article (${withFm.link || withFm.id || ''}); no download / re-upload`);
      }
    } catch (e) {
      s.logger(`  ⚠️  Featured-image same-slug reuse lookup failed (falling back to the URL flow): ${e.message}`);
    }
  }
  // always pass the canonical featured-image URL when present: for owned URLs
  // resolveFeaturedFromUrl is a cheap media lookup (no download), and it lets
  // processImages keep all body images instead of promoting the first one.
  // The explicit/reused media-ID overrides below still win over bodyFeatured.
  const featuredImageUrl = config.featured_image || null;
  const { content: processedContent, uploadedImages, featuredImage: bodyFeatured } = await processImages(article.content, articleId, dryRun, featuredImageUrl);
  let featuredImage = bodyFeatured;
  // an explicitly specified featured image (from the auto image pipeline) wins,
  // skipping the body-image-as-featured path
  if (!isNaN(explicitFmId)) {
    featuredImage = { id: explicitFmId, productionUrl: null };
    s.logger(`  ✓ Using the specified featured image (media ID ${explicitFmId})`);
  } else if (reusedFeaturedId) {
    featuredImage = { id: reusedFeaturedId, productionUrl: null };
    s.logger(`  ✓ Featured image reused across languages (media ID ${reusedFeaturedId})`);
  }

  // 3.5 md authoritative: reverse-parse "summary / key takeaways / FAQ" from the
  // body, override geo and write back to the DB
  s.logger('\n[3.5/8] Syncing GEO blocks (Markdown → DB)...');
  const synced = s.t.content.md.syncGeoFromMarkdown(processedContent, config.geo || {});
  const geo = synced.geo;
  if (synced.changed.length) {
    s.logger(`  ✓ Updated per Markdown: ${synced.changed.join(' / ')}`);
    if (dryRun) {
      s.logger('  - Dry Run: skipping the DB write-back');
    } else {
      const raw = await s.t.db.config.getRawFull(connection, articleId, s.CONFIG.app_id);
      if (raw) {
        await s.t.db.config.updateRaw(
          connection,
          raw.id,
          Object.assign({}, raw.config_keywords, { geo })
        );
        s.logger('  ✓ config.geo written back (DB)');
      } else {
        s.logger('  ⚠️ config row not found; skipping the DB write-back (GEO still goes into WP meta)');
      }
    }
  } else {
    s.logger('  ✓ Body and GEO config consistent; no write-back needed');
  }

  // 4. convert to HTML
  s.logger('\n[4/8] Converting Markdown to HTML...');
  // the single exit for writing a body into WP: markdownToHtml + GEO-block fallback
  // completion. The two are bound together in buildPostHtml, so doing it halfway
  // can't drop the "key takeaways / FAQ" blocks. `article.lang` is threaded through
  // so the fallback copy (headings + Q/A prefixes) is written in the article's own
  // language instead of always Simplified Chinese.
  const htmlContent = s.t.content.md.buildPostHtml(processedContent, geo, article.lang, s.SITE.siteKey);
  s.logger(`  ✓ HTML length: ${htmlContent.length} chars`);
  const geoTakeaways = geo.key_takeaways || [];
  const geoQa = geo.qa_pairs || [];
  // report via the SSOT heading predicates — a hardcoded `关键要点` check reported
  // "false" for perfectly good zh-hant / en bodies (2026-10-06)
  const bodyHeadings = s.t.content.md.h2List(htmlContent);
  const bodyHasTakeaways = bodyHeadings.some((h) => s.t.content.md.isTakeawaysHeading(h.text));
  const bodyHasFaq = bodyHeadings.some((h) => s.t.content.md.isFaqHeading(h.text));
  s.logger(
    `  ✓ GEO materialized: ${geoTakeaways.length} takeaways / ${geoQa.length} FAQ pairs` +
    ` (body has takeaways block: ${bodyHasTakeaways}, has FAQ block: ${bodyHasFaq})`
  );

  if (dryRun) {
    s.logger('\n[Dry Run] skipping the actual publish');
    s.logger('\nHTML preview (first 500 chars):');
    s.logger(htmlContent.substring(0, 500) + '...');
    // return a marker object instead of null so the empty run isn't misreported as a
    // failure by the summary stats
    return { dryRun: true, slug: article.slug, htmlLength: htmlContent.length };
  }

  // 4.1 persist the HTML cache (re-render when md changes; later publishes reuse it,
  // avoiding duplicate rendering)
  try {
    await connection.query(
      'UPDATE tengence_geo_articles SET content_html = ? WHERE id = ?',
      [htmlContent, articleId]
    );
    s.logger(`  ✓ HTML cache persisted (${htmlContent.length} chars)`);
  } catch (e) {
    s.logger(`  ⚠️ HTML cache persist failed (does not affect publishing): ${e.message}`);
  }

  // 5. fetch category and tag IDs
  s.logger('\n[5/8] Fetching category and tag IDs...');
  const categoryId = await getCategory(category);
  const tagIds = [];
  for (const tagEntry of tagEntries) {
    const tagId = await getTag(tagEntry);
    if (tagId) tagIds.push(tagId);
  }
  s.logger(`  ✓ Category ID: ${categoryId}`);
  s.logger(`  ✓ Tag IDs: ${tagIds.join(', ')}`);

  // 5.1 sync canonical terms' localized display names to the plugin term-names table
  await syncTermNames(category, tagEntries);

  // 6. find or create the article
  s.logger('\n[6/8] Checking whether it exists in WordPress...');
  let existing = await findPostBySlugSmart(article.slug, article.lang || 'zh-hans');

  // prefer the DB's wp_post_id when present
  if (article.wpPostId) {
    try {
      const wpPost = await s.t.wp.posts.get(article.wpPostId);
      if (wpPost && wpPost.id) {
        s.logger(`  ✓ DB already maps: WP ID ${article.wpPostId}`);
        existing = wpPost;
      }
    } catch (e) {
      s.logger(`  - DB WP ID ${article.wpPostId} does not exist; will create a new article`);
    }
  }

  if (existing && !force) {
    // An existing post is ALWAYS updated in place, for every status (2026-11-14).
    // Draft publishes used to early-return the existing post ("Use --force"), so a
    // draft publish wrote nothing: tags, category and meta never reached WP, and the
    // G19 taxonomy gate then failed on every later attempt because the post carried
    // stale tags. Updating in place makes "publish → gate re-check" converge instead
    // of looping. --force is now only a hint; behaviour is identical.
    s.logger(
      `  ℹ️ Article already exists (WP ID: ${existing.id}, Status: ${existing.status}) — updating in place (${status})`
    );
  }

  // 7. publish or update
  s.logger('\n[7/8] Publishing the article...');

  // featured image: prefer the newly chosen one; when there's no new featured image
  // and the article already exists, keep its existing one so it's never overwritten/lost
  let featuredMediaId = featuredImage ? featuredImage.id : 0;
  if (!featuredImage && existing && existing.featured_media) {
    s.logger(`  Keeping the existing featured image: ${existing.featured_media}`);
    featuredMediaId = existing.featured_media;
  }

  // excerpt (post_excerpt): canonical source is config_keywords.seo.meta_description
  // (the SEO short description); falls back to the DB excerpt column, then to empty
  // (the theme fills in the first 55 words of the body).
  const postExcerpt = s.t.content.meta.deriveExcerpt(config, article.excerpt);

  // SEO/GEO metadata (Tengence plugin keys): goes through the plugin API
  // (tengence/v1/posts/{id}/meta) instead of mixing into the WP postData (the native WP
  // API silently drops unregistered keys).
  let existingMeta = {};
  if (existing && existing.id) {
    try {
      existingMeta = await s.t.wp.posts.getMeta(existing.id);
    } catch (e) {
      s.logger(`  ⚠️ Failed to read live meta (via the plugin API); treated as no existing values: ${e.message}`);
    }
  }
  const geoMeta = s.t.content.meta.buildSeoGeoMeta(article, Object.assign({}, config, { geo }), existingMeta, article.lang);

  const postData = {
    title: article.title,
    content: htmlContent,
    excerpt: postExcerpt,
    slug: article.slug,
    status: status,
    categories: categoryId ? [categoryId] : [],
    tags: tagIds,
    featured_media: featuredMediaId, // strategy B: standalone featured image
  };

  // Future-dated posts: WP core coerces status=publish with a future post_date into
  // `future` (scheduled, hidden). When promoting an existing future-dated post,
  // clamp its date to now so the flip to publish actually sticks (2026-11-05).
  if (status === 'publish' && existing && promote.isFutureDate(existing.date_gmt || existing.date)) {
    const now = promote.formatLocalDate(new Date());
    s.logger(`  ⚠ Post ${existing.id} is future-dated (${existing.date}); clamping the publish slot to now (${now}) so WP keeps it publish`);
    postData.date = now;
    postData.modified = now;
  }

  if (featuredImage) {
    s.logger(`  Featured image: ${featuredImage.productionUrl || `media ID ${featuredImage.id}`}`);
  } else if (uploadedImages.length > 0) {
    s.logger(`  Featured image: ${uploadedImages[0].productionUrl} (fallback)`);
  }

  let result;
  // Any existing post is updated in place, at every status (2026-11-14): a draft publish
  // must write tags, category and meta onto the mapped post instead of creating a second
  // post for the same slug (the create path produced duplicate drafts and orphaned the
  // original wp_post_id).
  if (existing) {
    s.logger(`  Updating article ID: ${existing.id}...`);
    result = await wpAPI(`/posts/${existing.id}`, 'POST', postData);
  } else {
    s.logger(`  Creating a new article...`);
    result = await wpAPI('/posts', 'POST', postData);
  }

  // meta written separately through the plugin API (skipped when empty)
  if (Object.keys(geoMeta).length) {
    try {
      await s.t.wp.posts.saveMeta(result.id, geoMeta);
      s.logger(`  ✓ SEO/GEO meta written via the plugin API (${Object.keys(geoMeta).length} fields)`);
    } catch (e) {
      s.logger(`  ✗ SEO/GEO meta write failed: ${e.message}`);
      s.logger('    (the article body itself is published; re-run publish-update-article.js --slug later to backfill)');
    }
  }

  // language + translation group (multilingual plugin API). 404 means the plugin
  // is not yet multilingual: tolerated for the default language (legacy behavior),
  // a hard failure for translations (they must be tagged to be reachable).
  if (!dryRun) {
    try {
      await s.t.wp.posts.setPostLanguage(result.id, { language: article.lang, translationGroup });
      s.logger(`  ✓ Language ${article.lang}${translationGroup ? ` / group ${translationGroup}` : ''} set on WP post ${result.id}`);

      // slug correction: when creating a translation via REST, WP appends -2 to a
      // slug already used by another language (the plugin's wp_unique_post_slug
      // shares slugs only when the target language is known). The language term is
      // now written, so a second update resolves the original slug and the plugin
      // allows the cross-language share.
      if (result.slug !== article.slug) {
        s.logger(`  - WP slug "${result.slug}" ≠ DB "${article.slug}"; correcting after language set`);
        const fixed = await wpAPI(`/posts/${result.id}`, 'POST', { slug: article.slug });
        if (fixed && fixed.slug) {
          result = fixed;
          s.logger(`  ✓ WP slug corrected to "${fixed.slug}"`);
        } else {
          throw new Error(`slug correction failed for post ${result.id}: no slug in response`);
        }
      }
    } catch (e) {
      const is404 = /404/.test(String(e.message));
      if (is404 && article.lang === 'zh-hans') {
        s.logger(`  ⚠️ Plugin language API not available; default language assumed (${e.message})`);
      } else {
        throw e;
      }
    }

    // 7.1 date inheritance: a translation (en / zh-hant) must carry its source
    // zh-hans article's publish time AND update time, so the three languages of one
    // article form a single timeline.
    //
    // The native WP REST API treats `modified` (post_modified) as READONLY — it is
    // silently dropped and reset to "now" — so the write has to go through the
    // plugin attributes API (PUT /tengence/v1/posts/{id}/attributes). `date` is also written
    // there rather than in postData, so both values land in one atomic call.
    //
    // Best-effort: a failure here must never lose an already-published article, so
    // it warns instead of throwing (the dates can be re-applied with
    // publish_update_fields / copy_dates_from at any time).
    if (!dryRun && options.syncSourceDates !== false && article.lang && article.lang !== 'zh-hans') {
      try {
        const [srcRows] = await connection.query(
          `SELECT a.wp_post_id, a.slug
             FROM tengence_geo_articles a
            WHERE a.slug = ? AND a.lang = 'zh-hans' AND a.app_id = ? AND a.wp_post_id > 0
            LIMIT 1`,
          [article.slug, s.CONFIG.app_id]
        );
        if (!srcRows.length) {
          s.logger(`  ⚠️ No zh-hans source article found for "${article.slug}"; dates left as-is`);
        } else {
          const sourceWpId = srcRows[0].wp_post_id;
          const srcDates = await s.t.wp.posts.getPostDates(sourceWpId);
          if (srcDates && srcDates.date) {
            await s.t.wp.posts.setPostDates(result.id, {
              date: srcDates.date,
              date_gmt: srcDates.date_gmt,
              modified: srcDates.modified,
              modified_gmt: srcDates.modified_gmt,
            });
            s.logger(
              `  ✓ Dates inherited from zh-hans WP ${sourceWpId}: date ${srcDates.date} / modified ${srcDates.modified}`
            );
          } else {
            s.logger(`  ⚠️ Could not read dates of zh-hans WP ${sourceWpId}; dates left as-is`);
          }
        }
      } catch (e) {
        s.logger(`  ⚠️ Date inheritance failed (article still published): ${e.message}`);
        s.logger(`    (re-apply later: publish_update_fields article_id=${articleId} copy_dates_from=<source wp id>)`);
      }
    }
  }

  s.logger(`\n✓ Published successfully!`);
  s.logger(`  Article ID: ${result.id}`);
  s.logger(`  Status: ${result.status}`);
  s.logger(`  Link: ${result.link}`);

  // 8. write the DB — through the single status entry (article-state), with this
  //    article's language. The old code called articles.markPublished and
  //    plan.markPublished/markQueued separately, which is how plan and articles
  //    drifted apart (2026-11-13: 54 rows plan=published / articles=draft).
  s.logger('\n[8/8] Updating the DB...');

  // 8.1 verify the REAL WP status first: WP can park a future-dated status=publish
  //     request as `future` (2026-11-05 drift fix) — never trust the request alone.
  let liveStatus = result.status;
  try {
    const live = await promote.verifyPublished(s.t.wp, result.id);
    if (live.status) liveStatus = live.status;
    if (live.link) result.link = live.link;
  } catch (e) {
    s.logger(`  ⚠️ Could not re-read the live status (${e.message}); trusting the REST response`);
  }

  // 8.2 one state write for this language row
  const isLive = liveStatus === 'publish';
  const articleUrl = buildArticleUrl(article.lang, article.slug);
  try {
    await s.t.articleState.setState({
      appId: s.CONFIG.app_id,
      slug: article.slug,
      lang: article.lang,
      to: isLive ? 'published' : 'queued',
      wpPostId: result.id,
      publishedUrl: isLive ? articleUrl : null,
    });
    s.logger(`  ✓ Article state → ${isLive ? 'published' : 'queued'} (${article.lang})`);
  } catch (e) {
    s.logger(`  ⚠️ Article state write-back failed: ${e.code || e.message}`);
  }
  if (postExcerpt) {
    await connection.query('UPDATE tengence_geo_articles SET excerpt = ? WHERE id = ?', [postExcerpt, articleId]);
  }

  // 8.3 featured image — HEAD-gated mirror into the DB (all language rows)
  if (featuredImage && featuredImage.productionUrl) {
    try {
      const r = await s.t.articleState.setFeaturedImage({
        appId: s.CONFIG.app_id,
        slug: article.slug,
        url: featuredImage.productionUrl,
      });
      s.logger(`  ✓ Featured image written back to articles (${r.affectedRows} rows): ${featuredImage.productionUrl}`);
    } catch (e) {
      s.logger(`  ⚠️ Featured image write-back failed (${e.code || e.message}): ${featuredImage.productionUrl}`);
    }
  }
  s.logger(`  ✓ DB updated`);

  // 8.5 plan row mirror (queue columns only — the state now lives on the article row,
  //     idempotent). Kept for nextDue() until the scheduler reads article-state.
  try {
    if (isLive) {
      await s.t.plan.markPublished(article.slug, { wpPostId: result.id, publishedUrl: articleUrl }, { lang: article.lang });
      s.logger(`  ✓ Plan mirror: ${article.slug} (${article.lang}) → published`);
    } else {
      // Plan rows track the zh-hans SOURCE post — the row the daily queue promotes.
      // Publishing a translation used to repoint the plan at the translation, so the
      // queue would then promote the zh-hant post as if it were the source
      // (2026-10-05: A11 ended up with plan.wp_post_id = zh-hant 1547 instead of 1145).
      const planWpPostId = await resolvePlanSourceWpId(connection, article, s.CONFIG.app_id, result.id);
      await s.t.plan.markQueued(article.slug, { articleId, wpPostId: planWpPostId }, { lang: article.lang });
      s.logger(`  ✓ Plan mirror: ${article.slug} (${article.lang}) → queued (source post ${planWpPostId})`);
    }
  } catch (e) {
    console.warn(`  ⚠️ Plan mirror write failed (does not affect the publish result): ${e.code || e.message}`);
  }

  // 9. after a successful publish, submit the Google Search Console sitemap (soft
  // fail: network/permission issues don't block publishing)
  //    Only triggered by a real publish (status=publish); drafts have no live URL.
  if (!options.dryRun && !options.skipGsc && result.status === 'publish') {
    s.logger('\n[9/11] Submitting the Google Search Console sitemap...');
    const gscSitemap =
      process.env.GSC_SITEMAP_URL ||
      `https://www.${s.SITE_DOMAIN || 'tengence.com'}/sitemap_index.xml`;
    try {
      const gscResult = await s.t.search.submitSitemap(s.SITE, gscSitemap);
      s.logger(`  ✓ GSC sitemap submitted (HTTP ${gscResult.httpStatus})`);
      appendGscLog({
        action: 'sitemap',
        input: gscSitemap,
        ok: true,
        detail: gscResult,
        trigger: 'publish-from-db',
      });
    } catch (e) {
      console.warn(`  ⚠️ GSC sitemap submission failed (does not affect the publish result): ${e.message}`);
      appendGscLog({
        action: 'sitemap',
        input: gscSitemap,
        ok: false,
        error: e.message,
        trigger: 'publish-from-db',
      });
    }
  }

  // 10. after a successful publish, submit to IndexNow (Bing etc.; soft fail, doesn't
  // block publishing)
  //     Needs INDEXNOW_KEY in .env; URL uses the final link returned by WP.
  if (!options.dryRun && !options.skipIndexnow && result.status === 'publish' && process.env.INDEXNOW_KEY) {
    s.logger('\n[10/11] Submitting to IndexNow...');
    const inKey = process.env.INDEXNOW_KEY;
    const inHost = process.env.INDEXNOW_HOST || `www.${s.SITE_DOMAIN || 'tengence.com'}`;
    const inKeyLoc = process.env.INDEXNOW_KEY_LOCATION || `https://${inHost}/${inKey}.txt`;
    try {
      const inResult = await s.t.search.indexnow.submitUrls({
        host: inHost,
        key: inKey,
        keyLocation: inKeyLoc,
        urlList: [result.link],
      });
      s.logger(`  ✓ IndexNow accepted (HTTP ${inResult.httpStatus}, ${inResult.count} URLs)`);
      appendGscLog({
        action: 'indexnow',
        input: result.link,
        ok: true,
        detail: inResult,
        trigger: 'publish-from-db',
      });
    } catch (e) {
      console.warn(`  ⚠️ IndexNow submission failed (does not affect the publish result): ${e.message}`);
      appendGscLog({
        action: 'indexnow',
        input: result.link,
        ok: false,
        error: e.message,
        trigger: 'publish-from-db',
      });
    }
  }

  // 11. after a successful publish, submit to the Baidu Search Resource Platform
  // "normal inclusion" (soft fail, doesn't block publishing)
  //     Needs BAIDU_TOKEN in .env; data.zz.baidu.com is directly reachable from CN
  //     networks, no proxy.
  //     2026-09-20: the protocol layer sank into t.search.baidu.submitBatch
  //     (including the site-not-URL-encoded constraint); reused here.
  // Baidu normal inclusion is a Simplified-Chinese engine (index built for zh-hans);
  // only submit zh-hans URLs — en / zh-hant submissions waste the daily quota
  // (see standards/translation-standards.md §6.4 rationale).
  if (!options.dryRun && !options.skipBaidu && result.status === 'publish' && article.lang === 'zh-hans' && process.env.BAIDU_TOKEN) {
    s.logger('\n[11/11] Submitting to Baidu normal inclusion...');
    const baiduSite = process.env.BAIDU_SITE || `www.${s.SITE_DOMAIN || 'tengence.com'}`;
    try {
      const bRes = await s.t.search.baidu.submitBatch([result.link], {
        token: process.env.BAIDU_TOKEN,
        site: baiduSite,
      });
      s.logger(`  ✓ Baidu submitted ${bRes.success} URLs (today's remaining quota ${bRes.remain})`);
      appendGscLog({
        action: 'baidu',
        input: result.link,
        ok: true,
        detail: { httpStatus: bRes.httpStatus, success: bRes.success, remain: bRes.remain },
        trigger: 'publish-from-db',
      });
    } catch (e) {
      console.warn(`  ⚠️ Baidu submission failed (does not affect the publish result): ${e.message}`);
      appendGscLog({
        action: 'baidu',
        input: result.link,
        ok: false,
        error: e.message,
        trigger: 'publish-from-db',
      });
    }
  }

  return result;
}

/**
 * The post id a plan row should point at: the zh-hans SOURCE post.
 *
 * Publishing a translation must never repoint the plan at the translation, otherwise
 * the daily queue promotes a translation as if it were the source article. Order of
 * preference: zh-hans article row → current plan value → this run's post (last resort).
 */
async function resolvePlanSourceWpId(connection, article, appId, fallbackId) {
  const isSource = !article.lang || article.lang === 'zh-hans';
  if (isSource) return fallbackId;
  try {
    const [src] = await connection.query(
      `SELECT wp_post_id FROM tengence_geo_articles
        WHERE slug = ? AND lang = 'zh-hans' AND app_id = ? AND wp_post_id > 0 LIMIT 1`,
      [article.slug, appId]
    );
    if (src.length && src[0].wp_post_id) return src[0].wp_post_id;
    const [plan] = await connection.query(
      'SELECT wp_post_id FROM tengence_geo_article_plan WHERE slug = ? AND app_id = ? LIMIT 1',
      [article.slug, appId]
    );
    if (plan.length && plan[0].wp_post_id) return plan[0].wp_post_id;
  } catch (e) {
    console.warn(`  ⚠️ Could not resolve the zh-hans source post for the plan row: ${e.message}`);
  }
  return fallbackId;
}

/**
 * Get all draft article IDs
 */
function getDraftArticleIds(connection) {
  const s = getState();
  return s.t.db.articles.findDraftIds(connection, s.CONFIG.app_id);
}

module.exports = {
  getState,
  setLogger,
  MAX_TAGS_PER_ARTICLE,
  loadTaxonomyWhitelist,
  publishArticle,
  getDraftArticleIds,
  // unified promote-to-publish core (2026-11-05): the single draft→publish action
  promoteToPublish: promote.promoteToPublish,
  verifyPublished: promote.verifyPublished,
  confirmPlanPublished: promote.confirmPlanPublished,
  clampToPastOrNow: promote.clampToPastOrNow,
  isFutureDate: promote.isFutureDate,
  formatLocalDate: promote.formatLocalDate,
};
