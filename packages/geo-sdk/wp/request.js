/**
 * WordPress HTTP client (the only exit of the wp domain)
 * ============================================================================
 * Consolidation note (batch B): pre-refactor there were 4 separate WP request
 * implementations:
 *   - publish-from-db.js   httpRequest() + wpAPI()        (native http/https)
 *   - taxonomy.js          wpRequest() + wpFetchAll()     (node-fetch)
 *   - wp/media.js          uploadMedia()                  (raw https + form-data)
 *   - wordpress-update.py  requests.*
 * All now go through this module: one timeout, one error-body parser, one Basic
 * Auth, one pagination.
 *
 * Three layers:
 *   request(url, opts)                  low level: any absolute URL → {status, ok, headers, text, data}
 *   api(endpoint, opts)                 mid level: WP /wp/v2 relative paths → parsed data (throws on non-2xx)
 *   apiAll(resource, params, opts)      high level: auto-paginates by x-wp-totalpages for full records
 *
 * Usage:
 *   const wp = require('../wp');
 *   const post = await wp.posts.findBySlug('my-slug');
 *   const { data, headers } = await wp.request(url, { method: 'GET' });
 * ============================================================================
 */

const http = require('http');
const https = require('https');
const dns = require('dns');
const { wpTarget } = require('./target');
const creds = require('./credentials');
const { loadSite } = require('../site/config');

/**
 * Origin-direct connection (bypass the CDN layer): when WP_ORIGIN_HOST is set
 * (e.g. host.tengence.com, the origin server), resolve it once and force that IP
 * for the TCP connection while keeping the public hostname (WP_URL) for SNI and
 * certificate validation. Fixes "Client network socket disconnected before secure
 * TLS connection was established" — the CDN (cdngslb / 163.181.66.x) blocks node's
 * TLS ClientHello while the origin answers normally.
 * Returns a promise of the origin IP (null when not configured or resolution fails).
 */
const originIpCache = new Map(); // keyed by origin host: per-site, never cross-site
function resolveOriginIp(siteKey) {
  // Read the host from the site's own env. In a long-lived MCP process loadSite()
  // does not overwrite already-set process.env, so process.env would pin the host
  // of whichever site was loaded first onto every later site.
  const env = (siteKey ? loadSite(siteKey) : loadSite()).env || {};
  const host = env.WP_ORIGIN_HOST || ''; // no process.env fallback: it belongs to another site
  if (!host) return Promise.resolve(null);
  if (!originIpCache.has(host)) {
    const p = dns.promises
      .lookup(host, { family: 4 })
      .then((r) => r.address)
      .catch(() => {
        originIpCache.delete(host); // allow a retry on the next request
        return null;
      });
    originIpCache.set(host, p);
  }
  return originIpCache.get(host);
}

/**
 * Low-level request: any absolute URL
 * @param {string} url
 * @param {{method?:string, headers?:object, body?:any, auth?:boolean,
 *          timeout?:number, siteKey?:string}} [options]
 *   - auth: true attaches the Basic Auth header automatically
 *   - body: an object is JSON-serialized automatically with Content-Type added
 *   - siteKey: explicit site for in-process callers without `--site` argv (MCP tools)
 * @returns {Promise<{status:number, ok:boolean, headers:object, text:string, data:any}>}
 */
function request(url, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    auth = false,
    timeout = 60000,
    siteKey,
  } = options;

  return creds
    .prime(null, siteKey)
    .then(() => resolveOriginIp(siteKey))
    .then((originIp) => new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (e) {
      return reject(new Error(`Invalid URL: ${url}`));
    }

    const useHttps = target.protocol === 'https:';
    const mod = useHttps ? https : http;

    const finalHeaders = { ...headers };
    if (auth) finalHeaders.Authorization = wpTarget(siteKey).authHeader;

    let payload = null;
    if (body !== null && body !== undefined) {
      if (typeof body === 'string' || Buffer.isBuffer(body)) {
        payload = body;
      } else {
        payload = JSON.stringify(body);
        if (!finalHeaders['Content-Type']) finalHeaders['Content-Type'] = 'application/json';
      }
    }

    const reqOptions = {
      hostname: target.hostname,
      port: target.port || (useHttps ? 443 : 80),
      path: target.pathname + target.search,
      method,
      headers: finalHeaders,
    };
    // force the origin IP when configured (SNI / cert validation still use hostname)
    if (originIp) {
      reqOptions.lookup = (host, opts, cb) => {
        if (opts && opts.all) return cb(null, [{ address: originIp, family: 4 }]);
        cb(null, originIp, 4);
      };
    }

    const req = mod.request(reqOptions, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => {
          let data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch (e) {
              data = text;
            }
          }
          const status = res.statusCode || 0;
          resolve({
            status,
            ok: status >= 200 && status < 300,
            headers: res.headers,
            text,
            data,
          });
        });
        res.on('error', reject);
      }
    );

    req.setTimeout(timeout, () => {
      req.destroy(new Error(`Request timeout: ${url}`));
    });
    req.on('error', reject);

    if (payload !== null) req.write(payload);
    req.end();
  }));
}

/**
 * WP JSON API request (endpoints relative to /wp/v2)
 * @param {string} endpoint e.g. '/posts?slug=xxx'
 * @param {{method?:string, body?:any, auth?:boolean, timeout?:number, headers?:object,
 *          siteKey?:string}} [options]
 *   siteKey: explicit site for in-process callers without `--site` argv (MCP tools)
 * @returns {Promise<any>} the parsed response body; throws on non-2xx
 */
async function api(endpoint, options = {}) {
  const { method = 'GET', body = null, auth = true, timeout = 60000, headers = {}, siteKey } = options;
  await creds.prime(null, siteKey);
  const { apiUrl } = wpTarget(siteKey);
  const res = await request(`${apiUrl}${endpoint}`, {
    method,
    body,
    auth,
    timeout,
    siteKey,
    headers: { Accept: 'application/json', ...headers },
  });
  if (!res.ok) {
    const detail = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
    throw new Error(`${method} ${endpoint} failed: ${res.status} ${detail}`);
  }
  return res.data;
}

/**
 * Auto-paginate by x-wp-totalpages, fetching a resource's full record set
 * @param {string} resource e.g. 'categories'
 * @param {object} [params] extra query params
 * @param {{auth?:boolean, timeout?:number, siteKey?:string}} [options]
 *   siteKey: explicit site for in-process callers without `--site` argv (MCP tools)
 * @returns {Promise<Array>}
 */
async function apiAll(resource, params = {}, options = {}) {
  const { auth = true, timeout = 60000, siteKey } = options;
  await creds.prime(null, siteKey);
  const rows = [];
  let page = 1;
  while (true) {
    const query = new URLSearchParams({ ...params, per_page: '100', page: String(page) });
    const { apiUrl } = wpTarget(siteKey);
    const res = await request(`${apiUrl}/${resource}?${query}`, {
      auth,
      timeout,
      siteKey,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      const detail = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
      throw new Error(`GET /${resource} failed: ${res.status} ${detail}`);
    }
    if (Array.isArray(res.data)) rows.push(...res.data);
    const totalPages = Number(res.headers['x-wp-totalpages'] || 1);
    if (page >= totalPages) break;
    page += 1;
  }
  return rows;
}

module.exports = { request, api, apiAll };
