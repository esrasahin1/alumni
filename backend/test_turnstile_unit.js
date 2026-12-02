const assert = require('assert');
const {
  TURNSTILE_SITEVERIFY_URL,
  TURNSTILE_SCRIPT_URL,
  getTurnstileConfig,
  getTurnstileStatus,
  getTurnstileClientConfig,
  isTurnstileEnabled,
  redactTurnstileSecrets
} = require('./src/config/turnstile');
const turnstileServiceModule = require('./src/services/turnstileService');
const {
  MAX_TURNSTILE_TOKEN_LENGTH,
  createTurnstileService
} = turnstileServiceModule;
const {
  GENERIC_FORGOT_PASSWORD_MESSAGE,
  createForgotPasswordRateLimiter,
  createAuthHandlers
} = require('./src/controllers/authController');
const { hashPassword } = require('./src/utils/passwordUtils');
const { passwordResetCsrfProtection } = require('./src/middlewares/mvcCsrfFactory');
const {
  renderRegisterPage,
  renderLoginPage,
  renderForgotPasswordPage
} = require('./src/views/authView');

const ENABLED_ENV = {
  TURNSTILE_ENABLED: 'true',
  TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
  TURNSTILE_SECRET_KEY: 'super_secret_turnstile_key_987654321',
  TURNSTILE_TIMEOUT_MS: '2000'
};

const DISABLED_ENV = {
  TURNSTILE_ENABLED: 'false',
  TURNSTILE_SITE_KEY: '',
  TURNSTILE_SECRET_KEY: ''
};

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    locals: {},
    body: null,
    redirectUrl: null,
    redirectStatus: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    type(t) {
      this.headers['content-type'] = t;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    json(b) {
      this.body = b;
      return this;
    },
    send(b) {
      this.body = b;
      return this;
    },
    redirect(statusOrUrl, maybeUrl) {
      if (typeof maybeUrl === 'string') {
        this.redirectStatus = statusOrUrl;
        this.redirectUrl = maybeUrl;
      } else {
        this.redirectStatus = 302;
        this.redirectUrl = statusOrUrl;
      }
      return this;
    }
  };
}

