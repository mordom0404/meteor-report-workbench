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

  await test('console list / facets / stats / overview work', async function () {
    const list = await request('GET', '/api/events?test=include&limit=10')
    assert(list.status === 200, 'list expected 200, got ' + list.status)
    assert(list.json.items.some(function (item) { return item.id === EVENT_ID }), 'event missing from list')
    assert(typeof list.json.total === 'number', 'list missing total')

    const facets = await request('GET', '/api/facets')
    assert(facets.status === 200, 'facets expected 200, got ' + facets.status)
    assert(Array.isArray(facets.json.stations) && Array.isArray(facets.json.nights), 'facets shape wrong')

    const stats = await request('GET', '/api/stats?groupBy=station&test=include')
    assert(stats.status === 200, 'stats expected 200, got ' + stats.status)
    assert(stats.json.summary.events >= 1, 'stats events missing')
    assert(Array.isArray(stats.json.groups), 'stats groups missing')

    const overview = await request('GET', '/api/overview')
    assert(overview.status === 200, 'overview expected 200, got ' + overview.status)
    assert(overview.json.currentNight && Array.isArray(overview.json.hourly), 'overview shape wrong')
  })

  await test('storage status / health work', async function () {
    const status = await request('GET', '/api/storage')
    assert(status.status === 200, 'storage expected 200, got ' + status.status)
    assert(status.json.storage && status.json.storage.active, 'storage active missing')
    assert(status.json.counts && status.json.counts.states, 'storage counts missing')
    const health = await request('GET', '/api/storage/health')
    assert(health.status === 200, 'storage health expected 200, got ' + health.status)
    assert(typeof health.json.health.ok === 'boolean', 'storage health shape wrong')
  })

  await test('event patch / revision / logs work', async function () {
    const patch = await request('PATCH', '/api/events/' + encodeURIComponent(EVENT_ID), {
      body: { pinned: true, note: 'smoke note' },
    })
    assert(patch.status === 200, 'patch expected 200, got ' + patch.status)
    assert(patch.json.pinned === true && patch.json.note === 'smoke note', 'patch response wrong')

    const revision = await request('GET', '/api/events/' + encodeURIComponent(EVENT_ID) + '/revisions/2')
    assert(revision.status === 200, 'revision expected 200, got ' + revision.status)
    assert(revision.json.payload && revision.json.payload.revision === 2, 'revision payload wrong')

    const logs = await request('GET', '/api/logs?eventId=' + encodeURIComponent(EVENT_ID) + '&limit=5')
    assert(logs.status === 200, 'logs expected 200, got ' + logs.status)
    assert(Array.isArray(logs.json.items), 'logs items missing')
  })

  await test('CSV / ZIP export works', async function () {
    const csv = await request('GET', '/api/export/events?format=csv&test=include')
    assert(csv.status === 200, 'csv expected 200, got ' + csv.status)
    assert(csv.buffer.toString('utf8').indexOf('event_id,revision') === 0, 'csv header missing')
    assert(csv.buffer.toString('utf8').indexOf(EVENT_ID) !== -1, 'csv missing event')

    const zip = await request('GET', '/api/export/events/' + encodeURIComponent(EVENT_ID) + '.zip')
    assert(zip.status === 200, 'zip expected 200, got ' + zip.status)
    assert(zip.buffer.slice(0, 2).toString('utf8') === 'PK', 'zip magic missing')
  })

  await test('soft delete / trash / restore work', async function () {
    const del = await request('POST', '/api/events/delete', { body: { ids: [EVENT_ID] } })
    assert(del.status === 200 && del.json.deleted === 1, 'delete failed')
    const trash = await request('GET', '/api/events?test=include&deleted=trash&limit=20')
    assert(trash.json.items.some(function (item) { return item.id === EVENT_ID }), 'event missing from trash')
    const restore = await request('POST', '/api/events/restore', { body: { ids: [EVENT_ID] } })
    assert(restore.status === 200 && restore.json.restored === 1, 'restore failed')
  })

  await test('token create / use / revoke works', async function () {
    const created = await request('POST', '/api/tokens', { body: { label: 'smoke-token' } })
    assert(created.status === 201 && created.json.token, 'token create failed')
    const ping = await request('POST', '/v1/ping', {
      headers: { Authorization: 'Bearer ' + created.json.token },
    })
    assert(ping.status === 200, 'new token ping failed')
    const revoke = await request('POST', '/api/tokens/' + encodeURIComponent(created.json.item.id) + '/revoke', { body: {} })
    assert(revoke.status === 200 && revoke.json.item.revoked === true, 'revoke failed')
    const denied = await request('POST', '/v1/ping', {
      headers: { Authorization: 'Bearer ' + created.json.token },
    })
    assert(denied.status === 401, 'revoked token should be rejected')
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
