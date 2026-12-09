const userModel = require('../models/userModel');
const passwordResetModel = require('../models/passwordResetModel');
const mailService = require('../services/mailService');
const turnstileService = require('../services/turnstileService');
const authView = require('../views/authView');
const { hashPassword, verifyPassword } = require('../utils/passwordUtils');
const { SESSION_COOKIE_NAME, getSessionCookieOptions } = require('../config/session');
const {
  getAuthCsrfToken,
  getPasswordResetCsrfToken
} = require('../middlewares/mvcCsrfFactory');

const DEFAULT_APP_BASE_URL = 'http://localhost:3000';
const GENERIC_FORGOT_PASSWORD_MESSAGE =
  'If an account with that email address exists, a password reset link has been sent.';
const INVALID_RESET_TOKEN_MESSAGE =
  'This password reset link is invalid or has expired. Please request a new one.';

const ALLOWED_ROLES = Object.freeze(['student', 'alumni']);
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
const MAX_NAME_LENGTH = 255;
const MAX_EMAIL_LENGTH = 255;
const MAX_DEPARTMENT_LENGTH = 150;
const MIN_GRADUATION_YEAR = 1950;
const MAX_GRADUATION_YEAR = new Date().getFullYear() + 10;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Validates and normalizes submitted registration fields.
 * Explicitly extracts only allowed fields and never trusts client-supplied roles.
 *
 * @param {Object} body
 * @returns {{ errors: string[], fieldErrors: Object, values: Object, parsedData: Object }}
 */
function validateRegistrationInput(body = {}) {
  const source = body && typeof body === 'object' ? body : {};

  const name = source.name !== undefined && source.name !== null ? String(source.name).trim() : '';
  const email = source.email !== undefined && source.email !== null ? String(source.email).trim().toLowerCase() : '';
  const password = typeof source.password === 'string' ? source.password : '';
  const confirmPassword = typeof source.confirm_password === 'string' ? source.confirm_password : '';
  const role = source.role !== undefined && source.role !== null ? String(source.role).trim().toLowerCase() : '';
  const department = source.department !== undefined && source.department !== null ? String(source.department).trim() : '';
  const rawGraduationYear = source.graduation_year !== undefined && source.graduation_year !== null
    ? String(source.graduation_year).trim()
    : '';

  const errors = [];
  const fieldErrors = {};

  if (!name) {
    const msg = 'Full name is required.';
    errors.push(msg);
    fieldErrors.name = msg;
  } else if (name.length > MAX_NAME_LENGTH) {
    const msg = `Full name must be at most ${MAX_NAME_LENGTH} characters.`;
    errors.push(msg);
    fieldErrors.name = msg;
  }

  if (!email) {
    const msg = 'Email address is required.';
    errors.push(msg);
    fieldErrors.email = msg;
  } else if (email.length > MAX_EMAIL_LENGTH || !EMAIL_REGEX.test(email)) {
    const msg = 'Please enter a valid email address.';
    errors.push(msg);
    fieldErrors.email = msg;
  }

  if (!password) {
    const msg = 'Password is required.';
    errors.push(msg);
    fieldErrors.password = msg;
  } else if (password.length < MIN_PASSWORD_LENGTH) {
    const msg = `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`;
    errors.push(msg);
    fieldErrors.password = msg;
  } else if (password.length > MAX_PASSWORD_LENGTH) {
    const msg = `Password must be at most ${MAX_PASSWORD_LENGTH} characters long.`;
    errors.push(msg);
    fieldErrors.password = msg;
  }

  if (!confirmPassword) {
    const msg = 'Please confirm your password.';
    errors.push(msg);
    fieldErrors.confirm_password = msg;
  } else if (password && password !== confirmPassword) {
    const msg = 'Password and confirmation password do not match.';
    errors.push(msg);
    fieldErrors.confirm_password = msg;
  }

  if (!role) {
    const msg = 'Account type is required. Please select Student or Alumni.';
    errors.push(msg);
    fieldErrors.role = msg;
  } else if (!ALLOWED_ROLES.includes(role)) {
    const msg = 'Invalid account type. Only Student or Alumni accounts can be registered.';
    errors.push(msg);
    fieldErrors.role = msg;
  }

  if (department.length > MAX_DEPARTMENT_LENGTH) {
    const msg = `Department must be at most ${MAX_DEPARTMENT_LENGTH} characters.`;
    errors.push(msg);
    fieldErrors.department = msg;
  }

  let parsedGraduationYear = null;
  if (rawGraduationYear !== '') {
    if (!/^\d{4}$/.test(rawGraduationYear)) {
      const msg = `Graduation year must be a valid 4-digit year between ${MIN_GRADUATION_YEAR} and ${MAX_GRADUATION_YEAR}.`;
      errors.push(msg);
      fieldErrors.graduation_year = msg;
    } else {
      const yearNum = Number(rawGraduationYear);
      if (!Number.isInteger(yearNum) || yearNum < MIN_GRADUATION_YEAR || yearNum > MAX_GRADUATION_YEAR) {
        const msg = `Graduation year must be between ${MIN_GRADUATION_YEAR} and ${MAX_GRADUATION_YEAR}.`;
        errors.push(msg);
        fieldErrors.graduation_year = msg;
      } else {
        parsedGraduationYear = yearNum;
      }
    }
  }

  // Non-password values preserved for form re-render on error
  const values = {
    name,
    email,
    role: ALLOWED_ROLES.includes(role) ? role : '',
    department,
    graduation_year: rawGraduationYear
  };

  const parsedData = {
    name,
    email,
    password,
    role,
    department: department !== '' ? department : null,
    graduation_year: parsedGraduationYear
  };

  return { errors, fieldErrors, values, parsedData };
}

