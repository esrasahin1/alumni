const assert = require('assert');
const fs = require('fs');
const {
  getSessionSecret,
  isCookieSecure
} = require('./src/config/session');
const {
  resolveAppBaseUrl,
  validateProductionAppBaseUrl,
  createForgotPasswordRateLimiter
} = require('./src/controllers/authController');
const {
  isDummyTurnstileKey,
  getTurnstileConfig,
  validateProductionTurnstileConfig
} = require('./src/config/turnstile');
const { createTurnstileService } = require('./src/services/turnstileService');
const { createMailService } = require('./src/services/mailService');
const {
  shouldWriteLogFile,
  redactSensitiveValues,
  appendToLogFile,
  formatErrorLogEntry
} = require('./src/middlewares/errorLogger');
const errorHandlerMiddleware = require('./src/middlewares/errorHandlerMiddleware');

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed += 1;
    console.log(`  PASS: ${name}`);
  }

  console.log('Running Phase A Production Security Hardening Offline Unit Tests...');

  // 1. session.js
  await test('session.js rejects missing, short, and placeholder SESSION_SECRET in production', () => {
    assert.throws(
      () => getSessionSecret({ NODE_ENV: 'production' }),
      /SESSION_SECRET environment variable must be set/
    );
    assert.throws(
      () => getSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'too-short-secret' }),
      /at least 32 characters/
    );
    assert.throws(
      () => getSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'change-me-to-a-strong-random-secret' }),
      /must not use a default or placeholder/
    );
    assert.throws(
      () => getSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'alumni-dev-session-secret-not-for-production' }),
      /must not use a default or placeholder/
    );

    const strongSecret = '9f4c2b8e1a7d603f5e2c9b4a8d1f6e307a2c5b8e1d4f9a6c';
    assert.strictEqual(getSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: strongSecret }), strongSecret);
  });

  await test('session.js preserves dev fallback and forbids COOKIE_SECURE=false/0 in production', () => {
    assert.strictEqual(getSessionSecret({ NODE_ENV: 'development' }), 'alumni-dev-session-secret-not-for-production');
    assert.strictEqual(isCookieSecure({ NODE_ENV: 'development' }), false);
    assert.strictEqual(isCookieSecure({ NODE_ENV: 'development', COOKIE_SECURE: 'true' }), true);
    assert.strictEqual(isCookieSecure({ NODE_ENV: 'production' }), true);
    assert.strictEqual(isCookieSecure({ NODE_ENV: 'production', COOKIE_SECURE: 'true' }), true);

    assert.throws(
      () => isCookieSecure({ NODE_ENV: 'production', COOKIE_SECURE: 'false' }),
      /COOKIE_SECURE=false is forbidden in production/
    );
    assert.throws(
      () => isCookieSecure({ NODE_ENV: 'production', COOKIE_SECURE: '0' }),
      /COOKIE_SECURE=false is forbidden in production/
    );
  });

  // 2. authController.js APP_BASE_URL & bounded rate limiter
  await test('authController.js enforces HTTPS non-localhost APP_BASE_URL in production', () => {
    assert.throws(
      () => resolveAppBaseUrl({ NODE_ENV: 'production' }),
      /APP_BASE_URL environment variable must be set/
    );
    assert.throws(
      () => resolveAppBaseUrl({ NODE_ENV: 'production', APP_BASE_URL: 'http://alumni.example.com' }),
      /must use https:\/\//
    );
    assert.throws(
      () => resolveAppBaseUrl({ NODE_ENV: 'production', APP_BASE_URL: 'https://localhost:3000' }),
      /must not point to localhost/
    );
    assert.throws(
      () => resolveAppBaseUrl({ NODE_ENV: 'production', APP_BASE_URL: 'https://127.0.0.1' }),
      /must not point to localhost/
    );
    assert.throws(
      () => resolveAppBaseUrl({ NODE_ENV: 'production', APP_BASE_URL: 'https://[::1]' }),
      /must not point to localhost/
    );
    assert.strictEqual(
      validateProductionAppBaseUrl({ NODE_ENV: 'production', APP_BASE_URL: 'https://alumni-portal.onrender.com/' }),
      'https://alumni-portal.onrender.com'
    );
    // Development fallback preserved
    assert.strictEqual(resolveAppBaseUrl({ NODE_ENV: 'development' }), 'http://localhost:3000');
    assert.strictEqual(validateProductionAppBaseUrl({ NODE_ENV: 'development' }), null);
  });

  await test('createForgotPasswordRateLimiter enforces limits and bounds entries with cleanup', () => {
    let now = 100000;
    const limiter = createForgotPasswordRateLimiter({
      windowMs: 1000,
      maxPerIp: 2,
      maxPerEmail: 2,
      maxEntries: 3,
      nowFn: () => now
    });

    assert.strictEqual(limiter.check({ ip: '10.0.0.1', email: 'a@example.com' }), true);
    assert.strictEqual(limiter.check({ ip: '10.0.0.1', email: 'a@example.com' }), true);
    assert.strictEqual(limiter.check({ ip: '10.0.0.1', email: 'a@example.com' }), false);

    // Advance past window -> expired entries pruned when new keys arrive
    now += 2000;
    assert.strictEqual(limiter.check({ ip: '10.0.0.2', email: 'b@example.com' }), true);
    assert.strictEqual(limiter.check({ ip: '10.0.0.3', email: 'c@example.com' }), true);
    assert.strictEqual(limiter.check({ ip: '10.0.0.4', email: 'd@example.com' }), true);
    // Capacity (3) now holds 3 active keys -> fails closed without evicting active keys
    assert.strictEqual(limiter.check({ ip: '10.0.0.1', email: 'a@example.com' }), false);
    // After active keys expire, pruning frees capacity and new requests succeed
    now += 2000;
    assert.strictEqual(limiter.check({ ip: '10.0.0.1', email: 'a@example.com' }), true);
  });

  // 3. Turnstile production enforcement
  await test('turnstile rejects dummy test keys and disabled state in production without leaking secrets', async () => {
    assert.strictEqual(isDummyTurnstileKey('1x00000000000000000000AA'), true);
    assert.strictEqual(isDummyTurnstileKey('1x0000000000000000000000000000000AA'), true);
    assert.strictEqual(isDummyTurnstileKey('0x4AAAAAARealSiteKeyExample'), false);

    // Development allows dummy keys and disabled state
    const devCfg = getTurnstileConfig({
      NODE_ENV: 'development',
      TURNSTILE_ENABLED: 'true',
      TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
      TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA'
    });
    assert.strictEqual(devCfg.configured, true);
    assert.deepStrictEqual(validateProductionTurnstileConfig({ NODE_ENV: 'development' }), { valid: true, enforced: false });

    // Production forbids disabled Turnstile
    assert.throws(
      () => validateProductionTurnstileConfig({ NODE_ENV: 'production', TURNSTILE_ENABLED: 'false' }),
      /TURNSTILE_ENABLED must be set to true in production/
    );
    const disabledProdService = createTurnstileService({
      env: { NODE_ENV: 'production', TURNSTILE_ENABLED: 'false' },
      fetchFn: async () => { throw new Error('must not call fetch'); }
    });
    const disabledResult = await disabledProdService.verifyTurnstileToken({ token: 'abc' });
    assert.strictEqual(disabledResult.success, false);
    assert.strictEqual(disabledResult.statusCode, 503);
    assert.strictEqual(disabledResult.code, 'TURNSTILE_DISABLED_IN_PRODUCTION');

    // Production forbids dummy keys
    const dummySecret = '1x0000000000000000000000000000000AA';
    assert.throws(
      () => validateProductionTurnstileConfig({
        NODE_ENV: 'production',
        TURNSTILE_ENABLED: 'true',
        TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
        TURNSTILE_SECRET_KEY: dummySecret
      }),
      (err) => {
        assert.match(err.message, /dummy test keys are forbidden in production/i);
        assert.strictEqual(err.message.includes(dummySecret), false);
        return true;
      }
    );

    const dummyProdService = createTurnstileService({
      env: {
        NODE_ENV: 'production',
        TURNSTILE_ENABLED: 'true',
        TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
        TURNSTILE_SECRET_KEY: dummySecret
      },
      fetchFn: async () => { throw new Error('must not call fetch'); }
    });
    const dummyResult = await dummyProdService.verifyTurnstileToken({ token: 'valid-looking-token' });
    assert.strictEqual(dummyResult.success, false);
    assert.strictEqual(dummyResult.statusCode, 503);
    assert.strictEqual(dummyResult.code, 'TURNSTILE_DUMMY_KEY_FORBIDDEN');

    // Real production keys pass validation
    assert.deepStrictEqual(
      validateProductionTurnstileConfig({
        NODE_ENV: 'production',
        TURNSTILE_ENABLED: 'true',
        TURNSTILE_SITE_KEY: '0x4AAAAAARealSiteKey',
        TURNSTILE_SECRET_KEY: '0x4AAAAAARealSecretKey'
      }),
      { valid: true, enforced: true }
    );
  });

  // 4. mailService.js SMTP timeouts
  await test('mailService passes connectionTimeout, greetingTimeout, and socketTimeout to transport', async () => {
    let capturedOpts = null;
    const svc = createMailService({
      env: {
        MAIL_HOST: 'sandbox.smtp.mailtrap.io',
        MAIL_PORT: '2525',
        MAIL_USER: 'test-user',
        MAIL_PASS: 'test-pass',
        MAIL_FROM: 'no-reply@example.com',
        MAIL_SECURE: 'false'
      },
      transportFactory: (opts) => {
        capturedOpts = opts;
        return {
          verify: async () => true,
          sendMail: async () => ({ messageId: '<id@example.com>', accepted: ['a@example.com'], rejected: [] })
        };
      }
    });

    await svc.verifyMailConnection();
    assert.strictEqual(capturedOpts.connectionTimeout, 10000);
    assert.strictEqual(capturedOpts.greetingTimeout, 10000);
    assert.strictEqual(capturedOpts.socketTimeout, 15000);
  });

  // 5 & 6. errorLogger.js & errorHandlerMiddleware.js
  await test('errorLogger disables file writes in production and redacts secrets', () => {
    assert.strictEqual(shouldWriteLogFile({ NODE_ENV: 'development' }), true);
    assert.strictEqual(shouldWriteLogFile({ NODE_ENV: 'production' }), false);
    assert.strictEqual(shouldWriteLogFile({ NODE_ENV: 'production', ENABLE_FILE_ERROR_LOGS: 'true' }), true);

    const originalAppend = fs.appendFile;
    let appendCalled = false;
    try {
      fs.appendFile = () => { appendCalled = true; };
      const wrote = appendToLogFile('test entry', { NODE_ENV: 'production' });
      assert.strictEqual(wrote, false);
      assert.strictEqual(appendCalled, false);
    } finally {
      fs.appendFile = originalAppend;
    }

    const fakeEnv = {
      NODE_ENV: 'production',
      DB_PASSWORD: 'SuperSecretDbPassword123',
      MAIL_PASS: 'SuperSecretMailPass456',
      SESSION_SECRET: 'SuperSecretSessionKey78901234567890'
    };
    const redacted = redactSensitiveValues(
      'Auth failed with SuperSecretDbPassword123 and SuperSecretMailPass456 Bearer eyJhbGciOi.payload.sig',
      fakeEnv
    );
    assert.strictEqual(redacted.includes('SuperSecretDbPassword123'), false);
    assert.strictEqual(redacted.includes('SuperSecretMailPass456'), false);
    assert.strictEqual(redacted.includes('eyJhbGciOi'), false);

    const formatted = formatErrorLogEntry(
      new Error('Connection error using SuperSecretDbPassword123'),
      { method: 'GET', originalUrl: '/reset-password?token=rawsecret123' },
      fakeEnv
    );
    assert.strictEqual(formatted.includes('SuperSecretDbPassword123'), false);
    assert.strictEqual(formatted.includes('rawsecret123'), false);
  });

  await test('errorHandlerMiddleware produces sanitized structured log without stack or secrets in production', () => {
    const fakeEnv = {
      NODE_ENV: 'production',
      DB_PASSWORD: 'TopSecretDbPass999',
      TURNSTILE_SECRET_KEY: 'TopSecretTurnstileKey999'
    };
    const err = new Error('Driver failed: TopSecretDbPass999 key=TopSecretTurnstileKey999');
    err.code = 'ER_ACCESS_DENIED_ERROR';
    const structured = errorHandlerMiddleware.buildStructuredErrorLog(
      err,
      { method: 'POST', originalUrl: '/reset-password?token=abc12345' },
      500,
      fakeEnv
    );

    assert.strictEqual(structured.level, 'error');
    assert.strictEqual(structured.statusCode, 500);
    assert.strictEqual(structured.code, 'ER_ACCESS_DENIED_ERROR');
    assert.strictEqual(structured.url, '/reset-password?token=[REDACTED]');
    assert.strictEqual(structured.message.includes('TopSecretDbPass999'), false);
    assert.strictEqual(structured.message.includes('TopSecretTurnstileKey999'), false);
    assert.strictEqual('stack' in structured, false);
  });

  console.log(`All ${passed} Phase A production security unit tests passed.`);
}

runTests().catch((err) => {
  console.error('Phase A security unit test failed:', err);
  process.exit(1);
});
