#!/usr/bin/env node
'use strict'
// Meteor Report Workbench / 流星上报工作台
// ---------------------------------------------------------------------------
// 实现 docs/report-api 的 4 个端点，并额外提供一个状态页 /api/* 调试接口。
// 契约（openapi.yaml / event.schema.json）在运行时读取，文件变化会自动重载：
// 你改 API 定义后，这里的校验规则、health/ping 能力和端点清单会同步变化。
//
// 启动：node server.js  （或 npm start）
// 页面：http://127.0.0.1:8787/

const fs = require('fs')
const path = require('path')
const http = require('http')
const crypto = require('crypto')
const { spawn } = require('child_process')
const { pipeline } = require('stream/promises')
const { Transform } = require('stream')

const { loadConfig } = require('./lib/config')
const { loadContract, contractSignature, saveSnapshot, watchContractFiles } = require('./lib/contract')
const { createValidator } = require('./lib/schema-validator')
const { Store, extensionFor } = require('./lib/store')
const pkg = require('./package.json')

const config = loadConfig()
const STARTED_AT = Date.now()

function nowIso() {
  return new Date().toISOString()
}

function log() {
  const args = Array.prototype.slice.call(arguments)
  console.log('[' + new Date().toISOString().slice(11, 23) + '] ' + args.join(' '))
}

const store = new Store({ dataDir: config.dataDir, log: log })

let contract = null
let validator = null
let contractError = ''
let contractSource = 'live'
let contractReloads = 0
let lastSignature = ''
let conformanceRunning = false
let requestSeq = 0

const requestLog = []
const stats = {
  total: 0,
  health: 0,
  ping: 0,
  eventsPost: 0,
  mediaPut: 0,
  created: 0,
  updated: 0,
  duplicates: 0,
  stale: 0,
  conflicts: 0,
  invalid: 0,
  unauthorized: 0,
  notFound: 0,
  serverErrors: 0,
  mediaBytes: 0,
  mediaRejected: 0,
}

// ---------------------------------------------------------------------------
// 契约加载 / 热重载
// ---------------------------------------------------------------------------

function applyContract(next, source) {
  contract = next
  validator = createValidator(next.schema)
  contractError = ''
  contractSource = source || 'live'
  contractReloads++
  lastSignature = contractSignature(config.contractPrimaryDir)
}

function reloadContract(reason) {
  const signature = contractSignature(config.contractPrimaryDir)
  // 同一份主契约（包括「主目录不存在」的 0 签名）不重复加载；
  // 文件出现/变化时签名会变，下一次 watch 再切回 live。
  if (contract && signature === lastSignature) {
    return { changed: false }
  }

  // 先试 MMA 源码仓库里的 live 契约；没有/坏了就回退到仓库内置的 contract/ 快照。
  const candidates = [
    { dir: config.contractPrimaryDir, source: 'live' },
    { dir: config.contractFallbackDir || config.snapshotDir, source: 'snapshot' },
  ]
  let lastError = ''

  for (const candidate of candidates) {
    try {
      const next = loadContract(candidate.dir, contract, candidate.source)
      applyContract(next, candidate.source)
      if (candidate.source === 'live') {
        const saved = saveSnapshot(next, config.snapshotDir)
        log('[contract] 已加载 rev ' + next.revision + ' api=' + next.apiVersion +
          ' schema=' + next.schemaId + ' endpoints=' + next.endpoints.length +
          '（' + reason + ' · live' + (saved ? '' : '，快照写入失败') + '）')
      } else {
        log('[contract] 主契约不可用，已加载内置快照 rev ' + next.revision +
          ' api=' + next.apiVersion + '（' + candidate.dir + '）')
        contractError = '主契约目录不可用，已回退到内置快照：' + candidate.dir
      }
      next.warnings.forEach(function (warning) {
        log('[contract] 警告：' + warning)
      })
      return { changed: true }
    } catch (error) {
      lastError = error.message
    }
  }

  contractError = lastError || ('无法加载契约：' + config.contractPrimaryDir)
  log('[contract] 加载失败（继续使用上一次成功的契约）: ' + contractError)
  return { changed: false, error: contractError }
}

// ---------------------------------------------------------------------------
// HTTP 基础工具
// ---------------------------------------------------------------------------

function baseHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  }
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload))
  if (res.writableEnded) return
  res.writeHead(status, Object.assign(baseHeaders(), {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Request-Id': res.requestId || '',
  }))
  res.end(body)
}

