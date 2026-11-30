'use strict'
// 数据生命周期：回收站、图片/视频分类型过期、事件过期、日志清理。
//
// 默认不自动删“还没过期”的数据；只有配置了天数才清理。清理先删数据库行，
// 提交后再删文件；文件删除失败会留下孤儿，由 doctor 扫描处理。

const fs = require('fs')
const path = require('path')
const { resolveMediaPath } = require('./media')

const DAY_MS = 24 * 60 * 60 * 1000

function positiveNumber(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : fallback
}

async function effectiveRetention(config, repo) {
  const saved = await repo.settings.getJson('retention', {}) || {}
  const base = config.retention || {}
  return {
    eventDays: positiveNumber(saved.eventDays, positiveNumber(base.eventDays, 0)),
    imageDays: positiveNumber(saved.imageDays, positiveNumber(base.imageDays, 365)),
    videoDays: positiveNumber(saved.videoDays, positiveNumber(base.videoDays, 90)),
    trashDays: positiveNumber(saved.trashDays, positiveNumber(base.trashDays, 7)),
    requestLogDays: positiveNumber(saved.requestLogDays, positiveNumber(base.requestLogDays, 30)),
  }
}

async function effectiveQuotaGb(config, repo) {
  const saved = await repo.settings.getJson('storage', {}) || {}
  return positiveNumber(saved.quotaGb, positiveNumber(config.storage && config.storage.quotaGb, 500))
}

function removeFiles(mediaDir, removed) {
  let files = 0
  let bytes = 0
  for (const item of removed) {
    const file = resolveMediaPath(mediaDir, item.file_key)
    if (!file) continue
    let size = Number(item.size) || 0
    try {
      if (!size) size = fs.statSync(file).size
      fs.rmSync(file, { force: true })
      files++
      bytes += size
    } catch (error) {
      // 文件可能已被手工删除；忽略。
    }
  }
  return { files: files, bytes: bytes }
}

async function deleteMediaObjects(storage, config, rows, log) {
  let files = 0
  let bytes = 0
  const seen = new Set()
  for (const row of rows || []) {
    const localKey = row.local_key || (row.storage === 'local' ? row.file_key : null)
    if (localKey && !seen.has('local:' + localKey)) {
      seen.add('local:' + localKey)
      const localRoot = row.storage === 'local' && storage
        ? storage.profile('local').dir
        : config.mediaDir
      const file = resolveMediaPath(localRoot, localKey)
      if (file) {
        try {
          if (fs.existsSync(file)) {
            const size = Number(row.size) || fs.statSync(file).size
            fs.rmSync(file, { force: true })
            files++
            bytes += size
          }
        } catch (error) {
          log('[retention] 删除本地媒体失败：' + error.message)
        }
      }
    }
    if (storage && row.storage && row.storage !== 'local' && row.file_key &&
        !seen.has('cloud:' + row.storage + ':' + row.file_key)) {
      seen.add('cloud:' + row.storage + ':' + row.file_key)
      try {
        await storage.profile(row.storage).delete(row.file_key)
        files++
        bytes += Number(row.size) || 0
      } catch (error) {
        log('[retention] 删除云媒体失败 ' + row.event_id + '/' + row.kind + '：' + error.message)
      }
    }
  }
  return { files: files, bytes: bytes }
}

async function removeExpiredLocalCache(repo, storage, config, log) {
  let files = 0
  let bytes = 0
  while (true) {
    const rows = await repo.events.listExpiredLocalCaches(500)
    if (!rows.length) break
    for (const row of rows) {
      const file = resolveMediaPath(config.mediaDir, row.local_key)
      try {
        if (file && fs.existsSync(file)) {
          const size = Number(row.size) || fs.statSync(file).size
          fs.rmSync(file, { force: true })
          files++
          bytes += size
        }
      } catch (error) {
        log('[retention] 删除本地缓存失败：' + error.message)
      }
      await repo.events.clearLocalKey(row.event_id, row.kind)
    }
  }
  return { files: files, bytes: bytes }
}

