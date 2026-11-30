#!/usr/bin/env node
'use strict'
// 把 MMA 源码仓库里的 docs/report-api 同步到本项目的 contract/ 内置快照。
//
//   npm run sync-contract
//
// 只在维护内置快照时用；平时服务会直接读 live 契约（见 README）。

const fs = require('fs')
const path = require('path')
const { loadConfig } = require('../lib/config')

const config = loadConfig()
const source = config.contractPrimaryDir
const target = config.contractFallbackDir || path.join(config.root, 'contract')

if (path.resolve(source) === path.resolve(target)) {
  console.log('[sync-contract] 当前契约目录就是内置快照，无需同步。')
  process.exit(0)
}

for (const name of ['openapi.yaml', 'event.schema.json']) {
  const file = path.join(source, name)
  if (!fs.existsSync(file)) {
    console.error('[sync-contract] 找不到 ' + file)
    console.error('[sync-contract] 用 MMA_REPORT_API_DIR 或 config.json 的 contract.dir 指向正确目录。')
    process.exit(1)
  }
}

fs.mkdirSync(target, { recursive: true })
for (const name of ['openapi.yaml', 'event.schema.json']) {
  fs.copyFileSync(path.join(source, name), path.join(target, name))
  console.log('[sync-contract] copied ' + name)
}

for (const dir of ['examples', 'conformance']) {
  const from = path.join(source, dir)
  if (!fs.existsSync(from)) {
    console.warn('[sync-contract] skip missing ' + from)
    continue
  }
  fs.cpSync(from, path.join(target, dir), { recursive: true, force: true })
  console.log('[sync-contract] synced ' + dir + '/')
}

console.log('[sync-contract] done -> ' + target)
