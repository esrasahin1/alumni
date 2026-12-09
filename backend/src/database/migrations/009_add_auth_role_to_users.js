/**
 * Migration: 009_add_auth_role_to_users
 * Adds auth_role ('user' | 'admin', default 'user'),
 * separates authorization role from Student/Alumni account type in users.role,
 * and adds a VIRTUAL generated column + UNIQUE index ensuring at most 1 admin exists
 * (compatible with both MySQL 8 and TiDB Cloud Starter).
 */

module.exports = {
  name: '009_add_auth_role_to_users',
  async up(connection) {
    await connection.query(`
      ALTER TABLE users
        ADD COLUMN auth_role VARCHAR(50) NOT NULL DEFAULT 'user' AFTER role;
    `);
    await connection.query(`
      ALTER TABLE users
        ADD COLUMN single_admin_guard TINYINT
        GENERATED ALWAYS AS (CASE WHEN auth_role = 'admin' THEN 1 ELSE NULL END) VIRTUAL;
    `);
    await connection.query(`
      ALTER TABLE users
        ADD UNIQUE KEY uq_users_single_admin (single_admin_guard);
    `);
  },
  async down(connection) {
    await connection.query(`
      ALTER TABLE users
        DROP INDEX uq_users_single_admin;
    `);
    await connection.query(`
      ALTER TABLE users
        DROP COLUMN single_admin_guard;
    `);

    // Legacy MySQL 8 databases that ran the original 009 migration may have chk_users_auth_role.
    // Drop it conditionally so rollback succeeds on both legacy MySQL 8 and fresh TiDB/MySQL 8.
    const [checkConstraints] = await connection.query(`
      SELECT CONSTRAINT_NAME
      FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = 'users'
        AND CONSTRAINT_NAME = 'chk_users_auth_role'
        AND CONSTRAINT_TYPE = 'CHECK'
    `);
    if (Array.isArray(checkConstraints) && checkConstraints.length > 0) {
      await connection.query(`
        ALTER TABLE users
          DROP CHECK chk_users_auth_role;
      `);
    }

    await connection.query(`
      ALTER TABLE users
        DROP COLUMN auth_role;
    `);
  }
};