function sendText(res, status, text, contentType) {
  const body = Buffer.from(String(text))
  if (res.writableEnded) return
  res.writeHead(status, Object.assign(baseHeaders(), {
    'Content-Type': (contentType || 'text/plain') + '; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  }))
  res.end(body)
}

function sendError(res, status, code, message, details, extra) {
  if (!res.note) res.note = code
  if (details && details.length) {
    details = details.slice(0, 20).map(function (item) {
      const out = { path: item.path || '', issue: item.issue || 'invalid' }
      if (item.message) out.message = item.message
      return out
    })
  }
  const body = {
    error: {
      code: code,
      message: message,
      request_id: res.requestId || null,
    },
  }
  if (details && details.length) body.error.details = details
  if (extra) Object.assign(body.error, extra)
  sendJson(res, status, body)
}

function logRequest(req, res, startedAt, note) {
  const pathname = (req.url || '').split('?')[0]
  stats.total++
  const entry = {
    at: new Date(startedAt).toISOString(),
    method: req.method,
    path: pathname,
    status: res.statusCode,
    ms: Date.now() - startedAt,
    note: note || res.note || '',
    request_id: res.requestId,
  }
  requestLog.unshift(entry)
  if (requestLog.length > 300) requestLog.length = 300
  console.log('[http] ' + entry.method + ' ' + entry.path + ' -> ' + entry.status +
    ' (' + entry.ms + 'ms)' + (entry.note ? ' ' + entry.note : ''))
}

function readBody(req, limitBytes) {
  return new Promise(function (resolve, reject) {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', function (chunk) {
      size += chunk.length
      if (size > limitBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      if (!tooLarge) chunks.push(chunk)
    })
    req.on('end', function () {
      if (tooLarge) {
        reject(Object.assign(new Error('payload too large'), { code: 'TOO_LARGE' }))
        return
      }
      resolve(Buffer.concat(chunks))
    })
    req.on('error', function (error) {
      reject(error)
    })
  })
}

function requireAuth(req, res) {
  if (!config.token) return true
  const header = String(req.headers.authorization || '')
  if (header === 'Bearer ' + config.token) return true
  stats.unauthorized++
  drainRequest(req)
  sendError(res, 401, 'UNAUTHORIZED', 'Missing or invalid bearer token')
  return false
}

// 默认只监听 loopback 时，拒绝 Host 不是本机的请求：
// 防 DNS rebinding（恶意域名解析到 127.0.0.1 后读写状态页/Token）。
function trustedRequestHost(req) {
  if (config.host === '0.0.0.0' || config.host === '::') return true
  const hostHeader = String(req.headers.host || '')
  const hostname = hostHeader.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase()
  if (!hostname) return false
  if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') return true
  return hostname === String(config.host).toLowerCase()
}

// 状态页的调试接口只接受同源调用：防止任意网页 form-post 到 localhost 触发清空数据。
function requireSameOrigin(req, res) {
  const origin = req.headers.origin
  if (!origin) return true
  let originHost = ''
  try {
    originHost = new URL(origin).host
  } catch (error) {
    originHost = ''
  }
  const requestHost = String(req.headers.host || '')
  if (originHost && requestHost && originHost === requestHost) return true
  drainRequest(req)
  sendError(res, 403, 'FORBIDDEN', '跨站请求被拒绝（调试接口只接受同源调用）')
  return false
}

// 不读 body 就返回时把请求体消费掉，避免 keep-alive 连接卡住。
function drainRequest(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') req.resume()
}

function methodNotAllowed(res, allow) {
  res.setHeader('Allow', allow.join(', '))
  sendError(res, 405, 'METHOD_NOT_ALLOWED', '该路径只支持 ' + allow.join(', '))
}

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex')
}

function safeContentType(value) {
  const type = String(value || '').split(';')[0].trim().toLowerCase()
  const allowed = [
    'image/jpeg', 'image/png', 'image/webp', 'image/gif',
    'video/mp4', 'video/webm', 'video/quicktime',
  ]
  return allowed.indexOf(type) === -1 ? null : type
}

// ---------------------------------------------------------------------------
// 契约派生信息
// ---------------------------------------------------------------------------

const IMPLEMENTED_ENDPOINTS = [
  { method: 'GET', path: '/v1/health' },
  { method: 'POST', path: '/v1/ping' },
  { method: 'POST', path: '/v1/events' },
  { method: 'PUT', path: '/v1/events/{event_id}/media/{kind}' },
]

function endpointKey(item) {
  return String(item.method).toUpperCase() + ' ' + String(item.path).replace(/\/+$/, '')
}

function endpointStatus() {
  const contractKeys = new Set((contract ? contract.endpoints : []).map(endpointKey))
  const implementedKeys = new Set(IMPLEMENTED_ENDPOINTS.map(endpointKey))
  return {
    implemented: IMPLEMENTED_ENDPOINTS.map(function (item) {
      return {
        method: item.method,
        path: item.path,
        inContract: contractKeys.has(endpointKey(item)),
      }
    }),
    notImplemented: (contract ? contract.endpoints : []).filter(function (item) {
      return !implementedKeys.has(endpointKey(item))
    }),
  }
}

function unknownRootFields(body) {
  const properties = contract && contract.schema && contract.schema.properties
    ? contract.schema.properties
    : {}
  return Object.keys(body).filter(function (key) {
    return key !== 'extra' && !Object.prototype.hasOwnProperty.call(properties, key)
  })
}

function summarizeRecord(record) {
  const event = record.event || {}
  const targets = Array.isArray(event.targets) ? event.targets : []
  const classes = []
  targets.forEach(function (target) {
    if (target && target.class && classes.indexOf(target.class) === -1) classes.push(target.class)
  })
  const media = record.media && typeof record.media === 'object' ? Object.keys(record.media) : []
  return {
    id: event.event_id,
    revision: record.revision,
    mode: event.source ? event.source.mode : '',
    app_version: event.source ? event.source.version : '',
    station_id: event.site ? event.site.station_id : '',
    camera_id: event.camera ? event.camera.camera_id : null,
    observed_at: event.observed_at || '',
    detected_at: event.detected_at || null,
    received_at: record.received_at || '',
    updated_at: record.updated_at || record.received_at || '',
    test: event.test === true,
    target_count: targets.length,
    classes: classes,
    media: media,
    has_preview: media.indexOf('preview') !== -1,
    unknown_fields: record.unknown_fields || [],
    key_format_ok: record.key_format_ok !== false,
    revision_count: Array.isArray(record.history) ? record.history.length : 1,
    session_id: event.session_id || null,
  }
}

function contractView() {
  const status = endpointStatus()
  const warnings = contract ? contract.warnings.slice() : []
  if (contractError) warnings.unshift(contractError)
  return {
    dir: contract ? contract.dir : config.contractDir,
    primaryDir: config.contractPrimaryDir,
    snapshotDir: config.snapshotDir,
    source: contractSource,
    apiVersion: contract ? contract.apiVersion : '',
    schemaId: contract ? contract.schemaId : '',
    loadedAt: contract ? contract.loadedAt : null,
    revision: contract ? contract.revision : 0,
    reloads: contractReloads,
    error: contractError,
    warnings: warnings,
    files: contract ? contract.files : null,
    endpoints: contract ? contract.endpoints : [],
    implemented: status.implemented,
    notImplemented: status.notImplemented,
    mediaKinds: contract ? contract.mediaKinds : [],
    allowedMediaKinds: contract ? contract.allowedMediaKinds : [],
    idempotency: contract ? contract.idempotency : null,
    servers: contract ? contract.servers : [],
  }
}

function publicBaseUrl() {
  let host = config.host
  if (host === '0.0.0.0' || host === '::' || host === '') host = '127.0.0.1'
  return 'http://' + host + ':' + config.port
}

// ---------------------------------------------------------------------------
// /v1 端点
// ---------------------------------------------------------------------------

function handleHealth(req, res) {
  stats.health++
  const payload = {
    ok: true,
    name: 'Meteor Report Workbench',
    api_version: contract ? contract.apiVersion : '0.0.0',
    max_media_mb: config.maxMediaMb,
    supported_schemas: contract ? [contract.schemaId] : [],
    contract_loaded_at: contract ? contract.loadedAt : null,
    contract_source: contractSource,
  }
  if (contractError) payload.contract_error = contractError
  if (contract) payload.snapshot_revision = contract.revision
  sendJson(res, 200, payload)
}

function handlePing(req, res) {
  if (!requireAuth(req, res)) return
  // MMA 会带一个空 JSON body；不读也必须消费掉，否则 keep-alive 连接会卡住。
  req.resume()
  stats.ping++
  sendJson(res, 200, {
    ok: true,
    platform: 'Meteor Report Workbench',
    account: 'local',
    capabilities: {
      media: contract ? contract.mediaKinds : ['preview'],
      idempotency: true,
      revisions: true,
      max_media_mb: config.maxMediaMb,
    },
    contract: contract ? {
      api_version: contract.apiVersion,
      schema: contract.schemaId,
    } : null,
  })
}

async function handleEventPost(req, res) {
  if (!requireAuth(req, res)) return
  stats.eventsPost++

  const idempotencyKey = String(req.headers['idempotency-key'] || '').trim()
  if (!idempotencyKey) {
    stats.invalid++
    drainRequest(req)
    sendError(res, 400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required')
    return
  }
  if (idempotencyKey.length > 160) {
    stats.invalid++
    drainRequest(req)
    sendError(res, 400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be at most 160 characters')
    return
  }
  if (!contract || !validator) {
    drainRequest(req)
    sendError(res, 503, 'CONTRACT_UNAVAILABLE',
      '事件 schema 尚未加载：' + (contractError || '请检查 docs/report-api，或 POST /api/reload-contract'))
    return
  }

  let raw
  try {
    raw = await readBody(req, config.jsonLimitKb * 1024)
  } catch (error) {
    if (error && error.code === 'TOO_LARGE') {
      stats.invalid++
      sendError(res, 413, 'PAYLOAD_TOO_LARGE',
        '事件 JSON 超过 ' + config.jsonLimitKb + ' KB 上限（config.json 的 jsonLimitKb 可调）')
      return
    }
    sendError(res, 400, 'INVALID_BODY', '读取请求体失败：' + (error && error.message))
    return
  }

  if (raw.length === 0) {
    stats.invalid++
    sendError(res, 400, 'INVALID_JSON', 'Request body must not be empty')
    return
  }

  let body
  try {
    body = JSON.parse(raw.toString('utf8'))
  } catch (error) {
    stats.invalid++
    sendError(res, 400, 'INVALID_JSON', 'Request body is not valid JSON')
    return
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    stats.invalid++
    sendError(res, 400, 'INVALID_EVENT', 'Event payload must be a JSON object')
    return
  }

  const bodyHash = sha256Hex(JSON.stringify(body))
  const previousKey = store.getIdempotency(idempotencyKey)
  if (previousKey) {
    if (previousKey.hash !== bodyHash) {
      stats.conflicts++
      sendError(res, 409, 'IDEMPOTENCY_CONFLICT',
        'The same Idempotency-Key was used with a different body')
      return
    }
    stats.duplicates++
    res.note = 'duplicate key=' + idempotencyKey
    sendJson(res, 200, Object.assign({}, previousKey.response, { duplicate: true }))
    return
  }

  const validation = validator(body)
  if (!validation.ok) {
    stats.invalid++
    const first = validation.errors[0]
    sendError(res, 400, 'INVALID_EVENT', first ? first.message : 'Event does not match the contract',
      validation.errors.map(function (item) {
        return { path: item.path, issue: item.issue, message: item.message }
      }))
    return
  }

  const eventId = String(body.event_id)
  const revision = Number(body.revision)
  const unknownFields = unknownRootFields(body)
  const expectedKey = eventId + ':' + revision
  const keyFormatOk = idempotencyKey === expectedKey
  const existing = store.getEvent(eventId)

  if (existing && revision < Number(existing.revision)) {
    stats.stale++
    res.note = 'stale r' + revision + ' < r' + existing.revision
    sendJson(res, 200, {
      id: eventId,
      duplicate: false,
      revision: existing.revision,
      received_at: existing.received_at,
      stale: true,
      requested_revision: revision,
      current_revision: existing.revision,
    })
    return
  }

  if (existing && revision === Number(existing.revision)) {
    if (existing.body_hash === bodyHash) {
      stats.duplicates++
      const response = {
        id: eventId,
        duplicate: true,
        revision: existing.revision,
        received_at: existing.received_at,
      }
      store.setIdempotency(idempotencyKey, {
        key: idempotencyKey,
        hash: bodyHash,
        response: response,
        createdAt: Date.now(),
        eventId: eventId,
        revision: existing.revision,
      })
      res.note = 'duplicate revision'
      sendJson(res, 200, response)
      return
    }
    stats.stale++
    res.note = 'same revision different body, kept r' + existing.revision
    sendJson(res, 200, {
      id: eventId,
      duplicate: false,
      revision: existing.revision,
      received_at: existing.received_at,
      stale: true,
      requested_revision: revision,
      current_revision: existing.revision,
    })
    return
  }

  const now = nowIso()
  const history = existing && Array.isArray(existing.history) ? existing.history.slice(-49) : []
  history.push({ revision: revision, received_at: now, body_hash: bodyHash })
  const record = {
    event: body,
    body_hash: bodyHash,
    revision: revision,
    received_at: now,
    first_received_at: existing ? existing.first_received_at : now,
    updated_at: now,
    history: history,
    media: existing && existing.media ? existing.media : {},
    unknown_fields: unknownFields,
    key_format_ok: keyFormatOk,
  }
  store.putEvent(record)

  const response = {
    id: eventId,
    duplicate: false,
    revision: revision,
    received_at: now,
  }
  if (unknownFields.length) response.unknown_fields = unknownFields
  if (!keyFormatOk) response.expected_idempotency_key = expectedKey
  store.setIdempotency(idempotencyKey, {
    key: idempotencyKey,
    hash: bodyHash,
    response: response,
    createdAt: Date.now(),
    eventId: eventId,
    revision: revision,
  })

  if (existing) stats.updated++
  else stats.created++
  res.note = (existing ? 'updated ' : 'created ') + eventId + ' r' + revision
  if (unknownFields.length) {
    log('[event] 未知字段（schema 尚未收录，已按契约忽略）: ' + unknownFields.join(', '))
  }
  sendJson(res, existing ? 200 : 201, response)
}

async function handleMediaPut(req, res, eventId, kind) {
  if (!requireAuth(req, res)) return
  stats.mediaPut++

  if (!contract) {
    drainRequest(req)
    sendError(res, 503, 'CONTRACT_UNAVAILABLE', '契约尚未加载：' + (contractError || '未知原因'))
    return
  }
  const allowedKinds = contract.allowedMediaKinds && contract.allowedMediaKinds.length
    ? contract.allowedMediaKinds
    : contract.mediaKinds
  if (allowedKinds.indexOf(kind) === -1) {
    stats.invalid++
    drainRequest(req)
    sendError(res, 400, 'INVALID_MEDIA_KIND',
      'kind 必须是 ' + allowedKinds.join(' / ') + ' 之一')
    return
  }
  const record = store.getEvent(eventId)
  if (!record) {
    stats.notFound++
    drainRequest(req)
    sendError(res, 404, 'EVENT_NOT_FOUND', 'Event ' + eventId + ' does not exist')
    return
  }

  const contentType = String(req.headers['content-type'] || '').trim()
  if (!contentType) {
    stats.invalid++
    drainRequest(req)
    sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type header is required')
    return
  }

  // 手动冒烟开关（与 docs/report-api 的 reference-server 对齐）：
  // REJECT_VIDEO_STATUS=413 → 视频永久失败；=503 → 可重试失败；REJECT_TRACK_STATUS=415 → 轨迹图失败。
  const forcedStatus = Number(config.mediaReject && config.mediaReject[kind]) || 0
  if (forcedStatus) {
    stats.mediaRejected++
    drainRequest(req)
    const permanent = forcedStatus < 500
    sendError(res, forcedStatus, permanent ? 'MEDIA_REJECTED' : 'MEDIA_UNAVAILABLE',
      '强制拒绝 ' + kind + ' PUT（REJECT_*_STATUS=' + forcedStatus + '，仅手动冒烟）')
    return
  }

  const maxBytes = config.maxMediaMb * 1024 * 1024
  const declared = Number(req.headers['content-length'] || 0)
  if (declared > maxBytes) {
    stats.invalid++
    req.resume()
    sendError(res, 413, 'PAYLOAD_TOO_LARGE',
      '媒体超过 ' + config.maxMediaMb + ' MB 上限（GET /v1/health 的 max_media_mb）')
    return
  }

  const dir = store.mediaDirFor(eventId)
  const ext = extensionFor(contentType)
  const finalPath = path.join(dir, kind + '.' + ext)
  const tmpPath = finalPath + '.tmp-' + process.pid + '-' + Date.now()
  fs.mkdirSync(dir, { recursive: true })

  const hash = crypto.createHash('sha256')
  let size = 0
  const limiter = new Transform({
    transform: function (chunk, encoding, callback) {
      size += chunk.length
      if (size > maxBytes) {
        callback(Object.assign(new Error('media too large'), { code: 'TOO_LARGE' }))
        return
      }
      hash.update(chunk)
      callback(null, chunk)
    },
  })

  try {
    await pipeline(req, limiter, fs.createWriteStream(tmpPath))
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true })
    } catch (cleanupError) {
      // ignore
    }
    if (error && error.code === 'TOO_LARGE') {
      stats.invalid++
      sendError(res, 413, 'PAYLOAD_TOO_LARGE', '媒体超过 ' + config.maxMediaMb + ' MB 上限')
      return
    }
    sendError(res, 400, 'MEDIA_UPLOAD_FAILED', '媒体上传中断：' + (error && error.message))
    return
  }

  if (size === 0) {
    fs.rmSync(tmpPath, { force: true })
    stats.invalid++
    sendError(res, 400, 'EMPTY_MEDIA', 'Request body must not be empty')
    return
  }

  const digest = hash.digest('hex')
  const declaredSha = String(req.headers['x-content-sha256'] || '').trim().toLowerCase()
  if (declaredSha && declaredSha !== digest) {
    fs.rmSync(tmpPath, { force: true })
    stats.invalid++
    sendError(res, 400, 'SHA256_MISMATCH', 'X-Content-SHA256 does not match the uploaded bytes', [
      { path: 'X-Content-SHA256', issue: 'mismatch', message: 'declared ' + declaredSha + ', actual ' + digest },
    ])
    return
  }

  fs.renameSync(tmpPath, finalPath)
  const relative = path.relative(config.dataDir, finalPath).split(path.sep).join('/')
  const meta = {
    file: relative,
    size: size,
    sha256: digest,
    content_type: contentType,
    uploaded_at: nowIso(),
  }
  store.setMedia(eventId, kind, meta)
  stats.mediaBytes += size
  res.note = kind + ' ' + size + 'B sha256=' + digest.slice(0, 12) + '…'
  sendJson(res, 200, {
    ok: true,
    kind: kind,
    size: size,
    sha256: digest,
    content_type: contentType,
  })
}

