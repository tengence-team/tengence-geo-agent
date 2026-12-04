#!/usr/bin/env node
/**
 * db-keygen.js — master key generation & verification CLI
 * ============================================================================
 * The channel-credential envelope uses a single global AES-256-GCM master key,
 * read from the `GEO_SECRET_KEY` env var. This helper generates a valid key and
 * verifies the one currently configured, without ever printing the secret.
 *
 * Usage:
 *   npm run geo:keygen generate            # print a fresh 64-char hex key (does NOT write it)
 *   npm run geo:keygen check              # validate GEO_SECRET_KEY; print fingerprint only
 *
 * Fingerprint = SHA-256 of the raw configured secret, first 8 hex chars. Use it
 * to confirm two environments share the same key; the plaintext is never echoed.
 * ============================================================================
 */

'use strict';

const crypto = require('crypto');
// Load the internal-root .env (service-level secrets) before reading the key,
// mirroring the SDK entry bootstrap.
require('../../geo-sdk/env').loadInternalEnv();
const { KEY_ENV, resolveKey } = require('../../geo-sdk/db/crypto');

function fingerprint(secret) {
  return crypto.createHash('sha256').update(String(secret), 'utf8').digest('hex').slice(0, 8);
}

function cmdGenerate() {
  const key = crypto.randomBytes(32).toString('hex');
  process.stdout.write(key + '\n');
  console.error('[db-keygen] Generated a fresh 64-char hex master key.');
  console.error('[db-keygen] It was NOT written anywhere: place it in the internal-root .env');
  console.error('[db-keygen] locally, or inject it via the environment in staging/prod.');
}

function cmdCheck() {
  const secret = process.env[KEY_ENV];
  if (!secret) {
    console.error(`✗ ${KEY_ENV} is not set.`);
    process.exit(1);
  }
  try {
    resolveKey();
  } catch (e) {
    console.error(`✗ ${KEY_ENV} is invalid: ${e.message}`);
    process.exit(1);
  }
  console.error(`✅ ${KEY_ENV} resolves to 32 bytes (AES-256).`);
  console.error(`   fingerprint: ${fingerprint(secret)}`);
}

function usage() {
  console.error('Usage:');
  console.error('  db-keygen.js generate   print a fresh 64-char hex key (no write)');
  console.error('  db-keygen.js check      validate GEO_SECRET_KEY and print its fingerprint');
}

function main() {
  const [, , sub] = process.argv;
  if (sub === 'generate') return cmdGenerate();
  if (sub === 'check') return cmdCheck();
  usage();
  process.exit(sub ? 1 : 0);
}

main();
