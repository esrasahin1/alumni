const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const {
  authCsrfProtection,
  passwordResetCsrfProtection
} = require('../middlewares/mvcCsrfFactory');
const { logoutOriginGuardMiddleware } = require('../middlewares/apiOriginGuardMiddleware');
const {
  loginRateLimiter,
  registerRateLimiter,
  resetPasswordRateLimiter
} = require('../middlewares/rateLimitMiddleware');

// Registration & Authentication web routes (CSRF + rate-limited; logout same-origin guarded)
router.get('/register', authCsrfProtection, authController.showRegisterPage);
router.post('/register', registerRateLimiter.middleware, authCsrfProtection, authController.register);
router.get('/login', authCsrfProtection, authController.showLoginPage);
router.post('/login', loginRateLimiter.middleware, authCsrfProtection, authController.login);
router.post('/logout', logoutOriginGuardMiddleware, authController.logout);

// Password Reset web routes (CSRF protected + rate-limited)
router.get('/forgot-password', passwordResetCsrfProtection, authController.showForgotPasswordPage);
router.post('/forgot-password', passwordResetCsrfProtection, authController.requestPasswordReset);
router.get('/reset-password', passwordResetCsrfProtection, authController.showResetPasswordPage);
router.post('/reset-password', resetPasswordRateLimiter.middleware, passwordResetCsrfProtection, authController.resetPassword);

module.exports = router;