function handleMediaGet(req, res, eventId, kind) {
  const record = store.getEvent(eventId)
  const meta = record && record.media ? record.media[kind] : null
  const file = meta ? store.mediaAbsolutePath(meta) : null
  if (!meta || !file || !fs.existsSync(file)) {
    stats.notFound++
    sendError(res, 404, 'MEDIA_NOT_FOUND', 'Event ' + eventId + ' 没有已上传的 ' + kind + ' 媒体')
    return
  }
  const safeType = safeContentType(meta.content_type)
  const headers = Object.assign(baseHeaders(), {
    'Content-Type': safeType || 'application/octet-stream',
    'Content-Length': meta.size,
    'Cache-Control': 'no-store',
    'Content-Disposition': 'inline; filename="' + kind + '.' + extensionFor(meta.content_type) + '"',
  })
  if (!safeType) headers['Content-Disposition'] = 'attachment'
  res.writeHead(200, headers)
  fs.createReadStream(file).pipe(res)
}

// ---------------------------------------------------------------------------
// /api 调试接口（状态页用）
// ---------------------------------------------------------------------------

function handleState(req, res) {
  const view = contractView()
  // 页面通过哪个 Host 打开，就把它作为展示用的 Base URL（LAN 访问时不要显示 127.0.0.1）。
  const requestHost = String(req.headers.host || '').trim()
  const displayBaseUrl = requestHost ? ('http://' + requestHost) : publicBaseUrl()
  sendJson(res, 200, {
    server: {
      startedAt: new Date(STARTED_AT).toISOString(),
      uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
      host: config.host,
      port: config.port,
      baseUrl: displayBaseUrl,
      token: config.token,
      version: pkg.version,
      node: process.version,
      pid: process.pid,
      dataDir: config.dataDir,
      publicDir: config.publicDir,
      lanExposed: config.host === '0.0.0.0' || config.host === '::',
    },
    limits: {
      jsonLimitKb: config.jsonLimitKb,
      maxMediaMb: config.maxMediaMb,
      mediaReject: config.mediaReject,
    },
    contract: view,
    stats: Object.assign({}, stats, {
      events: store.events.size,
      media: store.mediaCount(),
      uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
    }),
    events: store.listEvents().slice(0, 200).map(summarizeRecord),
    requests: requestLog.slice(0, 50),
  })
}

