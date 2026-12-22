#!/usr/bin/env node
/**
 * GREATMAT 矩阵种子入库（2026-12-22）
 * ============================================================================
 * 把 extract-greatemat-matrix-2026-12-22.py 产出的 JSON 写入活库，隔离在
 * app_id='greatemat'：
 *   1. app_configs 登记 greatemat 一行
 *   2. categories / tags 允许清单（INSERT OR IGNORE；无写 SDK，直写）
 *   3. article_plan：60 slug × 4 语（en/zh-hans/de/ja）= 240 行
 *   内链首发 / 第二轮关系落 notes JSON（无独立内链列）。
 *
 * 用法：
 *   node scripts/seed-greatemat-matrix-2026-12-22.js            # dry-run，只对账不写库
 *   node scripts/seed-greatemat-matrix-2026-12-22.js --apply     # 正式写入
 *   node scripts/seed-greatemat-matrix-2026-12-22.js --apply --json /tmp/xxx.json
 *
 * 幂等：plan 走 upsert（按 app_id+slug+lang 去重）；类目/标签 INSERT OR IGNORE。
 * ============================================================================
 */
'use strict';

const fs = require('fs');
const path = require('path');

const APP_ID = 'greatemat';
const LANGS = ['en', 'zh-hans', 'de', 'ja'];
const DEFAULT_JSON = '/tmp/greatemat-matrix.json';

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const jsonIdx = args.indexOf('--json');
const jsonArg = jsonIdx >= 0 ? args[jsonIdx + 1] : null;
const JSON_PATH = jsonArg || process.env.GREATMAT_MATRIX_JSON || DEFAULT_JSON;

// 中文意图 → I/C/N 代码（与 tengence 既有取值口径一致）
const INTENT_CODE = { '导航型': 'N', '信息型': 'I', '交易型': 'C', '商业型': 'C' };

function scalar(v) {
  return Array.isArray(v) ? (v[0] ?? '') : (v ?? '');
}

