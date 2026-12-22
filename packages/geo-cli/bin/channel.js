#!/usr/bin/env node
/**
 * channel.js — distribution channel config CLI
 * ============================================================================
 * A channel is any ordinary distribution destination; the owned WordPress site is
 * just one channel. Credentials (WP application password, cookie, API key, app
 * secret) are stored as an AES-GCM encrypted envelope; plaintext never lands in
 * the DB.
 *
 * Usage:
 *   tengence-geo channel.js list [--platform=wordpress] [--status=active]
 *   tengence-geo channel.js get <channel_key> [--app-id=1]
 *   tengence-geo channel.js upsert <channel_key> [--app-id=1] [--name=...]
 *       [--platform=wordpress] [--endpoint=https://...] [--auth-type=wordpress_password]
 *       [--credentials='{...}'] [--config='{...}'] [--status=active]
 *   tengence-geo channel.js remove <channel_key> [--app-id=1]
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
      'app-id': { type: 'string' },
      platform: { type: 'string' },
      status: { type: 'string' },
      name: { type: 'string' },
      endpoint: { type: 'string' },
      'auth-type': { type: 'string' },
      credentials: { type: 'string' },
      config: { type: 'string' },
    },
    process.argv.slice(2)
  );

  // Load site config: reads DB credentials from sites/<site>/.env
  t.site.loadSite();

  const cmd = positionals[0] || 'list';
  const channelKey = positionals[1];
  const appId = t.db.appId.normalizeAppId(flags['app-id'] || process.env.APP_ID || 'tengence');

  await t.db.withConn(async (conn) => {
    if (cmd === 'list') {
      const rows = await t.db.channels.list(conn, appId, {
        platform: flags.platform,
        status: flags.status,
      });
      console.log(`channels: ${rows.length}${flags.platform ? ` (platform=${flags.platform})` : ''}`);
      for (const c of rows) {
        console.log(`  ${c.channel_key} | ${c.name} | ${c.platform} | endpoint=${c.endpoint || '—'} | status=${c.status}`);
      }
      return;
    }

    if (cmd === 'get') {
      if (!channelKey) throw new Error('get requires <channel_key>');
      const row = await t.db.channels.get(conn, appId, channelKey);
      if (!row) {
        console.log(`No channel ${channelKey} for app_id=${appId}`);
        return;
      }
      console.log(JSON.stringify(row, null, 2));
      return;
    }

    if (cmd === 'upsert') {
      if (!channelKey) throw new Error('upsert requires <channel_key>');
      if (!flags.name) throw new Error('upsert requires --name=<display name>');
      if (!flags.platform) throw new Error('upsert requires --platform=<platform key>');

      const row = {
        channel_key: channelKey,
        name: flags.name,
        platform: flags.platform,
        endpoint: flags.endpoint,
        auth_type: flags['auth-type'],
        status: flags.status || 'active',
      };
      const credentials = parseJsonFlag(flags.credentials, '--credentials');
      if (credentials !== undefined) row.credentials = credentials;
      const config = parseJsonFlag(flags.config, '--config');
      if (config !== undefined) row.config = config;

      const stored = await t.db.channels.upsert(conn, appId, row);
      console.log(`✓ upserted channel ${stored.channel_key} (app_id=${stored.app_id})`);
      console.log(JSON.stringify(stored, null, 2));
      return;
    }

    if (cmd === 'remove') {
      if (!channelKey) throw new Error('remove requires <channel_key>');
      const res = await t.db.channels.remove(conn, appId, channelKey);
      console.log(`✓ removed ${res.deleted} channel ${channelKey} (app_id=${appId})`);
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
