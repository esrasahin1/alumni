const assert = require('assert');
const { isMailtrapSandboxHost, getMailConfigurationStatus } = require('./src/config/mail');
const { createMailService } = require('./src/services/mailService');
const { requireAuth } = require('./src/middlewares/requireAuthMiddleware');
const { requireAdmin } = require('./src/middlewares/requireAdminMiddleware');
const { adminCsrfProtection } = require('./src/middlewares/adminCsrfMiddleware');
const {
  ADMIN_MAIL_TEST_RECIPIENT,
  createAdminMailHandlers
} = require('./src/controllers/adminController');
const { renderAdminDashboard, renderAdminMailTestPage } = require('./src/views/adminView');

const SANDBOX_ENV = {
  MAIL_HOST: 'sandbox.smtp.mailtrap.io',
  MAIL_PORT: '2525',
  MAIL_USER: 'secret_mailtrap_user_xyz',
  MAIL_PASS: 'secret_mailtrap_pass_999',
  MAIL_FROM: 'Alumni Tracking System <no-reply@alumni.local>',
  MAIL_SECURE: 'false'
};

const ADMIN_USER = {
  id: 1,
  name: 'Admin User',
  email: 'admin@alumni.local',
  role: 'alumni',
  auth_role: 'admin'
};

const STANDARD_USER = {
  id: 2,
  name: 'Student User',
  email: 'student@alumni.local',
  role: 'student',
  auth_role: 'user'
};

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    locals: {},
    body: null,
    redirectUrl: null,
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
    redirect(u) {
      this.redirectUrl = u;
      return this;
    }
  };
}

async function runAdminPipeline(req, res, handler) {
  let stepError = null;
  let reachedHandler = false;

  await new Promise((resolve) => {
    requireAuth(req, res, (err1) => {
      if (err1) {
        stepError = err1;
        return resolve();
      }
      requireAdmin(req, res, (err2) => {
        if (err2) {
          stepError = err2;
          return resolve();
        }
        adminCsrfProtection(req, res, async (err3) => {
          if (err3) {
            stepError = err3;
            return resolve();
          }
          reachedHandler = true;
          try {
            await handler(req, res, (err4) => {
              if (err4) stepError = err4;
            });
          } catch (e) {
            stepError = e;
          }
          return resolve();
        });
      });
    });

    // If middleware terminated the response without calling next
    if (res.body !== null || res.redirectUrl !== null) {
      resolve();
    }
  });

  if (stepError) {
    throw stepError;
  }
  return { reachedHandler };
}

