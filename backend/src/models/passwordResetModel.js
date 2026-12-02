const crypto = require('crypto');
const { getPool } = require('../config/db');
const userModel = require('./userModel');

const DEFAULT_TOKEN_TTL_MINUTES = 30;
const MIN_TOKEN_TTL_MINUTES = 1;
const MAX_TOKEN_TTL_MINUTES = 1440; // 24 hours
const RAW_TOKEN_HEX_REGEX = /^[a-f0-9]{64}$/i;

/**
 * Resolves the password reset token TTL (in minutes) from environment variables.
 * Defaults safely to 30 minutes when omitted or invalid.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {number}
 */
function getTokenTtlMinutes(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const raw = source.PASSWORD_RESET_TOKEN_TTL_MINUTES;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_TOKEN_TTL_MINUTES;
  }
  const parsed = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isInteger(parsed) || parsed < MIN_TOKEN_TTL_MINUTES || parsed > MAX_TOKEN_TTL_MINUTES) {
    return DEFAULT_TOKEN_TTL_MINUTES;
  }
  return parsed;
}

/**
 * Generates a cryptographically strong 256-bit (32-byte) hex reset token.
 *
 * @returns {string}
 */
function generateRawResetToken() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Validates raw hex token format before hashing or querying.
 *
 * @param {*} rawToken
 * @returns {boolean}
 */
function isValidRawTokenFormat(rawToken) {
  return typeof rawToken === 'string' && RAW_TOKEN_HEX_REGEX.test(rawToken.trim());
}

/**
 * Computes the SHA-256 hex digest of a raw reset token.
 * Only this hash is stored in the database; raw tokens are never persisted or logged.
 *
 * @param {string} rawToken
 * @returns {string}
 */
function hashResetToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken).trim(), 'utf8').digest('hex');
}

/**
 * Invalidates all previous unused reset tokens for a user and creates a new
 * single-use, expiring hashed reset token inside a transaction.
 *
 * @param {number|string} userId
 * @param {Object} [options={}]
 * @returns {Promise<{ rawToken: string, expiresInMinutes: number }>}
 */
async function createPasswordResetToken(userId, options = {}) {
  const numericUserId = Number(userId);
  if (!Number.isInteger(numericUserId) || numericUserId <= 0) {
    throw new Error('Valid userId is required to create a password reset token.');
  }

  const ttlMinutes = Number.isInteger(options.ttlMinutes) && options.ttlMinutes >= MIN_TOKEN_TTL_MINUTES
    ? options.ttlMinutes
    : getTokenTtlMinutes(options.env);

  const rawToken = generateRawResetToken();
  const tokenHash = hashResetToken(rawToken);
  const poolFn = typeof options.getPoolFn === 'function' ? options.getPoolFn : getPool;

  const pool = await poolFn();
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    // Invalidate all previous unused tokens for this user
    await connection.query(
      'UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL',
      [numericUserId]
    );

    // Store only the SHA-256 token hash and expiry timestamp
    await connection.query(
      'INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ? MINUTE))',
      [numericUserId, tokenHash, ttlMinutes]
    );

    await connection.commit();
    return {
      rawToken,
      expiresInMinutes: ttlMinutes
    };
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

/**
 * Checks whether a raw reset token corresponds to a valid, unused, non-expired token record.
 * Never returns the token hash.
 *
 * @param {string} rawToken
 * @param {Object} [options={}]
 * @returns {Promise<{ id: number, user_id: number, expires_at: Date }|null>}
 */
async function findValidResetToken(rawToken, options = {}) {
  if (!isValidRawTokenFormat(rawToken)) {
    return null;
  }

  const tokenHash = hashResetToken(rawToken);
  const poolFn = typeof options.getPoolFn === 'function' ? options.getPoolFn : getPool;
  const pool = await poolFn();

  const [rows] = await pool.query(
    'SELECT id, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > NOW() LIMIT 1',
    [tokenHash]
  );

  if (!rows || rows.length === 0) {
    return null;
  }

  return {
    id: rows[0].id,
    user_id: rows[0].user_id,
    expires_at: rows[0].expires_at
  };
}

/**
 * Atomically verifies and consumes a reset token, updates the user's scrypt password_hash,
 * invalidates any remaining reset tokens, and deletes all active sessions for that user
 * inside a single database transaction.
 *
 * Rolls back all changes if any step fails.
 *
 * @param {Object} params
 * @param {string} params.rawToken
 * @param {string} params.passwordHash
 * @param {Function} [params.getPoolFn]
 * @param {Function} [params.updatePasswordFn]
 * @param {Function} [params.invalidateSessionsFn]
 * @returns {Promise<{ success: boolean, reason?: string, userId?: number, invalidatedSessions?: number }>}
 */
async function consumeResetTokenAndUpdatePassword({
  rawToken,
  passwordHash,
  getPoolFn = getPool,
  updatePasswordFn = userModel.updateUserPasswordHash,
  invalidateSessionsFn = userModel.invalidateUserSessions
}) {
  if (!isValidRawTokenFormat(rawToken)) {
    return { success: false, reason: 'INVALID_TOKEN' };
  }
  if (typeof passwordHash !== 'string' || !passwordHash) {
    throw new Error('A valid passwordHash is required.');
  }

  const tokenHash = hashResetToken(rawToken);
  const pool = await getPoolFn();
  const connection = await pool.getConnection();

  try {
    await connection.beginTransaction();

    // 1. Lock and verify token validity (unused and non-expired)
    const [rows] = await connection.query(
      'SELECT id, user_id FROM password_reset_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > NOW() LIMIT 1 FOR UPDATE',
      [tokenHash]
    );

    if (!rows || rows.length === 0) {
      await connection.rollback();
      return { success: false, reason: 'INVALID_OR_EXPIRED_TOKEN' };
    }

    const tokenId = rows[0].id;
    const userId = rows[0].user_id;

    // 2. Atomically consume token (single-use guarantee via affectedRows === 1)
    const [consumeResult] = await connection.query(
      'UPDATE password_reset_tokens SET used_at = NOW() WHERE id = ? AND used_at IS NULL AND expires_at > NOW()',
      [tokenId]
    );

    if (!consumeResult || consumeResult.affectedRows !== 1) {
      await connection.rollback();
      return { success: false, reason: 'TOKEN_ALREADY_USED' };
    }

    // 3. Update user's password_hash using the same transaction connection
    const passwordUpdated = await updatePasswordFn(userId, passwordHash, connection);
    if (!passwordUpdated) {
      await connection.rollback();
      return { success: false, reason: 'USER_NOT_FOUND' };
    }

    // 4. Mark any other unused reset tokens for this user as used
    await connection.query(
      'UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL',
      [userId]
    );

    // 5. Invalidate all active sessions for this user in MySQL sessions table
    const invalidatedSessions = await invalidateSessionsFn(userId, connection);

    await connection.commit();
    return {
      success: true,
      userId,
      invalidatedSessions
    };
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

module.exports = {
  DEFAULT_TOKEN_TTL_MINUTES,
  getTokenTtlMinutes,
  generateRawResetToken,
  isValidRawTokenFormat,
  hashResetToken,
  createPasswordResetToken,
  findValidResetToken,
  consumeResetTokenAndUpdatePassword
};
