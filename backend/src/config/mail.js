const path = require('path');

// Load environment variables from project root .env or backend .env (matches db.js behavior)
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
    // Ignore and proceed safely without blocking application startup
  }
}

const MAIL_PROVIDER = 'mailtrap';
const MAILTRAP_SANDBOX_HOST = 'sandbox.smtp.mailtrap.io';

/**
 * Strictly validates that the provided SMTP host is the exact Mailtrap Email Sandbox host.
 * Rejects other SMTP servers, lookalike domains, and subdomains.
 *
 * @param {*} host
 * @returns {boolean}
 */
function isMailtrapSandboxHost(host) {
  if (typeof host !== 'string') {
    return false;
  }
  return host.trim().toLowerCase() === MAILTRAP_SANDBOX_HOST;
}

/**
 * Trims a string value safely.
 *
 * @param {*} value
 * @returns {string}
 */
function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Parses and validates an SMTP port value.
 *
 * @param {*} rawPort
 * @returns {{ present: boolean, valid: boolean, value: number|null }}
 */
function parseMailPort(rawPort) {
  const normalized = normalizeString(
    typeof rawPort === 'number' ? String(rawPort) : rawPort
  );

  if (!normalized) {
    return { present: false, valid: false, value: null };
  }

  if (!/^\d+$/.test(normalized)) {
    return { present: true, valid: false, value: null };
  }

  const parsed = Number.parseInt(normalized, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return { present: true, valid: false, value: null };
  }

  return { present: true, valid: true, value: parsed };
}

/**
 * Parses MAIL_SECURE boolean flag safely.
 * Defaults to (port === 465) when omitted.
 *
 * @param {*} rawSecure
 * @param {number|null} port
 * @returns {{ valid: boolean, value: boolean }}
 */
function parseMailSecure(rawSecure, port) {
  if (typeof rawSecure === 'boolean') {
    return { valid: true, value: rawSecure };
  }

  const normalized = normalizeString(rawSecure).toLowerCase();
  if (!normalized) {
    return { valid: true, value: port === 465 };
  }

  if (normalized === 'true' || normalized === '1') {
    return { valid: true, value: true };
  }

  if (normalized === 'false' || normalized === '0') {
    return { valid: true, value: false };
  }

  return { valid: false, value: false };
}

/**
 * Reads internal Mailtrap SMTP configuration from environment variables.
 * Does NOT throw when values are missing so app startup is never blocked.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {Object}
 */
function getMailConfig(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};

  const host = normalizeString(source.MAIL_HOST);
  const portInfo = parseMailPort(source.MAIL_PORT);
  const user = normalizeString(source.MAIL_USER);
  const rawPass = typeof source.MAIL_PASS === 'string' ? source.MAIL_PASS : '';
  const hasPass = rawPass.trim().length > 0;
  const pass = hasPass ? rawPass : '';
  const from = normalizeString(source.MAIL_FROM);
  const secureInfo = parseMailSecure(source.MAIL_SECURE, portInfo.value);

  const missingFields = [];
  const invalidFields = [];

  if (!host) missingFields.push('MAIL_HOST');
  if (!portInfo.present) {
    missingFields.push('MAIL_PORT');
  } else if (!portInfo.valid) {
    invalidFields.push('MAIL_PORT');
  }
  if (!user) missingFields.push('MAIL_USER');
  if (!hasPass) missingFields.push('MAIL_PASS');
  if (!from) missingFields.push('MAIL_FROM');
  if (!secureInfo.valid) invalidFields.push('MAIL_SECURE');

  const configured = missingFields.length === 0 && invalidFields.length === 0;

  return {
    provider: MAIL_PROVIDER,
    configured,
    host,
    port: portInfo.value,
    secure: secureInfo.value,
    user,
    pass,
    from,
    missingFields,
    invalidFields
  };
}

/**
 * Returns a safe, secret-free configuration status summary suitable for
 * diagnostics, health checks, and Admin Panel UI display.
 * Never exposes MAIL_USER or MAIL_PASS.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {Object}
 */
function getMailConfigurationStatus(env = process.env) {
  const config = getMailConfig(env);

  return {
    provider: config.provider,
    configured: config.configured,
    host: config.host || null,
    isSandboxHost: isMailtrapSandboxHost(config.host),
    port: config.port,
    secure: config.secure,
    from: config.from || null,
    hasAuthUser: Boolean(config.user),
    hasAuthPass: Boolean(config.pass),
    missingFields: [...config.missingFields],
    invalidFields: [...config.invalidFields]
  };
}

/**
 * Quick boolean check indicating whether SMTP settings are complete and valid.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {boolean}
 */
function isMailConfigured(env = process.env) {
  return getMailConfig(env).configured;
}

/**
 * Redacts any configured SMTP secret values from arbitrary error strings.
 *
 * @param {string} message
 * @param {string[]} [secrets=[]]
 * @returns {string}
 */
function redactSecrets(message, secrets = []) {
  let safeMessage = typeof message === 'string' ? message : 'Unexpected mail error';
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      safeMessage = safeMessage.split(secret).join('[REDACTED]');
    }
  }
  return safeMessage;
}

module.exports = {
  MAIL_PROVIDER,
  MAILTRAP_SANDBOX_HOST,
  isMailtrapSandboxHost,
  getMailConfig,
  getMailConfigurationStatus,
  isMailConfigured,
  redactSecrets
};
