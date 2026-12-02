const assert = require('assert');
const { verifyPassword } = require('./src/utils/passwordUtils');
const { createMailService } = require('./src/services/mailService');
const {
  getTokenTtlMinutes,
  hashResetToken,
  isValidRawTokenFormat,
  createPasswordResetToken,
  consumeResetTokenAndUpdatePassword
} = require('./src/models/passwordResetModel');
const {
  GENERIC_FORGOT_PASSWORD_MESSAGE,
  resolveAppBaseUrl,
  createForgotPasswordRateLimiter,
  createAuthHandlers
} = require('./src/controllers/authController');
const { passwordResetCsrfProtection } = require('./src/middlewares/mvcCsrfFactory');
const loggerMiddleware = require('./src/middlewares/loggerMiddleware');
const {
  sanitizeUrlForLog,
  formatErrorLogEntry,
  formatNotFoundLogEntry
} = require('./src/middlewares/errorLogger');
const {
  renderLoginPage,
  renderForgotPasswordPage,
  renderResetPasswordPage
} = require('./src/views/authView');

const MOCK_MAIL_ENV = {
  MAIL_HOST: 'sandbox.smtp.mailtrap.io',
  MAIL_PORT: '2525',
  MAIL_USER: 'secret_task5_user_abc',
  MAIL_PASS: 'secret_task5_pass_xyz',
  MAIL_FROM: 'Alumni Tracking System <no-reply@alumni.local>',
  MAIL_SECURE: 'false',
  APP_BASE_URL: 'https://alumni.example.edu',
  PASSWORD_RESET_TOKEN_TTL_MINUTES: '45'
};

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    locals: {},
    body: null,
    redirectUrl: null,
    redirectStatus: null,
    clearedCookies: [],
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
    clearCookie(name, opts) {
      this.clearedCookies.push({ name, opts });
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

/**
 * In-memory mock DB pool simulating MySQL transactions for password_reset_tokens,
 * users, and sessions without touching any real database.
 */
function createMockDb() {
  let nextTokenId = 1;
  const tokens = []; // { id, user_id, token_hash, expiresAtMs, used_at }
  const users = new Map([
    [10, { id: 10, name: 'Ayse <script>alert(1)</script>', email: 'ayse@alumni.edu.tr', password_hash: 'old_hash' }]
  ]);
  const sessions = [
    { session_id: 'sess-1', userId: 10 },
    { session_id: 'sess-2', userId: 10 },
    { session_id: 'sess-other', userId: 99 }
  ];

  let failOnSessionDelete = false;
  let commitCount = 0;
  let rollbackCount = 0;

  function snapshotState() {
    return {
      tokens: tokens.map((t) => ({ ...t })),
      users: new Map([...users.entries()].map(([k, v]) => [k, { ...v }])),
      sessions: sessions.map((s) => ({ ...s }))
    };
  }

  function restoreState(snap) {
    tokens.length = 0;
    tokens.push(...snap.tokens);
    users.clear();
    for (const [k, v] of snap.users.entries()) {
      users.set(k, v);
    }
    sessions.length = 0;
    sessions.push(...snap.sessions);
  }

  async function queryImpl(sql, params = []) {
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (normalized.startsWith('UPDATE password_reset_tokens SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL')) {
      let affected = 0;
      for (const t of tokens) {
        if (t.user_id === params[0] && t.used_at === null) {
          t.used_at = new Date();
          affected++;
        }
      }
      return [{ affectedRows: affected }];
    }

    if (normalized.startsWith('INSERT INTO password_reset_tokens')) {
      const [userId, tokenHash, ttlMinutes] = params;
      tokens.push({
        id: nextTokenId++,
        user_id: userId,
        token_hash: tokenHash,
        expiresAtMs: Date.now() + ttlMinutes * 60 * 1000,
        used_at: null
      });
      return [{ insertId: nextTokenId - 1, affectedRows: 1 }];
    }

    if (normalized.startsWith('SELECT id, user_id') && normalized.includes('FROM password_reset_tokens')) {
      const [tokenHash] = params;
      const now = Date.now();
      const found = tokens.find(
        (t) => t.token_hash === tokenHash && t.used_at === null && t.expiresAtMs > now
      );
      return [found ? [{ id: found.id, user_id: found.user_id, expires_at: new Date(found.expiresAtMs), used_at: found.used_at }] : []];
    }

    if (normalized.startsWith('UPDATE password_reset_tokens SET used_at = NOW() WHERE id = ? AND used_at IS NULL AND expires_at > NOW()')) {
      const [tokenId] = params;
      const now = Date.now();
      const found = tokens.find((t) => t.id === tokenId && t.used_at === null && t.expiresAtMs > now);
      if (!found) {
        return [{ affectedRows: 0 }];
      }
      found.used_at = new Date();
      return [{ affectedRows: 1 }];
    }

    if (normalized.startsWith('UPDATE users SET password_hash = ? WHERE id = ?')) {
      const [passwordHash, userId] = params;
      const u = users.get(userId);
      if (!u) return [{ affectedRows: 0 }];
      u.password_hash = passwordHash;
      return [{ affectedRows: 1 }];
    }

    if (normalized.startsWith('DELETE FROM sessions')) {
      if (failOnSessionDelete) {
        throw new Error('Simulated DB failure while invalidating sessions');
      }
      const [userId] = params;
      const before = sessions.length;
      for (let i = sessions.length - 1; i >= 0; i--) {
        if (sessions[i].userId === userId) {
          sessions.splice(i, 1);
        }
      }
      return [{ affectedRows: before - sessions.length }];
    }

    throw new Error(`Unexpected SQL in mock DB: ${normalized}`);
  }

  const pool = {
    query: queryImpl,
    async getConnection() {
      let txSnap = null;
      return {
        async beginTransaction() {
          txSnap = snapshotState();
        },
        query: queryImpl,
        async commit() {
          commitCount++;
          txSnap = null;
        },
        async rollback() {
          rollbackCount++;
          if (txSnap) {
            restoreState(txSnap);
            txSnap = null;
          }
        },
        release() {}
      };
    }
  };

  return {
    getPoolFn: async () => pool,
    tokens,
    users,
    sessions,
    setFailOnSessionDelete(val) {
      failOnSessionDelete = val;
    },
    getStats() {
      return { commitCount, rollbackCount };
    }
  };
}

async function runTests() {
  console.log('\n🧪 Running Offline Register & Reset Password Mail Unit Tests (No Real SMTP / No Real DB)...\n');

  // ==================== 1. REGISTER + WELCOME EMAIL ====================
  {
    const sentEmails = [];
    const logs = [];
    const createdUsers = [];
    const mockMailSvc = createMailService({
      env: MOCK_MAIL_ENV,
      transportFactory: () => ({
        async sendMail(mailOpts) {
          sentEmails.push(mailOpts);
          return { messageId: '<welcome-1@alumni.local>', accepted: [mailOpts.to], rejected: [] };
        }
      })
    });

    const handlers = createAuthHandlers({
      userModel: {
        async createRegisteredUser(data) {
          createdUsers.push(data);
          return { id: 1, ...data };
        }
      },
      mailService: mockMailSvc,
      env: MOCK_MAIL_ENV,
      logError: (m) => logs.push(m)
    });

    // 1a. Successful registration sends welcome email, redirects 303, no session created
    const reqOk = {
      body: {
        name: 'Ali <script>alert(1)</script>',
        email: 'ali@alumni.edu.tr',
        password: 'StrongPassword123',
        confirm_password: 'StrongPassword123',
        role: 'alumni'
      },
      session: {}
    };
    const resOk = mockRes();
    await handlers.register(reqOk, resOk, (e) => { throw e; });

    assert.strictEqual(resOk.redirectStatus, 303);
    assert.strictEqual(resOk.redirectUrl, '/register?registered=1');
    assert.strictEqual(reqOk.session.userId, undefined, 'Register must NOT create session/auto-login');
    assert.strictEqual(createdUsers.length, 1);
    assert.strictEqual(sentEmails.length, 1);
    assert.strictEqual(sentEmails[0].to, 'ali@alumni.edu.tr');
    assert.ok(!sentEmails[0].html.includes('<script>alert(1)</script>'), 'Welcome HTML must escape user name');

    // 1b. Mail failure must NOT break registration
    const failMailSvc = createMailService({
      env: MOCK_MAIL_ENV,
      transportFactory: () => ({
        async sendMail() {
          throw new Error(`SMTP error with ${MOCK_MAIL_ENV.MAIL_USER} and ${MOCK_MAIL_ENV.MAIL_PASS}`);
        }
      })
    });
    const failHandlers = createAuthHandlers({
      userModel: {
        async createRegisteredUser(data) {
          return { id: 2, ...data };
        }
      },
      mailService: failMailSvc,
      env: MOCK_MAIL_ENV,
      logError: (m) => logs.push(m)
    });
    const resMailFail = mockRes();
    await failHandlers.register(
      {
        body: {
          name: 'Veli',
          email: 'veli@alumni.edu.tr',
          password: 'StrongPassword123',
          confirm_password: 'StrongPassword123',
          role: 'student'
        },
        session: {}
      },
      resMailFail,
      (e) => { throw e; }
    );
    assert.strictEqual(resMailFail.redirectStatus, 303);
    assert.strictEqual(resMailFail.redirectUrl, '/register?registered=1');
    assert.ok(logs.some((l) => l.includes('MAIL_SEND_FAILED')));
    assert.ok(logs.every((l) => !l.includes(MOCK_MAIL_ENV.MAIL_USER) && !l.includes(MOCK_MAIL_ENV.MAIL_PASS)));

    // 1c. Duplicate email (409) & validation error (400) must NOT send welcome email
    const dupHandlers = createAuthHandlers({
      userModel: {
        async createRegisteredUser() {
          const e = new Error('Duplicate');
          e.code = 'ER_DUP_ENTRY';
          throw e;
        }
      },
      mailService: mockMailSvc,
      env: MOCK_MAIL_ENV
    });
    const beforeCount = sentEmails.length;
    const resDup = mockRes();
    await dupHandlers.register(
      {
        body: {
          name: 'Ali',
          email: 'ali@alumni.edu.tr',
          password: 'StrongPassword123',
          confirm_password: 'StrongPassword123',
          role: 'alumni'
        }
      },
      resDup,
      (e) => { throw e; }
    );
    assert.strictEqual(resDup.statusCode, 409);

    const resInvalid = mockRes();
    await dupHandlers.register(
      { body: { name: '', email: 'bad', password: '123', confirm_password: '456', role: 'admin' } },
      resInvalid,
      (e) => { throw e; }
    );
    assert.strictEqual(resInvalid.statusCode, 400);
    assert.strictEqual(sentEmails.length, beforeCount, 'No mail should be sent on 409 or 400');

    console.log('  ✅ 1. Register welcome email (success, mail failure tolerance, 409/400 skip, no auto-login) verified');
  }

  // ==================== 2. FORGOT PASSWORD ====================
  {
    const db = createMockDb();
    const sentEmails = [];
    const logs = [];
    const mockMailSvc = createMailService({
      env: MOCK_MAIL_ENV,
      transportFactory: () => ({
        async sendMail(mailOpts) {
          sentEmails.push(mailOpts);
          return { messageId: '<reset-1@alumni.local>', accepted: [mailOpts.to], rejected: [] };
        }
      })
    });

    const resetModelAdapter = {
      createPasswordResetToken: (userId, opts) =>
        createPasswordResetToken(userId, { ...opts, getPoolFn: db.getPoolFn })
    };

    const rateLimiter = createForgotPasswordRateLimiter({ maxPerIp: 5, maxPerEmail: 2 });
    const handlers = createAuthHandlers({
      userModel: {
        async getUserByEmail(email) {
          for (const u of db.users.values()) {
            if (u.email === email) return u;
          }
          return null;
        }
      },
      passwordResetModel: resetModelAdapter,
      mailService: mockMailSvc,
      rateLimiter,
      env: MOCK_MAIL_ENV,
      logError: (m) => logs.push(m)
    });

    // 2a. Registered email -> hashed token stored, APP_BASE_URL used, Host header ignored
    const resReg = mockRes();
    await handlers.requestPasswordReset(
      {
        ip: '10.0.0.1',
        headers: { host: 'evil.phishing-attacker.com' },
        body: { email: 'ayse@alumni.edu.tr' },
        passwordResetCsrfToken: 'csrf-tok'
      },
      resReg,
      (e) => { throw e; }
    );
    assert.strictEqual(resReg.statusCode, 200);
    assert.ok(resReg.body.includes(GENERIC_FORGOT_PASSWORD_MESSAGE));
    assert.strictEqual(sentEmails.length, 1);
    assert.strictEqual(db.tokens.length, 1);

    const urlMatch = sentEmails[0].text.match(/https?:\/\/[^\s]+/);
    assert.ok(urlMatch, 'Reset email must include reset URL');
    const resetUrl = urlMatch[0];
    assert.ok(resetUrl.startsWith('https://alumni.example.edu/reset-password?token='), 'Must use APP_BASE_URL');
    assert.ok(!resetUrl.includes('evil.phishing-attacker.com'), 'Must ignore req.headers.host');
    assert.ok(!sentEmails[0].html.includes('<script>alert(1)</script>'), 'Reset email HTML must escape user name');

    const rawToken = new URL(resetUrl).searchParams.get('token');
    assert.ok(isValidRawTokenFormat(rawToken));
    assert.notStrictEqual(db.tokens[0].token_hash, rawToken, 'Raw token must NEVER be stored in DB');
    assert.strictEqual(db.tokens[0].token_hash, hashResetToken(rawToken), 'DB must store SHA-256 hash');

    // 2b. Unregistered email -> identical generic response, no token/email created
    const resUnknown = mockRes();
    await handlers.requestPasswordReset(
      {
        ip: '10.0.0.2',
        headers: { host: 'evil.phishing-attacker.com' },
        body: { email: 'nobody@alumni.edu.tr' },
        passwordResetCsrfToken: 'csrf-tok'
      },
      resUnknown,
      (e) => { throw e; }
    );
    assert.strictEqual(resUnknown.statusCode, 200);
    assert.ok(resUnknown.body.includes(GENERIC_FORGOT_PASSWORD_MESSAGE));
    assert.strictEqual(sentEmails.length, 1);
    assert.strictEqual(db.tokens.length, 1);

    // 2c. Mail failure on forgot password -> generic response, no secret/token in logs
    const failMailHandlers = createAuthHandlers({
      userModel: { async getUserByEmail() { return db.users.get(10); } },
      passwordResetModel: resetModelAdapter,
      mailService: createMailService({
        env: MOCK_MAIL_ENV,
        transportFactory: () => ({
          async sendMail() {
            throw new Error(`SMTP down ${MOCK_MAIL_ENV.MAIL_USER} ${MOCK_MAIL_ENV.MAIL_PASS}`);
          }
        })
      }),
      rateLimiter: createForgotPasswordRateLimiter({ maxPerIp: 10, maxPerEmail: 10 }),
      env: MOCK_MAIL_ENV,
      logError: (m) => logs.push(m)
    });
    const resMailFail = mockRes();
    await failMailHandlers.requestPasswordReset(
      { ip: '10.0.0.3', body: { email: 'ayse@alumni.edu.tr' }, passwordResetCsrfToken: 'csrf-tok' },
      resMailFail,
      (e) => { throw e; }
    );
    assert.strictEqual(resMailFail.statusCode, 200);
    assert.ok(resMailFail.body.includes(GENERIC_FORGOT_PASSWORD_MESSAGE));
    assert.ok(!resMailFail.body.includes(MOCK_MAIL_ENV.MAIL_USER));
    assert.ok(!resMailFail.body.includes(MOCK_MAIL_ENV.MAIL_PASS));
    // Previous token should have been invalidated when the new token was created
    assert.ok(db.tokens[0].used_at !== null, 'Previous unused token must be invalidated');
    for (const entry of logs) {
      assert.ok(!entry.includes(MOCK_MAIL_ENV.MAIL_USER));
      assert.ok(!entry.includes(MOCK_MAIL_ENV.MAIL_PASS));
      assert.ok(!entry.includes(rawToken), 'Raw token must never be logged');
      assert.ok(!entry.includes(db.tokens[0].token_hash), 'Token hash must never be logged');
    }

    // 2d. Rate limiting blocks excessive requests with 429
    const rlRes1 = mockRes();
    await handlers.requestPasswordReset(
      { ip: '10.0.0.1', body: { email: 'ayse@alumni.edu.tr' }, passwordResetCsrfToken: 'csrf-tok' },
      rlRes1,
      (e) => { throw e; }
    );
    assert.strictEqual(rlRes1.statusCode, 200); // 2nd request for this email (limit = 2)

    const rlRes2 = mockRes();
    await handlers.requestPasswordReset(
      { ip: '10.0.0.1', body: { email: 'ayse@alumni.edu.tr' }, passwordResetCsrfToken: 'csrf-tok' },
      rlRes2,
      (e) => { throw e; }
    );
    assert.strictEqual(rlRes2.statusCode, 429);
    assert.ok(rlRes2.body.includes('Too many password reset requests'));

    // APP_BASE_URL validation & TTL parsing
    assert.strictEqual(resolveAppBaseUrl({ APP_BASE_URL: 'javascript:alert(1)' }), 'http://localhost:3000');
    assert.strictEqual(resolveAppBaseUrl({ APP_BASE_URL: 'https://portal.edu/' }), 'https://portal.edu');
    assert.strictEqual(getTokenTtlMinutes({ PASSWORD_RESET_TOKEN_TTL_MINUTES: '45' }), 45);
    assert.strictEqual(getTokenTtlMinutes({ PASSWORD_RESET_TOKEN_TTL_MINUTES: 'invalid' }), 30);

    console.log('  ✅ 2. Forgot password (enumeration guard, SHA-256 hash, APP_BASE_URL, host-header immunity, rate limit) verified');
  }

  // ==================== 3. RESET PASSWORD & TRANSACTION ROLLBACK ====================
  {
    const db = createMockDb();
    const { rawToken } = await createPasswordResetToken(10, { getPoolFn: db.getPoolFn, ttlMinutes: 30 });

    const resetModelAdapter = {
      findValidResetToken: async (tok) => {
        const hash = isValidRawTokenFormat(tok) ? hashResetToken(tok) : null;
        if (!hash) return null;
        const now = Date.now();
        const found = db.tokens.find((t) => t.token_hash === hash && t.used_at === null && t.expiresAtMs > now);
        return found ? { id: found.id, user_id: found.user_id } : null;
      },
      consumeResetTokenAndUpdatePassword: ({ rawToken: tok, passwordHash }) =>
        consumeResetTokenAndUpdatePassword({
          rawToken: tok,
          passwordHash,
          getPoolFn: db.getPoolFn,
          updatePasswordFn: async (uid, ph, conn) => {
            const [r] = await conn.query('UPDATE users SET password_hash = ? WHERE id = ?', [ph, uid]);
            return r.affectedRows === 1;
          },
          invalidateSessionsFn: async (uid, conn) => {
            const [r] = await conn.query("DELETE FROM sessions WHERE JSON_VALID(data) AND JSON_EXTRACT(data, '$.userId') = ?", [uid]);
            return r.affectedRows;
          }
        })
    };

    const handlers = createAuthHandlers({ passwordResetModel: resetModelAdapter });

    // 3a. Invalid password must return 400 and NOT consume the token
    const resShortPwd = mockRes();
    await handlers.resetPassword(
      { body: { token: rawToken, password: 'short', confirm_password: 'short' }, passwordResetCsrfToken: 'csrf-tok' },
      resShortPwd,
      (e) => { throw e; }
    );
    assert.strictEqual(resShortPwd.statusCode, 400);
    assert.strictEqual(db.tokens[0].used_at, null, 'Invalid password must NOT consume token');

    // 3b. Transaction rollback when session invalidation fails
    db.setFailOnSessionDelete(true);
    let txError = null;
    await handlers.resetPassword(
      {
        body: { token: rawToken, password: 'NewSecurePassword123', confirm_password: 'NewSecurePassword123' },
        passwordResetCsrfToken: 'csrf-tok'
      },
      mockRes(),
      (err) => { txError = err; }
    );
    assert.ok(txError, 'Simulated DB failure must propagate');
    assert.strictEqual(db.tokens[0].used_at, null, 'Rollback must restore token used_at to NULL');
    assert.strictEqual(db.users.get(10).password_hash, 'old_hash', 'Rollback must restore old password_hash');
    assert.strictEqual(db.sessions.filter((s) => s.userId === 10).length, 2, 'Rollback must keep sessions intact');
    assert.ok(db.getStats().rollbackCount >= 1);
    db.setFailOnSessionDelete(false);

    // 3c. Valid token + valid password -> updates scrypt hash, consumes token, invalidates user sessions
    let sessionDestroyed = false;
    const resSuccess = mockRes();
    await handlers.resetPassword(
      {
        body: { token: rawToken, password: 'NewSecurePassword123', confirm_password: 'NewSecurePassword123' },
        passwordResetCsrfToken: 'csrf-tok',
        session: { destroy: (cb) => { sessionDestroyed = true; cb(); } }
      },
      resSuccess,
      (e) => { throw e; }
    );
    assert.strictEqual(resSuccess.redirectStatus, 303);
    assert.strictEqual(resSuccess.redirectUrl, '/login?passwordReset=1');
    assert.strictEqual(sessionDestroyed, true);
    assert.ok(db.tokens[0].used_at !== null, 'Token must be marked used');
    assert.strictEqual(await verifyPassword('NewSecurePassword123', db.users.get(10).password_hash), true);
    assert.strictEqual(db.sessions.filter((s) => s.userId === 10).length, 0, 'User sessions must be invalidated');
    assert.strictEqual(db.sessions.filter((s) => s.userId === 99).length, 1, 'Other users sessions must remain untouched');

    // 3d. Reusing the same token a second time must fail (400)
    const resReuse = mockRes();
    await handlers.resetPassword(
      {
        body: { token: rawToken, password: 'AnotherPassword123', confirm_password: 'AnotherPassword123' },
        passwordResetCsrfToken: 'csrf-tok'
      },
      resReuse,
      (e) => { throw e; }
    );
    assert.strictEqual(resReuse.statusCode, 400);
    assert.ok(resReuse.body.includes('Invalid or Expired Reset Link'));

    // 3e. Expired token must be rejected
    const { rawToken: expiredRaw } = await createPasswordResetToken(10, { getPoolFn: db.getPoolFn, ttlMinutes: 30 });
    db.tokens[db.tokens.length - 1].expiresAtMs = Date.now() - 1000;
    const resExpired = mockRes();
    await handlers.showResetPasswordPage(
      { query: { token: expiredRaw }, passwordResetCsrfToken: 'csrf-tok' },
      resExpired,
      (e) => { throw e; }
    );
    assert.strictEqual(resExpired.statusCode, 400);
    assert.ok(resExpired.body.includes('Invalid or Expired Reset Link'));

    // 3f. Malformed/invalid token rejected
    const resBadTok = mockRes();
    await handlers.showResetPasswordPage(
      { query: { token: 'not-a-valid-hex-token' }, passwordResetCsrfToken: 'csrf-tok' },
      resBadTok,
      (e) => { throw e; }
    );
    assert.strictEqual(resBadTok.statusCode, 400);

    console.log('  ✅ 3. Reset password (valid, invalid, expired, single-use reuse block, scrypt update, session invalidation, rollback) verified');
  }

  // ==================== 4. CSRF & VIEW XSS SECURITY ====================
  {
    // CSRF rejects missing and invalid tokens on POST /forgot-password & /reset-password
    const session = {};
    const getReq = { method: 'GET', headers: { accept: 'text/html' }, session };
    const getRes = mockRes();
    let getNextCalled = false;
    passwordResetCsrfProtection(getReq, getRes, () => { getNextCalled = true; });
    assert.strictEqual(getNextCalled, true);
    const validCsrf = session.passwordResetCsrfToken;
    assert.ok(validCsrf && validCsrf.length >= 32);

    const missingCsrfRes = mockRes();
    let blockedNext = false;
    passwordResetCsrfProtection(
      { method: 'POST', headers: { accept: 'text/html' }, body: {}, session },
      missingCsrfRes,
      () => { blockedNext = true; }
    );
    assert.strictEqual(blockedNext, false);
    assert.strictEqual(missingCsrfRes.statusCode, 403);

    const wrongCsrfRes = mockRes();
    passwordResetCsrfProtection(
      { method: 'POST', headers: { accept: 'text/html' }, body: { _csrf: 'bad-token' }, session },
      wrongCsrfRes,
      () => { blockedNext = true; }
    );
    assert.strictEqual(blockedNext, false);
    assert.strictEqual(wrongCsrfRes.statusCode, 403);

    let okNext = false;
    passwordResetCsrfProtection(
      { method: 'POST', headers: { accept: 'text/html' }, body: { _csrf: validCsrf }, session },
      mockRes(),
      () => { okNext = true; }
    );
    assert.strictEqual(okNext, true);

    // Views render Forgot Password link on Login, CSRF hidden input, and escape XSS
    const loginHtml = renderLoginPage();
    assert.ok(loginHtml.includes('href="/forgot-password"'));
    assert.ok(loginHtml.includes('Forgot your password?'));

    const forgotHtml = renderForgotPasswordPage({
      values: { email: '"><script>alert(1)</script>' },
      csrfToken: validCsrf
    });
    assert.ok(forgotHtml.includes(`name="_csrf" value="${validCsrf}"`));
    assert.ok(!forgotHtml.includes('<script>alert(1)</script>'));

    const resetHtml = renderResetPasswordPage({
      token: '"><img src=x onerror=alert(1)>',
      csrfToken: validCsrf
    });
    assert.ok(resetHtml.includes(`name="_csrf" value="${validCsrf}"`));
    assert.ok(!resetHtml.includes('<img src=x onerror=alert(1)>'));

    console.log('  ✅ 4. CSRF protection, Login link & view XSS escaping verified');
  }

  // ==================== 5. TOKEN LOG REDACTION (loggerMiddleware & errorLogger) ====================
  {
    const SECRET = 'SUPER_SECRET_RESET_TOKEN_987654321';
    const ENCODED_SECRET = encodeURIComponent(`${SECRET}/+=`);

    // Direct sanitizeUrlForLog checks across parameter positions & URL-encoding
    assert.strictEqual(
      sanitizeUrlForLog(`/reset-password?token=${SECRET}`),
      '/reset-password?token=[REDACTED]'
    );
    assert.strictEqual(
      sanitizeUrlForLog(`/reset-password?other=value&token=${SECRET}`),
      '/reset-password?other=value&token=[REDACTED]'
    );
    assert.strictEqual(
      sanitizeUrlForLog(`/reset-password?token=${ENCODED_SECRET}`),
      '/reset-password?token=[REDACTED]'
    );
    assert.strictEqual(
      sanitizeUrlForLog(`/reset-password?a=1&token=${SECRET}&b=2#form`),
      '/reset-password?a=1&token=[REDACTED]&b=2#form'
    );

    // Normal URLs remain completely unchanged
    assert.strictEqual(sanitizeUrlForLog('/api/health'), '/api/health');
    assert.strictEqual(sanitizeUrlForLog('/register?registered=1'), '/register?registered=1');
    assert.strictEqual(sanitizeUrlForLog('/login?authRequired=1&next=/profile'), '/login?authRequired=1&next=/profile');

    // loggerMiddleware captures redacted output and does NOT mutate req.originalUrl
    const capturedTerminalLogs = [];
    const origConsoleLog = console.log;
    console.log = (...args) => capturedTerminalLogs.push(args.join(' '));
    try {
      const testUrls = [
        `/reset-password?token=${SECRET}`,
        `/reset-password?other=value&token=${SECRET}`,
        `/reset-password?token=${ENCODED_SECRET}`,
        `/reset-password?foo=bar&token=${SECRET}&page=1`,
        '/api/health'
      ];

      for (const rawUrl of testUrls) {
        let finishCb = null;
        const req = { method: 'GET', originalUrl: rawUrl, url: rawUrl };
        const res = {
          statusCode: 200,
          on(event, cb) {
            if (event === 'finish') finishCb = cb;
          }
        };
        let nextCalled = false;
        loggerMiddleware(req, res, () => { nextCalled = true; });
        assert.strictEqual(nextCalled, true);
        assert.ok(typeof finishCb === 'function');
        finishCb();
        // Original req URL must NOT be mutated
        assert.strictEqual(req.originalUrl, rawUrl);
        assert.strictEqual(req.url, rawUrl);
      }
    } finally {
      console.log = origConsoleLog;
    }

    assert.strictEqual(capturedTerminalLogs.length, 5);
    assert.ok(capturedTerminalLogs[0].includes('GET /reset-password?token=[REDACTED] 200'));
    assert.ok(capturedTerminalLogs[1].includes('GET /reset-password?other=value&token=[REDACTED] 200'));
    assert.ok(capturedTerminalLogs[2].includes('GET /reset-password?token=[REDACTED] 200'));
    assert.ok(capturedTerminalLogs[3].includes('GET /reset-password?foo=bar&token=[REDACTED]&page=1 200'));
    assert.ok(capturedTerminalLogs[4].includes('GET /api/health 200'));
    for (const line of capturedTerminalLogs) {
      assert.ok(!line.includes(SECRET), 'SECRET token leaked in loggerMiddleware output');
      assert.ok(!line.includes(ENCODED_SECRET), 'URL-encoded SECRET leaked in loggerMiddleware output');
    }

    // errorLogger redacts token in both error entries and 404 entries without mutating req
    const errReq = {
      method: 'GET',
      originalUrl: `/reset-password?other=value&token=${SECRET}`,
      url: `/reset-password?other=value&token=${SECRET}`
    };
    const errorEntry = formatErrorLogEntry(new Error('Database error'), errReq);
    const notFoundEntry = formatNotFoundLogEntry(errReq);

    assert.ok(errorEntry.includes('GET /reset-password?other=value&token=[REDACTED]'));
    assert.ok(!errorEntry.includes(SECRET), 'SECRET token leaked in error log entry');
    assert.ok(notFoundEntry.includes('GET /reset-password?other=value&token=[REDACTED] 404'));
    assert.ok(!notFoundEntry.includes(SECRET), 'SECRET token leaked in 404 log entry');
    assert.strictEqual(errReq.originalUrl, `/reset-password?other=value&token=${SECRET}`);

    console.log('  ✅ 5. Password reset token log redaction (loggerMiddleware & errorLogger) verified');
  }

  console.log('\n🎉 ALL TASK 5 REGISTER & RESET PASSWORD MAIL UNIT TESTS PASSED! 🎉\n');
}

runTests().catch((err) => {
  console.error('\n❌ Task 5 unit tests failed:', err);
  process.exit(1);
});
