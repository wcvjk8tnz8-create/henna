/**
 * D1 schema —— 与 worker/migrations/0001_init.sql 保持完全一致。
 * /api/init 端点会执行这份 SQL（幂等，全部 IF NOT EXISTS）。
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user',
  quota         INTEGER NOT NULL DEFAULT 50,
  used          INTEGER NOT NULL DEFAULT 0,
  api_key       TEXT,
  status        TEXT NOT NULL DEFAULT 'active',
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_email ON user(email);

CREATE TABLE IF NOT EXISTS mail_address (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  address    TEXT NOT NULL UNIQUE,
  domain     TEXT NOT NULL,
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_address_user ON mail_address(user_id);

CREATE TABLE IF NOT EXISTS mail_message (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  address_id INTEGER,
  direction  TEXT NOT NULL DEFAULT 'in',
  message_id TEXT,
  from_addr  TEXT NOT NULL DEFAULT '',
  from_name  TEXT NOT NULL DEFAULT '',
  to_addr    TEXT NOT NULL DEFAULT '',
  subject    TEXT NOT NULL DEFAULT '',
  text_body  TEXT,
  html_body  TEXT,
  is_read    INTEGER NOT NULL DEFAULT 0,
  is_star    INTEGER NOT NULL DEFAULT 0,
  is_spam    INTEGER NOT NULL DEFAULT 0,
  spam_score REAL NOT NULL DEFAULT 0,
  spam_reason TEXT NOT NULL DEFAULT '',
  spam_source TEXT NOT NULL DEFAULT '',
  external_id TEXT,
  size       INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_msg_user ON mail_message(user_id, direction, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_msg_addr ON mail_message(address_id);

CREATE TABLE IF NOT EXISTS mail_attachment (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL,
  name       TEXT NOT NULL,
  mime       TEXT NOT NULL DEFAULT 'application/octet-stream',
  size       INTEGER NOT NULL DEFAULT 0,
  r2_key     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_att_msg ON mail_attachment(message_id);

CREATE TABLE IF NOT EXISTS mail_provider (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL,
  config     TEXT NOT NULL DEFAULT '{}',
  enabled    INTEGER NOT NULL DEFAULT 1,
  weight     INTEGER NOT NULL DEFAULT 100,
  daily_used INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mail_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER,
  provider_id INTEGER,
  provider    TEXT NOT NULL DEFAULT '',
  from_addr   TEXT NOT NULL DEFAULT '',
  to_addr     TEXT NOT NULL DEFAULT '',
  subject     TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'success',
  error       TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_log_user ON mail_log(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS mail_rule (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL,
  name          TEXT NOT NULL,
  match_address TEXT NOT NULL DEFAULT '',
  match_from    TEXT NOT NULL DEFAULT '',
  match_subject TEXT NOT NULL DEFAULT '',
  action        TEXT NOT NULL DEFAULT 'webhook',
  target        TEXT NOT NULL DEFAULT '',
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rule_user ON mail_rule(user_id);

CREATE TABLE IF NOT EXISTS invite_code (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  code       TEXT NOT NULL UNIQUE,
  role       TEXT NOT NULL DEFAULT 'user',
  quota      INTEGER NOT NULL DEFAULT 50,
  max_use    INTEGER NOT NULL DEFAULT 1,
  used       INTEGER NOT NULL DEFAULT 0,
  expire_at  INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS setting (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS inbound_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  source     TEXT NOT NULL DEFAULT '',
  event_id   TEXT NOT NULL DEFAULT '',
  from_addr  TEXT NOT NULL DEFAULT '',
  to_addr    TEXT NOT NULL DEFAULT '',
  subject    TEXT NOT NULL DEFAULT '',
  owner_id   INTEGER,
  message_id INTEGER,
  status     TEXT NOT NULL DEFAULT '',
  reason     TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbound_time ON inbound_log(created_at DESC);

/** 发信状态回执事件（Resend webhook → /api/webhooks） */
CREATE TABLE IF NOT EXISTS delivery_event (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type          TEXT NOT NULL DEFAULT '',
  email_id            TEXT NOT NULL DEFAULT '',
  message_id          TEXT NOT NULL DEFAULT '',
  subject             TEXT NOT NULL DEFAULT '',
  to_addr             TEXT NOT NULL DEFAULT '',
  matched_message_id  INTEGER,
  reason              TEXT NOT NULL DEFAULT '',
  created_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delivery_email ON delivery_event(email_id);
`;

/** 拆分执行：D1 的 prepare().all() 不接受多语句，必须手工切分 */
export function splitSql(sql: string): string[] {
  return sql
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith('--'));
}

/**
 * 老库加列。SQLite 不支持 ADD COLUMN IF NOT EXISTS，
 * 所以逐条试，列已存在会报 duplicate column name —— 吞掉即可。
 * 这样 /api/init 反复跑都安全。
 */
const COLUMN_MIGRATIONS = [
  'ALTER TABLE mail_message ADD COLUMN external_id TEXT',
  'ALTER TABLE mail_message ADD COLUMN is_spam INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE mail_message ADD COLUMN spam_score REAL NOT NULL DEFAULT 0',
  "ALTER TABLE mail_message ADD COLUMN spam_reason TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE mail_message ADD COLUMN spam_source TEXT NOT NULL DEFAULT ''",
  // 对标 Cloud Mail：验证码识别、抄送密送、投递状态回执
  "ALTER TABLE mail_message ADD COLUMN code TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE mail_message ADD COLUMN code_source TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE mail_message ADD COLUMN cc_addr TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE mail_message ADD COLUMN bcc_addr TEXT NOT NULL DEFAULT ''",
  "ALTER TABLE mail_message ADD COLUMN delivery_status TEXT NOT NULL DEFAULT ''",
  'ALTER TABLE mail_message ADD COLUMN delivery_event_id TEXT',
];

export async function ensureSchema(db: D1Database): Promise<void> {
  for (const stmt of splitSql(SCHEMA_SQL)) {
    await db.prepare(stmt).run();
  }
  for (const stmt of COLUMN_MIGRATIONS) {
    try {
      await db.prepare(stmt).run();
    } catch {
      /* 列已存在 */
    }
  }
  // 依赖新增列的索引必须等加列跑完再建，且老库里可能已存在 —— 逐条容错
  for (const stmt of [
    'CREATE INDEX IF NOT EXISTS idx_msg_external ON mail_message(external_id)',
    'CREATE INDEX IF NOT EXISTS idx_inbound_time ON inbound_log(created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_msg_delivery ON mail_message(delivery_event_id)',
  ]) {
    try {
      await db.prepare(stmt).run();
    } catch {
      /* 索引已存在或表还没建 */
    }
  }
}
