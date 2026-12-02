const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const { passwordResetCsrfProtection } = require('../middlewares/mvcCsrfFactory');

// Registration & Authentication web routes
router.get('/register', authController.showRegisterPage);
router.post('/register', authController.register);
router.get('/login', authController.showLoginPage);
router.post('/login', authController.login);
router.post('/logout', authController.logout);

// Password Reset web routes (CSRF protected)
router.get('/forgot-password', passwordResetCsrfProtection, authController.showForgotPasswordPage);
router.post('/forgot-password', passwordResetCsrfProtection, authController.requestPasswordReset);
router.get('/reset-password', passwordResetCsrfProtection, authController.showResetPasswordPage);
router.post('/reset-password', passwordResetCsrfProtection, authController.resetPassword);

module.exports = router;
