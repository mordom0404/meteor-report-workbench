'use strict'
// MySQL 适配器（可选）：把元数据放到用户自己的 MySQL / 云数据库。
// 媒体仍然在本地磁盘；多实例部署需要额外共享媒体（文档中说明）。

const fs = require('fs')

let mysql = null
try {
  mysql = require('mysql2/promise')
} catch (error) {
  mysql = null
}

function normalizeParams(params) {
  return (params || []).map(function (value) {
    return value === undefined ? null : value
  })
}

function isDdl(sql) {
  return /^\s*(CREATE|ALTER|DROP|TRUNCATE|SET|SHOW|SELECT\s+GET_LOCK|SELECT\s+RELEASE_LOCK)\b/i.test(String(sql))
}

async function runOn(conn, sql, params) {
  if (isDdl(sql)) {
    const [result] = await conn.query(sql, normalizeParams(params))
    return { changes: result.affectedRows || 0, lastInsertRowid: result.insertId || 0 }
  }
  const [result] = await conn.execute(sql, normalizeParams(params))
  return { changes: result.affectedRows || 0, lastInsertRowid: result.insertId || 0 }
}

async function getOn(conn, sql, params) {
  const [rows] = isDdl(sql)
    ? await conn.query(sql, normalizeParams(params))
    : await conn.execute(sql, normalizeParams(params))
  return rows[0] || null
}

async function allOn(conn, sql, params) {
  const [rows] = isDdl(sql)
    ? await conn.query(sql, normalizeParams(params))
    : await conn.execute(sql, normalizeParams(params))
  return rows
}

class MySqlDatabase {
  constructor(options) {
    if (!mysql) {
      throw new Error('MySQL 驱动未安装：请在项目目录执行 `npm install mysql2`，或把 database.driver 改回 sqlite。')
    }
    const config = options || {}
    if (!config.url) throw new Error('database.mysql.url 未配置（也可用 MMA_DB_URL）')
    let parsed
    try {
      parsed = new URL(config.url)
    } catch (error) {
      throw new Error('database.mysql.url 不是合法 URL：' + config.url)
    }
    if (parsed.protocol !== 'mysql:' && parsed.protocol !== 'mysql2:') {
      throw new Error('database.mysql.url 必须以 mysql:// 开头')
    }
    this.driver = 'mysql'
    this.file = null
    this.options = {
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : 3306,
      user: decodeURIComponent(parsed.username || 'root'),
      password: decodeURIComponent(parsed.password || ''),
      database: decodeURIComponent(parsed.pathname.replace(/^\/+/, '')),
      waitForConnections: true,
      connectionLimit: Math.max(1, Number(config.poolSize) || 5),
      queueLimit: 0,
      charset: 'utf8mb4',
      timezone: 'Z',
      supportBigNumbers: true,
      bigNumberStrings: false,
      namedPlaceholders: false,
    }
    if (!this.options.database) throw new Error('database.mysql.url 缺少数据库名，例如 mysql://user:pass@host:3306/meteor')
    if (config.ssl) {
      this.options.ssl = config.ca
        ? { ca: fs.readFileSync(config.ca, 'utf8') }
        : { rejectUnauthorized: false }
    }
    this.pool = null
    this.size = 0
  }

  async init() {
    if (this.pool) return
    this.pool = mysql.createPool(this.options)
    const { ensureMySqlSchema } = require('./mysql-schema')
    const conn = await this.pool.getConnection()
    try {
      await conn.query("SELECT GET_LOCK('meteor_report_workbench_migrate', 30) AS locked")
      const adapter = {
        driver: 'mysql',
        run: async function (sql, params) {
          return runOn(conn, sql, params)
        },
        get: async function (sql, params) {
          return getOn(conn, sql, params)
        },
        all: async function (sql, params) {
          return allOn(conn, sql, params)
        },
      }
      await ensureMySqlSchema(adapter)
      const [rows] = await conn.query(
        'SELECT COALESCE(SUM(data_length + index_length), 0) AS bytes ' +
        'FROM information_schema.tables WHERE table_schema = DATABASE()'
      )
      this.size = rows && rows[0] ? Number(rows[0].bytes) || 0 : 0
    } finally {
      try {
        await conn.query("SELECT RELEASE_LOCK('meteor_report_workbench_migrate')")
      } catch (error) {
        // ignore
      }
      conn.release()
    }
  }

  async run(sql, params) {
    return runOn(this.pool, sql, params)
  }

  async get(sql, params) {
    return getOn(this.pool, sql, params)
  }

  async all(sql, params) {
    return allOn(this.pool, sql, params)
  }

  async transaction(fn) {
    const conn = await this.pool.getConnection()
    const tx = {
      driver: 'mysql',
      run: async function (sql, params) {
        return runOn(conn, sql, params)
      },
      get: async function (sql, params) {
        return getOn(conn, sql, params)
      },
      all: async function (sql, params) {
        return allOn(conn, sql, params)
      },
    }
    try {
      await conn.beginTransaction()
      const result = await fn(tx)
      await conn.commit()
      return result
    } catch (error) {
      try {
        await conn.rollback()
      } catch (rollbackError) {
        // ignore
      }
      throw error
    } finally {
      conn.release()
    }
  }

  sizeBytes() {
    return this.size
  }

  backup() {
    throw new Error('MySQL 不支持应用内 VACUUM 备份，请使用 mysqldump 或云数据库快照')
  }

  async close() {
    if (this.pool) await this.pool.end()
  }
}

module.exports = { MySqlDatabase }
