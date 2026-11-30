'use strict'
// 本地磁盘 MediaStore：媒体字节落在 mediaDir 下，行为与 v0.2 一致。

const fs = require('fs')
const path = require('path')
const { resolveMediaPath } = require('../media')

class LocalStore {
  constructor(name, profile, config) {
    this.id = name
    this.driver = 'local'
    this.dir = path.resolve(profile.dir || config.mediaDir)
  }

  async init() {
    fs.mkdirSync(this.dir, { recursive: true })
  }

  fileFor(key) {
    return resolveMediaPath(this.dir, key)
  }

  async health() {
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      return { ok: true, driver: 'local', target: this.dir, message: 'ok' }
    } catch (error) {
      return { ok: false, driver: 'local', target: this.dir, message: error.message }
    }
  }

  async put(options) {
    const target = this.fileFor(options.key)
    if (!target) throw new Error('非法的本地媒体 key')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const source = path.resolve(options.filePath)
    if (source !== target) {
      const tmp = target + '.sync-' + process.pid + '-' + Date.now()
      fs.copyFileSync(source, tmp)
      fs.renameSync(tmp, target)
    }
    const stat = fs.statSync(target)
    return { key: options.key, size: stat.size, storage: this.id }
  }

  async stat(key) {
    const file = this.fileFor(key)
    if (!file || !fs.existsSync(file)) return null
    const stat = fs.statSync(file)
    return { size: stat.size, etag: null, contentType: null, lastModified: stat.mtime.toISOString() }
  }

  async openRead(key, range) {
    const file = this.fileFor(key)
    if (!file || !fs.existsSync(file)) return null
    const stat = fs.statSync(file)
    let start = 0
    let end = stat.size - 1
    if (range) {
      start = range.start
      end = range.end
    }
    return {
      stream: fs.createReadStream(file, range ? { start: start, end: end } : undefined),
      size: stat.size,
      range: range ? { start: start, end: end } : null,
      contentType: null,
      etag: null,
      lastModified: stat.mtime.toISOString(),
    }
  }

  async delete(key) {
    const file = this.fileFor(key)
    if (file && fs.existsSync(file)) fs.rmSync(file, { force: true })
  }

  async deleteMany(keys) {
    for (const key of keys || []) await this.delete(key)
  }

  async deletePrefix(prefix) {
    const root = resolveMediaPath(this.dir, prefix)
    if (root && fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true })
  }

  async presignGet() {
    return null
  }
}

module.exports = { LocalStore }