/**
 * Validates submitted login credentials.
 * Preserves only normalized email; never preserves password.
 *
 * @param {Object} body
 * @returns {{ errors: string[], fieldErrors: Object, values: Object, parsedData: Object }}
 */
function validateLoginInput(body = {}) {
  const source = body && typeof body === 'object' ? body : {};
  const email = source.email !== undefined && source.email !== null ? String(source.email).trim().toLowerCase() : '';
  const password = typeof source.password === 'string' ? source.password : '';

  const errors = [];
  const fieldErrors = {};

  if (!email) {
    const msg = 'Email address is required.';
    errors.push(msg);
    fieldErrors.email = msg;
  } else if (email.length > MAX_EMAIL_LENGTH || !EMAIL_REGEX.test(email)) {
    const msg = 'Please enter a valid email address.';
    errors.push(msg);
    fieldErrors.email = msg;
  }

  if (!password) {
    const msg = 'Password is required.';
    errors.push(msg);
    fieldErrors.password = msg;
  }

  return {
    errors,
    fieldErrors,
    values: { email },
    parsedData: { email, password }
  };
}

/**
 * POST /logout
 * Destroys the active session in MySQL, clears the session cookie, and redirects to /login.
 */
const logout = (req, res, next) => {
  const finishLogout = () => {
    res.clearCookie(SESSION_COOKIE_NAME, getSessionCookieOptions());
    return res.redirect(303, '/login?loggedOut=1');
  };

  if (req.session && typeof req.session.destroy === 'function') {
    return req.session.destroy((err) => {
      if (err) {
        return next(err);
      }
      return finishLogout();
    });
  }

  return finishLogout();
};

const LOCALHOST_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Safely resolves and validates APP_BASE_URL from environment variables.
 * Never trusts req.headers.host (prevents Host Header Injection).
 * In production (NODE_ENV === 'production'), strictly requires a valid HTTPS URL
 * and rejects localhost / 127.0.0.1 / ::1.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {string}
 */
