const assert = require('assert');
const fs = require('fs');
const { buildSslConfig, getDbConfig } = require('./src/config/db');
const migration005 = require('./src/database/migrations/005_add_user_id_to_job_postings');
const migration006 = require('./src/database/migrations/006_update_job_postings_task2_rules');
const migration007 = require('./src/database/migrations/007_add_auth_and_profile_fields_to_users');
const migration009 = require('./src/database/migrations/009_add_auth_role_to_users');

async function runTests() {
  let passed = 0;
  async function test(name, fn) {
    await fn();
    passed += 1;
    console.log(`  PASS: ${name}`);
  }

  console.log('Running DB TLS & TiDB-compatible migration unit tests...');

  // 1. Local MySQL behavior preserved when DB_SSL is omitted or false (non-production)
  await test('omits ssl in development when DB_SSL is unset', () => {
    const ssl = buildSslConfig({ NODE_ENV: 'development' });
    assert.strictEqual(ssl, undefined);
    const cfg = getDbConfig('localhost', { NODE_ENV: 'development', DB_HOST: 'localhost', DB_PORT: '3306' });
    assert.strictEqual('ssl' in cfg, false);
  });

  await test('omits ssl in development when DB_SSL is false or 0', () => {
    assert.strictEqual(buildSslConfig({ NODE_ENV: 'development', DB_SSL: 'false' }), undefined);
    assert.strictEqual(buildSslConfig({ NODE_ENV: 'development', DB_SSL: '0' }), undefined);
    assert.strictEqual(buildSslConfig({ DB_SSL: 'false' }), undefined);
  });

  // 2. Non-production TLS enabled
  await test('enables TLSv1.2 with rejectUnauthorized=true when DB_SSL=true', () => {
    const ssl = buildSslConfig({ NODE_ENV: 'development', DB_SSL: 'true' });
    assert.deepStrictEqual(ssl, { minVersion: 'TLSv1.2', rejectUnauthorized: true });

    const cfg = getDbConfig('gateway01.example.tidbcloud.com', {
      NODE_ENV: 'development',
      DB_PORT: '4000',
      DB_SSL: '1'
    });
    assert.deepStrictEqual(cfg.ssl, { minVersion: 'TLSv1.2', rejectUnauthorized: true });
    assert.strictEqual(cfg.port, 4000);
  });

  await test('allows explicit DB_SSL_REJECT_UNAUTHORIZED=false only outside production', () => {
    const ssl = buildSslConfig({
      NODE_ENV: 'development',
      DB_SSL: 'true',
      DB_SSL_REJECT_UNAUTHORIZED: 'false'
    });
    assert.deepStrictEqual(ssl, { minVersion: 'TLSv1.2', rejectUnauthorized: false });
  });

  // 3. Production fail-secure TLS enforcement
  await test('enables TLSv1.2 and certificate verification by default in production', () => {
    const ssl = buildSslConfig({ NODE_ENV: 'production' });
    assert.deepStrictEqual(ssl, { minVersion: 'TLSv1.2', rejectUnauthorized: true });

    const sslExplicit = buildSslConfig({ NODE_ENV: 'production', DB_SSL: 'true', DB_SSL_REJECT_UNAUTHORIZED: 'true' });
    assert.deepStrictEqual(sslExplicit, { minVersion: 'TLSv1.2', rejectUnauthorized: true });
  });

  await test('forbids DB_SSL_REJECT_UNAUTHORIZED=false (and 0) in production', () => {
    assert.throws(
      () => buildSslConfig({ NODE_ENV: 'production', DB_SSL: 'true', DB_SSL_REJECT_UNAUTHORIZED: 'false' }),
      /DB_SSL_REJECT_UNAUTHORIZED=false is forbidden in production/
    );
    assert.throws(
      () => buildSslConfig({ NODE_ENV: 'production', DB_SSL_REJECT_UNAUTHORIZED: '0' }),
      /DB_SSL_REJECT_UNAUTHORIZED=false is forbidden in production/
    );
  });

  await test('forbids DB_SSL=false (and 0) in production', () => {
    assert.throws(
      () => buildSslConfig({ NODE_ENV: 'production', DB_SSL: 'false' }),
      /DB_SSL=false is forbidden in production/
    );
    assert.throws(
      () => buildSslConfig({ NODE_ENV: 'production', DB_SSL: '0' }),
      /DB_SSL=false is forbidden in production/
    );
  });

  // 4. Invalid boolean validation
  await test('rejects invalid DB_SSL and DB_SSL_REJECT_UNAUTHORIZED values', () => {
    assert.throws(
      () => buildSslConfig({ NODE_ENV: 'development', DB_SSL: 'yes' }),
      /DB_SSL must be a valid boolean/
    );
    assert.throws(
      () => buildSslConfig({ NODE_ENV: 'development', DB_SSL: 'true', DB_SSL_REJECT_UNAUTHORIZED: 'maybe' }),
      /DB_SSL_REJECT_UNAUTHORIZED must be a valid boolean/
    );
  });

  // 5. Optional CA configuration (inline PEM and file path)
  await test('decodes escaped newlines in DB_SSL_CA inline PEM', () => {
    const ssl = buildSslConfig({
      NODE_ENV: 'production',
      DB_SSL: 'true',
      DB_SSL_CA: '-----BEGIN CERTIFICATE-----\\nFAKE_CERT_DATA\\n-----END CERTIFICATE-----'
    });
    assert.strictEqual(
      ssl.ca,
      '-----BEGIN CERTIFICATE-----\nFAKE_CERT_DATA\n-----END CERTIFICATE-----'
    );
    assert.strictEqual(ssl.rejectUnauthorized, true);
  });

  await test('loads CA certificate from DB_SSL_CA_PATH and throws sanitized error on failure', () => {
    const originalReadFileSync = fs.readFileSync;
    try {
      fs.readFileSync = (filePath, encoding) => {
        if (filePath === '/fake/ca.pem' && encoding === 'utf8') {
          return '-----BEGIN CERTIFICATE-----\nMOCK_FILE_CA\n-----END CERTIFICATE-----';
        }
        throw new Error('ENOENT: secret-internal-path-should-not-leak');
      };

      const ssl = buildSslConfig({
        NODE_ENV: 'production',
        DB_SSL: 'true',
        DB_SSL_CA_PATH: '/fake/ca.pem'
      });
      assert.strictEqual(ssl.ca, '-----BEGIN CERTIFICATE-----\nMOCK_FILE_CA\n-----END CERTIFICATE-----');

      assert.throws(
        () => buildSslConfig({ NODE_ENV: 'production', DB_SSL: 'true', DB_SSL_CA_PATH: '/missing/ca.pem' }),
        (err) => {
          assert.match(err.message, /Failed to load database CA certificate from DB_SSL_CA_PATH/);
          assert.strictEqual(err.message.includes('secret-internal-path-should-not-leak'), false);
          return true;
        }
      );
    } finally {
      fs.readFileSync = originalReadFileSync;
    }
  });

  // 6. Dry-run migration SQL structure checks (mock connection, zero DB access)
  await test('migration 005 splits ADD COLUMN and ADD FOREIGN KEY into separate statements', async () => {
    const upQueries = [];
    await migration005.up({ query: async (sql) => upQueries.push(sql) });
    assert.strictEqual(upQueries.length, 2);
    assert.match(upQueries[0], /ADD COLUMN user_id/i);
    assert.strictEqual(/ADD CONSTRAINT/i.test(upQueries[0]), false);
    assert.match(upQueries[1], /ADD CONSTRAINT fk_job_postings_user_id/i);

    const downQueries = [];
    await migration005.down({ query: async (sql) => downQueries.push(sql) });
    assert.strictEqual(downQueries.length, 2);
    assert.match(downQueries[0], /DROP FOREIGN KEY fk_job_postings_user_id/i);
    assert.match(downQueries[1], /DROP COLUMN user_id/i);
  });

  await test('migration 006 splits MODIFY COLUMN statements in up and down', async () => {
    const upQueries = [];
    await migration006.up({ query: async (sql) => upQueries.push(sql) });
    assert.strictEqual(upQueries.length, 2);
    assert.match(upQueries[0], /MODIFY COLUMN title VARCHAR\(120\) NOT NULL/i);
    assert.match(upQueries[1], /MODIFY COLUMN description TEXT NULL/i);

    const downQueries = [];
    await migration006.down({ query: async (sql) => downQueries.push(sql) });
    assert.strictEqual(downQueries.length, 3);
    assert.match(downQueries[0], /UPDATE job_postings/i);
    assert.match(downQueries[1], /MODIFY COLUMN title VARCHAR\(255\) NOT NULL/i);
    assert.match(downQueries[2], /MODIFY COLUMN description TEXT NOT NULL/i);
  });

  await test('migration 007 splits ADD COLUMN and DROP COLUMN into four sequential statements', async () => {
    const upQueries = [];
    await migration007.up({ query: async (sql) => upQueries.push(sql) });
    assert.strictEqual(upQueries.length, 4);
    assert.match(upQueries[0], /ALTER TABLE users\s+ADD COLUMN password_hash VARCHAR\(255\) NULL AFTER email/i);
    assert.match(upQueries[1], /ALTER TABLE users\s+ADD COLUMN role VARCHAR\(50\) NULL AFTER password_hash/i);
    assert.match(upQueries[2], /ALTER TABLE users\s+ADD COLUMN department VARCHAR\(150\) NULL AFTER role/i);
    assert.match(upQueries[3], /ALTER TABLE users\s+ADD COLUMN graduation_year SMALLINT UNSIGNED NULL AFTER department/i);
    for (const q of upQueries) {
      assert.strictEqual((q.match(/ADD COLUMN/gi) || []).length, 1);
    }

    const downQueries = [];
    await migration007.down({ query: async (sql) => downQueries.push(sql) });
    assert.strictEqual(downQueries.length, 4);
    assert.match(downQueries[0], /ALTER TABLE users\s+DROP COLUMN graduation_year/i);
    assert.match(downQueries[1], /ALTER TABLE users\s+DROP COLUMN department/i);
    assert.match(downQueries[2], /ALTER TABLE users\s+DROP COLUMN role/i);
    assert.match(downQueries[3], /ALTER TABLE users\s+DROP COLUMN password_hash/i);
    for (const q of downQueries) {
      assert.strictEqual((q.match(/DROP COLUMN/gi) || []).length, 1);
    }
  });

  await test('migration 009 uses separate DDL, VIRTUAL single_admin_guard, and conditional DROP CHECK', async () => {
    const upQueries = [];
    await migration009.up({ query: async (sql) => upQueries.push(sql) });
    assert.strictEqual(upQueries.length, 3);
    assert.match(upQueries[0], /ADD COLUMN auth_role VARCHAR\(50\) NOT NULL DEFAULT 'user'/i);
    assert.match(upQueries[1], /ADD COLUMN single_admin_guard TINYINT/i);
    assert.match(upQueries[1], /\bVIRTUAL\b/i);
    assert.strictEqual(/\bSTORED\b/i.test(upQueries[1]), false);
    assert.match(upQueries[2], /ADD UNIQUE KEY uq_users_single_admin \(single_admin_guard\)/i);

    // Fresh TiDB / MySQL 8 rollback (no chk_users_auth_role)
    const tidbDownQueries = [];
    await migration009.down({
      query: async (sql) => {
        tidbDownQueries.push(sql);
        if (/INFORMATION_SCHEMA\.TABLE_CONSTRAINTS/i.test(sql)) {
          return [[]];
        }
        return [{}];
      }
    });
    assert.strictEqual(tidbDownQueries.length, 4);
    assert.strictEqual(tidbDownQueries.some((q) => /DROP CHECK/i.test(q)), false);

    // Legacy MySQL 8 rollback (chk_users_auth_role present)
    const legacyDownQueries = [];
    await migration009.down({
      query: async (sql) => {
        legacyDownQueries.push(sql);
        if (/INFORMATION_SCHEMA\.TABLE_CONSTRAINTS/i.test(sql)) {
          return [[{ CONSTRAINT_NAME: 'chk_users_auth_role' }]];
        }
        return [{}];
      }
    });
    assert.strictEqual(legacyDownQueries.length, 5);
    assert.strictEqual(legacyDownQueries.some((q) => /DROP CHECK chk_users_auth_role/i.test(q)), true);
  });

  console.log(`All ${passed} DB TLS & migration unit tests passed.`);
}

runTests().catch((err) => {
  console.error('Unit test failed:', err);
  process.exit(1);
});
