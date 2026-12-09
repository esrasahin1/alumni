const assert = require('assert');
const http = require('http');
const { execFileSync } = require('child_process');
const express = require('express');
const session = require('express-session');
const {
  authCsrfProtection,
  getAuthCsrfToken
} = require('./src/middlewares/mvcCsrfFactory');
const {
  createSameOriginGuard
} = require('./src/middlewares/apiOriginGuardMiddleware');
const { validateProductionStartupConfig } = require('./src/config/security');
const { renderRegisterPage, renderLoginPage } = require('./src/views/authView');

function httpRequest(server, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const reqHeaders = { ...headers };
    let payload = null;
    if (body !== null && body !== undefined) {
      payload = typeof body === 'string'
        ? body
        : (reqHeaders['Content-Type'] === 'application/json'
          ? JSON.stringify(body)
          : new URLSearchParams(body).toString());
      if (!reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
      }
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: reqPath,
        method,
        headers: reqHeaders
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on('error', reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    return await fn(server);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function extractCsrf(html) {
  const match = html.match(/name="_csrf"\s+value="([^"]+)"/i);
  return match ? match[1] : '';
}

function extractCookie(setCookieHeader) {
  if (!Array.isArray(setCookieHeader) || setCookieHeader.length === 0) return '';
  return setCookieHeader[0].split(';')[0];
}

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed += 1;
    console.log(`  PASS: ${name}`);
  }

  console.log('Running Phase C Auth CSRF & API Same-Origin Guard Offline Tests...');

  // 1. Auth CSRF middleware integration on /register and /login (including session regeneration)
  await test('authCsrfProtection rejects missing/invalid tokens and allows valid tokens on /register & /login', async () => {
    const app = express();
    app.use(express.urlencoded({ extended: true }));
    app.use(session({
      name: 'alumni.sid',
      secret: 'test-only-in-memory-session-secret-9f4c2b8e1a7d',
      resave: false,
      saveUninitialized: false
    }));

    app.get('/register', authCsrfProtection, (req, res) => {
      res.status(200).send(renderRegisterPage({ csrfToken: getAuthCsrfToken(req, res) }));
    });
    app.post('/register', authCsrfProtection, (req, res) => {
      res.status(200).json({ registered: true });
    });

    app.get('/login', authCsrfProtection, (req, res) => {
      res.status(200).send(renderLoginPage({ csrfToken: getAuthCsrfToken(req, res) }));
    });
    app.post('/login', authCsrfProtection, (req, res, next) => {
      req.session.regenerate((err) => {
        if (err) return next(err);
        req.session.userId = 42;
        return res.status(200).json({ loggedIn: true, userId: req.session.userId });
      });
    });

    await withServer(app, async (server) => {
      // GET /register issues hidden _csrf token
      const regPage = await httpRequest(server, '/register');
      assert.strictEqual(regPage.statusCode, 200);
      const regCookie = extractCookie(regPage.headers['set-cookie']);
      const regToken = extractCsrf(regPage.body);
      assert.ok(regToken.length >= 32, 'Register page must render valid _csrf token');

      // Missing token -> 403
      const regMissing = await httpRequest(server, '/register', {
        method: 'POST',
        headers: { Cookie: regCookie },
        body: { name: 'Test User' }
      });
      assert.strictEqual(regMissing.statusCode, 403);

      // Invalid token -> 403
      const regInvalid = await httpRequest(server, '/register', {
        method: 'POST',
        headers: { Cookie: regCookie },
        body: { _csrf: '0'.repeat(64) }
      });
      assert.strictEqual(regInvalid.statusCode, 403);

      // Valid token -> proceeds to controller
      const regValid = await httpRequest(server, '/register', {
        method: 'POST',
        headers: { Cookie: regCookie },
        body: { _csrf: regToken }
      });
      assert.strictEqual(regValid.statusCode, 200);
      assert.strictEqual(JSON.parse(regValid.body).registered, true);

      // GET /login issues hidden _csrf token & POST /login preserves session regeneration
      const loginPage = await httpRequest(server, '/login');
      assert.strictEqual(loginPage.statusCode, 200);
      const loginCookie = extractCookie(loginPage.headers['set-cookie']);
      const loginToken = extractCsrf(loginPage.body);
      assert.ok(loginToken.length >= 32, 'Login page must render valid _csrf token');

      const loginMissing = await httpRequest(server, '/login', {
        method: 'POST',
        headers: { Cookie: loginCookie },
        body: { email: 'user@example.com' }
      });
      assert.strictEqual(loginMissing.statusCode, 403);

      const loginInvalid = await httpRequest(server, '/login', {
        method: 'POST',
        headers: { Cookie: loginCookie },
        body: { _csrf: 'f'.repeat(64) }
      });
      assert.strictEqual(loginInvalid.statusCode, 403);

      const loginValid = await httpRequest(server, '/login', {
        method: 'POST',
        headers: { Cookie: loginCookie },
        body: { _csrf: loginToken }
      });
      assert.strictEqual(loginValid.statusCode, 200);
      assert.deepStrictEqual(JSON.parse(loginValid.body), { loggedIn: true, userId: 42 });
    });
  });

  // 2. Logout same-origin protection
  await test('logoutOriginGuard blocks cross-site and missing Origin/Referer and allows same-origin', async () => {
    const prodEnv = {
      NODE_ENV: 'production',
      APP_BASE_URL: 'https://alumni.onrender.com'
    };
    const logoutGuard = createSameOriginGuard({ env: prodEnv, requireCookieAuth: false });

    const app = express();
    app.post('/logout', logoutGuard, (req, res) => res.status(303).set('Location', '/login?loggedOut=1').end());

    await withServer(app, async (server) => {
      const noOrigin = await httpRequest(server, '/logout', { method: 'POST' });
      assert.strictEqual(noOrigin.statusCode, 403);

      const crossOrigin = await httpRequest(server, '/logout', {
        method: 'POST',
        headers: { Origin: 'https://attacker.example' }
      });
      assert.strictEqual(crossOrigin.statusCode, 403);

      const crossReferer = await httpRequest(server, '/logout', {
        method: 'POST',
        headers: { Referer: 'https://attacker.example/phish' }
      });
      assert.strictEqual(crossReferer.statusCode, 403);

      const nullOriginNoReferer = await httpRequest(server, '/logout', {
        method: 'POST',
        headers: { Origin: 'null' }
      });
      assert.strictEqual(nullOriginNoReferer.statusCode, 403);

      const nullOriginWithSameReferer = await httpRequest(server, '/logout', {
        method: 'POST',
        headers: { Origin: 'null', Referer: 'https://alumni.onrender.com/profile' }
      });
      assert.strictEqual(nullOriginWithSameReferer.statusCode, 403);

      const crossSiteFetch = await httpRequest(server, '/logout', {
        method: 'POST',
        headers: { Origin: 'https://alumni.onrender.com', 'Sec-Fetch-Site': 'cross-site' }
      });
      assert.strictEqual(crossSiteFetch.statusCode, 403);

      const sameOrigin = await httpRequest(server, '/logout', {
        method: 'POST',
        headers: { Origin: 'https://alumni.onrender.com', 'Sec-Fetch-Site': 'same-origin' }
      });
      assert.strictEqual(sameOrigin.statusCode, 303);

      const sameReferer = await httpRequest(server, '/logout', {
        method: 'POST',
        headers: { Referer: 'https://alumni.onrender.com/profile' }
      });
      assert.strictEqual(sameReferer.statusCode, 303);
    });
  });

  // 3. Cookie-authenticated /api/* same-origin guard + public guest & read-only preservation
  await test('apiOriginGuard blocks cross-origin/missing-origin cookie mutations while preserving guest POST & public GET', async () => {
    const prodEnv = {
      NODE_ENV: 'production',
      APP_BASE_URL: 'https://alumni.onrender.com',
      CORS_ORIGINS: 'https://portal.university.edu'
    };
    const apiGuard = createSameOriginGuard({ env: prodEnv, requireCookieAuth: true, cookieName: 'alumni.sid' });

    const app = express();
    app.use(express.json());
    app.use('/api', apiGuard);
    app.get('/api/health', (req, res) => res.status(200).json({ status: 'ok' }));
    app.get('/api/announcements', (req, res) => res.status(200).json([{ id: 1 }]));
    app.post('/api/applications', (req, res) => res.status(201).json({ created: true }));
    app.post('/api/users', (req, res) => res.status(201).json({ userCreated: true }));
    app.delete('/api/admin/users/2', (req, res) => res.status(200).json({ deleted: true }));

    await withServer(app, async (server) => {
      // Public read-only API requests unaffected (even with cookie or cross-site header)
      const healthRes = await httpRequest(server, '/api/health');
      assert.strictEqual(healthRes.statusCode, 200);

      const annRes = await httpRequest(server, '/api/announcements', {
        headers: { Cookie: 'alumni.sid=s%3Afake', Origin: 'https://other.example' }
      });
      assert.strictEqual(annRes.statusCode, 200);

      // Public guest application submission without session cookie works without Origin/Referer
      const guestApp = await httpRequest(server, '/api/applications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: { applicant_name: 'Guest', applicant_email: 'guest@example.com' }
      });
      assert.strictEqual(guestApp.statusCode, 201);

      // Cookie-authenticated mutation without Origin/Referer -> 403
      const cookieNoOrigin = await httpRequest(server, '/api/users', {
        method: 'POST',
        headers: { Cookie: 'alumni.sid=s%3Afake', 'Content-Type': 'application/json' },
        body: { name: 'X' }
      });
      assert.strictEqual(cookieNoOrigin.statusCode, 403);

      // Cookie-authenticated mutation with cross-origin Origin -> 403
      const cookieCrossOrigin = await httpRequest(server, '/api/users', {
        method: 'POST',
        headers: {
          Cookie: 'alumni.sid=s%3Afake',
          Origin: 'https://evil.example',
          'Content-Type': 'application/json'
        },
        body: { name: 'X' }
      });
      assert.strictEqual(cookieCrossOrigin.statusCode, 403);

      // Cookie-authenticated mutation with Sec-Fetch-Site: cross-site -> 403
      const cookieCrossFetch = await httpRequest(server, '/api/admin/users/2', {
        method: 'DELETE',
        headers: {
          Cookie: 'alumni.sid=s%3Afake',
          Origin: 'https://alumni.onrender.com',
          'Sec-Fetch-Site': 'cross-site'
        }
      });
      assert.strictEqual(cookieCrossFetch.statusCode, 403);

      // Cookie-authenticated mutation with valid same-origin Origin -> allowed
      const cookieSameOrigin = await httpRequest(server, '/api/users', {
        method: 'POST',
        headers: {
          Cookie: 'alumni.sid=s%3Afake',
          Origin: 'https://alumni.onrender.com',
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/json'
        },
        body: { name: 'Valid' }
      });
      assert.strictEqual(cookieSameOrigin.statusCode, 201);

      // Cookie-authenticated mutation with valid same-origin Referer -> allowed
      const cookieSameReferer = await httpRequest(server, '/api/admin/users/2', {
        method: 'DELETE',
        headers: {
          Cookie: 'alumni.sid=s%3Afake',
          Referer: 'https://portal.university.edu/admin/users'
        }
      });
      assert.strictEqual(cookieSameReferer.statusCode, 200);
    });
  });

  // 4. Production startup validation includes read-only DB TLS check (no DB connection)
  await test('validateProductionStartupConfig enforces DB TLS config without connecting to a DB', () => {
    assert.throws(
      () => validateProductionStartupConfig({
        NODE_ENV: 'production',
        APP_BASE_URL: 'https://alumni.onrender.com',
        TURNSTILE_ENABLED: 'true',
        TURNSTILE_SITE_KEY: '0x4AAAAAARealSiteKey',
        TURNSTILE_SECRET_KEY: '0x4AAAAAARealSecretKey',
        DB_SSL: 'false'
      }),
      /DB_SSL=false is forbidden in production/
    );

    assert.throws(
      () => validateProductionStartupConfig({
        NODE_ENV: 'production',
        APP_BASE_URL: 'https://alumni.onrender.com',
        TURNSTILE_ENABLED: 'true',
        TURNSTILE_SITE_KEY: '0x4AAAAAARealSiteKey',
        TURNSTILE_SECRET_KEY: '0x4AAAAAARealSecretKey',
        DB_SSL_REJECT_UNAUTHORIZED: 'false'
      }),
      /DB_SSL_REJECT_UNAUTHORIZED=false is forbidden in production/
    );

    const res = validateProductionStartupConfig({
      NODE_ENV: 'production',
      APP_BASE_URL: 'https://alumni.onrender.com',
      TURNSTILE_ENABLED: 'true',
      TURNSTILE_SITE_KEY: '0x4AAAAAARealSiteKey',
      TURNSTILE_SECRET_KEY: '0x4AAAAAARealSecretKey'
    });
    assert.strictEqual(res.dbSslEnforced, true);
  });

  // 5. Real loaded Express router stack verification in production mode (no server listen, no DB)
  await test('app.js router stack excludes debug/Swagger routes and keeps health routes in NODE_ENV=production', () => {
    const inspectScript = `
      const app = require('./src/app');
      const routes = [];
      for (const layer of app._router.stack) {
        if (layer.route && layer.route.path) {
          routes.push(layer.route.path);
        } else if (layer.regexp && layer.regexp.source) {
          routes.push(layer.regexp.source);
        }
      }
      process.stdout.write(JSON.stringify(routes));
      process.exit(0);
    `;
    const output = execFileSync(process.execPath, ['-e', inspectScript], {
      cwd: __dirname,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        SESSION_SECRET: '8d4f2a9c7e1b6035a2f9c4e8b1d7a6035f2c8e4a9b1d7035',
        COOKIE_SECURE: 'true',
        APP_BASE_URL: 'https://alumni.onrender.com',
        TURNSTILE_ENABLED: 'true',
        TURNSTILE_SITE_KEY: '0x4AAAAAARealSiteKey',
        TURNSTILE_SECRET_KEY: '0x4AAAAAARealSecretKey',
        DB_SSL: 'true'
      },
      encoding: 'utf8'
    });
    const routes = JSON.parse(output);
    const joined = routes.join('\n');

    assert.strictEqual(routes.includes('/hello'), false);
    assert.strictEqual(routes.includes('/hello/esra'), false);
    assert.strictEqual(routes.includes('/sum/:number1/:number2'), false);
    assert.strictEqual(routes.includes('/api/swagger/doc.json'), false);
    assert.strictEqual(joined.includes('swagger'), false);
    assert.strictEqual(joined.includes('\\/alumni'), false);
    assert.strictEqual(routes.includes('/api/health'), true);
    assert.strictEqual(routes.includes('/health'), true);
    assert.strictEqual(routes.includes('/ok'), true);
  });

  console.log(`All ${passed} Phase C production security tests passed.`);
}

runTests().catch((err) => {
  console.error('Phase C security test failed:', err);
  process.exit(1);
});