async function runTests() {
  console.log('\n🧪 Running Offline Cloudflare Turnstile Unit Tests (Mocked Fetch, Zero Network)...\n');

  // 1. Disabled mode & configuration validation
  {
    assert.strictEqual(isTurnstileEnabled({}), false);
    assert.strictEqual(isTurnstileEnabled(DISABLED_ENV), false);
    assert.strictEqual(getTurnstileClientConfig(DISABLED_ENV).enabled, false);

    let fetchCalled = false;
    const disabledSvc = createTurnstileService({
      env: DISABLED_ENV,
      fetchFn: async () => {
        fetchCalled = true;
        throw new Error('fetch must not be called when disabled');
      }
    });

    const res = await disabledSvc.verifyTurnstileToken({ token: '' });
    assert.strictEqual(res.success, true);
    assert.strictEqual(res.bypassed, true);
    assert.strictEqual(res.code, 'TURNSTILE_DISABLED');
    assert.strictEqual(fetchCalled, false);

    // Valid configuration
    const validCfg = getTurnstileConfig(ENABLED_ENV);
    assert.strictEqual(validCfg.enabled, true);
    assert.strictEqual(validCfg.configured, true);
    assert.strictEqual(validCfg.timeoutMs, 2000);
    assert.deepStrictEqual(validCfg.missingFields, []);

    const safeStatus = getTurnstileStatus(ENABLED_ENV);
    assert.strictEqual(safeStatus.configured, true);
    assert.strictEqual(safeStatus.hasSiteKey, true);
    assert.strictEqual(safeStatus.hasSecretKey, true);
    assert.strictEqual(safeStatus.secretKey, undefined);
    assert.ok(!JSON.stringify(safeStatus).includes(ENABLED_ENV.TURNSTILE_SECRET_KEY));

    // Missing configuration fails closed
    const missingEnv = { TURNSTILE_ENABLED: 'true', TURNSTILE_SITE_KEY: 'only-site-key' };
    const missingStatus = getTurnstileStatus(missingEnv);
    assert.strictEqual(missingStatus.enabled, true);
    assert.strictEqual(missingStatus.configured, false);
    assert.deepStrictEqual(missingStatus.missingFields, ['TURNSTILE_SECRET_KEY']);
    assert.strictEqual(getTurnstileClientConfig(missingEnv).enabled, false);

    const missingSvc = createTurnstileService({
      env: missingEnv,
      fetchFn: async () => { throw new Error('fetch must not be called when misconfigured'); }
    });
    const missingRes = await missingSvc.verifyTurnstileToken({ token: 'some-token' });
    assert.strictEqual(missingRes.success, false);
    assert.strictEqual(missingRes.statusCode, 503);
    assert.strictEqual(missingRes.code, 'TURNSTILE_NOT_CONFIGURED');

    console.log('  ✅ 1. Disabled mode, valid config, missing config (fail-closed) & safe status verified');
  }

  // 2. Missing, invalid & over-2048-char tokens
  {
    let fetchCalled = false;
    const svc = createTurnstileService({
      env: ENABLED_ENV,
      fetchFn: async () => {
        fetchCalled = true;
        return { ok: true, async json() { return { success: true }; } };
      }
    });

    for (const badToken of [undefined, null, '', '   ', 12345, { token: 'x' }, ['x']]) {
      const r = await svc.verifyTurnstileToken({ token: badToken });
      assert.strictEqual(r.success, false);
      assert.strictEqual(r.statusCode, 400);
      assert.strictEqual(r.code, 'TURNSTILE_MISSING_TOKEN');
    }

    const overLongToken = 'a'.repeat(MAX_TURNSTILE_TOKEN_LENGTH + 1);
    const longRes = await svc.verifyTurnstileToken({ token: overLongToken });
    assert.strictEqual(longRes.success, false);
    assert.strictEqual(longRes.statusCode, 400);
    assert.strictEqual(longRes.code, 'TURNSTILE_INVALID_TOKEN');

    const crlfRes = await svc.verifyTurnstileToken({ token: 'abc\r\ndef' });
    assert.strictEqual(crlfRes.success, false);
    assert.strictEqual(crlfRes.code, 'TURNSTILE_INVALID_TOKEN');

    assert.strictEqual(fetchCalled, false, 'Invalid tokens must be rejected before external fetch');
    console.log('  ✅ 2. Missing, non-string, CRLF & >2048-char tokens rejected before fetch');
  }

  // 3. Siteverify success, failure, timeout, network error, HTTP error & invalid JSON
  {
    let capturedUrl = null;
    let capturedOpts = null;
    const rawToken = 'valid_turnstile_response_token_123';

    const okSvc = createTurnstileService({
      env: ENABLED_ENV,
      fetchFn: async (url, opts) => {
        capturedUrl = url;
        capturedOpts = opts;
        return {
          ok: true,
          status: 200,
          async json() {
            return { success: true, hostname: 'localhost' };
          }
        };
      }
    });

    const okRes = await okSvc.verifyTurnstileToken({ token: rawToken, remoteIp: '203.0.113.10' });
    assert.strictEqual(okRes.success, true);
    assert.strictEqual(okRes.bypassed, false);
    assert.strictEqual(okRes.code, 'TURNSTILE_VERIFIED');
    assert.strictEqual(capturedUrl, TURNSTILE_SITEVERIFY_URL);
    assert.strictEqual(capturedOpts.method, 'POST');
    assert.ok(capturedOpts.body.includes(`secret=${ENABLED_ENV.TURNSTILE_SECRET_KEY}`));
    assert.ok(capturedOpts.body.includes(`response=${rawToken}`));
    assert.ok(capturedOpts.body.includes('remoteip=203.0.113.10'));
    assert.ok(!JSON.stringify(okRes).includes(ENABLED_ENV.TURNSTILE_SECRET_KEY));
    assert.ok(!JSON.stringify(okRes).includes(rawToken));

    // Failed verification (internal error-codes must NOT leak to userMessage)
    const failSvc = createTurnstileService({
      env: ENABLED_ENV,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        async json() {
          return { success: false, 'error-codes': ['invalid-input-response', 'timeout-or-duplicate'] };
        }
      })
    });
    const failRes = await failSvc.verifyTurnstileToken({ token: rawToken });
    assert.strictEqual(failRes.success, false);
    assert.strictEqual(failRes.statusCode, 400);
    assert.strictEqual(failRes.code, 'TURNSTILE_FAILED');
    assert.ok(!failRes.userMessage.includes('invalid-input-response'));
    assert.ok(!JSON.stringify(failRes).includes(rawToken));
    assert.ok(!JSON.stringify(failRes).includes(ENABLED_ENV.TURNSTILE_SECRET_KEY));

    // Timeout (AbortError)
    const timeoutSvc = createTurnstileService({
      env: { ...ENABLED_ENV, TURNSTILE_TIMEOUT_MS: '500' },
      fetchFn: async (_url, opts) => {
        return new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            const abortErr = new Error('The operation was aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        });
      }
    });
    const timeoutRes = await timeoutSvc.verifyTurnstileToken({ token: rawToken });
    assert.strictEqual(timeoutRes.success, false);
    assert.strictEqual(timeoutRes.statusCode, 503);
    assert.strictEqual(timeoutRes.code, 'TURNSTILE_TIMEOUT');

    // Network error
    const netErrSvc = createTurnstileService({
      env: ENABLED_ENV,
      fetchFn: async () => {
        throw new Error(`ECONNREFUSED using ${ENABLED_ENV.TURNSTILE_SECRET_KEY}`);
      }
    });
    const netErrRes = await netErrSvc.verifyTurnstileToken({ token: rawToken });
    assert.strictEqual(netErrRes.success, false);
    assert.strictEqual(netErrRes.statusCode, 503);
    assert.strictEqual(netErrRes.code, 'TURNSTILE_NETWORK_ERROR');
    assert.ok(!JSON.stringify(netErrRes).includes(ENABLED_ENV.TURNSTILE_SECRET_KEY));

    // Non-2xx HTTP error
    const httpErrSvc = createTurnstileService({
      env: ENABLED_ENV,
      fetchFn: async () => ({ ok: false, status: 502, async json() { return {}; } })
    });
    const httpErrRes = await httpErrSvc.verifyTurnstileToken({ token: rawToken });
    assert.strictEqual(httpErrRes.success, false);
    assert.strictEqual(httpErrRes.statusCode, 503);
    assert.strictEqual(httpErrRes.code, 'TURNSTILE_HTTP_ERROR');

    // Invalid JSON
    const badJsonSvc = createTurnstileService({
      env: ENABLED_ENV,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        async json() { throw new SyntaxError('Unexpected token < in JSON'); }
      })
    });
    const badJsonRes = await badJsonSvc.verifyTurnstileToken({ token: rawToken });
    assert.strictEqual(badJsonRes.success, false);
    assert.strictEqual(badJsonRes.statusCode, 503);
    assert.strictEqual(badJsonRes.code, 'TURNSTILE_INVALID_RESPONSE');

    // Redaction helper
    const redacted = redactTurnstileSecrets(
      `Failed secret=${ENABLED_ENV.TURNSTILE_SECRET_KEY} tok=${rawToken}`,
      [ENABLED_ENV.TURNSTILE_SECRET_KEY, rawToken]
    );
    assert.ok(!redacted.includes(ENABLED_ENV.TURNSTILE_SECRET_KEY));
    assert.ok(!redacted.includes(rawToken));

    console.log('  ✅ 3. Siteverify success, failure, timeout, network, HTTP error, invalid JSON & redaction verified');
  }

  // 4. Controller integration: Register, Login, Forgot-Password + CSRF & Rate Limit regression
  {
    const storedHash = await hashPassword('CorrectPass123!');
    const mockTurnstile = createTurnstileService({
      env: ENABLED_ENV,
      fetchFn: async (_url, opts) => {
        const params = new URLSearchParams(opts.body);
        const passed = params.get('response') === 'PASS_TOKEN';
        return { ok: true, status: 200, async json() { return { success: passed }; } };
      }
    });

    let usersCreated = 0;
    let welcomeSent = 0;
    let loginQueries = 0;
    let resetTokensCreated = 0;
    let resetEmailsSent = 0;

    const rateLimiter = createForgotPasswordRateLimiter({ maxPerIp: 10, maxPerEmail: 2 });
    const handlers = createAuthHandlers({
      turnstileService: mockTurnstile,
      rateLimiter,
      userModel: {
        async createRegisteredUser(data) {
          usersCreated++;
          return { id: 1, ...data };
        },
        async getUserByEmail(email) {
          loginQueries++;
          if (email === 'member@alumni.edu.tr') {
            return { id: 7, name: 'Member', email, password_hash: storedHash };
          }
          return null;
        }
      },
      passwordResetModel: {
        async createPasswordResetToken() {
          resetTokensCreated++;
          return { rawToken: 'a'.repeat(64), expiresInMinutes: 30 };
        }
      },
      mailService: {
        async sendWelcomeEmail() { welcomeSent++; },
        async sendPasswordResetEmail() { resetEmailsSent++; }
      },
      env: { APP_BASE_URL: 'http://localhost:3000' }
    });

    // 4a. Register failure (Turnstile rejected -> 400, no user created, no welcome email)
    const regFailRes = mockRes();
    await handlers.register(
      {
        body: {
          name: 'Bot User',
          email: 'bot@example.com',
          password: 'ValidPassword123',
          confirm_password: 'ValidPassword123',
          role: 'student',
          'cf-turnstile-response': 'FAIL_TOKEN'
        }
      },
      regFailRes,
      (e) => { throw e; }
    );
    assert.strictEqual(regFailRes.statusCode, 400);
    assert.strictEqual(usersCreated, 0);
    assert.strictEqual(welcomeSent, 0);
    assert.ok(regFailRes.body.includes('cf-turnstile'));

    // 4b. Register success (Turnstile passed -> 303, user created, welcome email sent)
    const regOkRes = mockRes();
    await handlers.register(
      {
        body: {
          name: 'Real Student',
          email: 'real@example.com',
          password: 'ValidPassword123',
          confirm_password: 'ValidPassword123',
          role: 'student',
          'cf-turnstile-response': 'PASS_TOKEN'
        }
      },
      regOkRes,
      (e) => { throw e; }
    );
    assert.strictEqual(regOkRes.redirectStatus, 303);
    assert.strictEqual(regOkRes.redirectUrl, '/register?registered=1');
    assert.strictEqual(usersCreated, 1);
    assert.strictEqual(welcomeSent, 1);

    // 4c. Login failure (Turnstile rejected -> 400, no DB lookup, no session created)
    let sessionRegenerated = false;
    const loginFailRes = mockRes();
    await handlers.login(
      {
        body: {
          email: 'member@alumni.edu.tr',
          password: 'CorrectPass123!',
          'cf-turnstile-response': 'FAIL_TOKEN'
        },
        session: {
          regenerate(cb) { sessionRegenerated = true; cb(); }
        }
      },
      loginFailRes,
      (e) => { throw e; }
    );
    assert.strictEqual(loginFailRes.statusCode, 400);
    assert.strictEqual(loginQueries, 0);
    assert.strictEqual(sessionRegenerated, false);

    // 4d. Login success (Turnstile passed -> 303 /, session regenerated)
    const loginSession = {
      regenerate(cb) { sessionRegenerated = true; cb(); },
      save(cb) { cb(); }
    };
    const loginOkRes = mockRes();
    await handlers.login(
      {
        body: {
          email: 'member@alumni.edu.tr',
          password: 'CorrectPass123!',
          'cf-turnstile-response': 'PASS_TOKEN'
        },
        session: loginSession
      },
      loginOkRes,
      (e) => { throw e; }
    );
    assert.strictEqual(loginOkRes.redirectStatus, 303);
    assert.strictEqual(loginOkRes.redirectUrl, '/');
    assert.strictEqual(sessionRegenerated, true);
    assert.strictEqual(loginSession.userId, 7);

    // 4e. Forgot-Password CSRF still blocks missing token (403)
    const csrfSession = {};
    passwordResetCsrfProtection({ method: 'GET', headers: { accept: 'text/html' }, session: csrfSession }, mockRes(), () => {});
    const csrfFailRes = mockRes();
    let csrfPassed = false;
    passwordResetCsrfProtection(
      { method: 'POST', headers: { accept: 'text/html' }, body: { email: 'member@alumni.edu.tr', 'cf-turnstile-response': 'PASS_TOKEN' }, session: csrfSession },
      csrfFailRes,
      () => { csrfPassed = true; }
    );
    assert.strictEqual(csrfPassed, false);
    assert.strictEqual(csrfFailRes.statusCode, 403);

    // 4f. Forgot-Password Turnstile failure -> 400, no token created, no email sent
    const fpFailRes = mockRes();
    await handlers.requestPasswordReset(
      {
        ip: '198.51.100.1',
        body: { email: 'member@alumni.edu.tr', 'cf-turnstile-response': 'FAIL_TOKEN' },
        passwordResetCsrfToken: csrfSession.passwordResetCsrfToken
      },
      fpFailRes,
      (e) => { throw e; }
    );
    assert.strictEqual(fpFailRes.statusCode, 400);
    assert.strictEqual(resetTokensCreated, 0);
    assert.strictEqual(resetEmailsSent, 0);

    // 4g. Forgot-Password Turnstile success -> 200 generic message, token created & email sent
    const fpOkRes = mockRes();
    await handlers.requestPasswordReset(
      {
        ip: '198.51.100.1',
        body: { email: 'member@alumni.edu.tr', 'cf-turnstile-response': 'PASS_TOKEN' },
        passwordResetCsrfToken: csrfSession.passwordResetCsrfToken
      },
      fpOkRes,
      (e) => { throw e; }
    );
    assert.strictEqual(fpOkRes.statusCode, 200);
    assert.ok(fpOkRes.body.includes(GENERIC_FORGOT_PASSWORD_MESSAGE));
    assert.strictEqual(resetTokensCreated, 1);
    assert.strictEqual(resetEmailsSent, 1);

    // 4h. Rate limiter still blocks 3rd request for same email (limit = 2) with 429
    const fpRateRes = mockRes();
    await handlers.requestPasswordReset(
      {
        ip: '198.51.100.1',
        body: { email: 'member@alumni.edu.tr', 'cf-turnstile-response': 'PASS_TOKEN' },
        passwordResetCsrfToken: csrfSession.passwordResetCsrfToken
      },
      fpRateRes,
      (e) => { throw e; }
    );
    assert.strictEqual(fpRateRes.statusCode, 429);

    console.log('  ✅ 4. Controller integration (Register, Login, Forgot-Password, CSRF & Rate Limit) verified');
  }

  // 5. Widget rendering, conditional omission & HTML XSS escaping
  {
    const xssSiteKey = '1x0000" onmouseover="alert(1)';
    const enabledCfg = { enabled: true, siteKey: xssSiteKey };
    const disabledCfg = { enabled: false, siteKey: '' };

    for (const html of [
      renderRegisterPage({ turnstile: enabledCfg }),
      renderLoginPage({ turnstile: enabledCfg }),
      renderForgotPasswordPage({ csrfToken: 'tok123', turnstile: enabledCfg })
    ]) {
      assert.ok(html.includes(TURNSTILE_SCRIPT_URL), 'Official Turnstile script must be included when enabled');
      assert.ok(html.includes('class="cf-turnstile"'), 'Turnstile widget div must be rendered');
      assert.ok(html.includes('data-theme="dark"'), 'Widget must match Full Midnight dark theme');
      assert.ok(!html.includes(xssSiteKey), 'Site key must be HTML-escaped');
      assert.ok(!html.includes(ENABLED_ENV.TURNSTILE_SECRET_KEY), 'Secret key must NEVER appear in HTML');
    }

    for (const html of [
      renderRegisterPage({ turnstile: disabledCfg }),
      renderLoginPage({ turnstile: disabledCfg }),
      renderForgotPasswordPage({ csrfToken: 'tok123', turnstile: disabledCfg })
    ]) {
      assert.ok(!html.includes(TURNSTILE_SCRIPT_URL), 'Script must NOT load when disabled');
      assert.ok(!html.includes('class="cf-turnstile"'), 'Widget must NOT render when disabled');
    }

    console.log('  ✅ 5. Conditional widget rendering, dark theme & HTML XSS escaping verified');
  }

  // 6. Default service export contract & authController default wiring
  {
    assert.strictEqual(typeof turnstileServiceModule.getClientConfig, 'function');
    assert.strictEqual(typeof turnstileServiceModule.getStatus, 'function');
    assert.strictEqual(typeof turnstileServiceModule.getTurnstileClientConfig, 'function');
    assert.strictEqual(typeof turnstileServiceModule.getTurnstileStatus, 'function');
    assert.strictEqual(typeof turnstileServiceModule.verifyTurnstileToken, 'function');

    // Backward-compatible service exposing only getTurnstileClientConfig
    const legacyNamedSvc = {
      getTurnstileClientConfig: () => ({ enabled: true, siteKey: '1x00000000000000000000AA' }),
      verifyTurnstileToken: async () => ({ success: true, code: 'TURNSTILE_VERIFIED' })
    };
    const legacyHandlers = createAuthHandlers({ turnstileService: legacyNamedSvc });

    const regRes = mockRes();
    legacyHandlers.showRegisterPage({ query: {}, user: null }, regRes);
    assert.strictEqual(regRes.statusCode, 200);
    assert.ok(regRes.body.includes('class="cf-turnstile"'));
    assert.ok(regRes.body.includes('data-sitekey="1x00000000000000000000AA"'));
    assert.ok(regRes.body.includes(TURNSTILE_SCRIPT_URL));

    const loginRes = mockRes();
    legacyHandlers.showLoginPage({ query: {}, user: null }, loginRes);
    assert.ok(loginRes.body.includes('class="cf-turnstile"'));

    const fpRes = mockRes();
    legacyHandlers.showForgotPasswordPage({ query: {}, user: null, passwordResetCsrfToken: 'tok' }, fpRes);
    assert.ok(fpRes.body.includes('class="cf-turnstile"'));

    // Default module wiring matches createTurnstileService() contract
    const defaultHandlers = createAuthHandlers({ turnstileService: turnstileServiceModule });
    const defaultRegRes = mockRes();
    defaultHandlers.showRegisterPage({ query: {}, user: null }, defaultRegRes);
    const currentClientCfg = turnstileServiceModule.getClientConfig();
    assert.strictEqual(
      defaultRegRes.body.includes('class="cf-turnstile"'),
      Boolean(currentClientCfg.enabled && currentClientCfg.siteKey)
    );

    console.log('  ✅ 6. Default service export contract & authController wiring verified');
  }

  console.log('\n🎉 ALL CLOUDFLARE TURNSTILE UNIT TESTS PASSED! 🎉\n');
}

runTests().catch((err) => {
  console.error('\n❌ Cloudflare Turnstile unit tests failed:', err);
  process.exit(1);
});
