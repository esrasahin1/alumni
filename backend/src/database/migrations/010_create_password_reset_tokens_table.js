/**
 * Migration: 010_create_password_reset_tokens_table
 * Creates the 'password_reset_tokens' table storing only SHA-256 hashed,
 * expiring, single-use password reset tokens linked to users(id).
 */

module.exports = {
  name: '010_create_password_reset_tokens_table',
  async up(connection) {
    const sql = `
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
        user_id INT UNSIGNED NOT NULL,
        token_hash CHAR(64) NOT NULL UNIQUE,
        expires_at DATETIME NOT NULL,
        used_at DATETIME NULL DEFAULT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_password_reset_tokens_user_id (user_id),
        INDEX idx_password_reset_tokens_expires_at (expires_at),
        CONSTRAINT fk_password_reset_tokens_user_id
          FOREIGN KEY (user_id) REFERENCES users(id)
          ON DELETE CASCADE
          ON UPDATE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `;
    await connection.query(sql);
  },
  async down(connection) {
    await connection.query('DROP TABLE IF EXISTS password_reset_tokens;');
  }
};
