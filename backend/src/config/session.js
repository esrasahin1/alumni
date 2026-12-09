const session = require('express-session');
const MySQLStore = require('express-mysql-session')(session);
const { getPool } = require('./db');

const DEFAULT_SESSION_COOKIE_NAME = 'alumni.sid';
const DEFAULT_SESSION_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours
const DEV_FALLBACK_SECRET = 'alumni-dev-session-secret-not-for-production';
const MIN_PRODUCTION_SESSION_SECRET_LENGTH = 32;
const MIN_PRODUCTION_SESSION_SECRET_UNIQUE_CHARS = 8;
const KNOWN_PLACEHOLDER_SECRETS = new Set([
  DEV_FALLBACK_SECRET.toLowerCase(),
  'change-me-to-a-strong-random-secret',
  'changeme',
  'secret',
  'session-secret',
  'your-secret-key'
]);
const FORBIDDEN_PLACEHOLDER_FRAGMENTS = [
  'change-me',
  'changeme',
  'not-for-production',
  'your-secret',
  'example-secret',
  'placeholder'
];

/**
 * Resolves the session signing secret from environment variables.
 * Requires a strong, non-placeholder SESSION_SECRET (>= 32 chars, >= 8 unique chars) in production.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {string}
 */
function getSessionSecret(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const isProduction = typeof source.NODE_ENV === 'string' &&
    source.NODE_ENV.trim().toLowerCase() === 'production';

  const secret = typeof source.SESSION_SECRET === 'string'
    ? source.SESSION_SECRET.trim()
    : '';

  if (!secret) {
    if (isProduction) {
      throw new Error('SESSION_SECRET environment variable must be set in production.');
    }
    return DEV_FALLBACK_SECRET;
  }

  if (isProduction) {
    const lowerSecret = secret.toLowerCase();
    if (
      KNOWN_PLACEHOLDER_SECRETS.has(lowerSecret) ||
      FORBIDDEN_PLACEHOLDER_FRAGMENTS.some((fragment) => lowerSecret.includes(fragment))
    ) {
      throw new Error('SESSION_SECRET must not use a default or placeholder value in production.');
    }
    if (secret.length < MIN_PRODUCTION_SESSION_SECRET_LENGTH) {
      throw new Error(`SESSION_SECRET must be at least ${MIN_PRODUCTION_SESSION_SECRET_LENGTH} characters long in production.`);
    }
    if (new Set(secret).size < MIN_PRODUCTION_SESSION_SECRET_UNIQUE_CHARS) {
      throw new Error('SESSION_SECRET has insufficient entropy in production. Use a cryptographically random secret.');
    }
  }

  return secret;
}

/**
 * Resolves whether session cookies require HTTPS.
 * Always enforces secure cookies in production and forbids COOKIE_SECURE=false/0.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {boolean}
 */
function isCookieSecure(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const isProduction = typeof source.NODE_ENV === 'string' &&
    source.NODE_ENV.trim().toLowerCase() === 'production';
  const raw = source.COOKIE_SECURE !== undefined && source.COOKIE_SECURE !== null
    ? String(source.COOKIE_SECURE).trim().toLowerCase()
    : '';

  if (isProduction) {
    if (raw === 'false' || raw === '0') {
      throw new Error('COOKIE_SECURE=false is forbidden in production. Secure session cookies must remain enabled.');
    }
    return true;
  }

  if (raw === 'true' || raw === '1') {
    return true;
  }
  if (raw === 'false' || raw === '0') {
    return false;
  }
  return false;
}

const SESSION_COOKIE_NAME = (typeof process.env.SESSION_COOKIE_NAME === 'string' && process.env.SESSION_COOKIE_NAME.trim())
  ? process.env.SESSION_COOKIE_NAME.trim()
  : DEFAULT_SESSION_COOKIE_NAME;

const parsedMaxAge = Number(process.env.SESSION_MAX_AGE_MS);
const SESSION_MAX_AGE_MS = Number.isFinite(parsedMaxAge) && parsedMaxAge > 0
  ? parsedMaxAge
  : DEFAULT_SESSION_MAX_AGE_MS;

/**
 * Returns shared cookie attributes used by express-session and res.clearCookie().
 *
 * @returns {Object}
 */
function getSessionCookieOptions() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: isCookieSecure(),
    path: '/'
  };
}

/**
 * Pool adapter delegating express-mysql-session queries to db.js's resolved pool.
 */
const poolConnectionAdapter = {
  query: async (sql, params) => {
    const pool = await getPool();
    return pool.query(sql, params);
  },
  end: async () => {}
};

// Automatic table creation is disabled; schema is managed via migration 008_create_sessions_table.
const sessionStore = new MySQLStore(
  {
    createDatabaseTable: false,
    endConnectionOnClose: false,
    clearExpired: true,
    checkExpirationInterval: 15 * 60 * 1000,
    expiration: SESSION_MAX_AGE_MS,
    schema: {
      tableName: 'sessions',
      columnNames: {
        session_id: 'session_id',
        expires: 'expires',
        data: 'data'
      }
    }
  },
  poolConnectionAdapter
);

// Prevent the periodic cleanup timer from keeping short-lived processes alive
sessionStore.onReady().then(() => {
  if (sessionStore._expirationInterval && typeof sessionStore._expirationInterval.unref === 'function') {
    sessionStore._expirationInterval.unref();
  }
}).catch(() => {});

const sessionMiddleware = session({
  name: SESSION_COOKIE_NAME,
  secret: getSessionSecret(),
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  cookie: {
    ...getSessionCookieOptions(),
    maxAge: SESSION_MAX_AGE_MS
  }
});

module.exports = {
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_MS,
  MIN_PRODUCTION_SESSION_SECRET_LENGTH,
  getSessionSecret,
  isCookieSecure,
  getSessionCookieOptions,
  sessionStore,
  sessionMiddleware
};
