'use strict'
// SQLite 适配器：基于 Node 内置 node:sqlite（Node 22.13+，推荐 24 LTS）。
//
// 只暴露一组同步方法，Repository 在其上做事务与查询。同步 API 对当前
// 单进程、低写入频率的上报服务足够；MySQL 驱动会在 M5 单独实现异步版本。

const fs = require('fs')
const path = require('path')

let DatabaseSync
try {
  ({ DatabaseSync } = require('node:sqlite'))
} catch (error) {
  DatabaseSync = null
}

const STATEMENT_CACHE_LIMIT = 400

class SqliteDatabase {
  constructor(file) {
    if (!DatabaseSync) {
      throw new Error(
        '当前 Node ' + process.version + ' 没有可用的 node:sqlite。' +
        '请升级到 Node 22.13+（推荐 24 LTS）。'
      )
    }
    this.driver = 'sqlite'
    this.file = path.resolve(file)
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    this.handle = new DatabaseSync(this.file)
    this.statements = new Map()
    this.txDepth = 0
    this.handle.exec('PRAGMA journal_mode = WAL;')
    this.handle.exec('PRAGMA synchronous = NORMAL;')
    this.handle.exec('PRAGMA busy_timeout = 5000;')
    this.handle.exec('PRAGMA foreign_keys = ON;')
  }

  async init() {
    // schema 已在 openDatabase 里同步创建。
  }

  prepare(sql) {
    let statement = this.statements.get(sql)
    if (statement) return statement
    statement = this.handle.prepare(sql)
    if (this.statements.size >= STATEMENT_CACHE_LIMIT) this.statements.clear()
    this.statements.set(sql, statement)
    return statement
  }

  exec(sql) {
    this.handle.exec(sql)
  }

  run(sql, params) {
    const statement = this.prepare(sql)
    return statement.run.apply(statement, params || [])
  }

  get(sql, params) {
    const statement = this.prepare(sql)
    return statement.get.apply(statement, params || []) || null
  }

  all(sql, params) {
    const statement = this.prepare(sql)
    return statement.all.apply(statement, params || [])
  }

  // 异步事务：SQLite 的 run/get/all 是同步的，但 await 它们只会经过微任务，
  // 不会让 HTTP I/O 插进来；MySQL 适配器会给同一个回调一个连接级 tx。
  async transaction(fn) {
    if (this.txDepth > 0) {
      this.txDepth++
      try {
        return await fn(this)
      } finally {
        this.txDepth--
      }
    }
    this.handle.exec('BEGIN IMMEDIATE;')
    this.txDepth = 1
    try {
      const result = await fn(this)
      this.handle.exec('COMMIT;')
      this.txDepth = 0
      return result
    } catch (error) {
      this.txDepth = 0
      try {
        this.handle.exec('ROLLBACK;')
      } catch (rollbackError) {
        // 连接已坏时 rollback 也可能失败，保留原始错误。
      }
      throw error
    }
  }

  sizeBytes() {
    let total = 0
    for (const file of [this.file, this.file + '-wal', this.file + '-shm']) {
      try {
        total += fs.statSync(file).size
      } catch (error) {
        // 文件不存在（例如 WAL 还没生成）时忽略。
      }
    }
    return total
  }

  backup(target) {
    const resolved = path.resolve(target)
    fs.mkdirSync(path.dirname(resolved), { recursive: true })
    try {
      fs.rmSync(resolved, { force: true })
    } catch (error) {
      // ignore
    }
    const literal = "'" + resolved.replace(/'/g, "''") + "'"
    this.handle.exec('VACUUM INTO ' + literal + ';')
    return resolved
  }

  close() {
    this.statements.clear()
    try {
      this.handle.close()
    } catch (error) {
      // 已经关闭时忽略。
    }
  }
}

module.exports = { SqliteDatabase }
