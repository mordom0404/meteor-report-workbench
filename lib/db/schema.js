'use strict'
// 数据库 schema。当前只实现 SQLite；MySQL 会在 M5 用同一套逻辑字段生成方言 DDL。
//
// 约定：
//  - 时间一律 BIGINT 毫秒（UTC），API 层再转 ISO；
//  - event payload 存 TEXT，保证契约新增字段不需要迁移；
//  - 不建外键，删除/清理在事务里由 Repository 保证；
//  - 索引只覆盖控制台会筛选/排序的稳定字段。

const SCHEMA_VERSION = 2

const SQLITE_DDL = [
  `CREATE TABLE IF NOT EXISTS events (
    event_id TEXT PRIMARY KEY,
    schema_id TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL,
    first_received_at_ms INTEGER NOT NULL,
    received_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    observed_at_ms INTEGER,
    detected_at_ms INTEGER,
    night_date TEXT NOT NULL DEFAULT '',
    station_id TEXT,
    station_name TEXT,
    camera_id TEXT,
    mode TEXT,
    app_version TEXT,
    session_id TEXT,
    is_test INTEGER NOT NULL DEFAULT 0,
    target_count INTEGER NOT NULL DEFAULT 0,
    primary_class TEXT,
    primary_shower TEXT,
    token_id TEXT,
    last_token_id TEXT,
    body_hash TEXT NOT NULL,
    key_format_ok INTEGER NOT NULL DEFAULT 1,
    unknown_fields TEXT NOT NULL DEFAULT '[]',
    payload TEXT NOT NULL,
    search_text TEXT NOT NULL DEFAULT '',
    pinned INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    deleted_at_ms INTEGER,
    deleted_reason TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS event_revisions (
    event_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    body_hash TEXT NOT NULL,
    received_at_ms INTEGER NOT NULL,
    token_id TEXT,
    payload TEXT,
    payload_available INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (event_id, revision)
  )`,

  `CREATE TABLE IF NOT EXISTS event_media (
    event_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    storage TEXT NOT NULL DEFAULT 'local',
    file_key TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT,
    content_type TEXT,
    uploaded_at_ms INTEGER NOT NULL,
    local_key TEXT,
    sync_state TEXT NOT NULL DEFAULT 'none',
    sync_target TEXT,
    sync_attempts INTEGER NOT NULL DEFAULT 0,
    sync_error TEXT,
    synced_at_ms INTEGER,
    local_expires_at_ms INTEGER,
    PRIMARY KEY (event_id, kind)
  )`,

  `CREATE TABLE IF NOT EXISTS media_sync_queue (
    event_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_profile TEXT NOT NULL,
    local_key TEXT NOT NULL,
    content_type TEXT,
    size INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_ms INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (event_id, kind, target_profile)
  )`,

  `CREATE TABLE IF NOT EXISTS event_classes (
    event_id TEXT NOT NULL,
    class TEXT NOT NULL,
    PRIMARY KEY (event_id, class)
  )`,

  `CREATE TABLE IF NOT EXISTS event_showers (
    event_id TEXT NOT NULL,
    designation TEXT NOT NULL,
    iau_no TEXT,
    name_cn TEXT,
    PRIMARY KEY (event_id, designation)
  )`,

  `CREATE TABLE IF NOT EXISTS tokens (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    scopes TEXT,
    created_at_ms INTEGER NOT NULL,
    last_used_at_ms INTEGER,
    revoked_at_ms INTEGER,
    note TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS idempotency (
    idempotency_key TEXT PRIMARY KEY,
    body_hash TEXT NOT NULL,
    event_id TEXT,
    revision INTEGER,
    response TEXT,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL
  )`,

  `CREATE TABLE IF NOT EXISTS request_log (
    id TEXT PRIMARY KEY,
    ts_ms INTEGER NOT NULL,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    status INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    token_id TEXT,
    event_id TEXT,
    error_code TEXT,
    note TEXT,
    ip_hash TEXT
  )`,

  `CREATE TABLE IF NOT EXISTS settings (
    setting_key TEXT PRIMARY KEY,
    setting_value TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
  )`,

  `CREATE INDEX IF NOT EXISTS idx_events_received ON events(received_at_ms DESC, event_id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_observed ON events(observed_at_ms DESC, event_id)`,
  `CREATE INDEX IF NOT EXISTS idx_events_night ON events(night_date, received_at_ms DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_station ON events(station_id, received_at_ms DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_camera ON events(camera_id, received_at_ms DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_token ON events(token_id, received_at_ms DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_test ON events(is_test, received_at_ms DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_pinned ON events(pinned, received_at_ms DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_deleted ON events(deleted_at_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_revisions_event ON event_revisions(event_id, revision)`,
  `CREATE INDEX IF NOT EXISTS idx_media_sync_state ON event_media(sync_state, local_expires_at_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_media_sync_queue_next ON media_sync_queue(next_attempt_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_classes_class ON event_classes(class, event_id)`,
  `CREATE INDEX IF NOT EXISTS idx_showers_designation ON event_showers(designation, event_id)`,
  `CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency(expires_at_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_request_log_ts ON request_log(ts_ms DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_request_log_event ON request_log(event_id, ts_ms DESC)`,
]

const MIGRATION_V2 = [
  'ALTER TABLE event_media ADD COLUMN local_key TEXT',
  "ALTER TABLE event_media ADD COLUMN sync_state TEXT NOT NULL DEFAULT 'none'",
  'ALTER TABLE event_media ADD COLUMN sync_target TEXT',
  'ALTER TABLE event_media ADD COLUMN sync_attempts INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE event_media ADD COLUMN sync_error TEXT',
  'ALTER TABLE event_media ADD COLUMN synced_at_ms INTEGER',
  'ALTER TABLE event_media ADD COLUMN local_expires_at_ms INTEGER',
  `CREATE TABLE IF NOT EXISTS media_sync_queue (
    event_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    target_profile TEXT NOT NULL,
    local_key TEXT NOT NULL,
    content_type TEXT,
    size INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_ms INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (event_id, kind, target_profile)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_media_sync_state ON event_media(sync_state, local_expires_at_ms)',
  'CREATE INDEX IF NOT EXISTS idx_media_sync_queue_next ON media_sync_queue(next_attempt_ms)',
]

function ensureSchema(db) {
  if (db.driver !== 'sqlite') {
    throw new Error('ensureSchema 暂只支持 SQLite')
  }
  const row = db.get('PRAGMA user_version')
  const version = row && Number(row.user_version) || 0
  if (version >= SCHEMA_VERSION) return { version: version, changed: false }

  // 同步执行，避免 openDatabase 返回时事务还没提交。
  db.exec('BEGIN IMMEDIATE')
  try {
    if (version === 0) {
      db.exec(SQLITE_DDL.join(';\n'))
    } else if (version === 1) {
      for (const statement of MIGRATION_V2) {
        try {
          db.exec(statement)
        } catch (error) {
          if (!/duplicate column name/i.test(String(error && error.message))) throw error
        }
      }
    }
    db.exec('PRAGMA user_version = ' + SCHEMA_VERSION + ';')
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch (rollbackError) {
      // ignore
    }
    throw error
  }
  return { version: SCHEMA_VERSION, changed: true }
}

module.exports = { ensureSchema, SCHEMA_VERSION, SQLITE_DDL, MIGRATION_V2 }