function resolveAppBaseUrl(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const isProduction = typeof source.NODE_ENV === 'string' &&
    source.NODE_ENV.trim().toLowerCase() === 'production';
  const raw = typeof source.APP_BASE_URL === 'string' ? source.APP_BASE_URL.trim() : '';

  if (!raw) {
    if (isProduction) {
      throw new Error('APP_BASE_URL environment variable must be set to a valid HTTPS URL in production.');
    }
    return DEFAULT_APP_BASE_URL;
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    if (isProduction) {
      throw new Error('APP_BASE_URL must be a valid HTTPS URL in production.');
    }
    return DEFAULT_APP_BASE_URL;
  }

  if (isProduction) {
    if (parsed.protocol !== 'https:') {
      throw new Error('APP_BASE_URL must use https:// in production.');
    }
    const hostname = String(parsed.hostname || '').trim().toLowerCase();
    if (!hostname || LOCALHOST_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost')) {
      throw new Error('APP_BASE_URL must not point to localhost, 127.0.0.1, or ::1 in production.');
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return DEFAULT_APP_BASE_URL;
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

/**
 * Validates APP_BASE_URL for production environments.
 * Returns the validated URL in production, or null in non-production.
 *
 * @param {NodeJS.ProcessEnv|Object} [env=process.env]
 * @returns {string|null}
 */
function validateProductionAppBaseUrl(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const isProduction = typeof source.NODE_ENV === 'string' &&
    source.NODE_ENV.trim().toLowerCase() === 'production';
  if (!isProduction) {
    return null;
  }
  return resolveAppBaseUrl(source);
}

/**
 * Bounded in-memory sliding-window rate limiter for forgot-password abuse protection.
 * Prevents SMTP flooding without leaking account existence and bounds memory growth.
 */
function createForgotPasswordRateLimiter({
  windowMs = 15 * 60 * 1000,
  maxPerIp = 10,
  maxPerEmail = 5,
  maxEntries = 5000,
  nowFn = () => Date.now()
} = {}) {
  const ipBuckets = new Map();
  const emailBuckets = new Map();
  const entryLimit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : 5000;

  function pruneExpiredBuckets(bucketMap, cutoff) {
    for (const [k, timestamps] of bucketMap.entries()) {
      const fresh = timestamps.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        bucketMap.delete(k);
      } else if (fresh.length !== timestamps.length) {
        bucketMap.set(k, fresh);
      }
    }
  }

  function pruneAndCount(bucketMap, key, now, limit) {
    if (!key) return true;
    const cutoff = now - windowMs;
    if (!bucketMap.has(key) && bucketMap.size >= entryLimit) {
      pruneExpiredBuckets(bucketMap, cutoff);
      // Fail closed if capacity is still exhausted after pruning expired entries
      if (bucketMap.size >= entryLimit) {
        return false;
      }
    }
    const timestamps = (bucketMap.get(key) || []).filter((ts) => ts > cutoff);
    if (timestamps.length >= limit) {
      bucketMap.set(key, timestamps);
      return false;
    }
    timestamps.push(now);
    bucketMap.set(key, timestamps);
    return true;
  }

  function check({ ip = '', email = '' } = {}) {
    const now = nowFn();
    const ipOk = pruneAndCount(ipBuckets, String(ip || '').trim(), now, maxPerIp);
    const emailOk = pruneAndCount(emailBuckets, String(email || '').trim().toLowerCase(), now, maxPerEmail);
    return ipOk && emailOk;
  }

  function reset() {
    ipBuckets.clear();
    emailBuckets.clear();
  }

  return { check, reset };
}

/**
 * Validates submitted forgot-password email input.
 */
function validateForgotPasswordInput(body = {}) {
  const source = body && typeof body === 'object' ? body : {};
  const email = source.email !== undefined && source.email !== null ? String(source.email).trim().toLowerCase() : '';

  const errors = [];
  const fieldErrors = {};

  if (!email) {
    const msg = 'Email address is required.';
    errors.push(msg);
    fieldErrors.email = msg;
  } else if (email.length > MAX_EMAIL_LENGTH || !EMAIL_REGEX.test(email)) {
    const msg = 'Please enter a valid email address.';
    errors.push(msg);
    fieldErrors.email = msg;
  }

  return {
    errors,
    fieldErrors,
    values: { email },
    parsedData: { email }
  };
}

/**
 * Validates new password + confirmation against the existing 8–128 char policy.
 */
function validateResetPasswordInput(body = {}) {
  const source = body && typeof body === 'object' ? body : {};
  const password = typeof source.password === 'string' ? source.password : '';
  const confirmPassword = typeof source.confirm_password === 'string' ? source.confirm_password : '';

  const errors = [];
  const fieldErrors = {};

  if (!password) {
    const msg = 'New password is required.';
    errors.push(msg);
    fieldErrors.password = msg;
  } else if (password.length < MIN_PASSWORD_LENGTH) {
    const msg = `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`;
    errors.push(msg);
    fieldErrors.password = msg;
  } else if (password.length > MAX_PASSWORD_LENGTH) {
    const msg = `Password must be at most ${MAX_PASSWORD_LENGTH} characters long.`;
    errors.push(msg);
    fieldErrors.password = msg;
  }

  if (!confirmPassword) {
    const msg = 'Please confirm your new password.';
    errors.push(msg);
    fieldErrors.confirm_password = msg;
  } else if (password && password !== confirmPassword) {
    const msg = 'Password and confirmation password do not match.';
    errors.push(msg);
    fieldErrors.confirm_password = msg;
  }

  return {
    errors,
    fieldErrors,
    parsedData: { password }
  };
}

/**
 * Factory creating testable auth handlers with dependency injection.
 */
function createAuthHandlers(deps = {}) {
  const injectedUserModel = deps.userModel || userModel;
  const injectedResetModel = deps.passwordResetModel || passwordResetModel;
  const injectedMailService = deps.mailService || mailService;
  const injectedTurnstileService = deps.turnstileService ||
    (deps.env ? turnstileService.createTurnstileService({ env: deps.env }) : turnstileService);
  const injectedRateLimiter = deps.rateLimiter || createForgotPasswordRateLimiter();
  const getEnv = typeof deps.env === 'function' ? deps.env : () => (deps.env || process.env);
  const logError = typeof deps.logError === 'function' ? deps.logError : (msg) => console.error(msg);

  const getClientIp = (req) =>
    (req && (req.ip || (req.connection && req.connection.remoteAddress))) || '';

  const getTurnstileViewConfig = () => {
    if (typeof injectedTurnstileService.getClientConfig === 'function') {
      return injectedTurnstileService.getClientConfig();
    }
    if (typeof injectedTurnstileService.getTurnstileClientConfig === 'function') {
      return injectedTurnstileService.getTurnstileClientConfig();
    }
    return { enabled: false, siteKey: '' };
  };

  const showRegisterPage = (req, res) => {
    const isRegistered = req && req.query && req.query.registered === '1';
    const successMessage = isRegistered
      ? 'Your account has been created successfully. You can now use the portal.'
      : '';

    const html = authView.renderRegisterPage({
      successMessage,
      currentUser: req && req.user ? req.user : null,
      csrfToken: getAuthCsrfToken(req, res),
      turnstile: getTurnstileViewConfig()
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(html);
  };

  const registerHandler = async (req, res, next) => {
    const turnstile = getTurnstileViewConfig();
    const csrfToken = getAuthCsrfToken(req, res);
    const { errors, fieldErrors, values, parsedData } = validateRegistrationInput(req && req.body);

    if (errors.length > 0) {
      const html = authView.renderRegisterPage({
        values,
        errors,
        fieldErrors,
        currentUser: req && req.user ? req.user : null,
        csrfToken,
        turnstile
      });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(400).send(html);
    }

    const turnstileToken = req && req.body ? req.body['cf-turnstile-response'] : undefined;
    const verification = await injectedTurnstileService.verifyTurnstileToken({
      token: turnstileToken,
      remoteIp: getClientIp(req)
    });
    if (!verification || !verification.success) {
      const msg = (verification && verification.userMessage) ||
        'Security verification failed. Please complete the challenge and try again.';
      const html = authView.renderRegisterPage({
        values,
        errors: [msg],
        fieldErrors: { turnstile: msg },
        currentUser: req && req.user ? req.user : null,
        csrfToken,
        turnstile
      });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status((verification && verification.statusCode) || 400).send(html);
    }

    try {
      const passwordHash = await hashPassword(parsedData.password);

      await injectedUserModel.createRegisteredUser({
        name: parsedData.name,
        email: parsedData.email,
        password_hash: passwordHash,
        role: parsedData.role,
        department: parsedData.department,
        graduation_year: parsedData.graduation_year
      });

      // Non-blocking welcome email: failures must never break user registration
      try {
        await injectedMailService.sendWelcomeEmail({
          to: parsedData.email,
          name: parsedData.name
        });
      } catch (mailErr) {
        const safeCode = mailErr && mailErr.code ? mailErr.code : 'MAIL_ERROR';
        logError(`[Mail] Welcome email delivery failed (${safeCode}).`);
      }

      // Redirect-after-post (PRG pattern); do NOT create session/cookie or auto-login
      return res.redirect(303, '/register?registered=1');
    } catch (error) {
      if (error && error.code === 'ER_DUP_ENTRY') {
        const dupMessage = 'An account with this email address is already registered.';
        const html = authView.renderRegisterPage({
          values,
          errors: [dupMessage],
          fieldErrors: { email: dupMessage },
          currentUser: req && req.user ? req.user : null,
          csrfToken,
          turnstile
        });
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.status(409).send(html);
      }

      return next(error);
    }
  };

  const showLoginPage = (req, res) => {
    const isLoggedOut = req && req.query && req.query.loggedOut === '1';
    const isPasswordReset = req && req.query && req.query.passwordReset === '1';
    const isAuthRequired = req && req.query && req.query.authRequired === '1';

    let successMessage = '';
    if (isPasswordReset) {
      successMessage = 'Your password has been reset successfully. Please sign in with your new password.';
    } else if (isLoggedOut) {
      successMessage = 'You have been logged out successfully.';
    }
    const infoMessage = isAuthRequired
      ? 'Please sign in to access that page.'
      : '';

    const html = authView.renderLoginPage({
      successMessage,
      infoMessage,
      currentUser: req && req.user ? req.user : null,
      csrfToken: getAuthCsrfToken(req, res),
      turnstile: getTurnstileViewConfig()
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(html);
  };

  const loginHandler = async (req, res, next) => {
    const turnstile = getTurnstileViewConfig();
    const csrfToken = getAuthCsrfToken(req, res);
    const { errors, fieldErrors, values, parsedData } = validateLoginInput(req && req.body);

    if (errors.length > 0) {
      const html = authView.renderLoginPage({
        values,
        errors,
        fieldErrors,
        currentUser: req && req.user ? req.user : null,
        csrfToken,
        turnstile
      });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(400).send(html);
    }

    const turnstileToken = req && req.body ? req.body['cf-turnstile-response'] : undefined;
    const verification = await injectedTurnstileService.verifyTurnstileToken({
      token: turnstileToken,
      remoteIp: getClientIp(req)
    });
    if (!verification || !verification.success) {
      const msg = (verification && verification.userMessage) ||
        'Security verification failed. Please complete the challenge and try again.';
      const html = authView.renderLoginPage({
        values,
        errors: [msg],
        fieldErrors: { turnstile: msg },
        currentUser: req && req.user ? req.user : null,
        csrfToken,
        turnstile
      });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status((verification && verification.statusCode) || 400).send(html);
    }

    try {
      const user = await injectedUserModel.getUserByEmail(parsedData.email);
      const isValid = Boolean(
        user &&
        typeof user.password_hash === 'string' &&
        user.password_hash.length > 0 &&
        (await verifyPassword(parsedData.password, user.password_hash))
      );

      if (!isValid) {
        const invalidMsg = 'Invalid email or password.';
        const html = authView.renderLoginPage({
          values,
          errors: [invalidMsg],
          currentUser: null,
          csrfToken,
          turnstile
        });
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.status(401).send(html);
      }

      if (!req.session || typeof req.session.regenerate !== 'function') {
        return next(new Error('Session middleware is not configured.'));
      }

      return req.session.regenerate((regenErr) => {
        if (regenErr) {
          return next(regenErr);
        }

        // Store only the minimum required user identity in the session
        req.session.userId = user.id;

        return req.session.save((saveErr) => {
          if (saveErr) {
            return next(saveErr);
          }
          return res.redirect(303, '/');
        });
      });
    } catch (error) {
      return next(error);
    }
  };

  const showForgotPasswordPage = (req, res) => {
    const html = authView.renderForgotPasswordPage({
      currentUser: req && req.user ? req.user : null,
      csrfToken: getPasswordResetCsrfToken(req, res),
      turnstile: getTurnstileViewConfig()
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(html);
  };

  const requestPasswordReset = async (req, res, next) => {
    const turnstile = getTurnstileViewConfig();
    const csrfToken = getPasswordResetCsrfToken(req, res);
    const { errors, fieldErrors, values, parsedData } = validateForgotPasswordInput(req && req.body);

    if (errors.length > 0) {
      const html = authView.renderForgotPasswordPage({
        values,
        errors,
        fieldErrors,
        currentUser: req && req.user ? req.user : null,
        csrfToken,
        turnstile
      });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(400).send(html);
    }

    const clientIp = getClientIp(req) || 'unknown';
    if (!injectedRateLimiter.check({ ip: clientIp, email: parsedData.email })) {
      const html = authView.renderForgotPasswordPage({
        values,
        errors: ['Too many password reset requests. Please try again later.'],
        currentUser: req && req.user ? req.user : null,
        csrfToken,
        turnstile
      });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(429).send(html);
    }

    const turnstileToken = req && req.body ? req.body['cf-turnstile-response'] : undefined;
    const verification = await injectedTurnstileService.verifyTurnstileToken({
      token: turnstileToken,
      remoteIp: getClientIp(req)
    });
    if (!verification || !verification.success) {
      const msg = (verification && verification.userMessage) ||
        'Security verification failed. Please complete the challenge and try again.';
      const html = authView.renderForgotPasswordPage({
        values,
        errors: [msg],
        fieldErrors: { turnstile: msg },
        currentUser: req && req.user ? req.user : null,
        csrfToken,
        turnstile
      });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status((verification && verification.statusCode) || 400).send(html);
    }

    try {
      const user = await injectedUserModel.getUserByEmail(parsedData.email);
      if (user && user.id) {
        const currentEnv = getEnv();
        const { rawToken, expiresInMinutes } = await injectedResetModel.createPasswordResetToken(
          user.id,
          { env: currentEnv }
        );
        const baseUrl = resolveAppBaseUrl(currentEnv);
        const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(rawToken)}`;

        try {
          await injectedMailService.sendPasswordResetEmail({
            to: user.email,
            name: user.name,
            resetUrl,
            expiresInMinutes
          });
        } catch (mailErr) {
          const safeCode = mailErr && mailErr.code ? mailErr.code : 'MAIL_ERROR';
          logError(`[Mail] Password reset email delivery failed (${safeCode}).`);
        }
      }

      // Always return the identical generic response to prevent account enumeration
      const html = authView.renderForgotPasswordPage({
        successMessage: GENERIC_FORGOT_PASSWORD_MESSAGE,
        currentUser: req && req.user ? req.user : null,
        csrfToken,
        turnstile
      });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(html);
    } catch (error) {
      return next(error);
    }
  };

  const showResetPasswordPage = async (req, res, next) => {
    try {
      const csrfToken = getPasswordResetCsrfToken(req, res);
      const rawToken = req && req.query && typeof req.query.token === 'string'
        ? req.query.token.trim()
        : '';

      const validToken = await injectedResetModel.findValidResetToken(rawToken);
      if (!validToken) {
        const html = authView.renderResetPasswordPage({
          tokenInvalid: true,
          errors: [INVALID_RESET_TOKEN_MESSAGE],
          currentUser: req && req.user ? req.user : null,
          csrfToken
        });
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.status(400).send(html);
      }

      const html = authView.renderResetPasswordPage({
        token: rawToken,
        tokenInvalid: false,
        currentUser: req && req.user ? req.user : null,
        csrfToken
      });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(html);
    } catch (error) {
      return next(error);
    }
  };

  const resetPassword = async (req, res, next) => {
    try {
      const csrfToken = getPasswordResetCsrfToken(req, res);
      const rawToken =
        (req && req.body && typeof req.body.token === 'string' && req.body.token.trim()) ||
        (req && req.query && typeof req.query.token === 'string' && req.query.token.trim()) ||
        '';

      // Validate password BEFORE consuming the token
      const { errors, fieldErrors, parsedData } = validateResetPasswordInput(req && req.body);
      if (errors.length > 0) {
        const validToken = await injectedResetModel.findValidResetToken(rawToken);
        const html = authView.renderResetPasswordPage({
          token: validToken ? rawToken : '',
          tokenInvalid: !validToken,
          errors: validToken ? errors : [INVALID_RESET_TOKEN_MESSAGE],
          fieldErrors: validToken ? fieldErrors : {},
          currentUser: req && req.user ? req.user : null,
          csrfToken
        });
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.status(400).send(html);
      }

      const passwordHash = await hashPassword(parsedData.password);
      const result = await injectedResetModel.consumeResetTokenAndUpdatePassword({
        rawToken,
        passwordHash
      });

      if (!result || !result.success) {
        const html = authView.renderResetPasswordPage({
          tokenInvalid: true,
          errors: [INVALID_RESET_TOKEN_MESSAGE],
          currentUser: req && req.user ? req.user : null,
          csrfToken
        });
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.status(400).send(html);
      }

      const finishResetRedirect = () => {
        res.clearCookie(SESSION_COOKIE_NAME, getSessionCookieOptions());
        return res.redirect(303, '/login?passwordReset=1');
      };

      if (req.session && typeof req.session.destroy === 'function') {
        return req.session.destroy(() => finishResetRedirect());
      }

      return finishResetRedirect();
    } catch (error) {
      return next(error);
    }
  };

  return {
    showRegisterPage,
    register: registerHandler,
    showLoginPage,
    login: loginHandler,
    showForgotPasswordPage,
    requestPasswordReset,
    showResetPasswordPage,
    resetPassword
  };
}

const defaultAuthHandlers = createAuthHandlers();

module.exports = {
  ALLOWED_ROLES,
  DEFAULT_APP_BASE_URL,
  GENERIC_FORGOT_PASSWORD_MESSAGE,
  INVALID_RESET_TOKEN_MESSAGE,
  resolveAppBaseUrl,
  validateProductionAppBaseUrl,
  createForgotPasswordRateLimiter,
  validateRegistrationInput,
  validateLoginInput,
  validateForgotPasswordInput,
  validateResetPasswordInput,
  createAuthHandlers,
  showRegisterPage: defaultAuthHandlers.showRegisterPage,
  register: defaultAuthHandlers.register,
  showLoginPage: defaultAuthHandlers.showLoginPage,
  login: defaultAuthHandlers.login,
  logout,
  showForgotPasswordPage: defaultAuthHandlers.showForgotPasswordPage,
  requestPasswordReset: defaultAuthHandlers.requestPasswordReset,
  showResetPasswordPage: defaultAuthHandlers.showResetPasswordPage,
  resetPassword: defaultAuthHandlers.resetPassword
};
