const DEFAULT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_MAX_REQUESTS = 15;
const DEFAULT_MAX_ENTRIES = 10000;

function defaultKeyGenerator(req) {
  const ip = (req && (req.ip || (req.socket && req.socket.remoteAddress) || (req.connection && req.connection.remoteAddress))) || 'unknown';
  return String(ip).trim() || 'unknown';
}

function renderRateLimitHtml(message) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>429 Too Many Requests - Alumni Tracking System</title>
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
    <h1>429 Too Many Requests</h1>
    <p>${message}</p>
    <a href="/" class="btn">Return to Home</a>
  </div>
</body>
</html>`;
}

/**
 * Creates a zero-dependency bounded sliding-window rate limiter middleware.
 * - Prunes expired buckets before checking capacity.
 * - Fails closed (HTTP 429) if capacity remains exhausted after pruning,
 *   preventing active rate-limit buckets from being evicted under key-floods.
 * - Never logs sensitive request bodies, credentials, or tokens.
 *
 * @param {Object} [options={}]
 * @returns {{ middleware: import('express').RequestHandler, check: Function, reset: Function, getStoreSize: Function }}
 */
function createRateLimiter({
  windowMs = DEFAULT_WINDOW_MS,
  maxRequests = DEFAULT_MAX_REQUESTS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  message = 'Too many requests. Please try again later.',
  nowFn = () => Date.now(),
  keyGenerator = defaultKeyGenerator
} = {}) {
  const buckets = new Map();
  const effectiveWindowMs = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : DEFAULT_WINDOW_MS;
  const effectiveMaxRequests = Number.isInteger(maxRequests) && maxRequests > 0 ? maxRequests : DEFAULT_MAX_REQUESTS;
  const effectiveMaxEntries = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_ENTRIES;

  function pruneExpired(cutoff) {
    for (const [k, timestamps] of buckets.entries()) {
      const fresh = timestamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        buckets.delete(k);
      } else if (fresh.length !== timestamps.length) {
        buckets.set(k, fresh);
      }
    }
  }

  function check(key) {
    const normalizedKey = String(key || 'unknown').trim() || 'unknown';
    const now = nowFn();
    const cutoff = now - effectiveWindowMs;

    if (!buckets.has(normalizedKey) && buckets.size >= effectiveMaxEntries) {
      pruneExpired(cutoff);
      if (buckets.size >= effectiveMaxEntries) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(effectiveWindowMs / 1000))
        };
      }
    }

    const timestamps = (buckets.get(normalizedKey) || []).filter((ts) => ts > cutoff);
    if (timestamps.length >= effectiveMaxRequests) {
      buckets.set(normalizedKey, timestamps);
      const oldestInWindow = timestamps[0];
      const retryAfterMs = Math.max(1000, oldestInWindow + effectiveWindowMs - now);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000))
      };
    }

    timestamps.push(now);
    buckets.set(normalizedKey, timestamps);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  function middleware(req, res, next) {
    const key = keyGenerator(req);
    const result = check(key);
    if (result.allowed) {
      return next();
    }

    res.setHeader('Retry-After', String(result.retryAfterSeconds));

    const isApi = (req && req.originalUrl && req.originalUrl.startsWith('/api')) ||
                  (req && req.path && req.path.startsWith('/api'));
    const accept = (req && req.headers && req.headers.accept) || '';
    const prefersJson = accept.includes('application/json') && !accept.includes('text/html');

    if (isApi || prefersJson) {
      return res.status(429).json({
        success: false,
        message
      });
    }

    return res.status(429).type('html').send(renderRateLimitHtml(message));
  }

  function reset() {
    buckets.clear();
  }

  function getStoreSize() {
    return buckets.size;
  }

  return {
    middleware,
    check,
    reset,
    getStoreSize
  };
}

// Approved rate limits from Production Security Hardening Plan
const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 15,
  message: 'Too many login attempts. Please try again later.'
});

const registerRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 10,
  message: 'Too many registration attempts. Please try again later.'
});

const resetPasswordRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 10,
  message: 'Too many password reset attempts. Please try again later.'
});

const publicApplicationRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 20,
  message: 'Too many application submissions. Please try again later.'
});

module.exports = {
  createRateLimiter,
  loginRateLimiter,
  registerRateLimiter,
  resetPasswordRateLimiter,
  publicApplicationRateLimiter
};
