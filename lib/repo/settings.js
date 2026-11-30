'use strict'
// 运行期设置：保留策略、配额、控制台口令哈希、迁移标记等。
// setting_value 统一存字符串；JSON 由调用方自己序列化。

class SettingsRepo {
  constructor(db) {
    this.db = db
  }

  async get(key, fallback) {
    const row = await this.db.get('SELECT setting_value FROM settings WHERE setting_key = ?', [String(key)])
    if (!row) return fallback === undefined ? null : fallback
    return row.setting_value
  }

  async getJson(key, fallback) {
    const raw = await this.get(key, null)
    if (raw === null) return fallback === undefined ? null : fallback
    try {
      return JSON.parse(raw)
    } catch (error) {
      return fallback === undefined ? null : fallback
    }
  }

  async set(key, value) {
    return this.setNoTx(this.db, key, value)
  }

  async setNoTx(tx, key, value) {
    const sql = tx.driver === 'mysql'
      ? 'INSERT INTO settings (setting_key, setting_value, updated_at_ms) VALUES (?, ?, ?) ' +
        'ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_at_ms = VALUES(updated_at_ms)'
      : 'INSERT INTO settings (setting_key, setting_value, updated_at_ms) VALUES (?, ?, ?) ' +
        'ON CONFLICT(setting_key) DO UPDATE SET ' +
        'setting_value = excluded.setting_value, updated_at_ms = excluded.updated_at_ms'
    await tx.run(sql, [String(key), String(value), Date.now()])
    return value
  }

  async setJson(key, value) {
    return this.set(key, JSON.stringify(value))
  }

  async delete(key) {
    await this.db.run('DELETE FROM settings WHERE setting_key = ?', [String(key)])
  }

  async all() {
    const rows = await this.db.all('SELECT setting_key, setting_value, updated_at_ms FROM settings ORDER BY setting_key')
    const result = {}
    for (const row of rows) {
      result[row.setting_key] = row.setting_value
    }
    return result
  }
}

module.exports = { SettingsRepo }
