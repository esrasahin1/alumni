const {
  TURNSTILE_SITEVERIFY_URL,
  getTurnstileConfig,
  validateProductionTurnstileConfig,
  getTurnstileStatus,
  getTurnstileClientConfig
} = require('../config/turnstile');

const MAX_TURNSTILE_TOKEN_LENGTH = 2048;

/**
 * Creates a reusable, testable Cloudflare Turnstile verification service.
 * Uses native Node.js fetch and AbortController (no external npm dependencies).
 * Fails closed whenever Turnstile is enabled.
 *
 * @param {Object} [options={}]
 * @param {Function} [options.fetchFn] - Optional fetch implementation for unit tests
 * @param {Object|Function} [options.env] - Optional env object/provider for unit tests
 * @returns {Object}
 */
function createTurnstileService(options = {}) {
  const fetchImpl = typeof options.fetchFn === 'function'
    ? options.fetchFn
    : (...args) => globalThis.fetch(...args);
  const getEnv = typeof options.env === 'function'
    ? options.env
    : () => (options.env || process.env);

  function getStatus() {
    return getTurnstileStatus(getEnv());
  }

  function getClientConfig() {
    return getTurnstileClientConfig(getEnv());
  }

  /**
   * Verifies a Cloudflare Turnstile response token via Cloudflare's siteverify endpoint.
   * Never logs or returns secret keys, raw tokens, or internal Cloudflare error details.
   *
   * @param {Object} [params={}]
   * @param {*} params.token - Submitted `cf-turnstile-response` token
   * @param {string} [params.remoteIp] - Optional client IP address
   * @returns {Promise<{ success: boolean, bypassed?: boolean, statusCode?: number, code: string, userMessage?: string }>}
   */
  async function verifyTurnstileToken(params = {}) {
    const { token, remoteIp } = params && typeof params === 'object' ? params : {};
    const config = getTurnstileConfig(getEnv());

    // Disabled by default in non-production; fail closed in production
    if (!config.enabled) {
      if (config.isProduction) {
        return {
          success: false,
          statusCode: 503,
          code: 'TURNSTILE_DISABLED_IN_PRODUCTION',
          userMessage: 'Security verification is temporarily unavailable. Please try again later.'
        };
      }
      return {
        success: true,
        bypassed: true,
        code: 'TURNSTILE_DISABLED'
      };
    }

    // Reject Cloudflare dummy test keys in production
    if (config.isProduction && (config.usingDummySiteKey || config.usingDummySecretKey)) {
      return {
        success: false,
        statusCode: 503,
        code: 'TURNSTILE_DUMMY_KEY_FORBIDDEN',
        userMessage: 'Security verification is temporarily unavailable. Please try again later.'
      };
    }

    // Fail closed if enabled but misconfigured
    if (!config.configured) {
      return {
        success: false,
        statusCode: 503,
        code: 'TURNSTILE_NOT_CONFIGURED',
        userMessage: 'Security verification is temporarily unavailable. Please try again later.'
      };
    }

    // Validate token type, presence, and max length (2048 chars)
    if (typeof token !== 'string') {
      return {
        success: false,
        statusCode: 400,
        code: 'TURNSTILE_MISSING_TOKEN',
        userMessage: 'Please complete the security verification challenge and try again.'
      };
    }

    const trimmedToken = token.trim();
    if (!trimmedToken) {
      return {
        success: false,
        statusCode: 400,
        code: 'TURNSTILE_MISSING_TOKEN',
        userMessage: 'Please complete the security verification challenge and try again.'
      };
    }

    if (trimmedToken.length > MAX_TURNSTILE_TOKEN_LENGTH || /[\r\n]/.test(trimmedToken)) {
      return {
        success: false,
        statusCode: 400,
        code: 'TURNSTILE_INVALID_TOKEN',
        userMessage: 'Security verification failed. Please reload the page and try again.'
      };
    }

    const formBody = new URLSearchParams();
    formBody.set('secret', config.secretKey);
    formBody.set('response', trimmedToken);
    if (typeof remoteIp === 'string' && remoteIp.trim()) {
      formBody.set('remoteip', remoteIp.trim());
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);

    try {
      const response = await fetchImpl(TURNSTILE_SITEVERIFY_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: formBody.toString(),
        signal: controller.signal
      });

      if (!response || !response.ok) {
        return {
          success: false,
          statusCode: 503,
          code: 'TURNSTILE_HTTP_ERROR',
          userMessage: 'Security verification is temporarily unavailable. Please try again later.'
        };
      }

      let data = null;
      try {
        data = await response.json();
      } catch {
        return {
          success: false,
          statusCode: 503,
          code: 'TURNSTILE_INVALID_RESPONSE',
          userMessage: 'Security verification is temporarily unavailable. Please try again later.'
        };
      }

      if (!data || typeof data !== 'object' || typeof data.success !== 'boolean') {
        return {
          success: false,
          statusCode: 503,
          code: 'TURNSTILE_INVALID_RESPONSE',
          userMessage: 'Security verification is temporarily unavailable. Please try again later.'
        };
      }

      if (data.success === true) {
        return {
          success: true,
          bypassed: false,
          code: 'TURNSTILE_VERIFIED'
        };
      }

      return {
        success: false,
        statusCode: 400,
        code: 'TURNSTILE_FAILED',
        userMessage: 'Security verification failed. Please complete the challenge and try again.'
      };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        return {
          success: false,
          statusCode: 503,
          code: 'TURNSTILE_TIMEOUT',
          userMessage: 'Security verification timed out. Please try again.'
        };
      }

      return {
        success: false,
        statusCode: 503,
        code: 'TURNSTILE_NETWORK_ERROR',
        userMessage: 'Security verification is temporarily unavailable. Please try again later.'
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    getStatus,
    getClientConfig,
    validateProductionConfig: () => validateProductionTurnstileConfig(getEnv()),
    verifyTurnstileToken
  };
}

const defaultTurnstileService = createTurnstileService();

module.exports = {
  MAX_TURNSTILE_TOKEN_LENGTH,
  createTurnstileService,
  validateProductionTurnstileConfig,
  getStatus: defaultTurnstileService.getStatus,
  getClientConfig: defaultTurnstileService.getClientConfig,
  getTurnstileStatus: defaultTurnstileService.getStatus,
  getTurnstileClientConfig: defaultTurnstileService.getClientConfig,
  verifyTurnstileToken: defaultTurnstileService.verifyTurnstileToken
};
