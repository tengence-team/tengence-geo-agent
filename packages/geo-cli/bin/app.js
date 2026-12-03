#!/usr/bin/env node
/**
 * app.js — application (content-production workspace) config CLI
 * ============================================================================
 * Usage:
 *   tengence-geo app.js list [--status=active]
 *   tengence-geo app.js get <app_id>
 *   tengence-geo app.js upsert <app_id> [--name=...] [--description=...]
 *       [--default-lang=zh-hans] [--default-region-market=cn] [--default-region-currency=CNY]
 *       [--default-provider=deepseek] [--monitor-config='{...}'] [--settings='{...}'] [--status=active]
 *   tengence-geo app.js remove <app_id>
 *
 * app_id is a string slug (multi-tenant key); the legacy default tenant is '1'.
 * ============================================================================
 */

const t = require('@tengence/geo-sdk');

function parseJsonFlag(raw, label) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`invalid JSON for ${label}: ${e.message}`);
  }
}

async function main() {
  const { positionals, flags } = t.cli.args.parse(
    {
      status: { type: 'string' },
      name: { type: 'string' },
      description: { type: 'string' },
      'default-lang': { type: 'string' },
      'default-region-market': { type: 'string' },
      'default-region-currency': { type: 'string' },
      'default-provider': { type: 'string' },
      'monitor-config': { type: 'string' },
      settings: { type: 'string' },
    },
    process.argv.slice(2)
  );

  // Load site config: reads DB credentials from sites/<site>/.env
  t.site.loadSite();

  const cmd = positionals[0] || 'list';
  const appId = t.db.appId.normalizeAppId(positionals[1] || process.env.APP_ID || '1');

  await t.db.withConn(async (conn) => {
    if (cmd === 'list') {
      const rows = await t.db.appConfigs.list(conn, { status: flags.status });
      console.log(`app configs: ${rows.length}`);
      for (const a of rows) {
        console.log(`  ${a.app_id} | ${a.name} | lang=${a.default_lang} | market=${a.default_region_market} | status=${a.status}`);
      }
      return;
    }

    if (cmd === 'get') {
      const row = await t.db.appConfigs.get(conn, appId);
      if (!row) {
        console.log(`No app config for app_id=${appId}`);
        return;
      }
      console.log(JSON.stringify(row, null, 2));
      return;
    }

    if (cmd === 'upsert') {
      const patch = {};
      for (const [flag, col] of [
        ['name', 'name'],
        ['description', 'description'],
        ['default-lang', 'default_lang'],
        ['default-region-market', 'default_region_market'],
        ['default-region-currency', 'default_region_currency'],
        ['default-provider', 'default_provider'],
        ['status', 'status'],
      ]) {
        if (flags[flag] !== undefined) patch[col] = flags[flag];
      }
      const monitorConfig = parseJsonFlag(flags['monitor-config'], '--monitor-config');
      if (monitorConfig !== undefined) patch.monitor_config = monitorConfig;
      const settings = parseJsonFlag(flags.settings, '--settings');
      if (settings !== undefined) patch.settings = settings;

      const row = await t.db.appConfigs.upsert(conn, appId, patch);
      console.log(`✓ upserted app config app_id=${row.app_id}`);
      console.log(JSON.stringify(row, null, 2));
      return;
    }

    if (cmd === 'remove') {
      const res = await t.db.appConfigs.remove(conn, appId);
      console.log(`✓ removed ${res.deleted} app config for app_id=${appId}`);
      return;
    }

    console.error(`Unknown command "${cmd}" (list | get | upsert | remove)`);
    process.exit(1);
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`\n❌ Failed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { main };
