const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "frame-src https://challenges.cloudflare.com",
  "connect-src 'self' https://challenges.cloudflare.com",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');

const HSTS_HEADER_VALUE = 'max-age=15552000; includeSubDomains';

/**
 * Factory creating a zero-dependency security headers middleware.
 * Compatible with existing inline styles/scripts and Cloudflare Turnstile.
 *
 * @param {Object} [options={}]
 * @param {NodeJS.ProcessEnv|Object|Function} [options.env=process.env]
 * @returns {import('express').RequestHandler}
 */
function createSecurityHeadersMiddleware(options = {}) {
  const getEnv = typeof options.env === 'function'
    ? options.env
    : () => (options.env || process.env);

  return function securityHeadersMiddleware(req, res, next) {
    const source = getEnv() || {};
    const isProduction = typeof source.NODE_ENV === 'string' &&
      source.NODE_ENV.trim().toLowerCase() === 'production';

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy', CONTENT_SECURITY_POLICY);

    if (isProduction) {
      res.setHeader('Strict-Transport-Security', HSTS_HEADER_VALUE);
    }

    return next();
  };
}

const securityHeadersMiddleware = createSecurityHeadersMiddleware();

module.exports = {
  CONTENT_SECURITY_POLICY,
  HSTS_HEADER_VALUE,
  createSecurityHeadersMiddleware,
  securityHeadersMiddleware
};
