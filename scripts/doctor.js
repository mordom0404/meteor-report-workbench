#!/usr/bin/env node
'use strict'
// 数据与媒体一致性检查。默认只报告；加 --fix 才删除孤儿文件/缺失的媒体行。

const fs = require('fs')
const path = require('path')
const { loadConfig } = require('../lib/config')
const { openDatabase } = require('../lib/db')
const { createRepo } = require('../lib/repo')
const { createStorage } = require('../lib/storage')
const { resolveMediaPath } = require('../lib/media')

function walkFiles(root, prefix) {
  const out = []
  let entries = []
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch (error) {
    return out
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name)
    const key = prefix ? prefix + '/' + entry.name : entry.name
    if (entry.isDirectory()) out.push.apply(out, walkFiles(full, key))
    else if (entry.isFile()) out.push({ key: key, file: full })
  }
  return out
}

async function main() {
  const fix = process.argv.indexOf('--fix') !== -1
  const config = loadConfig()
  const db = openDatabase(config)
  await db.init()
  const repo = createRepo(db, config)
  const storage = createStorage(config)
  const localDir = path.resolve(storage.profile('local').dir)
  const cacheDir = path.resolve(config.mediaDir)
  const roots = [localDir]
  if (cacheDir !== localDir) roots.push(cacheDir)

  console.log('[doctor] database=' + db.driver + (db.file ? ' file=' + db.file : ''))
  console.log('[doctor] local=' + localDir + (cacheDir !== localDir ? ' cache=' + cacheDir : ''))
  console.log('[doctor] active storage=' + storage.activeName())
  console.log('[doctor] events=' + await repo.events.count() + ' media=' + await repo.events.mediaCount())

  if (db.driver === 'sqlite') {
    const integrity = await db.get('PRAGMA integrity_check')
    const value = integrity ? (integrity.integrity_check || Object.values(integrity)[0]) : 'unknown'
    console.log('[doctor] sqlite integrity_check=' + value)
  }

  const mediaRows = await db.all(
    'SELECT event_id, kind, storage, file_key, local_key, sync_state, size ' +
    'FROM event_media ORDER BY event_id, kind'
  )
  const known = new Set()
  const missing = []
  for (const row of mediaRows) {
    const localKey = row.local_key || (row.storage === 'local' ? row.file_key : null)
    if (!localKey) continue
    const root = row.storage === 'local' ? localDir : cacheDir
    known.add(root + '\0' + localKey)
    const file = resolveMediaPath(root, localKey)
    if (!file || !fs.existsSync(file)) missing.push(Object.assign({ root: root, local_key: localKey }, row))
  }

  const files = []
  for (const root of roots) files.push.apply(files, walkFiles(root, '').map(function (item) {
    return Object.assign({ root: root }, item)
  }))
  const orphans = files.filter(function (item) { return !known.has(item.root + '\0' + item.key) })

  console.log('[doctor] media rows=' + mediaRows.length + ' local files=' + files.length +
    ' missing=' + missing.length + ' orphans=' + orphans.length)
  const counts = await repo.events.syncCounts()
  console.log('[doctor] sync=' + JSON.stringify(counts.states) +
    ' queue=' + counts.queue.total + ' localCacheGb=' +
    (counts.localCache.bytes / 1024 / 1024 / 1024).toFixed(2))

  for (const row of missing.slice(0, 20)) {
    console.log('[doctor] MISSING ' + row.event_id + '/' + row.kind + ' -> ' + row.local_key +
      ' (' + row.sync_state + ')')
  }
  for (const orphan of orphans.slice(0, 20)) {
    console.log('[doctor] ORPHAN  ' + orphan.key + ' in ' + orphan.root)
  }

  if (fix) {
    let removedRows = 0
    let removedFiles = 0
    for (const row of missing) {
      if (row.storage === 'local') {
        await db.run('DELETE FROM event_media WHERE event_id = ? AND kind = ?', [row.event_id, row.kind])
        await db.run('DELETE FROM media_sync_queue WHERE event_id = ? AND kind = ?', [row.event_id, row.kind])
        removedRows++
      } else {
        await db.run(
          'UPDATE event_media SET local_key = NULL, local_expires_at_ms = NULL ' +
          'WHERE event_id = ? AND kind = ?',
          [row.event_id, row.kind]
        )
        removedRows++
      }
    }
    for (const orphan of orphans) {
      try {
        fs.rmSync(orphan.file, { force: true })
        removedFiles++
      } catch (error) {
        console.error('[doctor] cannot remove ' + orphan.file + ': ' + error.message)
      }
    }
    console.log('[doctor] fixed: removed ' + removedRows + ' media rows, ' + removedFiles + ' orphan files')
  } else if (missing.length || orphans.length) {
    console.log('[doctor] 以上只是报告；确认后用 --fix 清理。')
  }
  await db.close()
}

main().catch(function (error) {
  console.error('[doctor] failed: ' + (error && error.stack ? error.stack : error))
  process.exit(1)
})