function handleEventDetail(req, res, eventId) {
  const record = store.getEvent(eventId)
  if (!record) {
    stats.notFound++
    sendError(res, 404, 'EVENT_NOT_FOUND', 'Event ' + eventId + ' does not exist')
    return
  }
  sendJson(res, 200, {
    summary: summarizeRecord(record),
    event: record.event,
    media: record.media || {},
    history: record.history || [],
    unknown_fields: record.unknown_fields || [],
    key_format_ok: record.key_format_ok !== false,
  })
}

function activeExamplesDir() {
  if (!contract) return config.examplesDir
  const candidate = path.join(contract.dir, 'examples')
  return fs.existsSync(candidate) ? candidate : config.examplesDir
}

function activeConformanceScript() {
  if (!contract) return config.conformanceScript
  const candidate = path.join(contract.dir, 'conformance', 'run.js')
  return fs.existsSync(candidate) ? candidate : config.conformanceScript
}

function handleExamples(req, res) {
  const out = {}
  const examplesDir = activeExamplesDir()
  let names = []
  try {
    names = fs.readdirSync(examplesDir)
  } catch (error) {
    sendError(res, 404, 'EXAMPLES_NOT_FOUND', '示例目录不存在：' + examplesDir)
    return
  }
  names.filter(function (name) { return /\.json$/i.test(name) }).sort().forEach(function (name) {
    try {
      out[name] = JSON.parse(fs.readFileSync(path.join(examplesDir, name), 'utf8'))
    } catch (error) {
      // 契约里的示例坏掉不应影响状态页，跳过即可。
    }
  })
  sendJson(res, 200, { dir: examplesDir, examples: out })
}

