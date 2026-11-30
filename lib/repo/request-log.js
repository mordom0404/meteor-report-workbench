'use strict'
// 请求日志：只记录有诊断价值的 API 请求（/v1 与控制台变更），不记录轮询。

const crypto = require('crypto')

function newId() {
  return Date.now().toString(36) + '_' + crypto.randomBytes(5).toString('hex')
}

class RequestLogRepo {
  constructor(db) {
    this.db = db
  }

  async add(entry) {
    const id = newId()
    await this.db.run(
      'INSERT INTO request_log ' +
      '(id, ts_ms, method, path, status, duration_ms, token_id, event_id, error_code, note, ip_hash) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        id,
        Number(entry.tsMs || Date.now()),
        String(entry.method || ''),
        String(entry.path || ''),
        Number(entry.status) || 0,
        Number(entry.durationMs) || 0,
        entry.tokenId || null,
        entry.eventId || null,
        entry.errorCode || null,
        entry.note ? String(entry.note).slice(0, 300) : null,
        entry.ipHash || null,
      ]
    )
    return id
  }

  async list(options) {
    const opts = options || {}
    const limit = Math.min(500, Math.max(1, Number(opts.limit) || 100))
    const where = []
    const params = []
    if (opts.level === 'error') {
      where.push('status >= 400')
    }
    if (opts.status) {
      where.push('status = ?')
      params.push(Number(opts.status))
    }
    if (opts.eventId) {
      where.push('event_id = ?')
      params.push(String(opts.eventId))
    }
    if (opts.tokenId) {
      where.push('token_id = ?')
      params.push(String(opts.tokenId))
    }
    if (opts.cursor) {
      try {
        const cursor = JSON.parse(Buffer.from(String(opts.cursor), 'base64url').toString('utf8'))
        if (cursor && cursor.t && cursor.i) {
          where.push('(ts_ms < ? OR (ts_ms = ? AND id < ?))')
          params.push(Number(cursor.t), Number(cursor.t), String(cursor.i))
        }
      } catch (error) {
        // 无效游标按第一页处理。
      }
    }
    const sql = 'SELECT * FROM request_log' +
      (where.length ? ' WHERE ' + where.join(' AND ') : '') +
      ' ORDER BY ts_ms DESC, id DESC LIMIT ?'
    const rows = await this.db.all(sql, params.concat([limit + 1]))
    const page = rows.slice(0, limit)
    const last = page[page.length - 1]
    return {
      items: page.map(function (row) {
        return {
          id: row.id,
          at: new Date(Number(row.ts_ms)).toISOString(),
          ts_ms: Number(row.ts_ms),
          method: row.method,
          path: row.path,
          status: Number(row.status),
          duration_ms: Number(row.duration_ms),
          token_id: row.token_id || null,
          event_id: row.event_id || null,
          error_code: row.error_code || null,
          note: row.note || '',
        }
      }),
      nextCursor: rows.length > limit && last
        ? Buffer.from(JSON.stringify({ t: Number(last.ts_ms), i: last.id })).toString('base64url')
        : null,
    }
  }

  async prune(days) {
    const keepDays = Number(days)
    if (!Number.isFinite(keepDays) || keepDays <= 0) return 0
    const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000
    const result = await this.db.run('DELETE FROM request_log WHERE ts_ms < ?', [cutoff])
    return result && result.changes ? Number(result.changes) : 0
  }

  async count() {
    const row = await this.db.get('SELECT COUNT(*) AS n FROM request_log')
    return row ? Number(row.n) || 0 : 0
  }
}

module.exports = { RequestLogRepo }
