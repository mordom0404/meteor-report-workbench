#!/usr/bin/env node
'use strict'
// 数据与媒体一致性检查。默认只报告；加 --fix 才删除孤儿文件/缺失的媒体行。

const fs = require('fs')
const path = require('path')
const { loadConfig } = require('../lib/config')
const { openDatabase } = require('../lib/db')
const { createRepo } = require('../lib/repo')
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

  console.log('[doctor] database=' + db.driver + (db.file ? ' file=' + db.file : ''))
  console.log('[doctor] media=' + config.mediaDir)
  console.log('[doctor] events=' + await repo.events.count() + ' media=' + await repo.events.mediaCount())

  if (db.driver === 'sqlite') {
    const integrity = await db.get('PRAGMA integrity_check')
    const value = integrity ? (integrity.integrity_check || Object.values(integrity)[0]) : 'unknown'
    console.log('[doctor] sqlite integrity_check=' + value)
  }

  const mediaRows = await db.all(
    'SELECT event_id, kind, file_key, size FROM event_media ORDER BY event_id, kind'
  )
  const known = new Set()
  const missing = []
  for (const row of mediaRows) {
    known.add(row.file_key)
    const file = resolveMediaPath(config.mediaDir, row.file_key)
    if (!file || !fs.existsSync(file)) missing.push(row)
  }

  const files = walkFiles(config.mediaDir, '')
  const orphans = files.filter(function (item) { return !known.has(item.key) })

  console.log('[doctor] media rows=' + mediaRows.length + ' files=' + files.length +
    ' missing=' + missing.length + ' orphans=' + orphans.length)

  for (const row of missing.slice(0, 20)) {
    console.log('[doctor] MISSING ' + row.event_id + '/' + row.kind + ' -> ' + row.file_key)
  }
  for (const orphan of orphans.slice(0, 20)) {
    console.log('[doctor] ORPHAN  ' + orphan.key)
  }

  if (fix) {
    let removedRows = 0
    let removedFiles = 0
    for (const row of missing) {
      await db.run('DELETE FROM event_media WHERE event_id = ? AND kind = ?', [row.event_id, row.kind])
      removedRows++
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