async function runTests() {
  console.log('\n🧪 Running Offline Admin Panel Mail Test Unit Tests (No Real SMTP)...\n');

  // A. Authorization (Guest, Non-Admin, Admin)
  {
    const mockMailSvc = createMailService({ env: SANDBOX_ENV });
    const { showMailTestPage } = createAdminMailHandlers(mockMailSvc);

    // Guest blocked
    const guestRes = mockRes();
    const guestRun = await runAdminPipeline(
      { method: 'GET', originalUrl: '/admin/mail-test', headers: { accept: 'text/html' }, user: null, session: {} },
      guestRes,
      showMailTestPage
    );
    assert.strictEqual(guestRun.reachedHandler, false);
    assert.strictEqual(guestRes.redirectUrl, '/login?authRequired=1');

    // Non-admin blocked
    const userRes = mockRes();
    const userRun = await runAdminPipeline(
      { method: 'GET', originalUrl: '/admin/mail-test', headers: { accept: 'text/html' }, user: STANDARD_USER, session: {} },
      userRes,
      showMailTestPage
    );
    assert.strictEqual(userRun.reachedHandler, false);
    assert.strictEqual(userRes.statusCode, 403);

    // Admin allowed
    const adminSession = {};
    const adminRes = mockRes();
    const adminRun = await runAdminPipeline(
      { method: 'GET', originalUrl: '/admin/mail-test', headers: { accept: 'text/html' }, user: ADMIN_USER, session: adminSession },
      adminRes,
      showMailTestPage
    );
    assert.strictEqual(adminRun.reachedHandler, true);
    assert.strictEqual(adminRes.statusCode, 200);
    assert.ok(adminRes.body.includes('Mailtrap Email Sandbox Status'));
    assert.ok(adminRes.body.includes(`value="${adminSession.adminCsrfToken}"`));
    console.log('  ✅ A. Authorization verified (Guest 302, Non-Admin 403, Admin 200)');
  }

  // B. CSRF Protection
  {
    let sendCalled = false;
    const mockMailSvc = createMailService({
      env: SANDBOX_ENV,
      transportFactory: () => ({
        async sendMail(mailOpts) {
          sendCalled = true;
          return { messageId: '<csrf-ok@alumni.local>', accepted: [mailOpts.to], rejected: [] };
        }
      })
    });
    const { showMailTestPage, sendAdminTestEmail } = createAdminMailHandlers(mockMailSvc);

    // Obtain valid session CSRF token via GET
    const session = {};
    await runAdminPipeline(
      { method: 'GET', originalUrl: '/admin/mail-test', headers: { accept: 'text/html' }, user: ADMIN_USER, session },
      mockRes(),
      showMailTestPage
    );
    const validToken = session.adminCsrfToken;
    assert.ok(validToken && validToken.length >= 32);

    // Missing CSRF token -> 403, mail service NOT called
    const missingRes = mockRes();
    const missingRun = await runAdminPipeline(
      { method: 'POST', originalUrl: '/admin/mail-test', headers: { accept: 'text/html' }, body: {}, user: ADMIN_USER, session },
      missingRes,
      sendAdminTestEmail
    );
    assert.strictEqual(missingRun.reachedHandler, false);
    assert.strictEqual(missingRes.statusCode, 403);
    assert.strictEqual(sendCalled, false);

    // Invalid CSRF token -> 403, mail service NOT called
    const badRes = mockRes();
    const badRun = await runAdminPipeline(
      { method: 'POST', originalUrl: '/admin/mail-test', headers: { accept: 'text/html' }, body: { _csrf: 'wrong-token' }, user: ADMIN_USER, session },
      badRes,
      sendAdminTestEmail
    );
    assert.strictEqual(badRun.reachedHandler, false);
    assert.strictEqual(badRes.statusCode, 403);
    assert.strictEqual(sendCalled, false);

    // Valid CSRF token -> handler runs and succeeds
    const okRes = mockRes();
    const okRun = await runAdminPipeline(
      { method: 'POST', originalUrl: '/admin/mail-test', headers: { accept: 'text/html' }, body: { _csrf: validToken }, user: ADMIN_USER, session },
      okRes,
      sendAdminTestEmail
    );
    assert.strictEqual(okRun.reachedHandler, true);
    assert.strictEqual(okRes.statusCode, 200);
    assert.strictEqual(sendCalled, true);
    console.log('  ✅ B. CSRF protection verified (missing 403, invalid 403, valid 200)');
  }

  // C. Mailtrap Sandbox Host Guard
  {
    assert.strictEqual(isMailtrapSandboxHost('sandbox.smtp.mailtrap.io'), true);
    assert.strictEqual(isMailtrapSandboxHost('  SANDBOX.SMTP.MAILTRAP.IO  '), true);

    const forbiddenHosts = [
      'smtp.gmail.com',
      'live.smtp.mailtrap.io',
      'mailtrap.io',
      'sandbox.smtp.mailtrap.io.evil.com',
      'sub.sandbox.smtp.mailtrap.io',
      'fake-sandbox.smtp.mailtrap.io',
      '',
      null,
      undefined
    ];

    for (const badHost of forbiddenHosts) {
      assert.strictEqual(isMailtrapSandboxHost(badHost), false, `Host "${badHost}" must be rejected`);
    }

    // Non-sandbox host in controller must return 403 and NEVER call sendTestEmail
    let sendCalledOnBadHost = false;
    const nonSandboxSvc = createMailService({
      env: { ...SANDBOX_ENV, MAIL_HOST: 'smtp.gmail.com' },
      transportFactory: () => ({
        async sendMail() {
          sendCalledOnBadHost = true;
          return { messageId: '<should-never-happen>' };
        }
      })
    });
    assert.strictEqual(getMailConfigurationStatus({ ...SANDBOX_ENV, MAIL_HOST: 'smtp.gmail.com' }).isSandboxHost, false);

    const { sendAdminTestEmail } = createAdminMailHandlers(nonSandboxSvc);
    const res = mockRes();
    await sendAdminTestEmail(
      { user: ADMIN_USER, adminCsrfToken: 'tok', body: {} },
      res
    );
    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(sendCalledOnBadHost, false);
    assert.ok(res.body.includes('sandbox.smtp.mailtrap.io'));
    console.log('  ✅ C. Sandbox host guard verified (strictly sandbox.smtp.mailtrap.io only)');
  }

  // D. Mail Operations (missing config, success + Message ID + fixed recipient, failure no-crash)
  {
    // 1) Missing SMTP config
    let calledWhenMissing = false;
    const missingSvc = createMailService({
      env: {},
      transportFactory: () => ({
        async sendMail() {
          calledWhenMissing = true;
          return {};
        }
      })
    });
    const missingHandlers = createAdminMailHandlers(missingSvc);
    const missingRes = mockRes();
    await missingHandlers.sendAdminTestEmail(
      { user: ADMIN_USER, adminCsrfToken: 'tok', body: {} },
      missingRes
    );
    assert.strictEqual(missingRes.statusCode, 503);
    assert.strictEqual(calledWhenMissing, false);
    assert.ok(missingRes.body.includes('not configured'));

    // 2) Success + Message ID + server-locked fixed recipient (ignores req.body.to)
    let capturedRecipient = null;
    const okSvc = createMailService({
      env: SANDBOX_ENV,
      transportFactory: () => ({
        async sendMail(mailOpts) {
          capturedRecipient = mailOpts.to;
          return {
            messageId: '<admin-sandbox-test-123@alumni.local>',
            accepted: [mailOpts.to],
            rejected: []
          };
        }
      })
    });
    const okHandlers = createAdminMailHandlers(okSvc);
    const okRes = mockRes();
    await okHandlers.sendAdminTestEmail(
      {
        user: ADMIN_USER,
        adminCsrfToken: 'tok',
        body: { to: 'real-victim@external-domain.com' }
      },
      okRes
    );
    assert.strictEqual(okRes.statusCode, 200);
    assert.strictEqual(capturedRecipient, ADMIN_MAIL_TEST_RECIPIENT);
    assert.strictEqual(capturedRecipient, 'sandbox-test@example.com');
    assert.ok(okRes.body.includes('Test email sent to Mailtrap Email Sandbox successfully.'));
    assert.ok(okRes.body.includes('&lt;admin-sandbox-test-123@alumni.local&gt;'));

    // 3) Transport failure does not crash app and redacts secrets
    const failSvc = createMailService({
      env: SANDBOX_ENV,
      transportFactory: () => ({
        async sendMail() {
          throw new Error(
            `SMTP rejected credentials ${SANDBOX_ENV.MAIL_USER}:${SANDBOX_ENV.MAIL_PASS}`
          );
        }
      })
    });
    const failHandlers = createAdminMailHandlers(failSvc);
    const failRes = mockRes();
    await failHandlers.sendAdminTestEmail(
      { user: ADMIN_USER, adminCsrfToken: 'tok', body: {} },
      failRes
    );
    assert.strictEqual(failRes.statusCode, 502);
    assert.ok(failRes.body.includes('Failed to send email'));
    assert.ok(!failRes.body.includes(SANDBOX_ENV.MAIL_USER), 'MAIL_USER leaked in error HTML');
    assert.ok(!failRes.body.includes(SANDBOX_ENV.MAIL_PASS), 'MAIL_PASS leaked in error HTML');
    console.log('  ✅ D. Mail operations verified (missing 503, success + Message ID + fixed recipient, failure 502)');
  }

  // E. XSS Escaping, Secret Non-Leakage & Read-Only Form Invariants
  {
    const xssStatus = {
      provider: 'mailtrap',
      configured: true,
      host: 'sandbox.smtp.mailtrap.io',
      isSandboxHost: true,
      port: 2525,
      secure: false,
      from: '<script>alert("from")</script>',
      hasAuthUser: true,
      hasAuthPass: true,
      missingFields: [],
      invalidFields: []
    };

    const html = renderAdminMailTestPage({
      mailStatus: xssStatus,
      testRecipient: ADMIN_MAIL_TEST_RECIPIENT,
      successMessage: '<img src=x onerror=alert(1)>',
      messageId: '<msg-id-"xss">@alumni.local',
      currentUser: { ...ADMIN_USER, name: '<b>Admin</b>' },
      csrfToken: 'sample-csrf-token-value'
    });

    assert.ok(!html.includes('<script>alert("from")</script>'), 'MAIL_FROM must be XSS-escaped');
    assert.ok(!html.includes('<img src=x onerror=alert(1)>'), 'Alert messages must be XSS-escaped');
    assert.ok(!html.includes(SANDBOX_ENV.MAIL_USER), 'MAIL_USER must never appear in HTML');
    assert.ok(!html.includes(SANDBOX_ENV.MAIL_PASS), 'MAIL_PASS must never appear in HTML');
    assert.ok(html.includes('sandbox-test@example.com'));
    assert.ok(html.includes('name="_csrf"'));

    // Ensure NO editable inputs for recipient or SMTP settings exist
    const inputTags = html.match(/<input\b[^>]*>/gi) || [];
    assert.strictEqual(inputTags.length, 1, `Expected only 1 hidden _csrf input, found ${inputTags.length}`);
    assert.ok(inputTags[0].includes('type="hidden"') && inputTags[0].includes('name="_csrf"'));

    // Dashboard includes Mail Test tab and Quick Operations shortcut
    const dashHtml = renderAdminDashboard({ counts: {}, currentUser: ADMIN_USER });
    assert.ok(dashHtml.includes('href="/admin/mail-test"'));
    console.log('  ✅ E. XSS escaping, zero secret leakage & read-only form invariants verified');
  }

  console.log('\n🎉 ALL ADMIN PANEL MAIL TEST UNIT TESTS PASSED! 🎉\n');
}

runTests().catch((err) => {
  console.error('\n❌ Admin Mail Test unit tests failed:', err);
  process.exit(1);
});
