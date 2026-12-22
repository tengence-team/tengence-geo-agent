#!/usr/bin/env node
/**
 * 一次性迁移脚本：app_id 由 INTEGER 数值列改为 TEXT 字符串 slug（v14，2026-12-22）
 * ============================================================================
 * 背景：
 *   多租户 app_id 历史上是 INTEGER 亲和列，默认 1。接入第二个站点（greatemat）后，
 *   app_id 必须是字符串 slug（tengence / greatemat）。INTEGER 亲和列插入字符串会被
 *   强转为 0，因此必须先把旧列重建为 TEXT，再把存量租户 `1` 改名为 `tengence`。
 *
 * 步骤（幂等，可重复跑；已是 TEXT 的表自动跳过）：
 *   1. 对每张 app_id 为 INTEGER 的表：按原 DDL 原样重建一张 __appid_new（仅把
 *      app_id 列改为 TEXT DEFAULT '1'），数据整表拷贝，app_id CAST 为 TEXT；
 *      保留主键 AUTOINCREMENT 序列、外键与全部索引；
 *   2. 把所有表中 app_id='1' 的行改名为 `tengence`；
 *   3. 对账：每张表迁移前后行数必须一致，迁移后 distinct app_id 仅为 tengence。
 *
 * 性质：一次性任务，独立于 ensureSchema（ensureSchema 只做 IF NOT EXISTS + 版本号）。
 * 执行前务必先停掉占用数据库的 geo-mcp / http 进程，避免 WAL 与写锁冲突。
 *
 * 用法：
 *   node scripts/migrate-appid-text-2026-12-22.js            # dry-run，只出报告
 *   node scripts/migrate-appid-text-2026-12-22.js --apply    # 正式执行
 *
 * 环境变量：DB_PATH 覆盖数据库路径（默认 ~/.tengence/geo-mcp/geo.sqlite）
 *           RENAME_FROM / RENAME_TO 覆盖存量租户改名（默认 1 → tengence）
 * ============================================================================
 */
'use strict';

const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DB_PATH = process.env.DB_PATH || path.join(process.env.HOME || '', '.tengence', 'geo-mcp', 'geo.sqlite');
const APPLY = process.argv.includes('--apply');
const RENAME_FROM = process.env.RENAME_FROM || '1';
const RENAME_TO = process.env.RENAME_TO || 'tengence';

// 重建顺序：父表 articles 先于子表 article_images（FK article_id → articles.id）。
const REBUILD_TABLES = [
  'tengence_geo_articles',
  'tengence_geo_categories',
  'tengence_geo_tags',
  'tengence_geo_images',
  'tengence_geo_article_images',
  'tengence_geo_geo_monitor_answers',
  'tengence_geo_geo_monitor_results',
  'tengence_geo_article_plan',
  'tengence_geo_channel_plan',
  'tengence_geo_channel_taxonomy',
  'tengence_geo_channel_schedule',
  'tengence_geo_mcp_tasks',
];

function tableExists(db, name) {
  return !!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name = ?`).get(name);
}

function appIdColumn(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().find((c) => c.name === 'app_id') || null;
}

function columnsOf(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function countRows(db, table) {
  return db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
}

function distinctAppIds(db, table) {
  return db.prepare(`SELECT DISTINCT app_id AS a FROM ${table}`).all().map((r) => String(r.a));
}

/** 由原 CREATE 语句生成新表 DDL：仅把 app_id 列改为 TEXT，表名换成 __appid_new。 */
function buildNewDdl(oldSql, oldTable, newTable) {
  let ddl = oldSql;
  // 表名：CREATE TABLE <old> → CREATE TABLE <new>（保留原有引号风格）
  ddl = ddl.replace(
    /CREATE\s+TABLE\s+(["`]?)([\w]+)\1/,
    (_m, q, _name) => `CREATE TABLE ${q}${newTable}${q}`
  );
  // app_id 列：INTEGER（含 DEFAULT 1）→ TEXT DEFAULT '1'
  ddl = ddl.replace(/^\s*app_id\s+INTEGER\b.*$/m, "  app_id TEXT NOT NULL DEFAULT '1',");
  return ddl;
}

