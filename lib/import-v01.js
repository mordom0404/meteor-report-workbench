'use strict'
// 从 v0.1 的 data/state.json 一次性导入 SQLite。
//
// 原则：
//  - 先读、后事务写入；失败时原 state.json 保持不动，服务拒绝启动写入；
//  - 成功后把 state.json 改名为 state.json.imported-<时间戳>，保留回滚能力；
//  - 旧 history 只有哈希的修订标记 payload_available=0，详情里显示“未保留 payload”。

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const { normalizeEvent, toMs } = require('./event-fields')

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex')
}

async function importData(options) {
  const parsed = options.parsed || {}
  const repo = options.repo
  const config = options.config
  const log = options.log || function () {}
  const counts = {
    events: 0,
    revisions: 0,
    media: 0,
    skippedMedia: 0,
    idempotency: 0,
  }

  await repo.db.transaction(async function (tx) {
    for (const record of parsed.events || []) {
      if (!record || !record.event || typeof record.event !== 'object') continue
      const body = record.event
      if (!body.event_id) continue

      const receivedAtMs = toMs(record.received_at) || Date.now()
      const firstReceivedAtMs = toMs(record.first_received_at) || receivedAtMs
      const updatedAtMs = toMs(record.updated_at) || receivedAtMs
      const payloadJson = JSON.stringify(body)
      const bodyHash = record.body_hash || sha256(payloadJson)
      const normalized = normalizeEvent({
        body: body,
        receivedAtMs: receivedAtMs,
        tokenId: null,
        unknownFields: record.unknown_fields,
        keyFormatOk: record.key_format_ok,
        bodyHash: bodyHash,
        payloadJson: payloadJson,
        timezone: config.timezone,
        nightStartHour: config.nightStartHour,
      })
      const row = normalized.row
      row.first_received_at_ms = firstReceivedAtMs
      row.updated_at_ms = updatedAtMs

      const history = Array.isArray(record.history) ? record.history : []
      const revisions = []
      let hasCurrent = false
      for (const item of history) {
        const revision = Number(item && item.revision)
        if (!Number.isFinite(revision) || revision <= 0) continue
        const isCurrent = revision === Number(row.revision)
        if (isCurrent) hasCurrent = true
        revisions.push({
          revision: revision,
          body_hash: (item && item.body_hash) || bodyHash,
          received_at_ms: toMs(item && item.received_at) || receivedAtMs,
          token_id: null,
          payload: isCurrent ? payloadJson : null,
          payload_available: isCurrent,
        })
      }
      if (!hasCurrent) {
        revisions.push({
          revision: row.revision,
          body_hash: bodyHash,
          received_at_ms: receivedAtMs,
          token_id: null,
          payload: payloadJson,
          payload_available: true,
        })
      }

      await repo.events.saveNoTx(tx, {
        row: row,
        revisions: revisions,
        classes: normalized.classes,
        showers: normalized.showers,
        idempotency: null,
      })
      counts.events++
      counts.revisions += revisions.length

      for (const kind of Object.keys(record.media || {})) {
        const meta = record.media[kind]
        if (!meta || !meta.file) continue
        const absolute = path.resolve(config.dataDir, meta.file)
        if (!fs.existsSync(absolute)) {
          counts.skippedMedia++
          continue
        }
        const relative = path.relative(config.mediaDir, absolute)
        if (!relative || relative.indexOf('..') === 0 || path.isAbsolute(relative)) {
          counts.skippedMedia++
          continue
        }
        await repo.events.setMediaNoTx(tx, body.event_id, kind, {
          storage: 'local',
          file_key: relative.split(path.sep).join('/'),
          size: meta.size,
          sha256: meta.sha256,
          content_type: meta.content_type,
          uploaded_at_ms: toMs(meta.uploaded_at) || updatedAtMs,
        }, { touch: false })
        counts.media++
      }
    }

    for (const entry of parsed.idempotency || []) {
      if (!entry || !entry.key || !entry.hash) continue
      const createdAt = Number(entry.createdAt) || Date.now()
      await repo.idempotency.setNoTx(tx, {
        key: String(entry.key),
        hash: String(entry.hash),
        response: entry.response || {},
        createdAt: createdAt,
        eventId: entry.eventId || null,
        revision: entry.revision === undefined ? null : entry.revision,
        expiresAt: createdAt + RETENTION_MS,
      })
      counts.idempotency++
    }

    await repo.settings.setNoTx(tx, 'migrated_from_v01', JSON.stringify({
      at: new Date().toISOString(),
      counts: counts,
    }))
  })

  log('[import] 已从 state.json 导入：' + counts.events + ' 个事件、' +
    counts.revisions + ' 个修订、' + counts.media + ' 个媒体、' +
    counts.idempotency + ' 个幂等键' +
    (counts.skippedMedia ? '，跳过 ' + counts.skippedMedia + ' 个缺失/越界媒体' : ''))
  return counts
}

async function maybeImportV01(options) {
  const config = options.config
  const repo = options.repo
  const log = options.log || function () {}

  if (config.skipImport) return { imported: false, reason: 'MMA_SKIP_IMPORT=1' }
  if (await repo.settings.get('migrated_from_v01')) return { imported: false, reason: 'already-imported' }
  if (await repo.events.count() > 0) return { imported: false, reason: 'database-not-empty' }

  const stateFile = path.join(config.dataDir, 'state.json')
  if (!fs.existsSync(stateFile)) return { imported: false, reason: 'no-state-file' }

  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  } catch (error) {
    throw new Error('无法解析 ' + stateFile + '：' + error.message +
      '（请先备份并修好 JSON，或设置 MMA_SKIP_IMPORT=1 跳过导入）')
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.events)) {
    throw new Error(stateFile + ' 结构不正确：缺少 events 数组。' +
      '（设置 MMA_SKIP_IMPORT=1 可跳过导入）')
  }

  let counts
  try {
    counts = await importData({ parsed: parsed, repo: repo, config: config, log: log })
  } catch (error) {
    throw new Error('导入 ' + stateFile + ' 失败：' + error.message + '（原文件未改动）')
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = stateFile + '.imported-' + stamp
  try {
    fs.renameSync(stateFile, backup)
    log('[import] 原 state.json 已保留为 ' + backup)
  } catch (error) {
    log('[import] 无法重命名 state.json（数据已导入，下次启动会因数据库非空跳过）：' + error.message)
  }
  return { imported: true, counts: counts, backup: backup }
}

module.exports = { maybeImportV01, importData }