async function main() {
  if (!fs.existsSync(JSON_PATH)) {
    throw new Error(`matrix JSON not found: ${JSON_PATH}（先跑 extract 脚本）`);
  }
  const data = JSON.parse(fs.readFileSync(JSON_PATH, 'utf8'));

  const { TABLES } = require('../packages/geo-sdk/db/schema');
  const { withConn } = require('../packages/geo-sdk/db/connection');
  const appConfigs = require('../packages/geo-sdk/db/app-config');
  const planRepo = require('../packages/geo-sdk/db/plan');

  const categories = data.categories || [];
  const tags = data.tags || [];
  const articles = data.articles || [];

  // ---- dry-run 对账输出 ----
  const planRows = articles.length * LANGS.length;
  console.log(`[dry-run] APP_ID=${APP_ID} JSON=${JSON_PATH}`);
  console.log(`  app_configs : 1`);
  console.log(`  categories  : ${categories.length}`);
  console.log(`  tags        : ${tags.length}`);
  console.log(`  plan rows   : ${articles.length} slug × ${LANGS.length} lang = ${planRows}`);
  console.log(`  forward     : ${articles.filter(a => a.links.first_publish.length).length}`);
  console.log(`  round2      : ${articles.filter(a => a.links.round2_deferred.length).length}`);

  // 抽样校验：类目/标签引用闭合
  const catSlugs = new Set(categories.map(c => c.slug));
  const tagSlugs = new Set(tags.map(t => t.slug));
  const badCat = [...new Set(articles.map(a => a.category).filter(s => !catSlugs.has(s)))];
  const badTag = [...new Set(articles.flatMap(a => a.tags).filter(s => !tagSlugs.has(s)))];
  if (badCat.length) throw new Error(`未登记类目: ${badCat.join(', ')}`);
  if (badTag.length) throw new Error(`未登记标签: ${badTag.join(', ')}`);

  const sample = articles[0];
  console.log(`  sample      : #${sample.order} ${sample.slug} [${sample.category}] tags=${sample.tags.join('/')}`);

  if (!APPLY) {
    console.log('\n（dry-run 未写库；加 --apply 正式写入）');
    return;
  }

  await withConn(async (conn) => {
    // 1. app_configs
    await appConfigs.upsert(conn, APP_ID, {
      name: 'GREATMAT 伟的新材',
      description: 'GREATMAT（广东伟的新材有限公司）改性工程塑料 GEO/SEO 内容规划工作区',
      default_lang: 'zh-hans',
      default_region_market: 'cn',
      default_region_currency: 'CNY',
      status: 'active',
    });

    // 2. categories / tags 允许清单
    for (const c of categories) {
      await conn.query(
        `INSERT OR IGNORE INTO ${TABLES.categories} (app_id, name, slug, description)
         VALUES (?, ?, ?, ?)`,
        [APP_ID, scalar(c.names['zh-hans']), c.slug, JSON.stringify(c.names)]
      );
    }
    for (const t of tags) {
      await conn.query(
        `INSERT OR IGNORE INTO ${TABLES.tags} (app_id, name, slug, description)
         VALUES (?, ?, ?, ?)`,
        [APP_ID, scalar(t.names['zh-hans']), t.slug, JSON.stringify(t.names)]
      );
    }

    // 3. article_plan（60 × 4）
    let created = 0;
    let updated = 0;
    for (const a of articles) {
      for (const lang of LANGS) {
        const seo = a.seo[lang] || {};
        const notes = {
          intent_code: a.intent_code,
          product_line: a.product_line,
          priority: a.priority,
          links: a.links,
          seo: a.seo,
        };
        const record = {
          slug: a.slug,
          node_type: 'spoke',
          hub_cluster: null,
          matrix_code: a.intent_code,
          title: seo.title || null,
          focus_keyword: seo.focus || null,
          search_intent: INTENT_CODE[a.intent] || null,
          content_type: a.content_type || null,
          target_word_count: a.target_word_count || null,
          publish_batch: null,
          publish_order: a.order,
          category: a.category,
          tags: a.tags,
          languages: LANGS,
          plan_status: 'todo',
          notes: JSON.stringify(notes),
        };
        const res = await planRepo.upsert(conn, APP_ID, record, { lang });
        if (res.created) created += 1; else updated += 1;
      }
    }

    // 4. 回读对账
    const [planCount] = await conn.query(
      `SELECT COUNT(*) AS n FROM ${TABLES.articlePlan} WHERE app_id = ?`, [APP_ID]);
    const [byLang] = await conn.query(
      `SELECT lang, COUNT(*) AS n FROM ${TABLES.articlePlan} WHERE app_id = ? GROUP BY lang ORDER BY lang`,
      [APP_ID]);
    const [catCount] = await conn.query(
      `SELECT COUNT(*) AS n FROM ${TABLES.categories} WHERE app_id = ?`, [APP_ID]);
    const [tagCount] = await conn.query(
      `SELECT COUNT(*) AS n FROM ${TABLES.tags} WHERE app_id = ?`, [APP_ID]);
    const [cfg] = await conn.query(
      `SELECT app_id, name, default_lang, status FROM ${TABLES.appConfigs} WHERE app_id = ?`,
      [APP_ID]);

    console.log('\n[apply] 写入完成');
    console.log(`  plan upsert : created=${created} updated=${updated}`);
    console.log(`  plan total  : ${planCount[0].n}  按语: ${byLang.map(r => `${r.lang}=${r.n}`).join(' ')}`);
    console.log(`  categories  : ${catCount[0].n}`);
    console.log(`  tags        : ${tagCount[0].n}`);
    console.log(`  app_configs : ${JSON.stringify(cfg[0])}`);
  });
}

main().catch((e) => {
  console.error('seed failed:', e.message);
  console.error(e.stack);
  process.exit(1);
});
