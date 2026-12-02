const nodemailer = require('nodemailer');
const {
  MAIL_PROVIDER,
  getMailConfig,
  getMailConfigurationStatus,
  redactSecrets
} = require('../config/mail');

const EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const MAX_EMAIL_LENGTH = 254;
const MAX_SUBJECT_LENGTH = 255;

/**
 * Escapes HTML special characters to prevent XSS in generated email markup.
 *
 * @param {*} value
 * @returns {string}
 */
function escapeHtml(value) {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Creates a structured mail error with code and HTTP-friendly statusCode.
 *
 * @param {string} code
 * @param {string} message
 * @param {number} statusCode
 * @param {Object} [details]
 * @returns {Error}
 */
function createMailError(code, message, statusCode = 500, details = {}) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  if (details && typeof details === 'object') {
    Object.assign(err, details);
  }
  return err;
}

/**
 * Validates a single email address string and guards against CRLF header injection.
 *
 * @param {*} email
 * @returns {boolean}
 */
function isValidEmailAddress(email) {
  if (typeof email !== 'string') {
    return false;
  }
  const trimmed = email.trim();
  if (!trimmed || trimmed.length > MAX_EMAIL_LENGTH) {
    return false;
  }
  if (/[\r\n]/.test(trimmed)) {
    return false;
  }
  return EMAIL_PATTERN.test(trimmed);
}

/**
 * Normalizes and validates recipient address(es).
 *
 * @param {string|string[]} to
 * @returns {string}
 */
function validateRecipients(to) {
  const list = Array.isArray(to) ? to : [to];
  if (list.length === 0) {
    throw createMailError(
      'MAIL_VALIDATION_ERROR',
      'At least one valid recipient email address is required.',
      400
    );
  }

  const normalized = [];
  for (const recipient of list) {
    if (!isValidEmailAddress(recipient)) {
      throw createMailError(
        'MAIL_VALIDATION_ERROR',
        'Recipient email address is invalid.',
        400
      );
    }
    normalized.push(recipient.trim());
  }

  return normalized.join(', ');
}

/**
 * Validates subject and message body (text and/or html).
 *
 * @param {Object} payload
 * @returns {{ to: string, subject: string, text?: string, html?: string, from?: string, replyTo?: string }}
 */
function validateEmailPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw createMailError(
      'MAIL_VALIDATION_ERROR',
      'Email payload must be an object.',
      400
    );
  }

  const to = validateRecipients(payload.to);

  const subject = typeof payload.subject === 'string' ? payload.subject.trim() : '';
  if (!subject || subject.length > MAX_SUBJECT_LENGTH || /[\r\n]/.test(subject)) {
    throw createMailError(
      'MAIL_VALIDATION_ERROR',
      'Email subject is required and must be a single line up to 255 characters.',
      400
    );
  }

  const text = typeof payload.text === 'string' ? payload.text.trim() : '';
  const html = typeof payload.html === 'string' ? payload.html.trim() : '';
  if (!text && !html) {
    throw createMailError(
      'MAIL_VALIDATION_ERROR',
      'Email message content (text or html) is required.',
      400
    );
  }

  const validated = { to, subject };
  if (text) validated.text = text;
  if (html) validated.html = html;

  if (payload.from !== undefined && payload.from !== null && String(payload.from).trim() !== '') {
    const customFrom = String(payload.from).trim();
    if (/[\r\n]/.test(customFrom)) {
      throw createMailError(
        'MAIL_VALIDATION_ERROR',
        'Sender address contains invalid characters.',
        400
      );
    }
    validated.from = customFrom;
  }

  if (payload.replyTo !== undefined && payload.replyTo !== null && String(payload.replyTo).trim() !== '') {
    if (!isValidEmailAddress(payload.replyTo)) {
      throw createMailError(
        'MAIL_VALIDATION_ERROR',
        'Reply-To email address is invalid.',
        400
      );
    }
    validated.replyTo = payload.replyTo.trim();
  }

  return validated;
}

/**
 * Factory creating a reusable Mailtrap/Nodemailer email service.
 * Supports dependency injection of `nodemailerLib`, `env`, and `transportFactory`
 * so automated tests never open real SMTP connections.
 *
 * @param {Object} [options={}]
 * @returns {Object}
 */
