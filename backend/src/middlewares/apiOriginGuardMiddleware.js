const { SESSION_COOKIE_NAME } = require('../config/session');
const { isProductionEnv, getAllowedCorsOrigins } = require('../config/security');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function extractOriginFromHeader(originHeader, refererHeader) {
  if (typeof originHeader === 'string' && originHeader.trim()) {
    const trimmed = originHeader.trim();
    if (trimmed.toLowerCase() === 'null') {
      return null;
    }
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch {
      return null;
    }
    return null;
  }

  if (typeof refererHeader === 'string' && refererHeader.trim()) {
    try {
      const parsed = new URL(refererHeader.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch {
      return null;
    }
  }

  return null;
}

function requestHasSessionCookie(req, cookieName = SESSION_COOKIE_NAME) {
  const cookieHeader = req && req.headers && typeof req.headers.cookie === 'string'
    ? req.headers.cookie
    : '';
  if (!cookieHeader || !cookieName) {
    return false;
  }
  const parts = cookieHeader.split(';');
  const prefix = `${cookieName}=`;
  return parts.some((part) => part.trim().startsWith(prefix));
}

function renderOriginForbiddenHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>403 Forbidden - Alumni Tracking System</title>
  <style>
    body {
      margin: 0;
      padding: 40px 20px;
      background-color: #101827;
      color: #B9C3D2;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      box-sizing: border-box;
    }
    .card {
      max-width: 540px;
      width: 100%;
      background: #202E46;
      border: 1px solid rgba(229, 62, 62, 0.5);
      border-radius: 12px;
      padding: 32px;
      box-shadow: 0 8px 32px rgba(0, 0, 0, 0.45);
    }
    h1 { color: #F4F5F7; margin: 0 0 12px; font-size: 24px; }
    p { margin: 0 0 20px; line-height: 1.6; font-size: 15px; }
    .btn {
      display: inline-block;
      padding: 10px 18px;
      border-radius: 6px;
      text-decoration: none;
      font-size: 14px;
      font-weight: 700;
      background: #D5F36A;
      color: #101827;
    }
  </style>
</head>
<body>
  <div class="card" role="alert">
    <h1>403 Forbidden</h1>
    <p>Your request could not be verified as same-origin. Please return to the application and try again.</p>
    <a href="/" class="btn">Return to Home</a>
  </div>
</body>
</html>`;
}

/**
 * Factory creating a same-origin guard middleware for cookie-authenticated API mutations
 * and sensitive POST endpoints such as /logout.
 *
 * Security rules:
 * - Safe methods (GET, HEAD, OPTIONS) always pass through.
 * - When `requireCookieAuth` is true, unauthenticated guest requests without a session
 *   or session cookie pass through (preserving public guest application submissions).
 * - Rejects `Sec-Fetch-Site: cross-site`.
 * - Validates `Origin` or `Referer` against configured application origins.
 * - Rejects requests missing both `Origin` and `Referer` by default (never auto-trusted).
 *
 * @param {Object} [options={}]
 * @param {NodeJS.ProcessEnv|Object|Function} [options.env=process.env]
 * @param {boolean} [options.requireCookieAuth=true]
 * @param {string} [options.cookieName=SESSION_COOKIE_NAME]
 * @returns {import('express').RequestHandler}
 */
function createSameOriginGuard(options = {}) {
  const getEnv = typeof options.env === 'function'
    ? options.env
    : () => (options.env || process.env);
  const requireCookieAuth = options.requireCookieAuth !== false;
  const cookieName = typeof options.cookieName === 'string' && options.cookieName.trim()
    ? options.cookieName.trim()
    : SESSION_COOKIE_NAME;

  function rejectForbidden(req, res) {
    const isApi = (req && req.originalUrl && req.originalUrl.startsWith('/api')) ||
                  (req && req.path && req.path.startsWith('/api'));
    const accept = (req && req.headers && req.headers.accept) || '';
    const prefersJson = accept.includes('application/json') && !accept.includes('text/html');

    if (isApi || prefersJson) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Same-origin verification failed.'
      });
    }

    return res.status(403).type('html').send(renderOriginForbiddenHtml());
  }

  return function sameOriginGuardMiddleware(req, res, next) {
    if (SAFE_METHODS.has(req.method)) {
      return next();
    }

    if (requireCookieAuth) {
      const hasSessionUser = Boolean(
        (req && req.user && req.user.id) || (req && req.session && req.session.userId)
      );
      const hasCookie = requestHasSessionCookie(req, cookieName);
      if (!hasSessionUser && !hasCookie) {
        return next();
      }
    }

    const secFetchSite = req && req.headers && typeof req.headers['sec-fetch-site'] === 'string'
      ? req.headers['sec-fetch-site'].trim().toLowerCase()
      : '';
    if (secFetchSite === 'cross-site') {
      return rejectForbidden(req, res);
    }

    const requestOrigin = extractOriginFromHeader(
      req && req.headers ? req.headers.origin : undefined,
      req && req.headers ? req.headers.referer : undefined
    );
    if (!requestOrigin) {
      return rejectForbidden(req, res);
    }

    const source = getEnv() || {};
    const allowedOrigins = getAllowedCorsOrigins(source);

    // In non-production, also permit the current request's own host origin for local/ephemeral tests
    if (!isProductionEnv(source) && req && req.headers && typeof req.headers.host === 'string' && req.headers.host.trim()) {
      const proto = req.protocol === 'https' ? 'https' : 'http';
      allowedOrigins.add(`${proto}://${req.headers.host.trim()}`);
    }

    if (!allowedOrigins.has(requestOrigin)) {
      return rejectForbidden(req, res);
    }

    return next();
  };
}

const apiOriginGuardMiddleware = createSameOriginGuard({ requireCookieAuth: true });
const logoutOriginGuardMiddleware = createSameOriginGuard({ requireCookieAuth: false });

module.exports = {
  extractOriginFromHeader,
  requestHasSessionCookie,
  createSameOriginGuard,
  apiOriginGuardMiddleware,
  logoutOriginGuardMiddleware
};
