const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { getSessionSecret } = require('./src/config/session');
const {
  getAllowedCorsOrigins,
  getCorsOptions,
  validateProductionStartupConfig
} = require('./src/config/security');
const {
  CONTENT_SECURITY_POLICY,
  HSTS_HEADER_VALUE,
  createSecurityHeadersMiddleware
} = require('./src/middlewares/securityHeadersMiddleware');
const { createRateLimiter } = require('./src/middlewares/rateLimitMiddleware');
const { createForgotPasswordRateLimiter } = require('./src/controllers/authController');
const errorHandlerMiddleware = require('./src/middlewares/errorHandlerMiddleware');
const { renderNavbarLinks } = require('./src/views/navAuthHelper');

function httpRequest(server, reqPath, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: reqPath,
        method,
        headers
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    return await fn(server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed += 1;
    console.log(`  PASS: ${name}`);
  }

  console.log('Running Phase B Production Security Hardening Offline Unit Tests...');

  // 1. Production startup validation
  await test('validateProductionStartupConfig fails fast on invalid production config and skips in dev', () => {
    assert.deepStrictEqual(
      validateProductionStartupConfig({ NODE_ENV: 'development' }),
      { enforced: false, appBaseUrl: null, turnstileEnforced: false }
    );

    assert.throws(
      () => validateProductionStartupConfig({
        NODE_ENV: 'production',
        APP_BASE_URL: 'http://insecure.example.com',
        TURNSTILE_ENABLED: 'true',
        TURNSTILE_SITE_KEY: '0x4AAAAAARealSiteKey',
        TURNSTILE_SECRET_KEY: '0x4AAAAAARealSecretKey'
      }),
      /must use https:\/\//
    );

    assert.throws(
      () => validateProductionStartupConfig({
        NODE_ENV: 'production',
        APP_BASE_URL: 'https://alumni.example.com',
        TURNSTILE_ENABLED: 'false'
      }),
      /TURNSTILE_ENABLED must be set to true/
    );

    assert.deepStrictEqual(
      validateProductionStartupConfig({
        NODE_ENV: 'production',
        APP_BASE_URL: 'https://alumni.example.com/',
        TURNSTILE_ENABLED: 'true',
        TURNSTILE_SITE_KEY: '0x4AAAAAARealSiteKey',
        TURNSTILE_SECRET_KEY: '0x4AAAAAARealSecretKey'
      }),
      { enforced: true, appBaseUrl: 'https://alumni.example.com', turnstileEnforced: true, dbSslEnforced: true }
    );
  });

  // 2. SESSION_SECRET entropy and placeholder fragment rejection
  await test('session.js rejects low-entropy repeated-char secrets and placeholder fragments in production', () => {
    assert.throws(
      () => getSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'a'.repeat(48) }),
      /insufficient entropy/i
    );
    assert.throws(
      () => getSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'ab'.repeat(24) }),
      /insufficient entropy/i
    );
    assert.throws(
      () => getSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'change-me-custom-suffix-9f4c2b8e1a7d603f' }),
      /default or placeholder/i
    );
    assert.throws(
      () => getSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'my-secret-not-for-production-9f4c2b8e1a7d' }),
      /default or placeholder/i
    );

    const validSecret = '8d4f2a9c7e1b6035a2f9c4e8b1d7a6035f2c8e4a9b1d7035';
    assert.strictEqual(getSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: validSecret }), validSecret);
  });

  // 3. Production CORS middleware allowlist & rejection
  await test('production CORS allows APP_BASE_URL, CORS_ORIGINS, and no-Origin; rejects arbitrary origins', async () => {
    const prodEnv = {
      NODE_ENV: 'production',
      APP_BASE_URL: 'https://alumni.onrender.com',
      CORS_ORIGINS: 'https://portal.university.edu, http://ignored-http.example.com'
    };
    const allowed = getAllowedCorsOrigins(prodEnv);
    assert.strictEqual(allowed.has('https://alumni.onrender.com'), true);
    assert.strictEqual(allowed.has('https://portal.university.edu'), true);
    assert.strictEqual(allowed.has('http://ignored-http.example.com'), false);

    const app = express();
    app.use(cors(getCorsOptions(prodEnv)));
    app.get('/api/health', (req, res) => res.status(200).json({ status: 'ok' }));

    await withServer(app, async (server) => {
      const okMain = await httpRequest(server, '/api/health', { headers: { Origin: 'https://alumni.onrender.com' } });
      assert.strictEqual(okMain.statusCode, 200);
      assert.strictEqual(okMain.headers['access-control-allow-origin'], 'https://alumni.onrender.com');

      const okExtra = await httpRequest(server, '/api/health', { headers: { Origin: 'https://portal.university.edu' } });
      assert.strictEqual(okExtra.headers['access-control-allow-origin'], 'https://portal.university.edu');

      const blocked = await httpRequest(server, '/api/health', { headers: { Origin: 'https://evil.example.org' } });
      assert.strictEqual(blocked.headers['access-control-allow-origin'], undefined);

      const noOrigin = await httpRequest(server, '/api/health');
      assert.strictEqual(noOrigin.statusCode, 200);
    });
  });

  // 4. Security headers middleware (production vs development)
  await test('securityHeadersMiddleware sets required headers, CSP, disables X-Powered-By, and adds HSTS only in prod', async () => {
    const prodApp = express();
    prodApp.disable('x-powered-by');
    prodApp.use(createSecurityHeadersMiddleware({ env: { NODE_ENV: 'production' } }));
    prodApp.get('/', (req, res) => res.status(200).send('ok'));

    await withServer(prodApp, async (server) => {
      const res = await httpRequest(server, '/');
      assert.strictEqual(res.headers['x-powered-by'], undefined);
      assert.strictEqual(res.headers['x-content-type-options'], 'nosniff');
      assert.strictEqual(res.headers['x-frame-options'], 'DENY');
      assert.strictEqual(res.headers['referrer-policy'], 'same-origin');
      assert.notStrictEqual(res.headers['referrer-policy'], 'no-referrer');
      assert.strictEqual(res.headers['permissions-policy'], 'camera=(), microphone=(), geolocation=()');
      assert.strictEqual(res.headers['content-security-policy'], CONTENT_SECURITY_POLICY);
      assert.strictEqual(res.headers['strict-transport-security'], HSTS_HEADER_VALUE);
    });

    const devApp = express();
    devApp.disable('x-powered-by');
    devApp.use(createSecurityHeadersMiddleware({ env: { NODE_ENV: 'development' } }));
    devApp.get('/', (req, res) => res.status(200).send('ok'));

    await withServer(devApp, async (server) => {
      const res = await httpRequest(server, '/');
      assert.strictEqual(res.headers['x-powered-by'], undefined);
      assert.strictEqual(res.headers['strict-transport-security'], undefined);
      assert.strictEqual(res.headers['x-content-type-options'], 'nosniff');
    });
  });

  // 5. Rate-limit middleware behavior, expiry, and fail-closed capacity exhaustion
  await test('rateLimitMiddleware enforces HTTP 429, window expiry, and fails closed on capacity exhaustion', async () => {
    let now = 500000;
    const limiter = createRateLimiter({
      windowMs: 1000,
      maxRequests: 2,
      maxEntries: 2,
      nowFn: () => now,
      keyGenerator: (req) => req.headers['x-test-client'] || 'default'
    });

    const app = express();
    app.post('/login', limiter.middleware, (req, res) => res.status(200).send('logged-in'));
    app.post('/api/applications', limiter.middleware, (req, res) => res.status(201).json({ ok: true }));

    await withServer(app, async (server) => {
      // Client A: 2 allowed, 3rd gets 429 HTML + Retry-After
      assert.strictEqual((await httpRequest(server, '/login', { method: 'POST', headers: { 'x-test-client': 'ip-a' } })).statusCode, 200);
      assert.strictEqual((await httpRequest(server, '/login', { method: 'POST', headers: { 'x-test-client': 'ip-a' } })).statusCode, 200);
      const blockedA = await httpRequest(server, '/login', { method: 'POST', headers: { 'x-test-client': 'ip-a' } });
      assert.strictEqual(blockedA.statusCode, 429);
      assert.ok(Number(blockedA.headers['retry-after']) >= 1);

      // Client B fills maxEntries=2
      assert.strictEqual((await httpRequest(server, '/api/applications', { method: 'POST', headers: { 'x-test-client': 'ip-b' } })).statusCode, 201);

      // Client C hits exhausted active capacity -> fails closed (429 JSON), and Client A is NOT evicted
      const blockedC = await httpRequest(server, '/api/applications', { method: 'POST', headers: { 'x-test-client': 'ip-c' } });
      assert.strictEqual(blockedC.statusCode, 429);
      assert.strictEqual(JSON.parse(blockedC.body).success, false);
      assert.strictEqual((await httpRequest(server, '/login', { method: 'POST', headers: { 'x-test-client': 'ip-a' } })).statusCode, 429);

      // Advance past window -> expired entries pruned and requests succeed again
      now += 2000;
      assert.strictEqual((await httpRequest(server, '/api/applications', { method: 'POST', headers: { 'x-test-client': 'ip-c' } })).statusCode, 201);
      assert.strictEqual((await httpRequest(server, '/login', { method: 'POST', headers: { 'x-test-client': 'ip-a' } })).statusCode, 200);
    });
  });

  await test('createForgotPasswordRateLimiter fails closed on active capacity exhaustion without evicting active keys', () => {
    let now = 200000;
    const limiter = createForgotPasswordRateLimiter({
      windowMs: 1000,
      maxPerIp: 1,
      maxPerEmail: 1,
      maxEntries: 2,
      nowFn: () => now
    });

    assert.strictEqual(limiter.check({ ip: '1.1.1.1', email: 'a@example.com' }), true);
    assert.strictEqual(limiter.check({ ip: '2.2.2.2', email: 'b@example.com' }), true);
    // Capacity (2) full with active keys -> 3rd distinct key fails closed
    assert.strictEqual(limiter.check({ ip: '3.3.3.3', email: 'c@example.com' }), false);
    // Original active key was NOT evicted and remains blocked
    assert.strictEqual(limiter.check({ ip: '1.1.1.1', email: 'a@example.com' }), false);

    // After window expires, pruned and allowed again
    now += 2000;
    assert.strictEqual(limiter.check({ ip: '3.3.3.3', email: 'c@example.com' }), true);
  });

  // 6. Production route gating & navbar Swagger visibility
  await test('production navigation hides Swagger link and app.js gates debug/Swagger routes in production', () => {
    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      const prodNav = renderNavbarLinks({ currentUser: null, activeNav: 'home' });
      assert.strictEqual(prodNav.includes('/api/swagger'), false);

      process.env.NODE_ENV = 'development';
      const devNav = renderNavbarLinks({ currentUser: null, activeNav: 'home' });
      assert.strictEqual(devNav.includes('/api/swagger'), true);
    } finally {
      if (prevEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevEnv;
      }
    }

    const appSource = fs.readFileSync(path.resolve(__dirname, 'src/app.js'), 'utf8');
    assert.match(appSource, /validateProductionStartupConfig\(process\.env\)/);
    assert.match(appSource, /app\.disable\('x-powered-by'\)/);
    assert.match(appSource, /if \(!isProduction\) \{\s*\/\/ 2\. GET \/hello/);
    assert.match(appSource, /if \(!isProduction\) \{\s*app\.use\('\/alumni'/);
    assert.match(appSource, /if \(!isProduction\) \{\s*\/\/ GET \/api\/swagger\/doc\.json/);
    assert.match(appSource, /app\.get\('\/api\/health'/);
    assert.match(appSource, /app\.get\('\/health'/);
    assert.match(appSource, /app\.get\('\/ok'/);
  });

  // 7. End-to-end errorHandlerMiddleware invocation with mocked req/res & captured console.error
  await test('errorHandlerMiddleware logs sanitized structured JSON and sends generic response in production', () => {
    const prevEnv = {
      NODE_ENV: process.env.NODE_ENV,
      DB_PASSWORD: process.env.DB_PASSWORD,
      MAIL_PASS: process.env.MAIL_PASS
    };
    const originalConsoleError = console.error;
    const capturedLogs = [];

    try {
      process.env.NODE_ENV = 'production';
      process.env.DB_PASSWORD = 'LiveDbSecretValue9876';
      process.env.MAIL_PASS = 'LiveSmtpSecretValue5432';
      console.error = (...args) => capturedLogs.push(args.join(' '));

      const err = new Error('Fatal failure with LiveDbSecretValue9876 and LiveSmtpSecretValue5432');
      err.code = 'ECONNRESET';

      const req = {
        method: 'POST',
        originalUrl: '/api/reset?token=secretTokenValue123',
        path: '/api/reset',
        headers: { accept: 'application/json' }
      };
      const res = {
        headersSent: false,
        statusCode: null,
        body: null,
        status(code) {
          this.statusCode = code;
          return this;
        },
        json(payload) {
          this.body = payload;
          return this;
        }
      };

      errorHandlerMiddleware(err, req, res, () => {});

      assert.strictEqual(res.statusCode, 500);
      assert.deepStrictEqual(res.body, { success: false, message: 'Internal Server Error' });
      assert.strictEqual(capturedLogs.length, 1);

      const parsedLog = JSON.parse(capturedLogs[0]);
      assert.strictEqual(parsedLog.level, 'error');
      assert.strictEqual(parsedLog.url, '/api/reset?token=[REDACTED]');
      assert.strictEqual(parsedLog.message.includes('LiveDbSecretValue9876'), false);
      assert.strictEqual(parsedLog.message.includes('LiveSmtpSecretValue5432'), false);
      assert.strictEqual('stack' in parsedLog, false);
    } finally {
      console.error = originalConsoleError;
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  console.log(`All ${passed} Phase B production security unit tests passed.`);
}

runTests().catch((err) => {
  console.error('Phase B security unit test failed:', err);
  process.exit(1);
});
