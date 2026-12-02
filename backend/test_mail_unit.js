const assert = require('assert');
const {
  getMailConfig,
  getMailConfigurationStatus,
  isMailConfigured
} = require('./src/config/mail');
const {
  createMailService,
  escapeHtml,
  isValidEmailAddress
} = require('./src/services/mailService');

const MOCK_ENV = {
  MAIL_HOST: 'sandbox.smtp.mailtrap.io',
  MAIL_PORT: '2525',
  MAIL_USER: 'mock_sandbox_user_12345',
  MAIL_PASS: 'mock_sandbox_secret_98765',
  MAIL_FROM: 'Alumni Tracking System <no-reply@alumni.local>',
  MAIL_SECURE: 'false'
};

async function assertRejectsWithCode(fn, expectedCode) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `Expected error with code ${expectedCode}, but call succeeded`);
  assert.strictEqual(
    caught.code,
    expectedCode,
    `Expected error code ${expectedCode}, got ${caught.code} (${caught.message})`
  );
  return caught;
}

async function runMailUnitTests() {
  console.log('\n🧪 Running Offline Mailtrap / Nodemailer Unit Tests (No Real SMTP)...\n');

  // 1. Missing SMTP configuration (safe startup + MAIL_NOT_CONFIGURED)
  {
    const emptyEnv = {};
    const status = getMailConfigurationStatus(emptyEnv);
    assert.strictEqual(status.configured, false);
    assert.strictEqual(isMailConfigured(emptyEnv), false);
    assert.strictEqual(status.provider, 'mailtrap');
    assert.strictEqual(status.hasAuthUser, false);
    assert.strictEqual(status.hasAuthPass, false);
    assert.deepStrictEqual(status.missingFields, [
      'MAIL_HOST',
      'MAIL_PORT',
      'MAIL_USER',
      'MAIL_PASS',
      'MAIL_FROM'
    ]);

    const service = createMailService({
      env: emptyEnv,
      transportFactory: () => {
        throw new Error('Transport must not be created when SMTP is not configured');
      }
    });

    const sendErr = await assertRejectsWithCode(
      () => service.sendEmail({ to: 'alumni@example.com', subject: 'Hello', text: 'Body' }),
      'MAIL_NOT_CONFIGURED'
    );
    assert.strictEqual(sendErr.statusCode, 503);
    assert.ok(Array.isArray(sendErr.missingFields) && sendErr.missingFields.length === 5);

    await assertRejectsWithCode(
      () => service.verifyMailConnection(),
      'MAIL_NOT_CONFIGURED'
    );

    await assertRejectsWithCode(
      () => service.sendTestEmail({ to: 'alumni@example.com' }),
      'MAIL_NOT_CONFIGURED'
    );
    console.log('  ✅ 1. Missing SMTP config handled safely (MAIL_NOT_CONFIGURED)');
  }

  // 2. Invalid port validation
  {
    for (const badPort of ['not-a-number', '0', '-25', '65536', '2525abc']) {
      const badEnv = { ...MOCK_ENV, MAIL_PORT: badPort };
      const status = getMailConfigurationStatus(badEnv);
      assert.strictEqual(status.configured, false, `Port ${badPort} must be rejected`);
      assert.strictEqual(status.port, null);
      assert.ok(status.invalidFields.includes('MAIL_PORT'));

      const service = createMailService({ env: badEnv });
      const err = await assertRejectsWithCode(
        () => service.sendEmail({ to: 'alumni@example.com', subject: 'Hi', text: 'Test' }),
        'MAIL_INVALID_CONFIG'
      );
      assert.ok(err.invalidFields.includes('MAIL_PORT'));
    }

    // Default MAIL_SECURE inference for port 465 vs 2525
    assert.strictEqual(getMailConfig({ ...MOCK_ENV, MAIL_SECURE: '', MAIL_PORT: '465' }).secure, true);
    assert.strictEqual(getMailConfig({ ...MOCK_ENV, MAIL_SECURE: '', MAIL_PORT: '2525' }).secure, false);
    console.log('  ✅ 2. Invalid MAIL_PORT values rejected & MAIL_SECURE defaults verified');
  }

  // 3. Invalid recipient email validation
  {
    const service = createMailService({
      env: MOCK_ENV,
      transportFactory: () => {
        throw new Error('Transport must not be called on invalid recipient');
      }
    });

    for (const badRecipient of ['', '   ', 'plainaddress', 'a@b', 'a@b.com\r\nBcc:evil@x.com', null]) {
      assert.strictEqual(isValidEmailAddress(badRecipient), false);
      await assertRejectsWithCode(
        () => service.sendEmail({ to: badRecipient, subject: 'Valid', text: 'Valid body' }),
        'MAIL_VALIDATION_ERROR'
      );
    }
    console.log('  ✅ 3. Invalid recipient addresses rejected (including CRLF header injection)');
  }

  // 4. Empty subject and message content validation
  {
    const service = createMailService({
      env: MOCK_ENV,
      transportFactory: () => {
        throw new Error('Transport must not be called on invalid payload');
      }
    });

    await assertRejectsWithCode(
      () => service.sendEmail({ to: 'alumni@example.com', subject: '   ', text: 'Body' }),
      'MAIL_VALIDATION_ERROR'
    );
    await assertRejectsWithCode(
      () => service.sendEmail({ to: 'alumni@example.com', subject: 'Line1\nLine2', text: 'Body' }),
      'MAIL_VALIDATION_ERROR'
    );
    await assertRejectsWithCode(
      () => service.sendEmail({ to: 'alumni@example.com', subject: 'Valid Subject', text: '   ', html: '' }),
      'MAIL_VALIDATION_ERROR'
    );
    console.log('  ✅ 4. Empty subject, multiline subject, and empty message body rejected');
  }

  // 5. sendEmail success & failure with mock transport
  {
    let capturedTransportOptions = null;
    let capturedMailOptions = null;

    const successService = createMailService({
      env: MOCK_ENV,
      transportFactory: (opts) => {
        capturedTransportOptions = opts;
        return {
          async sendMail(mailOpts) {
            capturedMailOptions = mailOpts;
            return {
              messageId: '<mock-msg-001@mailtrap.local>',
              accepted: [mailOpts.to],
              rejected: []
            };
          }
        };
      }
    });

    const result = await successService.sendEmail({
      to: 'student@example.com',
      subject: 'Welcome to Alumni Portal',
      text: 'Hello from Alumni Tracking System',
      html: '<p>Hello from Alumni Tracking System</p>'
    });

    assert.strictEqual(capturedTransportOptions.host, MOCK_ENV.MAIL_HOST);
    assert.strictEqual(capturedTransportOptions.port, 2525);
    assert.strictEqual(capturedTransportOptions.secure, false);
    assert.strictEqual(capturedTransportOptions.auth.user, MOCK_ENV.MAIL_USER);
    assert.strictEqual(capturedTransportOptions.auth.pass, MOCK_ENV.MAIL_PASS);

    assert.strictEqual(capturedMailOptions.from, MOCK_ENV.MAIL_FROM);
    assert.strictEqual(capturedMailOptions.to, 'student@example.com');
    assert.strictEqual(capturedMailOptions.subject, 'Welcome to Alumni Portal');

    assert.strictEqual(result.success, true);
    assert.strictEqual(result.provider, 'mailtrap');
    assert.strictEqual(result.messageId, '<mock-msg-001@mailtrap.local>');
    assert.deepStrictEqual(result.accepted, ['student@example.com']);
    assert.deepStrictEqual(result.rejected, []);

    const failingService = createMailService({
      env: MOCK_ENV,
      transportFactory: () => ({
        async sendMail() {
          throw new Error(
            `535 Authentication failed for ${MOCK_ENV.MAIL_USER} using ${MOCK_ENV.MAIL_PASS}`
          );
        }
      })
    });

    const sendFailErr = await assertRejectsWithCode(
      () => failingService.sendEmail({ to: 'student@example.com', subject: 'Hi', text: 'Body' }),
      'MAIL_SEND_FAILED'
    );
    assert.strictEqual(sendFailErr.statusCode, 502);
    assert.ok(!sendFailErr.message.includes(MOCK_ENV.MAIL_USER), 'MAIL_USER leaked in sendEmail error');
    assert.ok(!sendFailErr.message.includes(MOCK_ENV.MAIL_PASS), 'MAIL_PASS leaked in sendEmail error');
    console.log('  ✅ 5. sendEmail success and sanitized failure verified');
  }

  // 6. sendTestEmail + HTML XSS escaping (Task 4 Admin Panel ready)
  {
    let sentMail = null;
    const service = createMailService({
      env: MOCK_ENV,
      transportFactory: () => ({
        async sendMail(mailOpts) {
          sentMail = mailOpts;
          return {
            messageId: '<test-email-002@mailtrap.local>',
            accepted: [mailOpts.to],
            rejected: []
          };
        }
      })
    });

    const xssRequester = '<script>alert("admin")</script>';
    const xssNote = '<img src=x onerror=alert(1)>';
    const res = await service.sendTestEmail({
      to: 'admin@example.com',
      requestedBy: xssRequester,
      message: xssNote
    });

    assert.strictEqual(res.success, true);
    assert.strictEqual(sentMail.to, 'admin@example.com');
    assert.strictEqual(sentMail.subject, 'Alumni Tracking System - Mailtrap Test Email');
    assert.ok(sentMail.text.includes('Alumni Tracking System'));
    assert.ok(!sentMail.html.includes('<script>'), 'HTML output must escape script tags');
    assert.ok(!sentMail.html.includes('<img src=x'), 'HTML output must escape img tags');
    assert.ok(sentMail.html.includes(escapeHtml(xssRequester)));
    assert.ok(sentMail.html.includes(escapeHtml(xssNote)));
    console.log('  ✅ 6. sendTestEmail verified with HTML XSS escaping');
  }

  // 7. verifyMailConnection success & failure
  {
    const okService = createMailService({
      env: MOCK_ENV,
      transportFactory: () => ({
        async verify() {
          return true;
        }
      })
    });

    const verifyRes = await okService.verifyMailConnection();
    assert.strictEqual(verifyRes.success, true);
    assert.strictEqual(verifyRes.provider, 'mailtrap');
    assert.strictEqual(verifyRes.host, MOCK_ENV.MAIL_HOST);
    assert.strictEqual(verifyRes.port, 2525);
    assert.strictEqual(verifyRes.secure, false);

    const failService = createMailService({
      env: MOCK_ENV,
      transportFactory: () => ({
        async verify() {
          throw new Error(
            `Connection refused for user=${MOCK_ENV.MAIL_USER} pass=${MOCK_ENV.MAIL_PASS}`
          );
        }
      })
    });

    const verifyErr = await assertRejectsWithCode(
      () => failService.verifyMailConnection(),
      'MAIL_VERIFY_FAILED'
    );
    assert.strictEqual(verifyErr.statusCode, 502);
    assert.ok(!verifyErr.message.includes(MOCK_ENV.MAIL_USER), 'MAIL_USER leaked in verify error');
    assert.ok(!verifyErr.message.includes(MOCK_ENV.MAIL_PASS), 'MAIL_PASS leaked in verify error');
    console.log('  ✅ 7. verifyMailConnection success and sanitized failure verified');
  }

  // 8. Secret non-leakage check across getMailStatus and results
  {
    const service = createMailService({
      env: MOCK_ENV,
      transportFactory: () => ({
        async sendMail(mailOpts) {
          return { messageId: '<safe-003@mailtrap.local>', accepted: [mailOpts.to], rejected: [] };
        },
        async verify() {
          return true;
        }
      })
    });

    const statusJson = JSON.stringify(service.getMailStatus());
    const sendJson = JSON.stringify(await service.sendEmail({
      to: 'user@example.com',
      subject: 'Safety check',
      text: 'Checking secret redaction'
    }));
    const verifyJson = JSON.stringify(await service.verifyMailConnection());

    for (const serialized of [statusJson, sendJson, verifyJson]) {
      assert.ok(!serialized.includes(MOCK_ENV.MAIL_USER), 'MAIL_USER must never appear in serialized output');
      assert.ok(!serialized.includes(MOCK_ENV.MAIL_PASS), 'MAIL_PASS must never appear in serialized output');
    }
    console.log('  ✅ 8. Zero secret leakage verified across status, send, verify, and errors');
  }

  console.log('\n🎉 All offline Mailtrap / Nodemailer unit tests passed!\n');
}

runMailUnitTests().catch((err) => {
  console.error('\n❌ Mail unit tests failed:', err);
  process.exit(1);
});
