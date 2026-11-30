#!/usr/bin/env node
'use strict'
// 生成 SQLite 在线备份（VACUUM INTO），并把计数写进同名 .json manifest。
// 用法：npm run backup [-- --out <dir>]

const fs = require('fs')
const path = require('path')
const { loadConfig } = require('../lib/config')
const { openDatabase } = require('../lib/db')
const { createRepo } = require('../lib/repo')

function argValue(name) {
  const index = process.argv.indexOf(name)
  return index !== -1 ? process.argv[index + 1] : null
}

async function main() {
  const config = loadConfig()
  const db = openDatabase(config)
  await db.init()
  if (db.driver !== 'sqlite') {
    throw new Error('当前数据库是 ' + db.driver + '，请使用 mysqldump 或云数据库快照')
  }
  const repo = createRepo(db, config)
  const outDir = path.resolve(config.root, argValue('--out') || path.join(config.dataDir, 'backups'))
  fs.mkdirSync(outDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const file = path.join(outDir, 'meteor-' + stamp + '.db')
  db.backup(file)
  const manifest = {
    created_at: new Date().toISOString(),
    version: require('../package.json').version,
    driver: db.driver,
    events: await repo.events.count(),
    media: await repo.events.mediaCount(),
    media_bytes: await repo.events.mediaBytes(),
    source: db.file,
  }
  fs.writeFileSync(file + '.json', JSON.stringify(manifest, null, 2))
  console.log('[backup] ' + file)
  console.log('[backup] ' + JSON.stringify(manifest))
  await db.close()
}

main().catch(function (error) {
  console.error('[backup] failed: ' + (error && error.stack ? error.stack : error))
  process.exit(1)
})
