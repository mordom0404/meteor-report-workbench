'use strict'
// MySQL schema。字段语义与 SQLite 版本一致，只做方言差异：
// TEXT/LONGTEXT 代替 TEXT，索引长度控制在 utf8mb4 的 3072 字节内。

const DDL = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    version INT NOT NULL,
    applied_at_ms BIGINT NOT NULL,
    PRIMARY KEY (version)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS events (
    event_id VARCHAR(255) NOT NULL,
    schema_id VARCHAR(64) NOT NULL DEFAULT '',
    revision INT NOT NULL,
    first_received_at_ms BIGINT NOT NULL,
    received_at_ms BIGINT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    observed_at_ms BIGINT NULL,
    detected_at_ms BIGINT NULL,
    night_date CHAR(10) NOT NULL DEFAULT '',
    station_id VARCHAR(191) NULL,
    station_name VARCHAR(255) NULL,
    camera_id VARCHAR(191) NULL,
    mode VARCHAR(64) NULL,
    app_version VARCHAR(64) NULL,
    session_id VARCHAR(255) NULL,
    is_test TINYINT NOT NULL DEFAULT 0,
    target_count INT NOT NULL DEFAULT 0,
    primary_class VARCHAR(64) NULL,
    primary_shower VARCHAR(64) NULL,
    token_id VARCHAR(64) NULL,
    last_token_id VARCHAR(64) NULL,
    body_hash CHAR(64) NOT NULL,
    key_format_ok TINYINT NOT NULL DEFAULT 1,
    unknown_fields LONGTEXT NULL,
    payload LONGTEXT NOT NULL,
    search_text TEXT NULL,
    pinned TINYINT NOT NULL DEFAULT 0,
    note TEXT NULL,
    deleted_at_ms BIGINT NULL,
    deleted_reason VARCHAR(80) NULL,
    PRIMARY KEY (event_id),
    KEY idx_events_received (received_at_ms, event_id),
    KEY idx_events_observed (observed_at_ms, event_id),
    KEY idx_events_night (night_date, received_at_ms),
    KEY idx_events_station (station_id, received_at_ms),
    KEY idx_events_camera (camera_id, received_at_ms),
    KEY idx_events_token (token_id, received_at_ms),
    KEY idx_events_test (is_test, received_at_ms),
    KEY idx_events_pinned (pinned, received_at_ms),
    KEY idx_events_deleted (deleted_at_ms)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS event_revisions (
    event_id VARCHAR(255) NOT NULL,
    revision INT NOT NULL,
    body_hash CHAR(64) NOT NULL,
    received_at_ms BIGINT NOT NULL,
    token_id VARCHAR(64) NULL,
    payload LONGTEXT NULL,
    payload_available TINYINT NOT NULL DEFAULT 1,
    PRIMARY KEY (event_id, revision)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS event_media (
    event_id VARCHAR(255) NOT NULL,
    kind VARCHAR(32) NOT NULL,
    storage VARCHAR(64) NOT NULL DEFAULT 'local',
    file_key VARCHAR(512) NOT NULL,
    size BIGINT NOT NULL DEFAULT 0,
    sha256 CHAR(64) NULL,
    content_type VARCHAR(127) NULL,
    uploaded_at_ms BIGINT NOT NULL,
    local_key VARCHAR(512) NULL,
    sync_state VARCHAR(16) NOT NULL DEFAULT 'none',
    sync_target VARCHAR(64) NULL,
    sync_attempts INT NOT NULL DEFAULT 0,
    sync_error TEXT NULL,
    synced_at_ms BIGINT NULL,
    local_expires_at_ms BIGINT NULL,
    PRIMARY KEY (event_id, kind),
    KEY idx_media_sync_state (sync_state, local_expires_at_ms)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS media_sync_queue (
    event_id VARCHAR(255) NOT NULL,
    kind VARCHAR(32) NOT NULL,
    target_profile VARCHAR(64) NOT NULL,
    local_key VARCHAR(512) NOT NULL,
    content_type VARCHAR(127) NULL,
    size BIGINT NOT NULL DEFAULT 0,
    sha256 CHAR(64) NULL,
    attempts INT NOT NULL DEFAULT 0,
    next_attempt_ms BIGINT NOT NULL DEFAULT 0,
    last_error TEXT NULL,
    created_at_ms BIGINT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    PRIMARY KEY (event_id, kind, target_profile),
    KEY idx_media_sync_queue_next (next_attempt_ms)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS event_classes (
    event_id VARCHAR(255) NOT NULL,
    class VARCHAR(64) NOT NULL,
    PRIMARY KEY (event_id, class),
    KEY idx_classes_class (class, event_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS event_showers (
    event_id VARCHAR(255) NOT NULL,
    designation VARCHAR(64) NOT NULL,
    iau_no VARCHAR(16) NULL,
    name_cn VARCHAR(128) NULL,
    PRIMARY KEY (event_id, designation),
    KEY idx_showers_designation (designation, event_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS tokens (
    id VARCHAR(64) NOT NULL,
    label VARCHAR(80) NOT NULL,
    token_hash CHAR(64) NOT NULL,
    token_prefix VARCHAR(32) NOT NULL,
    scopes TEXT NULL,
    created_at_ms BIGINT NOT NULL,
    last_used_at_ms BIGINT NULL,
    revoked_at_ms BIGINT NULL,
    note VARCHAR(500) NULL,
    PRIMARY KEY (id),
    UNIQUE KEY uniq_tokens_hash (token_hash)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS idempotency (
    idempotency_key VARCHAR(191) NOT NULL,
    body_hash CHAR(64) NOT NULL,
    event_id VARCHAR(255) NULL,
    revision INT NULL,
    response LONGTEXT NULL,
    created_at_ms BIGINT NOT NULL,
    expires_at_ms BIGINT NOT NULL,
    PRIMARY KEY (idempotency_key),
    KEY idx_idempotency_expires (expires_at_ms)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS request_log (
    id VARCHAR(64) NOT NULL,
    ts_ms BIGINT NOT NULL,
    method VARCHAR(8) NOT NULL,
    path VARCHAR(512) NOT NULL,
    status INT NOT NULL,
    duration_ms INT NOT NULL DEFAULT 0,
    token_id VARCHAR(64) NULL,
    event_id VARCHAR(255) NULL,
    error_code VARCHAR(64) NULL,
    note VARCHAR(300) NULL,
    ip_hash VARCHAR(64) NULL,
    PRIMARY KEY (id),
    KEY idx_request_log_ts (ts_ms),
    KEY idx_request_log_event (event_id, ts_ms)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS settings (
    setting_key VARCHAR(191) NOT NULL,
    setting_value LONGTEXT NOT NULL,
    updated_at_ms BIGINT NOT NULL,
    PRIMARY KEY (setting_key)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
]

const MIGRATION_V2 = [
  'ALTER TABLE event_media ADD COLUMN local_key VARCHAR(512) NULL',
  "ALTER TABLE event_media ADD COLUMN sync_state VARCHAR(16) NOT NULL DEFAULT 'none'",
  'ALTER TABLE event_media ADD COLUMN sync_target VARCHAR(64) NULL',
  'ALTER TABLE event_media ADD COLUMN sync_attempts INT NOT NULL DEFAULT 0',
  'ALTER TABLE event_media ADD COLUMN sync_error TEXT NULL',
  'ALTER TABLE event_media ADD COLUMN synced_at_ms BIGINT NULL',
  'ALTER TABLE event_media ADD COLUMN local_expires_at_ms BIGINT NULL',
  "ALTER TABLE event_media MODIFY COLUMN storage VARCHAR(64) NOT NULL DEFAULT 'local'",
  'ALTER TABLE event_media ADD KEY idx_media_sync_state (sync_state, local_expires_at_ms)',
]

function isDuplicateDdl(error) {
  const code = String(error && error.code || '')
  const message = String(error && error.message || '')
  return code === 'ER_DUP_FIELDNAME' || code === 'ER_DUP_KEYNAME' ||
    /duplicate column|duplicate key name/i.test(message)
}

async function ensureMySqlSchema(db) {
  for (const statement of DDL) {
    await db.run(statement, [])
  }
  await db.run(
    'INSERT IGNORE INTO schema_migrations (version, applied_at_ms) VALUES (?, ?)',
    [1, Date.now()]
  )
  const row = await db.get('SELECT MAX(version) AS version FROM schema_migrations')
  const version = row ? Number(row.version) || 0 : 0
  if (version < 2) {
    for (const statement of MIGRATION_V2) {
      try {
        await db.run(statement, [])
      } catch (error) {
        if (!isDuplicateDdl(error)) throw error
      }
    }
    await db.run(
      'INSERT IGNORE INTO schema_migrations (version, applied_at_ms) VALUES (?, ?)',
      [2, Date.now()]
    )
  }
}

module.exports = { ensureMySqlSchema, DDL, MIGRATION_V2 }
