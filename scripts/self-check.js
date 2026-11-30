#!/usr/bin/env node
'use strict'
// 自包含的跨平台自检：启动一个临时服务（内置契约 + 临时 data 目录），
// 跑 UI / API / 官方 conformance / smoke，然后关掉并清理。
//
//   npm test          （Windows / macOS / Linux 都用这一条）
//
// 不依赖 MMA 源码仓库，也不依赖 8787 上已有的服务。

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..')
const PORT = Number(process.env.MRW_SELF_TEST_PORT || 8799)
const BASE = 'http://127.0.0.1:' + PORT
const TOKEN = 'test-token'
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mrw-self-test-'))
const CONTRACT_DIR = path.join(ROOT, 'contract')

const env = Object.assign({}, process.env, {
  PORT: String(PORT),
  MMA_TEST_HOST: '127.0.0.1',
  MMA_REPORT_TOKEN: TOKEN,
  MMA_TEST_DATA_DIR: DATA_DIR,
  MMA_REPORT_API_DIR: CONTRACT_DIR,
})
delete env.MMA_TEST_CONFIG

let child = null
let serverOutput = ''

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms) })
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const response = await fetch(BASE + '/v1/health')
      if (response.ok) return true
    } catch (error) {
      // not ready yet
    }
    await sleep(200)
  }
  return false
}

function runScript(name) {
  const result = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts', name), BASE, TOKEN],
    { cwd: ROOT, env: env, stdio: 'inherit' }
  )
  if (result.status !== 0) {
    throw new Error(name + ' failed with exit code ' + result.status)
  }
}

async function stopServer() {
  if (!child) return
  await new Promise(function (resolve) {
    let settled = false
    const finish = function () {
      if (settled) return
      settled = true
      resolve()
    }
    const timer = setTimeout(function () {
      try {
        child.kill('SIGKILL')
      } catch (error) {
        // ignore
      }
      finish()
    }, 3000)
    child.once('exit', function () {
      clearTimeout(timer)
      finish()
    })
    try {
      child.kill()
    } catch (error) {
      clearTimeout(timer)
      finish()
    }
  })
  child = null
}

async function verifyHttp() {
  const home = await fetch(BASE + '/')
  assert(home.status === 200, 'GET / returned ' + home.status)
  const homeHtml = await home.text()
  assert(homeHtml.indexOf('Meteor Master') !== -1, 'console HTML missing Meteor Master brand')
  assert(homeHtml.indexOf('流星观测台') !== -1, 'console HTML missing Chinese brand')

  const appJs = await fetch(BASE + '/app.js')
  assert(appJs.status === 200, 'GET /app.js returned ' + appJs.status)
  const baseCss = await fetch(BASE + '/css/base.css')
  assert(baseCss.status === 200, 'GET /css/base.css returned ' + baseCss.status)

  const examplesResponse = await fetch(BASE + '/api/examples')
  const examples = await examplesResponse.json()
  assert(examplesResponse.ok, 'GET /api/examples failed')
  assert(examples.examples && examples.examples['event-minimal.json'], 'bundled examples missing')

  const state = await (await fetch(BASE + '/api/state')).json()
  assert(state.server && state.server.pid === child.pid, 'state.server.pid does not match the test server')
  assert(state.contract && state.contract.apiVersion, 'contract not loaded')
  assert(Array.isArray(state.contract.endpoints) && state.contract.endpoints.length === 4,
    'expected 4 contract endpoints')

  const overview = await fetch(BASE + '/api/overview')
  assert(overview.ok, 'GET /api/overview failed')
  const settings = await fetch(BASE + '/api/settings')
  assert(settings.ok, 'GET /api/settings failed')
  const tokens = await fetch(BASE + '/api/tokens')
  assert(tokens.ok, 'GET /api/tokens failed')
}

async function main() {
  console.log('[self-test] platform=' + process.platform + ' node=' + process.version)
  console.log('[self-test] contract=' + CONTRACT_DIR)

  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', function (chunk) { serverOutput += chunk.toString() })
  child.stderr.on('data', function (chunk) { serverOutput += chunk.toString() })

  const ready = await waitForServer()
  if (!ready) {
    console.error(serverOutput)
    throw new Error('server did not start on ' + BASE)
  }

  await verifyHttp()
  console.log('[self-test] UI / examples / state OK')

  runScript('conformance.js')
  runScript('smoke.js')

  console.log('[self-test] all checks passed')
}

main()
  .catch(function (error) {
    console.error('[self-test] failed: ' + (error && error.stack ? error.stack : error))
    if (serverOutput) console.error(serverOutput.split('\n').slice(-20).join('\n'))
    process.exitCode = 1
  })
  .finally(async function () {
    await stopServer()
    try {
      fs.rmSync(DATA_DIR, { recursive: true, force: true })
    } catch (error) {
      console.error('[self-test] could not remove ' + DATA_DIR + ': ' + error.message)
    }
  })
