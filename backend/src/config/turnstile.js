const path = require('path');

// Load environment variables from project root .env or backend .env (matches db.js & mail.js)
const envPaths = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(__dirname, '../../../.env'),
  path.resolve(__dirname, '../../.env'),
  path.resolve(__dirname, '../.env')
];

for (const envPath of envPaths) {
  try {
    require('dotenv').config({ path: envPath });
  } catch {
    // Ignore safely so startup is never blocked
  }
}

const TURNSTILE_PROVIDER = 'cloudflare-turnstile';
const TURNSTILE_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js';
const DEFAULT_TURNSTILE_TIMEOUT_MS = 5000;
const MIN_TURNSTILE_TIMEOUT_MS = 500;
const MAX_TURNSTILE_TIMEOUT_MS = 30000;

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Parses TURNSTILE_ENABLED flag. Disabled by default when omitted or false.
 *
 * @param {*} rawValue
 * @returns {boolean}
 */
function parseTurnstileEnabled(rawValue) {
  if (typeof rawValue === 'boolean') {
    return rawValue;
  }
  const normalized = normalizeString(rawValue).toLowerCase();
  return normalized === 'true' || normalized === '1';
}

/**
 * Parses TURNSTILE_TIMEOUT_MS safely within [500, 30000] ms.
 *
 * @param {*} rawTimeout
 * @returns {number}
 */
function parseTurnstileTimeoutMs(rawTimeout) {
  const normalized = normalizeString(
    typeof rawTimeout === 'number' ? String(rawTimeout) : rawTimeout
  );
  if (!normalized || !/^\d+$/.test(normalized)) {
    return DEFAULT_TURNSTILE_TIMEOUT_MS;
  }
  const parsed = Number.parseInt(normalized, 10);
  if (!Number.isInteger(parsed) || parsed < MIN_TURNSTILE_TIMEOUT_MS || parsed > MAX_TURNSTILE_TIMEOUT_MS) {
    return DEFAULT_TURNSTILE_TIMEOUT_MS;
  }
  return parsed;
}

/**
 * Reads internal Cloudflare Turnstile configuration from environment variables.
 * Never throws on missing values so application startup is never blocked.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {Object}
 */
function getTurnstileConfig(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const enabled = parseTurnstileEnabled(source.TURNSTILE_ENABLED);
  const siteKey = normalizeString(source.TURNSTILE_SITE_KEY);
  const secretKey = normalizeString(source.TURNSTILE_SECRET_KEY);
  const timeoutMs = parseTurnstileTimeoutMs(source.TURNSTILE_TIMEOUT_MS);

  const missingFields = [];
  if (enabled) {
    if (!siteKey) missingFields.push('TURNSTILE_SITE_KEY');
    if (!secretKey) missingFields.push('TURNSTILE_SECRET_KEY');
  }

  const configured = enabled && missingFields.length === 0;

  return {
    provider: TURNSTILE_PROVIDER,
    enabled,
    configured,
    siteKey,
    secretKey,
    timeoutMs,
    missingFields
  };
}

/**
 * Returns a safe, secret-free status summary for diagnostics.
 * Never exposes TURNSTILE_SECRET_KEY.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {Object}
 */
function getTurnstileStatus(env = process.env) {
  const config = getTurnstileConfig(env);
  return {
    provider: config.provider,
    enabled: config.enabled,
    configured: config.configured,
    siteKey: config.siteKey || null,
    hasSiteKey: Boolean(config.siteKey),
    hasSecretKey: Boolean(config.secretKey),
    timeoutMs: config.timeoutMs,
    missingFields: [...config.missingFields]
  };
}

/**
 * Returns public client-safe widget configuration for HTML views.
 * Only enables widget rendering when Turnstile is both enabled and properly configured.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {{ enabled: boolean, siteKey: string }}
 */
function getTurnstileClientConfig(env = process.env) {
  const config = getTurnstileConfig(env);
  return {
    enabled: Boolean(config.enabled && config.configured),
    siteKey: config.enabled && config.configured ? config.siteKey : ''
  };
}

/**
 * Returns true if TURNSTILE_ENABLED is active.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {boolean}
 */
function isTurnstileEnabled(env = process.env) {
  return getTurnstileConfig(env).enabled;
}

/**
 * Redacts sensitive Turnstile values (secret key or response token) from arbitrary strings.
 *
 * @param {string} message
 * @param {string[]} [secrets=[]]
 * @returns {string}
 */
function redactTurnstileSecrets(message, secrets = []) {
  let safe = typeof message === 'string' ? message : 'Turnstile verification error';
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      safe = safe.split(secret).join('[REDACTED]');
    }
  }
  return safe;
}

module.exports = {
  TURNSTILE_PROVIDER,
  TURNSTILE_SITEVERIFY_URL,
  TURNSTILE_SCRIPT_URL,
  DEFAULT_TURNSTILE_TIMEOUT_MS,
  getTurnstileConfig,
  getTurnstileStatus,
  getTurnstileClientConfig,
  isTurnstileEnabled,
  redactTurnstileSecrets
};
