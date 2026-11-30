'use strict'
// 数据库入口：根据 config.database.driver 打开 SQLite 或 MySQL。
// SQLite 在构造时同步建表；MySQL 在 db.init() 里连接并建表。

const path = require('path')
const { SqliteDatabase } = require('./sqlite')
const { ensureSchema } = require('./schema')

function openDatabase(config) {
  const database = config.database || {}
  const driver = String(database.driver || 'sqlite').toLowerCase()

  if (driver === 'sqlite') {
    const file = database.sqliteFile ||
      path.join(config.dataDir || path.resolve(__dirname, '..', '..', 'data'), 'meteor.db')
    const db = new SqliteDatabase(file)
    ensureSchema(db)
    return db
  }

  if (driver === 'mysql') {
    const { MySqlDatabase } = require('./mysql')
    return new MySqlDatabase(database.mysql || {})
  }

  throw new Error('未知的 database.driver: ' + driver + '（可选 sqlite / mysql）')
}

module.exports = { openDatabase }