function handleReloadContract(req, res) {
  if (!requireSameOrigin(req, res)) return
  const result = reloadContract('manual')
  const usingSnapshot = contractSource === 'snapshot'
  sendJson(res, 200, {
    ok: !!contract,
    changed: result.changed,
    error: usingSnapshot ? null : (contractError || null),
    notice: usingSnapshot ? contractError : null,
    contract: contractView(),
  })
}

function handleClear(req, res) {
  if (!requireSameOrigin(req, res)) return
  store.clearAll()
  Object.keys(stats).forEach(function (key) { stats[key] = 0 })
  requestLog.length = 0
  res.note = 'cleared'
  sendJson(res, 200, { ok: true })
}

function handleConformance(req, res) {
  if (!requireSameOrigin(req, res)) return
  if (conformanceRunning) {
    sendError(res, 409, 'CONFORMANCE_RUNNING', '一致性自检正在运行，请稍候')
    return
  }
  const script = activeConformanceScript()
  if (!fs.existsSync(script)) {
    sendError(res, 501, 'CONFORMANCE_NOT_FOUND',
      '找不到一致性自检脚本：' + script + '（检查 config.json 的 contract.dir）')
    return
  }

  conformanceRunning = true
  const base = publicBaseUrl()
  const child = spawn(process.execPath, [script, '--base', base, '--token', config.token], {
    cwd: path.dirname(script),
    windowsHide: true,
  })
  let output = ''
  const append = function (chunk) {
    output += chunk.toString()
    if (output.length > 200000) output = output.slice(-200000)
  }
  child.stdout.on('data', append)
  child.stderr.on('data', append)
  const timer = setTimeout(function () {
    output += '\n[timeout] 60s 未结束，已终止\n'
    try {
      child.kill('SIGKILL')
    } catch (error) {
      // ignore
    }
  }, 60000)
  if (timer.unref) timer.unref()

  child.on('error', function (error) {
    clearTimeout(timer)
    conformanceRunning = false
    sendError(res, 500, 'CONFORMANCE_FAILED', '无法启动自检：' + error.message)
  })
  child.on('close', function (code) {
    clearTimeout(timer)
    conformanceRunning = false
    res.note = 'conformance exit ' + code
    sendJson(res, 200, {
      ok: code === 0,
      code: code,
      base: base,
      output: output,
    })
  })
}

