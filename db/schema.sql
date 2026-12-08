-- ============================================================
--  晓问校园 · 数据库结构（SQLite 版，默认）
--  服务启动时会自动执行，无需手动导入。
--  若改用 MySQL，见 server.js 里的 MYSQL_DDL（字段保持一致）。
-- ============================================================

-- 用户表：学生信息 + 登录凭证
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  student_no    TEXT    NOT NULL UNIQUE,        -- 学号，登录账号
  name          TEXT    NOT NULL,               -- 姓名
  college       TEXT    DEFAULT '',             -- 学院
  grade         TEXT    DEFAULT '',             -- 年级
  password_hash TEXT    NOT NULL,               -- scrypt 哈希，格式 salt:hash
  role          TEXT    NOT NULL DEFAULT 'student',  -- student | admin
  status        TEXT    NOT NULL DEFAULT 'active',   -- active | disabled
  created_at    TEXT    NOT NULL DEFAULT (datetime('now', 'localtime')),
  last_login_at TEXT
);

-- 问答记录：每次提问都落库，便于统计高频问题、优化知识库
CREATE TABLE IF NOT EXISTS conversations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  question   TEXT    NOT NULL,
  kb_id      TEXT,                              -- 命中的知识条目
  page       INTEGER,                           -- ★ 手册内页页码
  chapter    TEXT,                              -- 条款位置
  created_at TEXT    NOT NULL DEFAULT (datetime('now', 'localtime')),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- 登录/操作审计（可选，但比赛演示时能说明"有留痕"）
CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER,
  action     TEXT NOT NULL,
  detail     TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE INDEX IF NOT EXISTS idx_conv_user  ON conversations(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_conv_kb    ON conversations(kb_id);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(created_at DESC);