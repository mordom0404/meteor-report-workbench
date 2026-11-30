#!/usr/bin/env node
'use strict'
// 超出官方 conformance 的本地行为自检：幂等冲突、stale、未知字段、SHA 校验、媒体读回。
//
//   npm run smoke
//   npm run smoke -- http://127.0.0.1:8787 test-token

const fs = require('fs')
const path = require('path')
const { loadConfig } = require('../lib/config')

const config = loadConfig()
const BASE = String(process.argv[2] || ('http://127.0.0.1:' + config.port)).replace(/\/+$/, '')
const TOKEN = String(process.argv[3] || config.token)
const RUN = Date.now().toString(36)
const EVENT_ID = 'smoke-' + RUN

let failures = 0

function loadExample(name) {
  return JSON.parse(fs.readFileSync(path.join(config.examplesDir, name), 'utf8'))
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
  if (opts.token !== false && !headers.Authorization) headers.Authorization = 'Bearer ' + TOKEN
  let body
  if (opts.bytes !== undefined) body = opts.bytes
  else if (opts.body !== undefined) {
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  const response = await fetch(BASE + pathname, { method: method, headers: headers, body: body })
  const buffer = Buffer.from(await response.arrayBuffer())
  let json = null
  try {
    json = buffer.length ? JSON.parse(buffer.toString('utf8')) : null
  } catch (error) {
    json = null
  }
  return { status: response.status, json: json, buffer: buffer }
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
  console.log('[smoke] base=' + BASE + ' run=' + RUN)

  const minimal = loadExample('event-minimal.json')
  minimal.event_id = EVENT_ID
  minimal.revision = 1
  minimal.test = true
  minimal.observed_at = new Date().toISOString()
  const key = function (revision) { return EVENT_ID + ':' + revision }
  let unknownBody = null

  await test('GET /v1/health works without token', async function () {
    const res = await request('GET', '/v1/health', { token: false })
    assert(res.status === 200, 'expected 200, got ' + res.status)
    assert(res.json.ok === true && res.json.api_version, 'missing ok/api_version')
  })

  await test('POST /v1/ping rejects bad token', async function () {
    const res = await request('POST', '/v1/ping', { headers: { Authorization: 'Bearer wrong-token' } })
    assert(res.status === 401, 'expected 401, got ' + res.status)
    assert(res.json.error.code === 'UNAUTHORIZED', 'expected UNAUTHORIZED')
  })

  await test('POST /v1/events requires Idempotency-Key', async function () {
    const res = await request('POST', '/v1/events', { body: minimal })
    assert(res.status === 400, 'expected 400, got ' + res.status)
    assert(res.json.error.code === 'MISSING_IDEMPOTENCY_KEY', 'expected MISSING_IDEMPOTENCY_KEY')
  })

  await test('creates event (201) and reports unknown root fields', async function () {
    const body = clone(minimal)
    body.future_field = { hello: 'world' }
    const res = await request('POST', '/v1/events', {
      body: body,
      headers: { 'Idempotency-Key': key(1) },
    })
    assert(res.status === 201, 'expected 201, got ' + res.status + ' ' + res.buffer.toString())
    assert(res.json.id === EVENT_ID, 'expected id=' + EVENT_ID)
    assert(Array.isArray(res.json.unknown_fields) && res.json.unknown_fields.indexOf('future_field') !== -1,
      'expected unknown_fields to include future_field')
    unknownBody = body
  })

  await test('same key + same body returns duplicate=true', async function () {
    const res = await request('POST', '/v1/events', {
      body: unknownBody,
      headers: { 'Idempotency-Key': key(1) },
    })
    assert(res.status === 200, 'expected 200, got ' + res.status)
    assert(res.json.duplicate === true, 'expected duplicate=true')
  })

  await test('same key + different body returns 409', async function () {
    const changed = clone(minimal)
    changed.revision = 2
    const res = await request('POST', '/v1/events', {
      body: changed,
      headers: { 'Idempotency-Key': key(1) },
    })
    assert(res.status === 409, 'expected 409, got ' + res.status)
    assert(res.json.error.code === 'IDEMPOTENCY_CONFLICT', 'expected IDEMPOTENCY_CONFLICT')
  })

  await test('same event + same revision + different body keeps old content (stale)', async function () {
    const changed = clone(minimal)
    changed.annotations = { notes: 'different body, same revision' }
    const res = await request('POST', '/v1/events', {
      body: changed,
      headers: { 'Idempotency-Key': key(1) + '-other' },
    })
    assert(res.status === 200, 'expected 200, got ' + res.status)
    assert(res.json.stale === true, 'expected stale=true')
    assert(res.json.revision === 1, 'expected current revision 1')
  })

  await test('higher revision updates the event (200)', async function () {
    const next = clone(minimal)
    next.revision = 2
    next.annotations = { notes: 'revision 2' }
    const res = await request('POST', '/v1/events', {
      body: next,
      headers: { 'Idempotency-Key': key(2) },
    })
    assert(res.status === 200, 'expected 200, got ' + res.status)
    assert(res.json.revision === 2, 'expected revision 2')
  })

  await test('lower revision after update returns stale current state', async function () {
    const old = clone(minimal)
    old.annotations = { notes: 'old revision 1' }
    const res = await request('POST', '/v1/events', {
      body: old,
      headers: { 'Idempotency-Key': key(1) + '-again' },
    })
    assert(res.status === 200, 'expected 200, got ' + res.status)
    assert(res.json.stale === true && res.json.current_revision === 2, 'expected stale with current_revision=2')
  })

  await test('event detail exposes revision history and raw payload', async function () {
    const res = await request('GET', '/api/events/' + encodeURIComponent(EVENT_ID))
    assert(res.status === 200, 'expected 200, got ' + res.status)
    assert(res.json.event.event_id === EVENT_ID, 'expected raw payload')
    assert(res.json.history.length >= 2, 'expected at least 2 history entries')
    assert(res.json.summary.revision === 2, 'expected summary revision 2')
  })

  await test('invalid event returns 400 with field-level details', async function () {
    const bad = clone(minimal)
    bad.targets = []
    bad.site.latitude = 999
    const res = await request('POST', '/v1/events', {
      body: bad,
      headers: { 'Idempotency-Key': 'smoke-bad-' + RUN + ':1' },
    })
    assert(res.status === 400, 'expected 400, got ' + res.status)
    assert(res.json.error.code === 'INVALID_EVENT', 'expected INVALID_EVENT')
    assert(Array.isArray(res.json.error.details) && res.json.error.details.length >= 2, 'expected details')
    assert(res.json.error.details.some(function (item) { return item.path === 'targets' }), 'expected targets detail')
    assert(res.json.error.details.some(function (item) { return item.path === 'site.latitude' }), 'expected site.latitude detail')
  })

  const previewBytes = Buffer.from('smoke-preview-bytes-' + RUN, 'utf8')

  await test('PUT media stores raw bytes and returns sha256', async function () {
    const res = await request('PUT', '/v1/events/' + encodeURIComponent(EVENT_ID) + '/media/preview', {
      bytes: previewBytes,
      headers: { 'Content-Type': 'image/jpeg' },
    })
    assert(res.status === 200, 'expected 200, got ' + res.status + ' ' + res.buffer.toString())
    assert(res.json.size === previewBytes.length, 'expected size=' + previewBytes.length)
    assert(/^[a-f0-9]{64}$/.test(res.json.sha256 || ''), 'expected sha256')
  })

  await test('GET media returns the same bytes', async function () {
    const res = await request('GET', '/media/' + encodeURIComponent(EVENT_ID) + '/preview', { token: false })
    assert(res.status === 200, 'expected 200, got ' + res.status)
    assert(res.buffer.equals(previewBytes), 'media bytes differ')
  })

  await test('PUT media rejects wrong X-Content-SHA256', async function () {
    const res = await request('PUT', '/v1/events/' + encodeURIComponent(EVENT_ID) + '/media/preview', {
      bytes: previewBytes,
      headers: {
        'Content-Type': 'image/jpeg',
        'X-Content-SHA256': '0'.repeat(64),
      },
    })
    assert(res.status === 400, 'expected 400, got ' + res.status)
    assert(res.json.error.code === 'SHA256_MISMATCH', 'expected SHA256_MISMATCH')
  })

  await test('PUT media rejects unknown event', async function () {
    const res = await request('PUT', '/v1/events/does-not-exist/media/preview', {
      bytes: previewBytes,
      headers: { 'Content-Type': 'image/jpeg' },
    })
    assert(res.status === 404, 'expected 404, got ' + res.status)
    assert(res.json.error.code === 'EVENT_NOT_FOUND', 'expected EVENT_NOT_FOUND')
  })

  await test('PUT media rejects unknown kind', async function () {
    const res = await request('PUT', '/v1/events/' + encodeURIComponent(EVENT_ID) + '/media/thumb', {
      bytes: previewBytes,
      headers: { 'Content-Type': 'image/jpeg' },
    })
    assert(res.status === 400, 'expected 400, got ' + res.status)
    assert(res.json.error.code === 'INVALID_MEDIA_KIND', 'expected INVALID_MEDIA_KIND')
  })

  await test('/api/state lists the event and counts media', async function () {
    const res = await request('GET', '/api/state', { token: false })
    assert(res.status === 200, 'expected 200, got ' + res.status)
    assert(res.json.contract.apiVersion, 'missing contract.apiVersion')
    assert(res.json.events.some(function (item) { return item.id === EVENT_ID }), 'event missing from state')
    assert(res.json.events.some(function (item) { return item.id === EVENT_ID && item.has_preview }), 'preview missing from state')
  })

  if (failures) {
    console.error('\n[smoke] ' + failures + ' check(s) failed')
    process.exit(1)
  }
  console.log('\n[smoke] all checks passed')
}

main().catch(function (error) {
  console.error('[smoke] fatal:', error && error.stack ? error.stack : error)
  process.exit(1)
})