function createMailService(options = {}) {
  const nodemailerLib = options.nodemailerLib || nodemailer;
  const getEnv = typeof options.env === 'function'
    ? options.env
    : () => (options.env || process.env);
  const transportFactory = typeof options.transportFactory === 'function'
    ? options.transportFactory
    : null;

  function resolveValidatedConfig() {
    const config = getMailConfig(getEnv());
    if (!config.configured) {
      if (config.missingFields.length > 0) {
        throw createMailError(
          'MAIL_NOT_CONFIGURED',
          `Mail service is not configured. Missing environment variables: ${config.missingFields.join(', ')}.`,
          503,
          {
            missingFields: [...config.missingFields],
            invalidFields: [...config.invalidFields]
          }
        );
      }

      throw createMailError(
        'MAIL_INVALID_CONFIG',
        `Mail service configuration is invalid: ${config.invalidFields.join(', ')}.`,
        503,
        {
          missingFields: [],
          invalidFields: [...config.invalidFields]
        }
      );
    }
    return config;
  }

  function buildTransport(config) {
    const transportOptions = {
      host: config.host,
      port: config.port,
      secure: config.secure,
      auth: {
        user: config.user,
        pass: config.pass
      }
    };

    if (transportFactory) {
      return transportFactory(transportOptions);
    }

    return nodemailerLib.createTransport(transportOptions);
  }

  /**
   * Returns safe, secret-free mail configuration status.
   */
  function getMailStatus() {
    return getMailConfigurationStatus(getEnv());
  }

  /**
   * Verifies SMTP connectivity using the configured transport.
   */
  async function verifyMailConnection() {
    const config = resolveValidatedConfig();
    const transport = buildTransport(config);

    try {
      await transport.verify();
      return {
        success: true,
        provider: MAIL_PROVIDER,
        host: config.host,
        port: config.port,
        secure: config.secure
      };
    } catch (err) {
      const safeReason = redactSecrets(
        err && err.message ? err.message : 'SMTP connection verification failed.',
        [config.user, config.pass]
      );
      throw createMailError(
        'MAIL_VERIFY_FAILED',
        `Failed to verify SMTP connection: ${safeReason}`,
        502
      );
    }
  }

  /**
   * Sends an email via the configured Mailtrap SMTP transport.
   *
   * @param {Object} payload
   * @returns {Promise<Object>}
   */
  async function sendEmail(payload) {
    const config = resolveValidatedConfig();
    const validated = validateEmailPayload(payload);
    const transport = buildTransport(config);

    const mailOptions = {
      from: validated.from || config.from,
      to: validated.to,
      subject: validated.subject
    };

    if (validated.text) mailOptions.text = validated.text;
    if (validated.html) mailOptions.html = validated.html;
    if (validated.replyTo) mailOptions.replyTo = validated.replyTo;

    try {
      const info = await transport.sendMail(mailOptions);
      return {
        success: true,
        provider: MAIL_PROVIDER,
        messageId: info && info.messageId ? info.messageId : null,
        accepted: Array.isArray(info && info.accepted) ? info.accepted : [],
        rejected: Array.isArray(info && info.rejected) ? info.rejected : []
      };
    } catch (err) {
      const safeReason = redactSecrets(
        err && err.message ? err.message : 'SMTP delivery failed.',
        [config.user, config.pass]
      );
      throw createMailError(
        'MAIL_SEND_FAILED',
        `Failed to send email: ${safeReason}`,
        502
      );
    }
  }

  /**
   * Sends a standardized test email (ready for Task 4 Admin Panel test email flow).
   * Escapes all dynamic inputs in the generated HTML markup.
   *
   * @param {Object} [params={}]
   * @param {string} params.to - Recipient email address
   * @param {string} [params.requestedBy] - Optional admin name/email triggering the test
   * @param {string} [params.subject] - Optional custom subject
   * @param {string} [params.message] - Optional custom note
   * @returns {Promise<Object>}
   */
  async function sendTestEmail(params = {}) {
    const {
      to,
      requestedBy = null,
      subject = null,
      message = null
    } = params && typeof params === 'object' ? params : {};

    const timestamp = new Date().toISOString();
    const resolvedSubject = typeof subject === 'string' && subject.trim()
      ? subject.trim()
      : 'Alumni Tracking System - Mailtrap Test Email';

    const customNote = typeof message === 'string' && message.trim()
      ? message.trim()
      : 'This is an automated test email verifying Mailtrap Email Sandbox SMTP integration.';

    const requesterLabel = typeof requestedBy === 'string' && requestedBy.trim()
      ? requestedBy.trim()
      : 'System';

    const textLines = [
      'Alumni Tracking System - Mailtrap SMTP Test',
      '',
      customNote,
      '',
      `Triggered by: ${requesterLabel}`,
      `Timestamp (UTC): ${timestamp}`
    ];

    const html = [
      '<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; color: #1e293b;">',
      '  <h2 style="margin-top: 0; color: #0f172a;">Alumni Tracking System &mdash; Mailtrap Test Email</h2>',
      `  <p>${escapeHtml(customNote)}</p>`,
      '  <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 16px 0;" />',
      `  <p style="font-size: 13px; color: #475569;"><strong>Triggered by:</strong> ${escapeHtml(requesterLabel)}<br />`,
      `  <strong>Timestamp (UTC):</strong> ${escapeHtml(timestamp)}</p>`,
      '</div>'
    ].join('\n');

    return sendEmail({
      to,
      subject: resolvedSubject,
      text: textLines.join('\n'),
      html
    });
  }

  return {
    getMailStatus,
    verifyMailConnection,
    sendEmail,
    sendTestEmail
  };
}

const defaultMailService = createMailService();

module.exports = {
  createMailService,
  escapeHtml,
  isValidEmailAddress,
  getMailStatus: defaultMailService.getMailStatus,
  verifyMailConnection: defaultMailService.verifyMailConnection,
  sendEmail: defaultMailService.sendEmail,
  sendTestEmail: defaultMailService.sendTestEmail
};