// ---------------------------------------------------------------------------
// 静态文件
// ---------------------------------------------------------------------------

const STATIC_FILES = {
  '/': ['index.html', 'text/html'],
  '/index.html': ['index.html', 'text/html'],
  '/styles.css': ['styles.css', 'text/css'],
  '/app.js': ['app.js', 'text/javascript'],
}

function serveStatic(req, res, pathname) {
  const item = STATIC_FILES[pathname]
  if (!item) return false
  const file = path.join(config.publicDir, item[0])
  let content
  try {
    content = fs.readFileSync(file)
  } catch (error) {
    sendText(res, 500, '静态文件缺失：' + file, 'text/plain')
    return true
  }
  res.writeHead(200, Object.assign(baseHeaders(), {
    'Content-Type': item[1] + '; charset=utf-8',
    'Content-Length': content.length,
    'Cache-Control': 'no-store',
  }))
  res.end(content)
  return true
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

async function handleRequest(req, res) {
  const startedAt = Date.now()
  requestSeq++
  res.requestId = 'req_local_' + requestSeq.toString(36) + '_' + crypto.randomBytes(2).toString('hex')
  res.note = ''

  let pathname = '/'
  try {
    pathname = new URL(req.url || '/', 'http://localhost').pathname
  } catch (error) {
    pathname = String(req.url || '/').split('?')[0]
  }
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '')

  // /api/state 是状态页的 2s 轮询，/media/* 是预览图，二者不进请求日志，
  // 否则真正的上报请求会被轮询刷掉。
  const isApiPath = pathname.indexOf('/v1/') === 0 ||
    (pathname.indexOf('/api/') === 0 && pathname !== '/api/state') ||
    pathname === '/v1' || pathname === '/api'
  if (isApiPath) {
    res.on('finish', function () {
      logRequest(req, res, startedAt)
    })
  }

  if ((pathname.indexOf('/api/') === 0 || pathname.indexOf('/media/') === 0 || pathname === '/api') &&
      !trustedRequestHost(req)) {
    sendError(res, 403, 'FORBIDDEN',
      'Host 不被信任（默认只允许 loopback；局域网访问请把 config.host 设为 0.0.0.0）')
    return
  }

  if (req.method === 'GET' && serveStatic(req, res, pathname)) return

  if (pathname === '/v1/health') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    handleHealth(req, res)
    return
  }

  if (pathname === '/v1/ping') {
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['POST'])
      return
    }
    handlePing(req, res)
    return
  }

  if (pathname === '/v1/events') {
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['POST'])
      return
    }
    await handleEventPost(req, res)
    return
  }

  const mediaPutMatch = /^\/v1\/events\/([^/]+)\/media\/([^/]+)$/.exec(pathname)
  if (mediaPutMatch) {
    if (req.method !== 'PUT') {
      methodNotAllowed(res, ['PUT'])
      return
    }
    let eventId
    let kind
    try {
      eventId = decodeURIComponent(mediaPutMatch[1])
      kind = decodeURIComponent(mediaPutMatch[2])
    } catch (error) {
      sendError(res, 400, 'INVALID_PATH', 'event_id / kind 不是合法的 URL 编码')
      return
    }
    await handleMediaPut(req, res, eventId, kind)
    return
  }

  const mediaGetMatch = /^\/media\/([^/]+)\/([^/]+)$/.exec(pathname)
  if (mediaGetMatch) {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    try {
      handleMediaGet(req, res, decodeURIComponent(mediaGetMatch[1]), decodeURIComponent(mediaGetMatch[2]))
    } catch (error) {
      sendError(res, 400, 'INVALID_PATH', 'event_id / kind 不是合法的 URL 编码')
    }
    return
  }

  if (pathname === '/api/state') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    handleState(req, res)
    return
  }

  const eventDetailMatch = /^\/api\/events\/([^/]+)$/.exec(pathname)
  if (eventDetailMatch) {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    try {
      handleEventDetail(req, res, decodeURIComponent(eventDetailMatch[1]))
    } catch (error) {
      sendError(res, 400, 'INVALID_PATH', 'event_id 不是合法的 URL 编码')
    }
    return
  }

  if (pathname === '/api/examples') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    handleExamples(req, res)
    return
  }

  if (pathname === '/api/reload-contract') {
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['POST'])
      return
    }
    handleReloadContract(req, res)
    return
  }

  if (pathname === '/api/clear') {
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['POST'])
      return
    }
    handleClear(req, res)
    return
  }

  if (pathname === '/api/conformance') {
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['POST'])
      return
    }
    handleConformance(req, res)
    return
  }

  stats.notFound++
  if (isApiPath) {
    sendError(res, 404, 'NOT_FOUND', '未知接口：' + req.method + ' ' + pathname)
    return
  }
  sendText(res, 404, 'Not found: ' + pathname, 'text/plain')
}

