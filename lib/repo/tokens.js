'use strict'
// 客户端 Token：只存 sha256，创建时返回一次明文。
// config.token 作为引导 Token 种入（id=config），之后仍然有效，方便本地测试与
// conformance；控制台可以额外创建/吊销其它 Token。

const crypto = require('crypto')

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex')
}

function newToken() {
  return 'mrw_' + crypto.randomBytes(32).toString('base64url')
}

function prefixOf(token) {
  const value = String(token)
  return value.length <= 16 ? value.slice(0, 4) : value.slice(0, 12)
}

function parseScopes(raw) {
  if (!raw) return null
  try {
    return JSON.parse(raw)
  } catch (error) {
    return null
  }
}

class TokensRepo {
  constructor(db) {
    this.db = db
  }

  async ensureBootstrap(token) {
    if (!token) return null
    const hash = sha256(token)
    const existing = await this.db.get('SELECT * FROM tokens WHERE id = ?', ['config'])
    if (!existing) {
      await this.db.run(
        'INSERT INTO tokens (id, label, token_hash, token_prefix, scopes, created_at_ms, revoked_at_ms) ' +
        'VALUES (?, ?, ?, ?, NULL, ?, NULL)',
        ['config', '初始 Token（config.json）', hash, prefixOf(token), Date.now()]
      )
      return this.get('config')
    }
    if (existing.token_hash !== hash) {
      await this.db.run(
        'UPDATE tokens SET token_hash = ?, token_prefix = ?, revoked_at_ms = NULL WHERE id = ?',
        [hash, prefixOf(token), 'config']
      )
    }
    return this.get('config')
  }

  async get(id) {
    const row = await this.db.get('SELECT * FROM tokens WHERE id = ?', [String(id)])
    return row ? this.map(row) : null
  }

  async findByHash(hash) {
    const row = await this.db.get(
      'SELECT * FROM tokens WHERE token_hash = ? AND revoked_at_ms IS NULL',
      [String(hash)]
    )
    return row ? this.map(row) : null
  }

  async list() {
    const rows = await this.db.all('SELECT * FROM tokens ORDER BY created_at_ms ASC')
    return rows.map((row) => this.map(row))
  }

  async create(options) {
    const raw = newToken()
    const id = 'tk_' + crypto.randomBytes(8).toString('hex')
    const now = Date.now()
    const scopes = options && options.scopes ? JSON.stringify(options.scopes) : null
    await this.db.run(
      'INSERT INTO tokens (id, label, token_hash, token_prefix, scopes, created_at_ms, note) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?)',
      [
        id,
        String(options && options.label || '未命名 Token'),
        sha256(raw),
        prefixOf(raw),
        scopes,
        now,
        options && options.note ? String(options.note) : null,
      ]
    )
    return Object.assign(await this.get(id), { token: raw })
  }

  async update(id, patch) {
    const row = await this.db.get('SELECT * FROM tokens WHERE id = ?', [String(id)])
    if (!row) return null
    const label = patch.label === undefined ? row.label : String(patch.label)
    const scopes = patch.scopes === undefined
      ? row.scopes
      : (patch.scopes ? JSON.stringify(patch.scopes) : null)
    const note = patch.note === undefined ? row.note : (patch.note || null)
    await this.db.run('UPDATE tokens SET label = ?, scopes = ?, note = ? WHERE id = ?',
      [label, scopes, note, String(id)])
    return this.get(id)
  }

  async revoke(id) {
    await this.db.run('UPDATE tokens SET revoked_at_ms = ? WHERE id = ? AND revoked_at_ms IS NULL',
      [Date.now(), String(id)])
    return this.get(id)
  }

  async touch(id) {
    await this.db.run('UPDATE tokens SET last_used_at_ms = ? WHERE id = ?', [Date.now(), String(id)])
  }

  map(row) {
    return {
      id: row.id,
      label: row.label,
      token_hash: row.token_hash,
      token_prefix: row.token_prefix,
      scopes: parseScopes(row.scopes),
      created_at: row.created_at_ms ? new Date(Number(row.created_at_ms)).toISOString() : null,
      created_at_ms: Number(row.created_at_ms) || 0,
      last_used_at: row.last_used_at_ms ? new Date(Number(row.last_used_at_ms)).toISOString() : null,
      revoked_at: row.revoked_at_ms ? new Date(Number(row.revoked_at_ms)).toISOString() : null,
      revoked: !!row.revoked_at_ms,
      note: row.note || '',
    }
  }
}

module.exports = { TokensRepo, sha256, newToken, prefixOf }
