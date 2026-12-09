-- Migration: 009_add_auth_role_to_users
-- Description: Adds auth_role column ('user' | 'admin') separate from account type (role: 'student' | 'alumni' | NULL),
--              and enforces at most one admin via VIRTUAL single_admin_guard column + UNIQUE index (MySQL 8 & TiDB compatible).
-- Engine: InnoDB, Charset: utf8mb4

-- UP
ALTER TABLE users
  ADD COLUMN auth_role VARCHAR(50) NOT NULL DEFAULT 'user' AFTER role;

ALTER TABLE users
  ADD COLUMN single_admin_guard TINYINT
  GENERATED ALWAYS AS (CASE WHEN auth_role = 'admin' THEN 1 ELSE NULL END) VIRTUAL;

ALTER TABLE users
  ADD UNIQUE KEY uq_users_single_admin (single_admin_guard);

-- DOWN (Rollback)
-- ALTER TABLE users DROP INDEX uq_users_single_admin;
-- ALTER TABLE users DROP COLUMN single_admin_guard;
-- (Legacy MySQL 8 only, if chk_users_auth_role exists: ALTER TABLE users DROP CHECK chk_users_auth_role;)
-- ALTER TABLE users DROP COLUMN auth_role;