// ---------------------------------------------------------------------------
// 启动 / 退出
// ---------------------------------------------------------------------------

function printBanner(server) {
  const address = server.address()
  const port = address && typeof address === 'object' ? address.port : config.port
  const base = publicBaseUrl()
  const contractPath = contract ? contract.dir : '(未加载)'
  const contractLabel = contractSource === 'snapshot' ? '内置快照' : 'live'
  const lines = [
    '',
    '  Meteor Report Workbench',
    '  流星上报工作台 · MMA 上报 API 测试台',
    '  ────────────────────────────────────────────────',
    '  状态页    ' + base + '/',
    '  Base URL  ' + base + '     ← 填到 MMA「自定义平台」',
    '  Token     ' + config.token,
    '  API       GET /v1/health · POST /v1/ping · POST /v1/events · PUT …/media/{kind}',
    '  契约      ' + (contract ? ('api ' + contract.apiVersion + ' · schema ' + contract.schemaId) : '未加载') +
      '  (' + contractLabel + ': ' + contractPath + ')',
    '  端点      ' + (contract ? contract.endpoints.length : 0) + ' 个（openapi.yaml）',
    '  数据      ' + config.dataDir,
    '  监听      ' + config.host + ':' + port,
    '  ────────────────────────────────────────────────',
    '  停止：Ctrl+C',
    '',
  ]
  if (contractError) {
    lines.splice(lines.length - 3, 0, '  ⚠ ' + contractError)
  }
  console.log(lines.join('\n'))
}

