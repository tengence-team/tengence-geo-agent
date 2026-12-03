#!/usr/bin/env node
'use strict';
/**
 * Local in-process write loop shell (geo-mcp/bin/geo-write-loop.js)
 * ============================================================================
 * Thin CLI adapter over the protocol-neutral geo-orchestrator. This shell only
 * parses argv, sets the isolated runtime environment, drives one loop pass per
 * language (write mode) or one diagnosis (diagnose mode), and writes the summary
 * report JSON. All model/tool/instruction/run-loop logic lives in orchestrator.
 *
 * Usage:
 *   # write loop: draft → ingest → gate-check (zh-hans,en)
 *   node packages/geo-mcp/bin/geo-write-loop.js \
 *     --slug ai-search-industry-report --topic "AI 搜索行业报告" --type industry \
 *     --lang zh-hans,en --site local_loop --provider deepseek --max-turns 10
 *
 *   # diagnose loop: one read-only probe + Chinese Markdown report
 *   node packages/geo-mcp/bin/geo-write-loop.js \
 *     --mode diagnose --url https://site.example.com/ --site local_loop --provider deepseek
 *
 * Env (isolated by default, never touches the historical ~/.tengence/geo-mcp DB):
 *   TENGENCE_GEO_HOME  internal SQLite/state/logs root (default ~/.tengence/geo-loop-local)
 *   SITES_ROOT         site data root (default <repo>/dev/local-loop/sites)
 *   DB_DRIVER=sqlite
 *
 * Provider key is read from the site .env (loaded inside the runner's bindSite),
 * e.g. DEEPSEEK_API_KEY for the default deepseek provider.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// ---- minimal argv parse (must run before requiring the SDK, which reads paths once) ----
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const eq = a.indexOf('=');
  let key;
  let value;
  if (eq > -1) {
    key = a.slice(2, eq);
    value = a.slice(eq + 1);
  } else {
    key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      value = next;
      i += 1;
    } else {
      value = true;
    }
  }
  opt[key] = value;
}

const slug = opt.slug || 'ai-search-industry-report';
const topic = opt.topic || slug;
const type = opt.type || 'industry';
const site = opt.site || 'local_loop';
const provider = opt.provider || 'deepseek';
const mode = opt.mode || 'write';
const url = opt.url || '';
const maxTurns = parseInt(opt['max-turns'] || '10', 10);
const langs = String(opt.lang || 'zh-hans,en')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

if (mode === 'diagnose' && !url) {
  console.error('[geo-write-loop] --mode diagnose requires --url <target site url>');
  process.exit(2);
}

// ---- isolated runtime environment (before SDK require) ----
const repoRoot = path.resolve(__dirname, '../../../');
process.env.TENGENCE_GEO_HOME =
  opt.home || path.join(os.homedir(), '.tengence/geo-loop-local');
process.env.SITES_ROOT =
  opt['sites-root'] || path.join(repoRoot, 'dev/local-loop/sites');
process.env.DB_DRIVER = 'sqlite';

const sdk = require('@tengence/geo-sdk');
sdk.site.setSitesRoot(process.env.SITES_ROOT);

const orchestrator = require('@tengence/geo-orchestrator');
const { selectToolDefs } = require('../agent/adapter');

async function main() {
  const reports = [];
  let fatal = false;

  if (mode === 'diagnose') {
    const toolDefs = selectToolDefs('diagnose');
    const report = await orchestrator.runLoop({
      mode: 'diagnose',
      params: { url, site, provider, maxTurns, deep: false },
      toolDefs,
      provider,
      maxTurns,
    });
    reports.push(report);
    console.log(`--- [diagnose] status=${report.status} tool_calls=${report.toolCalls} seq=[${report.toolSequence.join(' → ')}] ---`);
    if (report.finalOutput) console.log(report.finalOutput.slice(0, 2000));
    if (report.error) console.error(`[diagnose] ${report.error}`);
    if (report.status === 'error') fatal = true;
  } else {
    const toolDefs = selectToolDefs('write');
    for (const lang of langs) {
      const report = await orchestrator.runLoop({
        mode: 'write',
        params: { slug, topic, type, lang, site, provider, maxTurns },
        toolDefs,
        provider,
        maxTurns,
      });
      reports.push(report);
      console.log(`--- [${lang}] status=${report.status} tool_calls=${report.toolCalls} seq=[${report.toolSequence.join(' → ')}] ---`);
      if (report.finalOutput) console.log(report.finalOutput.slice(0, 2000));
      if (report.error) console.error(`[${lang}] ${report.error}`);
      if (report.status === 'error') fatal = true;
    }
  }

  // Resolve the bound site key for the report path (diagnose derives it from URL;
  // write uses the requested key). Mirrors the runner's bindSite resolution.
  let boundSiteKey = site;
  if (mode === 'diagnose') {
    boundSiteKey = sdk.site.siteKeyFromUrl(url).key;
  }
  const S = sdk.site.loadSite(boundSiteKey, { autoInit: true });
  const reportsDir = path.join(S.siteDir, 'data/reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  const reportBase = mode === 'diagnose' ? `${S.siteKey}.diagnose` : slug;
  const reportFile = path.join(reportsDir, `${reportBase}.loop.json`);
  const reportMeta =
    mode === 'diagnose'
      ? { mode, url, site: S.siteKey, provider, maxTurns, reports }
      : { mode, slug, site: S.siteKey, provider, maxTurns, reports };
  fs.writeFileSync(reportFile, JSON.stringify(reportMeta, null, 2), 'utf8');
  console.log(`\n[geo-write-loop] report -> ${reportFile}`);
  process.exit(fatal ? 1 : 0);
}

main().catch((e) => {
  console.error('[geo-write-loop] fatal:', e && e.stack ? e.stack : e);
  process.exit(1);
});
