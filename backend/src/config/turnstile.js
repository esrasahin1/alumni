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
const CLOUDFLARE_DUMMY_SITE_KEY_REGEX = /^[123]x0{20}(AA|AB|BB|FF)$/i;
const CLOUDFLARE_DUMMY_SECRET_KEY_REGEX = /^[123]x0{31}AA$/i;

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Returns true if the provided key matches Cloudflare's official dummy test keys.
 *
 * @param {*} key
 * @returns {boolean}
 */
function isDummyTurnstileKey(key) {
  const normalized = normalizeString(key);
  if (!normalized) {
    return false;
  }
  return (
    CLOUDFLARE_DUMMY_SITE_KEY_REGEX.test(normalized) ||
    CLOUDFLARE_DUMMY_SECRET_KEY_REGEX.test(normalized)
  );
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
  const isProduction = normalizeString(source.NODE_ENV).toLowerCase() === 'production';
  const enabled = parseTurnstileEnabled(source.TURNSTILE_ENABLED);
  const siteKey = normalizeString(source.TURNSTILE_SITE_KEY);
  const secretKey = normalizeString(source.TURNSTILE_SECRET_KEY);
  const timeoutMs = parseTurnstileTimeoutMs(source.TURNSTILE_TIMEOUT_MS);

  const missingFields = [];
  const invalidFields = [];
  const usingDummySiteKey = isDummyTurnstileKey(siteKey);
  const usingDummySecretKey = isDummyTurnstileKey(secretKey);

  if (enabled) {
    if (!siteKey) missingFields.push('TURNSTILE_SITE_KEY');
    if (!secretKey) missingFields.push('TURNSTILE_SECRET_KEY');
    if (isProduction && usingDummySiteKey) {
      invalidFields.push('TURNSTILE_SITE_KEY');
    }
    if (isProduction && usingDummySecretKey) {
      invalidFields.push('TURNSTILE_SECRET_KEY');
    }
  }

  const configured = enabled && missingFields.length === 0 && invalidFields.length === 0;

  return {
    provider: TURNSTILE_PROVIDER,
    isProduction,
    enabled,
    configured,
    siteKey,
    secretKey,
    timeoutMs,
    usingDummySiteKey,
    usingDummySecretKey,
    missingFields,
    invalidFields
  };
}

/**
 * Validates Cloudflare Turnstile configuration for production environments.
 * In production, Turnstile must be enabled with real (non-dummy) site and secret keys.
 * Never exposes secret key values in thrown errors.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {{ valid: boolean, enforced: boolean }}
 */
function validateProductionTurnstileConfig(env = process.env) {
  const config = getTurnstileConfig(env);
  if (!config.isProduction) {
    return { valid: true, enforced: false };
  }

  if (!config.enabled) {
    throw new Error('TURNSTILE_ENABLED must be set to true in production. Production cannot operate with Turnstile disabled.');
  }

  if (config.missingFields.length > 0) {
    throw new Error(`Cloudflare Turnstile is misconfigured in production. Missing environment variables: ${config.missingFields.join(', ')}.`);
  }

  if (config.usingDummySiteKey || config.usingDummySecretKey) {
    throw new Error('Cloudflare Turnstile dummy test keys are forbidden in production. Supply real Cloudflare keys.');
  }

  return { valid: true, enforced: true };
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
    missingFields: [...config.missingFields],
    invalidFields: [...config.invalidFields]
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
  isDummyTurnstileKey,
  getTurnstileConfig,
  validateProductionTurnstileConfig,
  getTurnstileStatus,
  getTurnstileClientConfig,
  isTurnstileEnabled,
  redactTurnstileSecrets
};
