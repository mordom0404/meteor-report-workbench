'use strict'
// 幂等键存储。行为与 v0.1 完全一致：同 key + 同 body 返回缓存响应，不同 body 冲突。

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000

class IdempotencyRepo {
  constructor(db) {
    this.db = db
  }

  async get(key) {
    const row = await this.db.get(
      'SELECT * FROM idempotency WHERE idempotency_key = ? AND expires_at_ms > ?',
      [String(key), Date.now()]
    )
    if (!row) return null
    let response = {}
    try {
      response = JSON.parse(row.response || '{}')
    } catch (error) {
      response = {}
    }
    return {
      key: row.idempotency_key,
      hash: row.body_hash,
      response: response,
      createdAt: Number(row.created_at_ms),
      eventId: row.event_id,
      revision: row.revision === null ? null : Number(row.revision),
      expiresAt: Number(row.expires_at_ms),
    }
  }

  async set(entry) {
    return this.setNoTx(this.db, entry)
  }

  async setNoTx(tx, entry) {
    const params = [
      entry.key,
      entry.hash,
      entry.eventId || null,
      entry.revision === undefined ? null : entry.revision,
      JSON.stringify(entry.response || {}),
      Number(entry.createdAt || Date.now()),
      Number(entry.expiresAt || (Date.now() + RETENTION_MS)),
    ]
    const sql = tx.driver === 'mysql'
      ? 'INSERT INTO idempotency ' +
        '(idempotency_key, body_hash, event_id, revision, response, created_at_ms, expires_at_ms) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE ' +
        'body_hash = VALUES(body_hash), event_id = VALUES(event_id), revision = VALUES(revision), ' +
        'response = VALUES(response), created_at_ms = VALUES(created_at_ms), ' +
        'expires_at_ms = VALUES(expires_at_ms)'
      : 'INSERT INTO idempotency ' +
        '(idempotency_key, body_hash, event_id, revision, response, created_at_ms, expires_at_ms) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(idempotency_key) DO UPDATE SET ' +
        'body_hash = excluded.body_hash, event_id = excluded.event_id, revision = excluded.revision, ' +
        'response = excluded.response, created_at_ms = excluded.created_at_ms, ' +
        'expires_at_ms = excluded.expires_at_ms'
    await tx.run(sql, params)
  }

  async prune() {
    const result = await this.db.run('DELETE FROM idempotency WHERE expires_at_ms <= ?', [Date.now()])
    return result && result.changes ? Number(result.changes) : 0
  }

  async count() {
    const row = await this.db.get('SELECT COUNT(*) AS n FROM idempotency WHERE expires_at_ms > ?', [Date.now()])
    return row ? Number(row.n) || 0 : 0
  }
}

module.exports = { IdempotencyRepo, RETENTION_MS }
