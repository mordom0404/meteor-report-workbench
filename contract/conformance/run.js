#!/usr/bin/env node
'use strict'
// MMA Report API 一致性自检（平台实现完后跑这个）。
//
// 先启动参考接收端或你自己的平台：
//   node docs/report-api/reference-server/server.js
// 再跑：
//   node docs/report-api/conformance/run.js --base http://127.0.0.1:8787 --token test-token
//
// 退出码 0 = 全部通过；1 = 有失败。

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

if (typeof fetch !== 'function') {
  console.error('[conformance] Node.js 18+ is required (global fetch is missing)')
  process.exit(1)
}

const args = parseArgs(process.argv.slice(2))
const BASE = String(args.base || 'http://127.0.0.1:8787').replace(/\/+$/, '')
const TOKEN = String(args.token || 'test-token')
const EXAMPLES = path.resolve(__dirname, '..', 'examples')
const RUN_ID = Date.now().toString(36)

let failures = 0

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i]
    if (item.indexOf('--') !== 0) continue
    const key = item.slice(2)
    const value = argv[i + 1] && argv[i + 1].indexOf('--') !== 0 ? argv[++i] : 'true'
    out[key] = value
  }
  return out
}

function loadExample(name) {
  return JSON.parse(fs.readFileSync(path.join(EXAMPLES, name), 'utf8'))
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function request(method, pathname, options) {
  const opts = options || {}
  const headers = Object.assign({}, opts.headers)
  if (opts.token !== false) headers.Authorization = 'Bearer ' + TOKEN
  let body
  if (opts.body !== undefined) {
    if (opts.raw) {
      body = opts.body
    } else {
      if (!headers['Content-Type']) headers['Content-Type'] = 'application/json'
      body = JSON.stringify(opts.body)
    }
  }
  const response = await fetch(BASE + pathname, { method: method, headers: headers, body: body })
  const text = await response.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch (e) {
    json = null
  }
  return { status: response.status, json: json, text: text }
}

async function test(name, fn) {
  try {
    await fn()
    console.log('PASS  ' + name)
  } catch (error) {
    failures++
    console.error('FAIL  ' + name + ' — ' + (error && error.message))
  }
}

async function main() {
  console.log('[conformance] base=' + BASE + ' run=' + RUN_ID)

  let minimal = loadExample('event-minimal.json')
  minimal.event_id = 'conf-min-' + RUN_ID
  minimal.test = true
  const minimalKey = minimal.event_id + ':' + minimal.revision

  let full = loadExample('event-full.json')
  full.event_id = 'conf-full-' + RUN_ID
  full.test = true
  const fullKey = full.event_id + ':' + full.revision

  await test('GET /v1/health returns ok', async function () {
    const res = await request('GET', '/v1/health', { token: false })
    assert(res.status === 200, 'expected 200, got ' + res.status)
    assert(res.json && res.json.ok === true, 'expected {ok:true}')
    assert(res.json.api_version, 'missing api_version')
  })

  await test('POST /v1/ping rejects missing token', async function () {
    const res = await request('POST', '/v1/ping', { token: false })
    assert(res.status === 401, 'expected 401, got ' + res.status)
    assert(res.json && res.json.error && res.json.error.code === 'UNAUTHORIZED', 'expected UNAUTHORIZED')
  })

  await test('POST /v1/ping accepts token', async function () {
    const res = await request('POST', '/v1/ping', {})
    assert(res.status === 200, 'expected 200, got ' + res.status)
    assert(res.json && res.json.ok === true, 'expected {ok:true}')
  })

  await test('POST /v1/events creates a minimal event', async function () {
    const res = await request('POST', '/v1/events', {
      body: minimal,
      headers: { 'Idempotency-Key': minimalKey },
    })
    assert(res.status === 201, 'expected 201, got ' + res.status + ': ' + res.text)
    assert(res.json && res.json.id === minimal.event_id, 'expected response id = event_id')
    assert(res.json.duplicate === false, 'expected duplicate=false')
  })

  await test('duplicate Idempotency-Key + same body returns duplicate', async function () {
    const res = await request('POST', '/v1/events', {
      body: minimal,
      headers: { 'Idempotency-Key': minimalKey },
    })
    assert(res.status === 200, 'expected 200, got ' + res.status)
    assert(res.json && res.json.duplicate === true, 'expected duplicate=true')
    assert(res.json.id === minimal.event_id, 'expected same event id')
  })

  await test('same Idempotency-Key + different body returns 409', async function () {
    const changed = clone(minimal)
    changed.revision = 2
    const res = await request('POST', '/v1/events', {
      body: changed,
      headers: { 'Idempotency-Key': minimalKey },
    })
    assert(res.status === 409, 'expected 409, got ' + res.status)
    assert(res.json && res.json.error && res.json.error.code === 'IDEMPOTENCY_CONFLICT', 'expected IDEMPOTENCY_CONFLICT')
  })

  await test('POST /v1/events creates a full event', async function () {
    const res = await request('POST', '/v1/events', {
      body: full,
      headers: { 'Idempotency-Key': fullKey },
    })
    assert(res.status === 201, 'expected 201, got ' + res.status + ': ' + res.text)
    assert(res.json && res.json.id === full.event_id, 'expected response id = event_id')
  })

  await test('revision update is accepted', async function () {
    const revision = loadExample('event-revision.json')
    revision.event_id = full.event_id
    revision.test = true
    const res = await request('POST', '/v1/events', {
      body: revision,
      headers: { 'Idempotency-Key': revision.event_id + ':' + revision.revision },
    })
    assert(res.status === 200, 'expected 200, got ' + res.status)
    assert(res.json && res.json.revision === 2, 'expected revision=2')
  })

  await test('PUT media uploads preview bytes', async function () {
    const bytes = Buffer.from('fake-jpeg-preview-for-conformance', 'utf8')
    const res = await request('PUT', '/v1/events/' + encodeURIComponent(full.event_id) + '/media/preview', {
      body: bytes,
      raw: true,
      headers: { 'Content-Type': 'image/jpeg' },
    })
    assert(res.status === 200, 'expected 200, got ' + res.status + ': ' + res.text)
    assert(res.json && res.json.ok === true, 'expected {ok:true}')
    assert(res.json.kind === 'preview', 'expected kind=preview')
    assert(res.json.size === bytes.length, 'expected size=' + bytes.length)
  })

  // 媒体上传只验证「原样接收 + 回 2xx」：假字节就够了，不依赖真实 JPEG / PNG / MP4。
  // 同时带上 X-Content-SHA256，确认平台按契约接收并在响应里回显（回显可选）。
  async function checkMediaPut(kind, contentType, payload) {
    const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
    const digest = crypto.createHash('sha256').update(bytes).digest('hex')
    const res = await request('PUT', '/v1/events/' + encodeURIComponent(full.event_id) + '/media/' + kind, {
      body: bytes,
      raw: true,
      headers: { 'Content-Type': contentType, 'X-Content-SHA256': digest },
    })
    assert(res.status === 200, 'expected 200, got ' + res.status + ': ' + res.text)
    assert(res.json && res.json.ok === true, 'expected {ok:true}')
    assert(res.json.kind === kind, 'expected kind=' + kind)
    assert(res.json.size === bytes.length, 'expected size=' + bytes.length)
    if (res.json.sha256) {
      assert(String(res.json.sha256).toLowerCase() === digest, 'sha256 in response must match the uploaded bytes')
    }
  }

  await test('PUT media uploads track_image bytes', async function () {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('fake-track-for-conformance', 'utf8'),
    ])
    await checkMediaPut('track_image', 'image/png', png)
  })

  await test('PUT media uploads video bytes', async function () {
    await checkMediaPut('video', 'video/mp4', 'fake-mp4-video-for-conformance')
  })

  await test('invalid event returns 400 with error.code', async function () {
    const res = await request('POST', '/v1/events', {
      body: {
        schema: 'mma.event/1',
        event_id: 'conf-invalid-' + RUN_ID,
        revision: 1,
        targets: [],
      },
      headers: { 'Idempotency-Key': 'conf-invalid-key-' + RUN_ID },
    })
    assert(res.status === 400, 'expected 400, got ' + res.status)
    assert(res.json && res.json.error && typeof res.json.error.code === 'string', 'expected error.code')
    assert(typeof res.json.error.message === 'string' && res.json.error.message.length > 0, 'expected error.message')
  })

  await test('POST /v1/events rejects missing token', async function () {
    const res = await request('POST', '/v1/events', {
      body: minimal,
      headers: { 'Idempotency-Key': 'conf-noauth-' + RUN_ID },
      token: false,
    })
    assert(res.status === 401, 'expected 401, got ' + res.status)
  })

  if (failures) {
    console.error('\n[conformance] ' + failures + ' check(s) failed')
    process.exit(1)
  }
  console.log('\n[conformance] all checks passed')
}

main().catch(function (error) {
  console.error('[conformance] fatal:', error && error.message)
  process.exit(1)
})
