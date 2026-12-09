const fs = require('fs');
const path = require('path');

// Resolve the log directory relative to this middleware file (backend/logs)
const LOGS_DIR = path.resolve(__dirname, '../../logs');
const LOG_FILE = path.join(LOGS_DIR, 'error.logs');

const SENSITIVE_QUERY_PARAMS = new Set([
  'token',
  'reset_token',
  'access_token',
  'refresh_token',
  'password',
  'secret',
  'api_key',
  'apikey',
  '_csrf'
]);

/**
 * Redacts sensitive query parameter values (such as password reset `token`)
 * from a URL string prior to logging without mutating the request object.
 * Preserves non-sensitive URLs and query parameter ordering verbatim.
 * Never throws so logging cannot disrupt normal request handling.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
function sanitizeUrlForLog(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) {
    return rawUrl || '';
  }

  try {
    const queryIdx = rawUrl.indexOf('?');
    if (queryIdx === -1) {
      return rawUrl;
    }

    const hashIdx = rawUrl.indexOf('#', queryIdx);
    const pathname = rawUrl.slice(0, queryIdx);
    const queryString = hashIdx === -1
      ? rawUrl.slice(queryIdx + 1)
      : rawUrl.slice(queryIdx + 1, hashIdx);
    const hashFragment = hashIdx === -1 ? '' : rawUrl.slice(hashIdx);

    if (!queryString) {
      return rawUrl;
    }

    const sanitizedParts = queryString.split('&').map((part) => {
      if (!part) {
        return part;
      }
      const eqIdx = part.indexOf('=');
      const rawKey = eqIdx === -1 ? part : part.slice(0, eqIdx);
      let normalizedKey = rawKey.toLowerCase();
      try {
        normalizedKey = decodeURIComponent(rawKey).trim().toLowerCase();
      } catch {
        // Keep rawKey lowercased if malformed percent-encoding is present
      }

      if (SENSITIVE_QUERY_PARAMS.has(normalizedKey)) {
        return `${rawKey}=[REDACTED]`;
      }
      return part;
    });

    return `${pathname}?${sanitizedParts.join('&')}${hashFragment}`;
  } catch {
    return '[UNPARSEABLE_URL]';
  }
}

const SENSITIVE_ENV_KEYS = [
  'SESSION_SECRET',
  'DB_PASSWORD',
  'MYSQL_PASSWORD',
  'MYSQL_ROOT_PASSWORD',
  'MAIL_USER',
  'MAIL_PASS',
  'TURNSTILE_SECRET_KEY',
  'DB_SSL_CA'
];

/**
 * Determines whether file-based error logging to backend/logs/error.logs is enabled.
 * Disabled in production to avoid unbounded writes to ephemeral filesystems (e.g., Render Free).
 * Preserved in development and test environments.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {boolean}
 */
function shouldWriteLogFile(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const isProduction = typeof source.NODE_ENV === 'string' &&
    source.NODE_ENV.trim().toLowerCase() === 'production';
  if (!isProduction) {
    return true;
  }
  return String(source.ENABLE_FILE_ERROR_LOGS || '').trim().toLowerCase() === 'true';
}

/**
 * Redacts configured secret environment values and common inline credential patterns
 * from arbitrary log strings.
 *
 * @param {*} value
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {string}
 */
function redactSensitiveValues(value, env = process.env) {
  let safe = typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value));
  if (!safe) {
    return safe;
  }

  const source = env && typeof env === 'object' ? env : {};
  for (const key of SENSITIVE_ENV_KEYS) {
    const secret = source[key];
    if (typeof secret === 'string' && secret.trim().length >= 4) {
      safe = safe.split(secret).join('[REDACTED]');
    }
  }

  // Redact inline Bearer tokens or key=value credential fragments
  safe = safe.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]');
  safe = safe.replace(/((?:password|pass|secret|token|api_key|apikey)\s*[=:]\s*)([^\s&;,]+)/gi, '$1[REDACTED]');

  return safe;
}

/**
 * Appends a raw log entry to logs/error.logs safely.
 * Skips filesystem writes in production to prevent unbounded ephemeral disk usage.
 * Automatically creates the logs directory if it does not exist in non-production.
 * File writing errors are caught safely and do not crash the application.
 *
 * @param {string} logEntry
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 */
function appendToLogFile(logEntry, env = process.env) {
  if (!shouldWriteLogFile(env)) {
    return false;
  }

  try {
    if (!fs.existsSync(LOGS_DIR)) {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
    }

    fs.appendFile(LOG_FILE, logEntry, 'utf8', (writeErr) => {
      if (writeErr) {
        console.error('Failed to write to error.logs:', writeErr.message);
      }
    });
    return true;
  } catch (fsErr) {
    console.error('Failed to log error to file:', fsErr.message);
    return false;
  }
}

/**
 * Formats a sanitized centralized error log entry.
 *
 * @param {Error} err
 * @param {import('express').Request} req
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {string}
 */
function formatErrorLogEntry(err, req, env = process.env) {
  const timestamp = new Date().toISOString();
  const method = req && req.method ? req.method : 'UNKNOWN';
  const rawUrl = req && (req.originalUrl || req.url) ? (req.originalUrl || req.url) : 'UNKNOWN';
  const url = rawUrl === 'UNKNOWN' ? 'UNKNOWN' : sanitizeUrlForLog(rawUrl);
  const rawMessage = err && err.message ? err.message : String(err);
  const errorMessage = redactSensitiveValues(rawMessage, env);
  const rawStack = err && err.stack ? err.stack : '';
  const stackTrace = rawStack ? `\nStack: ${redactSensitiveValues(rawStack, env)}` : '';

  return `[${timestamp}] ${method} ${url} - Error: ${errorMessage}${stackTrace}\n\n`;
}

/**
 * Logs centrally handled errors (5xx / 4xx) to logs/error.logs.
 *
 * @param {Error} err
 * @param {import('express').Request} req
 */
function logErrorToFile(err, req) {
  try {
    const logEntry = formatErrorLogEntry(err, req);
    appendToLogFile(logEntry);
  } catch (logErr) {
    console.error('Failed to format error log entry:', logErr.message);
  }
}

/**
 * Formats a sanitized 404 unmatched route log entry.
 *
 * @param {import('express').Request} req
 * @returns {string}
 */
function formatNotFoundLogEntry(req) {
  const timestamp = new Date().toISOString();
  const method = req && req.method ? req.method : 'UNKNOWN';
  const rawUrl = req && (req.originalUrl || req.url) ? (req.originalUrl || req.url) : 'UNKNOWN';
  const url = rawUrl === 'UNKNOWN' ? 'UNKNOWN' : sanitizeUrlForLog(rawUrl);

  return `[${timestamp}] ${method} ${url} 404 - Route not found\n\n`;
}

/**
 * Logs unmatched routes (404) to logs/error.logs.
 * Includes ISO timestamp, HTTP method, sanitized request URL, 404 status code, and "Route not found" message.
 *
 * @param {import('express').Request} req
 */
function logNotFoundToFile(req) {
  try {
    const logEntry = formatNotFoundLogEntry(req);
    appendToLogFile(logEntry);
  } catch (logErr) {
    console.error('Failed to format 404 log entry:', logErr.message);
  }
}

module.exports = {
  LOGS_DIR,
  LOG_FILE,
  SENSITIVE_ENV_KEYS,
  shouldWriteLogFile,
  redactSensitiveValues,
  sanitizeUrlForLog,
  appendToLogFile,
  formatErrorLogEntry,
  formatNotFoundLogEntry,
  logErrorToFile,
  logNotFoundToFile
};
