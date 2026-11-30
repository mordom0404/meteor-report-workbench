#!/usr/bin/env node
'use strict'
// 命令行跑官方一致性自检（与状态页的「运行一致性自检」按钮等价）。
//
//   npm run conformance
//   npm run conformance -- http://127.0.0.1:8787 test-token
//
// 自检脚本来自 docs/report-api/conformance/run.js，路径由 config.json 的 contract.dir 决定。

const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const { loadConfig } = require('../lib/config')

const config = loadConfig()
const script = config.conformanceScript
const base = process.argv[2] || ('http://127.0.0.1:' + config.port)
const token = process.argv[3] || config.token

if (!fs.existsSync(script)) {
  console.error('[conformance] 找不到自检脚本：' + script)
  console.error('[conformance] 检查 config.json 的 contract.dir，或设置 MMA_REPORT_API_DIR。')
  process.exit(1)
}

console.log('[conformance] ' + script)
console.log('[conformance] base=' + base)
console.log('')

const child = spawn(process.execPath, [script, '--base', base, '--token', token], {
  cwd: path.dirname(script),
  stdio: 'inherit',
  windowsHide: true,
})

child.on('error', function (error) {
  console.error('[conformance] 启动失败：' + error.message)
  process.exit(1)
})

child.on('close', function (code) {
  process.exit(code == null ? 1 : code)
})
