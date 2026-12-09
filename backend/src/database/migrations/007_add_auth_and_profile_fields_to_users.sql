-- Migration: 007_add_auth_and_profile_fields_to_users
-- Description: Adds nullable password_hash, role, department, and graduation_year columns to users
-- Engine: InnoDB, Charset: utf8mb4

-- UP
ALTER TABLE users
  ADD COLUMN password_hash VARCHAR(255) NULL AFTER email;

ALTER TABLE users
  ADD COLUMN role VARCHAR(50) NULL AFTER password_hash;

ALTER TABLE users
  ADD COLUMN department VARCHAR(150) NULL AFTER role;

ALTER TABLE users
  ADD COLUMN graduation_year SMALLINT UNSIGNED NULL AFTER department;

-- DOWN (Rollback)
-- ALTER TABLE users DROP COLUMN graduation_year;
-- ALTER TABLE users DROP COLUMN department;
-- ALTER TABLE users DROP COLUMN role;
-- ALTER TABLE users DROP COLUMN password_hash;
