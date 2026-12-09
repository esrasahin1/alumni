const { validateProductionAppBaseUrl } = require('../controllers/authController');
const { validateProductionTurnstileConfig } = require('./turnstile');
const { buildSslConfig } = require('./db');

function isProductionEnv(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  return typeof source.NODE_ENV === 'string' &&
    source.NODE_ENV.trim().toLowerCase() === 'production';
}

/**
 * Extracts normalized allowed browser origins from APP_BASE_URL and CORS_ORIGINS.
 * In production, only valid https:// origins are accepted.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {Set<string>}
 */
function getAllowedCorsOrigins(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const prod = isProductionEnv(source);
  const allowed = new Set();

  const candidates = [];
  if (typeof source.APP_BASE_URL === 'string' && source.APP_BASE_URL.trim()) {
    candidates.push(source.APP_BASE_URL.trim());
  }
  if (typeof source.CORS_ORIGINS === 'string' && source.CORS_ORIGINS.trim()) {
    for (const part of source.CORS_ORIGINS.split(',')) {
      const trimmed = part.trim();
      if (trimmed) {
        candidates.push(trimmed);
      }
    }
  }

  for (const raw of candidates) {
    try {
      const parsed = new URL(raw);
      if (prod && parsed.protocol !== 'https:') {
        continue;
      }
      if (!prod && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        continue;
      }
      allowed.add(parsed.origin);
    } catch {
      // Ignore malformed origin entries
    }
  }

  return allowed;
}

/**
 * Returns Express `cors` middleware options.
 * - Non-production: retains permissive default CORS for local development.
 * - Production: allows only APP_BASE_URL and explicit CORS_ORIGINS; allows requests
 *   without an Origin header (same-origin navigations, health checks, server-to-server).
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {Object}
 */
function getCorsOptions(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  if (!isProductionEnv(source)) {
    return {};
  }

  const allowedOrigins = getAllowedCorsOrigins(source);

  return {
    origin(requestOrigin, callback) {
      // Allow requests with no Origin header (health checks, direct browser navigations, server-to-server)
      if (!requestOrigin) {
        return callback(null, true);
      }
      if (allowedOrigins.has(requestOrigin)) {
        return callback(null, true);
      }
      return callback(null, false);
    }
  };
}

/**
 * Runs fail-fast production startup security validations.
 * Preserves local development behavior (no-op when NODE_ENV !== 'production').
 * Never prints secrets or credentials.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {{ enforced: boolean, appBaseUrl: string|null, turnstileEnforced: boolean }}
 */
function validateProductionStartupConfig(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  if (!isProductionEnv(source)) {
    return {
      enforced: false,
      appBaseUrl: null,
      turnstileEnforced: false
    };
  }

  const appBaseUrl = validateProductionAppBaseUrl(source);
  const turnstileResult = validateProductionTurnstileConfig(source);
  const dbSsl = buildSslConfig(source);

  return {
    enforced: true,
    appBaseUrl,
    turnstileEnforced: Boolean(turnstileResult && turnstileResult.enforced),
    dbSslEnforced: Boolean(dbSsl)
  };
}

module.exports = {
  isProductionEnv,
  getAllowedCorsOrigins,
  getCorsOptions,
  validateProductionStartupConfig
};