async function runCleanup(options) {
  const repo = options.repo
  const config = options.config
  const storage = options.storage || null
  const log = options.log || function () {}
  const dryRun = !!options.dryRun
  const retention = await effectiveRetention(config, repo)
  const now = Date.now()
  const result = {
    dryRun: dryRun,
    at: new Date(now).toISOString(),
    retention: retention,
    trash: { events: 0, files: 0, bytes: 0 },
    media: {},
    events: { events: 0, files: 0, bytes: 0 },
    localCache: { files: 0, bytes: 0 },
    idempotency: 0,
    requestLog: 0,
  }

  // 1. 回收站到期物理删除
  const trashCutoff = now - retention.trashDays * DAY_MS
  if (retention.trashDays > 0) {
    if (dryRun) {
      result.trash.events = await repo.events.countTrashBefore(trashCutoff)
    } else {
      while (true) {
        const ids = await repo.events.listTrashBefore(trashCutoff, 500)
        if (!ids.length) break
        const mediaRows = await repo.events.mediaRowsForEvents(ids)
        const files = await deleteMediaObjects(storage, config, mediaRows, log)
        const removed = await repo.events.purgeEvents(ids)
        result.trash.events += ids.length
        result.trash.files += files.files
        result.trash.bytes += files.bytes
      }
    }
  }

  // 2. 媒体按类型过期（收藏事件豁免）
  for (const kind of ['preview', 'track_image', 'video']) {
    const days = kind === 'video' ? retention.videoDays : retention.imageDays
    const bucket = { kind: kind, days: days, files: 0, bytes: 0 }
    result.media[kind] = bucket
    if (!days) continue
    const cutoff = now - days * DAY_MS
    if (dryRun) {
      bucket.files = await repo.events.countExpiredMedia(kind, cutoff)
      continue
    }
    while (true) {
      const rows = await repo.events.listExpiredMedia(kind, cutoff, 500)
      if (!rows.length) break
      const files = await deleteMediaObjects(storage, config, rows, log)
      await repo.events.deleteMediaRows(rows)
      bucket.files += files.files
      bucket.bytes += files.bytes
    }
  }

  // 3. 事件过期（含媒体）
  if (retention.eventDays > 0) {
    const cutoff = now - retention.eventDays * DAY_MS
    if (dryRun) {
      result.events.events = await repo.events.countExpiredEvents(cutoff)
    } else {
      while (true) {
        const ids = await repo.events.listExpiredEvents(cutoff, 500)
        if (!ids.length) break
        const mediaRows = await repo.events.mediaRowsForEvents(ids)
        const files = await deleteMediaObjects(storage, config, mediaRows, log)
        await repo.events.purgeEvents(ids)
        result.events.events += ids.length
        result.events.files += files.files
        result.events.bytes += files.bytes
      }
    }
  }

  // 4. 本地缓存到期（只删已同步的本地副本；未同步/失败永不删）
  if (dryRun) {
    result.localCache.files = await repo.events.countExpiredLocalCaches()
  } else {
    result.localCache = await removeExpiredLocalCache(repo, storage, config, log)
  }

  // 5. 幂等键 / 请求日志
  if (!dryRun) {
    result.idempotency = await repo.idempotency.prune()
    result.requestLog = await repo.requestLog.prune(retention.requestLogDays)
  }

  if (!dryRun) {
    const summary = 'trash=' + result.trash.events + ' media=' +
      Object.keys(result.media).map(function (kind) {
        return kind + ':' + result.media[kind].files
      }).join(',') + ' events=' + result.events.events
    log('[retention] 清理完成：' + summary)
  }
  return result
}

function nextRunAt(now) {
  const date = new Date(now)
  const next = new Date(date)
  next.setHours(4, 0, 0, 0)
  if (next.getTime() <= now) next.setDate(next.getDate() + 1)
  return next.getTime()
}

function scheduleCleanup(options) {
  const repo = options.repo
  const config = options.config
  const log = options.log || function () {}
  const timer = setTimeout(async function tick() {
    try {
      await runCleanup({ repo: repo, config: config, log: log, storage: options.storage })
    } catch (error) {
      log('[retention] 定时清理失败：' + error.message)
    }
    scheduleCleanup(options)
  }, Math.max(60 * 1000, nextRunAt(Date.now()) - Date.now()))
  if (timer.unref) timer.unref()
  return timer
}

module.exports = {
  effectiveRetention,
  effectiveQuotaGb,
  runCleanup,
  scheduleCleanup,
  removeFiles,
  deleteMediaObjects,
  removeExpiredLocalCache,
  DAY_MS,
}
