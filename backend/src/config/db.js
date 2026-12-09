const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;
const mysql = require('mysql2/promise');

// Load environment variables from project root .env or backend .env
const envPaths = [
  path.resolve(process.cwd(), '.env'),
  path.resolve(__dirname, '../../../.env'),
  path.resolve(__dirname, '../../.env'),
  path.resolve(__dirname, '../.env')
];

for (const envPath of envPaths) {
  try {
    require('dotenv').config({ path: envPath });
  } catch (err) {
    // Ignore and proceed
  }
}

/**
 * Resolves database host.
 * If DB_HOST is set to docker service name 'db' but is not resolvable on the host machine,
 * it automatically falls back to 'localhost' for seamless local execution.
 */
async function resolveHost(host) {
  const targetHost = host || process.env.DB_HOST || 'localhost';
  if (targetHost === 'db') {
    try {
      await dns.lookup('db');
      return 'db';
    } catch {
      return 'localhost';
    }
  }
  return targetHost;
}

/**
 * Parses an optional boolean environment variable safely.
 *
 * @param {*} rawValue
 * @returns {{ present: boolean, valid: boolean, value: boolean|null }}
 */
function parseOptionalBoolean(rawValue) {
  if (typeof rawValue === 'boolean') {
    return { present: true, valid: true, value: rawValue };
  }
  if (rawValue === undefined || rawValue === null) {
    return { present: false, valid: true, value: null };
  }
  const normalized = String(rawValue).trim().toLowerCase();
  if (!normalized) {
    return { present: false, valid: true, value: null };
  }
  if (normalized === 'true' || normalized === '1') {
    return { present: true, valid: true, value: true };
  }
  if (normalized === 'false' || normalized === '0') {
    return { present: true, valid: true, value: false };
  }
  return { present: true, valid: false, value: null };
}

/**
 * Builds mysql2 TLS/SSL configuration from environment variables.
 * - Preserves existing local MySQL behavior (returns undefined) when NODE_ENV !== 'production'
 *   and DB_SSL is omitted or false.
 * - In production (NODE_ENV === 'production'), TLS and certificate verification are mandatory:
 *   DB_SSL=false and DB_SSL_REJECT_UNAUTHORIZED=false are explicitly rejected.
 * - Never exposes certificates or credentials in errors or logs.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {Object|undefined}
 */
function buildSslConfig(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const isProduction = typeof source.NODE_ENV === 'string' &&
    source.NODE_ENV.trim().toLowerCase() === 'production';

  const sslFlag = parseOptionalBoolean(source.DB_SSL);
  if (!sslFlag.valid) {
    throw new Error('DB_SSL must be a valid boolean value (true, false, 1, or 0).');
  }

  const rejectUnauthFlag = parseOptionalBoolean(source.DB_SSL_REJECT_UNAUTHORIZED);
  if (!rejectUnauthFlag.valid) {
    throw new Error('DB_SSL_REJECT_UNAUTHORIZED must be a valid boolean value (true, false, 1, or 0).');
  }

  if (isProduction) {
    if (rejectUnauthFlag.present && rejectUnauthFlag.value === false) {
      throw new Error('DB_SSL_REJECT_UNAUTHORIZED=false is forbidden in production. TLS certificate verification must remain enabled.');
    }
    if (sslFlag.present && sslFlag.value === false) {
      throw new Error('DB_SSL=false is forbidden in production. TLS must remain enabled.');
    }
  }

  const sslEnabled = isProduction ? true : Boolean(sslFlag.present && sslFlag.value === true);
  if (!sslEnabled) {
    return undefined;
  }

  const sslConfig = {
    minVersion: 'TLSv1.2',
    rejectUnauthorized: isProduction
      ? true
      : (rejectUnauthFlag.present ? rejectUnauthFlag.value : true)
  };

  const inlineCa = typeof source.DB_SSL_CA === 'string' ? source.DB_SSL_CA.trim() : '';
  const caPath = typeof source.DB_SSL_CA_PATH === 'string' ? source.DB_SSL_CA_PATH.trim() : '';

  if (inlineCa) {
    sslConfig.ca = inlineCa.replace(/\\n/g, '\n');
  } else if (caPath) {
    try {
      sslConfig.ca = fs.readFileSync(caPath, 'utf8');
    } catch {
      throw new Error('Failed to load database CA certificate from DB_SSL_CA_PATH.');
    }
  }

  return sslConfig;
}

/**
 * Returns database configuration object using environment variables.
 */
function getDbConfig(resolvedHost = null, env = process.env) {
  const source = env && typeof env === 'object' ? env : process.env;
  const config = {
    host: resolvedHost || source.DB_HOST || 'localhost',
    port: parseInt(source.DB_PORT || '3306', 10),
    user: source.DB_USER || 'alumni_user',
    password: source.DB_PASSWORD || 'alumni_password',
    database: source.DB_NAME || 'alumni_db',
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    multipleStatements: true
  };

  const ssl = buildSslConfig(source);
  if (ssl) {
    config.ssl = ssl;
  }

  return config;
}

/**
 * Creates and returns a direct MySQL connection.
 * Supports automatic retries for transient startup connection delays.
 */
async function createConnection(options = {}) {
  const retries = (options && options.retries) || 5;
  const delayMs = (options && options.delayMs) || 2000;

  const host = await resolveHost();
  const config = getDbConfig(host);

  let lastError = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const connectionOptions = {
        host: config.host,
        port: config.port,
        user: config.user,
        password: config.password,
        database: config.database,
        multipleStatements: true
      };
      if (config.ssl) {
        connectionOptions.ssl = config.ssl;
      }
      return await mysql.createConnection(connectionOptions);
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        console.log(`[DB] Waiting for database connection (${config.host}:${config.port})... Attempt ${attempt}/${retries} failed (${err.code || err.message}). Retrying in ${delayMs / 1000}s...`);
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }
  }

  throw lastError;
}

/**
 * Creates a MySQL connection pool.
 */
let pool = null;
async function getPool() {
  if (!pool) {
    const host = await resolveHost();
    const config = getDbConfig(host);
    pool = mysql.createPool(config);
  }
  return pool;
}

/**
 * Tests database connectivity.
 */
async function testConnection() {
  const host = await resolveHost();
  const config = getDbConfig(host);
  const connection = await createConnection();
  try {
    await connection.query('SELECT 1 + 1 AS healthcheck');
    return {
      success: true,
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      ssl: Boolean(config.ssl)
    };
  } finally {
    await connection.end();
  }
}

module.exports = {
  buildSslConfig,
  getDbConfig,
  createConnection,
  getPool,
  testConnection,
  resolveHost
};
