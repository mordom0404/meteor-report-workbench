'use strict'
// 事件/幂等键/媒体的落盘存储。
//
// data/state.json          事件（含原始 payload）、幂等键、修订历史
// data/media/<hash>/<kind>.<ext>  媒体原始字节（预览图/视频/轨迹图）
//
// 写入用「临时文件 + rename」原子替换；媒体目录只允许落在 dataDir 内。

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const IDEMPOTENCY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

function nowIso() {
  return new Date().toISOString()
}

function eventHash(eventId) {
  return crypto.createHash('sha1').update(String(eventId)).digest('hex').slice(0, 16)
}

function extensionFor(contentType) {
  const type = String(contentType || '').toLowerCase().split(';')[0].trim()
  const map = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'application/octet-stream': 'bin',
  }
  return map[type] || 'bin'
}

class Store {
  constructor(options) {
    this.dataDir = path.resolve(options.dataDir)
    this.mediaDir = path.join(this.dataDir, 'media')
    this.stateFile = path.join(this.dataDir, 'state.json')
    this.log = typeof options.log === 'function' ? options.log : function () {}
    this.events = new Map()
    this.idempotency = new Map()
    this.saveTimer = null
    this.lastSaveError = null
    this.ensureDirs()
    this.load()
  }

  ensureDirs() {
    fs.mkdirSync(this.mediaDir, { recursive: true })
  }

  load() {
    let raw
    try {
      raw = fs.readFileSync(this.stateFile, 'utf8')
    } catch (error) {
      return
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      const backup = this.stateFile + '.corrupt-' + Date.now()
      try {
        fs.renameSync(this.stateFile, backup)
      } catch (renameError) {
        // ignore
      }
      this.log('[store] state.json 解析失败，已备份到 ' + backup)
      return
    }
    const now = Date.now()
    const events = Array.isArray(parsed.events) ? parsed.events : []
    for (const record of events) {
      if (!record || !record.event || typeof record.event !== 'object') continue
      const eventId = String(record.event.event_id || '')
      if (!eventId) continue
      record.media = record.media && typeof record.media === 'object' ? record.media : {}
      // 媒体文件被手工删掉时，不要把「有媒体」的状态留在页面上。
      for (const kind of Object.keys(record.media)) {
        const meta = record.media[kind]
        if (!meta || !meta.file) {
          delete record.media[kind]
          continue
        }
        const absolute = path.resolve(this.dataDir, meta.file)
        if (absolute.indexOf(this.mediaDir + path.sep) !== 0 || !fs.existsSync(absolute)) {
          delete record.media[kind]
        }
      }
      this.events.set(eventId, record)
    }
    const idempotency = Array.isArray(parsed.idempotency) ? parsed.idempotency : []
    for (const entry of idempotency) {
      if (!entry || !entry.key || !entry.hash) continue
      const createdAt = Number(entry.createdAt || 0)
      if (createdAt && now - createdAt > IDEMPOTENCY_RETENTION_MS) continue
      this.idempotency.set(String(entry.key), entry)
    }
    this.log('[store] 已载入 ' + this.events.size + ' 个事件、' + this.idempotency.size + ' 个幂等键')
  }

  scheduleSave() {
    if (this.saveTimer) return
    const self = this
    this.saveTimer = setTimeout(function () {
      self.saveTimer = null
      self.saveNow()
    }, 120)
    if (this.saveTimer.unref) this.saveTimer.unref()
  }

  saveNow() {
    const payload = {
      version: 1,
      savedAt: nowIso(),
      events: Array.from(this.events.values()),
      idempotency: Array.from(this.idempotency.values()),
    }
    const tmp = this.stateFile + '.tmp-' + process.pid
    try {
      fs.mkdirSync(this.dataDir, { recursive: true })
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
      fs.renameSync(tmp, this.stateFile)
      this.lastSaveError = null
    } catch (error) {
      this.lastSaveError = error.message
      this.log('[store] 保存失败: ' + error.message)
      try {
        fs.unlinkSync(tmp)
      } catch (cleanupError) {
        // ignore
      }
    }
  }

  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    this.saveNow()
  }

  getEvent(eventId) {
    return this.events.get(String(eventId)) || null
  }

  listEvents() {
    return Array.from(this.events.values()).sort(function (a, b) {
      return String(b.received_at || '').localeCompare(String(a.received_at || ''))
    })
  }

  putEvent(record) {
    this.events.set(String(record.event.event_id), record)
    this.scheduleSave()
  }

  getIdempotency(key) {
    return this.idempotency.get(String(key)) || null
  }

  setIdempotency(key, entry) {
    this.idempotency.set(String(key), entry)
    this.scheduleSave()
  }

  pruneIdempotency() {
    const now = Date.now()
    let removed = 0
    for (const [key, entry] of this.idempotency) {
      if (Number(entry.createdAt || 0) && now - Number(entry.createdAt) > IDEMPOTENCY_RETENTION_MS) {
        this.idempotency.delete(key)
        removed++
      }
    }
    return removed
  }

  mediaDirFor(eventId) {
    return path.join(this.mediaDir, eventHash(eventId))
  }

  setMedia(eventId, kind, meta) {
    const record = this.getEvent(eventId)
    if (!record) return null
    record.media = record.media && typeof record.media === 'object' ? record.media : {}
    record.media[kind] = meta
    record.updated_at = nowIso()
    this.scheduleSave()
    return meta
  }

  mediaAbsolutePath(meta) {
    if (!meta || !meta.file) return null
    const absolute = path.resolve(this.dataDir, meta.file)
    if (absolute.indexOf(this.mediaDir + path.sep) !== 0) return null
    return absolute
  }

  mediaCount() {
    let count = 0
    for (const record of this.events.values()) {
      count += Object.keys(record.media || {}).length
    }
    return count
  }

  clearAll() {
    this.events.clear()
    this.idempotency.clear()
    const mediaRoot = path.resolve(this.mediaDir)
    if (mediaRoot.indexOf(path.resolve(this.dataDir) + path.sep) !== 0) {
      throw new Error('拒绝删除 dataDir 之外的目录: ' + mediaRoot)
    }
    fs.rmSync(mediaRoot, { recursive: true, force: true })
    fs.mkdirSync(mediaRoot, { recursive: true })
    this.saveNow()
  }
}

module.exports = { Store, extensionFor, eventHash }