reloadContract('startup')
if (config.watchContract) {
  // 始终监听 MMA 源码仓库里的 live 契约；主目录不存在时用内置快照启动，
  // 等主目录出现后下一次 reload 会自动切回 live。
  watchContractFiles(config.contractPrimaryDir, function () {
    reloadContract('watch')
  })
  log('[contract] 监听变化：' + path.join(config.contractPrimaryDir, 'openapi.yaml') +
    ' + event.schema.json（缺失时使用 contract/ 内置快照）')
}

const pruneTimer = setInterval(function () {
  const removed = store.pruneIdempotency()
  if (removed) {
    store.scheduleSave()
    log('[store] 清理过期幂等键 ' + removed + ' 个')
  }
}, 60 * 60 * 1000)
if (pruneTimer.unref) pruneTimer.unref()

const server = http.createServer(function (req, res) {
  handleRequest(req, res).catch(function (error) {
    stats.serverErrors++
    log('[server] 未捕获错误：' + (error && error.stack ? error.stack : error))
    if (!res.headersSent && !res.writableEnded) {
      sendError(res, 500, 'INTERNAL_ERROR', 'Unexpected server error')
    } else {
      res.destroy()
    }
  })
})

server.on('error', function (error) {
  if (error && error.code === 'EADDRINUSE') {
    console.error('[server] 端口 ' + config.port + ' 已被占用。改 config.json 的 port 或设环境变量 PORT。')
  } else {
    console.error('[server] 启动失败：' + (error && error.message))
  }
  process.exit(1)
})

let shuttingDown = false
function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  log('[server] 收到 ' + signal + '，保存数据并退出…')
  try {
    store.flush()
  } catch (error) {
    log('[server] 保存失败：' + error.message)
  }
  server.close(function () {
    process.exit(0)
  })
  setTimeout(function () {
    process.exit(0)
  }, 1500).unref()
}

process.on('SIGINT', function () { shutdown('SIGINT') })
process.on('SIGTERM', function () { shutdown('SIGTERM') })

server.listen(config.port, config.host, function () {
  printBanner(server)
})
