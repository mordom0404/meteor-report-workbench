'use strict'
// 本地优先 + 后台异步同步队列。
//
// 上传只在本地落盘并写 DB/队列；worker 把本地文件上传到 active/target profile。
// 同步成功后按 localRetentionDays 决定本地副本到期时间；0 表示立即删本地。
// 未同步/失败的本地副本永不按缓存 TTL 删除。

const fs = require('fs')
const path = require('path')
const { resolveMediaPath } = require('./media')

const DAY_MS = 24 * 60 * 60 * 1000

class MediaSyncWorker {
  constructor(options) {
    this.repo = options.repo
    this.storage = options.storage
    this.config = options.config
    this.log = options.log || function () {}
    this.running = false
    this.timer = null
    this.stopped = false
  }

  localPath(localKey) {
    return resolveMediaPath(this.config.mediaDir, localKey)
  }

  backoffMs(attempts) {
    const seconds = Math.min(3600, Math.pow(2, Math.max(0, attempts)) * 5)
    return seconds * 1000
  }

  async syncJob(job) {
    const file = this.localPath(job.local_key)
    if (!file || !fs.existsSync(file)) {
      return this.fail(job, 'local cache file missing: ' + job.local_key)
    }
    let store
    try {
      store = this.storage.profile(job.target_profile)
    } catch (error) {
      return this.fail(job, error.message)
    }
    try {
      const key = this.storage.keyFor(job.target_profile, job.event_id, job.kind, job.content_type)
      await store.put({
        key: key,
        filePath: file,
        size: Number(job.size) || fs.statSync(file).size,
        contentType: job.content_type || 'application/octet-stream',
        sha256: job.sha256 || '',
      })
      const days = Math.max(0, Number(this.storage.localRetentionDays) || 0)
      const localExpiresAtMs = Date.now() + days * DAY_MS
      const completion = await this.repo.events.completeMediaSync(job, {
        storage: job.target_profile,
        fileKey: key,
        localKey: job.local_key,
        localExpiresAtMs: localExpiresAtMs,
      })
      if (!completion || !completion.applied) {
        this.log('[storage] 跳过已过期的同步任务 ' + job.event_id + '/' + job.kind)
        return { ok: true, stale: true }
      }
      if (days === 0) {
        try {
          fs.rmSync(file, { force: true })
          await this.repo.events.clearLocalKey(job.event_id, job.kind)
        } catch (error) {
          this.log('[storage] 立即删除本地副本失败：' + error.message)
        }
      }
      this.log('[storage] synced ' + job.event_id + '/' + job.kind + ' -> ' +
        job.target_profile + ' key=' + key)
      return { ok: true, key: key }
    } catch (error) {
      return this.fail(job, error.message)
    }
  }

  async fail(job, message) {
    const attempts = (Number(job.attempts) || 0) + 1
    const maxAttempts = Math.max(1, Number(this.config.storage.sync.maxAttempts) || 10)
    const failed = attempts >= maxAttempts
    const nextAttempt = Date.now() + this.backoffMs(attempts)
    await this.repo.events.failMediaSync(job, message, nextAttempt, maxAttempts)
    this.log('[storage] sync failed ' + job.event_id + '/' + job.kind +
      ' attempt=' + attempts + (failed ? ' (failed permanently)' : '') + ': ' + message)
    return { ok: false, error: message, failed: failed }
  }

  async runOnce(limit) {
    if (this.running) return { skipped: true }
    if (this.storage.activeIsLocal()) return { skipped: true, reason: 'local-active' }
    this.running = true
    const result = { synced: 0, failed: 0 }
    try {
      const jobs = await this.repo.events.dueSyncJobs(
        limit || Math.max(1, Number(this.config.storage.sync.concurrency) || 2),
        Math.max(1, Number(this.config.storage.sync.maxAttempts) || 10)
      )
      for (const job of jobs) {
        const outcome = await this.syncJob(job)
        if (outcome && outcome.ok) result.synced++
        else result.failed++
      }
    } catch (error) {
      this.log('[storage] sync worker error: ' + error.message)
    } finally {
      this.running = false
    }
    return result
  }

  async syncOne(eventId, kind) {
    const job = await this.repo.events.getSyncJob(eventId, kind)
    if (!job) return { skipped: true }
    return this.syncJob(job)
  }

  start() {
    if (this.timer || this.stopped) return
    const interval = Math.max(1, Number(this.config.storage.sync.intervalSec) || 5) * 1000
    this.timer = setInterval(() => {
      this.runOnce().catch((error) => {
        this.log('[storage] sync tick failed: ' + error.message)
      })
    }, interval)
    if (this.timer.unref) this.timer.unref()
    this.runOnce().catch(() => {})
  }

  stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}

function createMediaSync(options) {
  return new MediaSyncWorker(options)
}

module.exports = { MediaSyncWorker, createMediaSync, DAY_MS }