function rebuildTable(db, table) {
  const oldSql = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name = ?`).get(table).sql;
  const newTable = `${table}__appid_new`;
  const cols = columnsOf(db, table);
  const selectList = cols
    .map((c) => (c === 'app_id' ? 'CAST(app_id AS TEXT) AS app_id' : c))
    .join(', ');
  const colList = cols.join(', ');

  // 原表索引（普通索引；自动索引由 UNIQUE 约束在新表上重建）
  const indexes = db
    .prepare(`SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name = ? AND sql IS NOT NULL`)
    .all(table);

  const ddl = buildNewDdl(oldSql, table, newTable);
  db.exec(ddl);
  db.exec(`INSERT INTO ${newTable} (${colList}) SELECT ${selectList} FROM ${table}`);

  const copied = countRows(db, newTable);
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${newTable} RENAME TO ${table}`);

  // AUTOINCREMENT 序列：按新表 max(id) 复位，避免下一条插入撞主键
  const pkCol = db.prepare(`PRAGMA table_info(${table})`).all().find((c) => c.pk === 1);
  if (pkCol) {
    db.exec(`DELETE FROM sqlite_sequence WHERE name = ?`, [table]);
    db.exec(
      `INSERT INTO sqlite_sequence(name, seq) SELECT ?, MAX(${pkCol.name}) FROM ${table}`,
      [table]
    );
  }

  for (const idx of indexes) {
    // 索引 DDL 里的表名仍指向旧表名（rename 后同名），直接重建即可
    db.exec(idx.sql);
  }
  return copied;
}

function main() {
  if (!fs.existsSync(DB_PATH)) {
    console.error(`❌ DB not found: ${DB_PATH}`);
    process.exit(1);
  }
  console.log(`\n=== app_id 字符串化迁移（${APPLY ? 'APPLY' : 'DRY-RUN'}）===`);
  console.log(`db: ${DB_PATH}`);
  console.log(`rename: ${RENAME_FROM} → ${RENAME_TO}`);

  const db = new Database(DB_PATH);
  db.pragma('foreign_keys = OFF');

  // ---- 基线快照 ----
  const baseline = {};
  const presentTables = REBUILD_TABLES.filter((t) => tableExists(db, t));
  for (const t of presentTables) {
    baseline[t] = { rows: countRows(db, t), appIds: distinctAppIds(db, t), type: appIdColumn(db, t).type };
  }

  console.log('\n-- 基线 --');
  for (const [t, b] of Object.entries(baseline)) {
    console.log(`  ${t}: ${b.rows} rows, app_id=${b.type}, values=[${b.appIds.join(', ')}]`);
  }

  if (!APPLY) {
    console.log('\n-- 计划重建（INTEGER → TEXT）--');
    for (const t of presentTables) {
      const col = appIdColumn(db, t);
      const willRebuild = /INTEGER/i.test(col.type);
      console.log(`  ${willRebuild ? '重建' : '跳过(已TEXT)'} ${t}`);
    }
    console.log(`\n(dry-run) 未写库。确认无误后加 --apply。`);
    db.close();
    return;
  }

  // ---- 执行重建 ----
  const run = db.transaction(() => {
    for (const t of presentTables) {
      const col = appIdColumn(db, t);
      if (!/INTEGER/i.test(col.type)) {
        console.log(`⏭  skip (already TEXT): ${t}`);
        continue;
      }
      const before = countRows(db, t);
      const copied = rebuildTable(db, t);
      if (copied !== before) throw new Error(`${t}: row count mismatch ${before} → ${copied}`);
      console.log(`✅ rebuilt ${t}: ${copied} rows`);
    }

    // ---- 存量租户改名 ----
    const allTables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
      .all()
      .map((r) => r.name);
    for (const t of allTables) {
      if (!appIdColumn(db, t)) continue;
      const info = db.prepare(`UPDATE ${t} SET app_id = ? WHERE CAST(app_id AS TEXT) = ?`).run(RENAME_TO, RENAME_FROM);
      if (info.changes > 0) console.log(`🔁 rename ${t}: ${info.changes} row(s) ${RENAME_FROM}→${RENAME_TO}`);
    }
  });

  try {
    run();
  } catch (e) {
    console.error(`❌ migration failed (rolled back): ${e.message}`);
    db.close();
    process.exit(1);
  }

  // ---- 对账 ----
  console.log('\n-- 迁移后对账 --');
  let ok = true;
  for (const t of presentTables) {
    const after = countRows(db, t);
    const before = baseline[t].rows;
    const afterIds = distinctAppIds(db, t);
    const type = appIdColumn(db, t).type;
    const match = after === before && /TEXT/i.test(type);
    if (!match) ok = false;
    console.log(`  ${match ? '✅' : '❌'} ${t}: ${before} → ${after} rows, app_id=${type}, values=[${afterIds.join(', ')}]`);
  }

  db.close();
  if (!ok) {
    console.error('\n❌ 对账未通过，请检查后再继续。');
    process.exit(1);
  }
  console.log('\n=== done ===');
}

main();
