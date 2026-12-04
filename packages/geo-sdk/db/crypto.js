'use strict';
/**
 * Channel credential encryption envelope (db domain)
 * ============================================================================
 * Multi-tenant, many-channel scenario: channel credentials (WordPress application
 * password, platform cookies / API keys / app secret) cannot live in per-channel
 * env vars — there are too many channels across too many apps. They are persisted
 * encrypted at rest; the plaintext never touches the DB column directly.
 *
 *   - Master key: read from the `GEO_SECRET_KEY` env var ONLY (never stored in a
 *     business table). Expected 32 bytes for AES-256, supplied as hex (64 chars),
 *     base64, or UTF-8 string.
 *   - Cipher: AES-256-GCM. A fresh random IV per encryption; the GCM auth tag is
 *     kept alongside the ciphertext.
 *   - Envelope (serialized to the `credentials` TEXT column):
 *       { "alg": "AES-GCM", "iv": "<base64>", "data": "<base64>", "tag": "<base64>" }
 *
 * Fail-fast: if the master key is missing/invalid we throw loudly instead of
 * silently falling back to plaintext. Master-key rotation / per-channel keys /
 * KMS are a P2/P3 follow-up.
 * ============================================================================
 */

const crypto = require('crypto');

const KEY_ENV = 'GEO_SECRET_KEY';
const ALG = 'AES-256-GCM';
const IV_BYTES = 12;

let _keyCache = null;

/** Resolve the 32-byte AES key from the env master key (cached per process). */
function resolveKey() {
  if (_keyCache) return _keyCache;
  const secret = process.env[KEY_ENV];
  if (!secret) {
    throw new Error(
      `[geo-sdk] ${KEY_ENV} is not set; channel credentials are encrypted at rest and require a master key. ` +
        `Set ${KEY_ENV} (32 bytes; 64-char hex / base64 / 32-char UTF-8). ` +
        `Generate one with \`npm run geo:keygen generate\`; locally place it in the internal-root .env, ` +
        `in staging/prod inject it via the environment.`
    );
  }
  let key;
  if (/^[0-9a-fA-F]{64}$/.test(secret.trim())) {
    key = Buffer.from(secret.trim(), 'hex');
  } else {
    // Try base64 first, fall back to UTF-8; then normalize to 32 bytes.
    const b64 = Buffer.from(secret.trim(), 'base64');
    const utf8 = Buffer.from(secret.trim(), 'utf8');
    key = b64.length === 32 ? b64 : utf8;
  }
  if (key.length !== 32) {
    throw new Error(
      `[geo-sdk] ${KEY_ENV} must resolve to 32 bytes for AES-256 (got ${key.length} bytes). ` +
        `Provide a 64-char hex, a 32-byte base64, or a 32-char UTF-8 secret; ` +
        `generate a valid 64-char hex with \`npm run geo:keygen generate\`.`
    );
  }
  _keyCache = key;
  return key;
}

/** Clear the cached key (test isolation; not part of the public encryption API). */
function resetKeyCache() {
  _keyCache = null;
}

/**
 * Encrypt a plaintext object/string into a serialized envelope string.
 * @param {object|string} plaintext object is JSON-stringified before encryption
 * @returns {string} JSON envelope string
 */
function encrypt(plaintext) {
  if (plaintext === null || plaintext === undefined) return null;
  const key = resolveKey();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALG, key, iv);
  const body = typeof plaintext === 'string' ? plaintext : JSON.stringify(plaintext);
  const encrypted = Buffer.concat([cipher.update(body, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = {
    alg: ALG,
    iv: iv.toString('base64'),
    data: encrypted.toString('base64'),
    tag: tag.toString('base64'),
  };
  return JSON.stringify(envelope);
}

/**
 * Decrypt a serialized envelope string back to the original plaintext.
 * @param {string} envelopeStr envelope JSON stored in the DB
 * @returns {object|string|null} parsed object when the plaintext was JSON, else raw string
 */
function decrypt(envelopeStr) {
  if (envelopeStr === null || envelopeStr === undefined || envelopeStr === '') return null;
  let envelope;
  try {
    envelope = typeof envelopeStr === 'string' ? JSON.parse(envelopeStr) : envelopeStr;
  } catch (_) {
    throw new Error('[geo-sdk] credential envelope is not valid JSON');
  }
  if (!envelope || envelope.alg !== ALG || !envelope.iv || !envelope.data || !envelope.tag) {
    throw new Error('[geo-sdk] credential envelope is missing required fields (alg/iv/data/tag)');
  }
  const key = resolveKey();
  const iv = Buffer.from(envelope.iv, 'base64');
  const decipher = crypto.createDecipheriv(ALG, key, iv);
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(envelope.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
  try {
    return JSON.parse(decrypted);
  } catch (_) {
    return decrypted;
  }
}

/** Test whether a stored value looks like an encrypted envelope (vs legacy plaintext). */
function isEncrypted(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const env = JSON.parse(value);
    return !!(env && env.alg === ALG && env.iv && env.data && env.tag);
  } catch (_) {
    return false;
  }
}

module.exports = { KEY_ENV, ALG, encrypt, decrypt, isEncrypted, resolveKey, resetKeyCache };
