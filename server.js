#!/usr/bin/env node
'use strict'
// Meteor Master Observatory / Meteor Master 流星观测台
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
const { openDatabase } = require('./lib/db')
const { createRepo } = require('./lib/repo')
const { maybeImportV01 } = require('./lib/import-v01')
const { eventHash, mediaKey, resolveMediaPath } = require('./lib/media')
const { normalizeEvent, nightDate } = require('./lib/event-fields')
const { ZipWriter } = require('./lib/zip')
const {
  ensureAdmin,
  signSession,
  verifySession,
  parseCookies,
  verifyPassword,
  setPassword,
} = require('./lib/auth')
const { effectiveRetention, effectiveQuotaGb, runCleanup, scheduleCleanup, removeFiles, deleteMediaObjects } = require('./lib/retention')
const { createStorage } = require('./lib/storage')
const { createMediaSync } = require('./lib/media-sync')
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

const db = openDatabase(config)
const repo = createRepo(db, config)
const storage = createStorage(config)
let mediaSync = null
let importResult = null
let adminState = null
const tokenTouch = new Map()
const loginAttempts = new Map()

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

function sendJson(res, status, payload, extraHeaders) {
  const body = Buffer.from(JSON.stringify(payload))
  if (res.writableEnded) return
  res.writeHead(status, Object.assign({}, baseHeaders(), {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Request-Id': res.requestId || '',
  }, extraHeaders || {}))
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
  res.errorCode = code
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
  const eventMatch = /^\/v1\/events\/([^/]+)/.exec(pathname)
  let eventId = null
  if (eventMatch) {
    try {
      eventId = decodeURIComponent(eventMatch[1])
    } catch (error) {
      eventId = null
    }
  }
  const entry = {
    at: new Date(startedAt).toISOString(),
    method: req.method,
    path: pathname,
    status: res.statusCode,
    ms: Date.now() - startedAt,
    note: note || res.note || '',
    request_id: res.requestId,
    event_id: eventId,
    token_id: req.authToken ? req.authToken.id : null,
    error_code: res.errorCode || null,
  }
  requestLog.unshift(entry)
  if (requestLog.length > 300) requestLog.length = 300
  try {
    repo.requestLog.add({
      tsMs: startedAt,
      method: entry.method,
      path: entry.path,
      status: entry.status,
      durationMs: entry.ms,
      tokenId: entry.token_id,
      eventId: entry.event_id,
      errorCode: entry.error_code,
      note: entry.note,
      ipHash: req.socket && req.socket.remoteAddress
        ? sha256Hex(req.socket.remoteAddress).slice(0, 16)
        : null,
    }).catch(function () {
      // 日志写库失败不能影响上报请求。
    })
  } catch (error) {
    // 同上。
  }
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

function touchToken(token) {
  if (!token || !token.id) return
  const now = Date.now()
  const last = tokenTouch.get(token.id) || 0
  if (now - last < 60 * 1000) return
  tokenTouch.set(token.id, now)
  try {
    repo.tokens.touch(token.id).catch(function () {
      // 统计字段写入失败不影响上报。
    })
  } catch (error) {
    // 同上。
  }
}

async function findTokenByRaw(raw) {
  const value = String(raw || '')
  if (!value) return null
  if (config.token && value === config.token) {
    const configured = await repo.tokens.get('config')
    if (configured && !configured.revoked) return configured
    if (!configured) return { id: 'config', label: '初始 Token（config.json）', scopes: null }
    return null
  }
  return repo.tokens.findByHash(sha256Hex(value))
}

async function requireAuth(req, res) {
  if (!config.token) return true
  const header = String(req.headers.authorization || '')
  const match = /^Bearer\s+(.+)$/i.exec(header)
  const token = match ? await findTokenByRaw(match[1].trim()) : null
  if (token) {
    req.authToken = token
    touchToken(token)
    return true
  }
  stats.unauthorized++
  drainRequest(req)
  sendError(res, 401, 'UNAUTHORIZED', 'Missing or invalid bearer token')
  return false
}

function tokenAllowsStation(token, stationId) {
  if (!token || !token.scopes) return true
  const allowed = token.scopes.station_ids
  if (!Array.isArray(allowed) || !allowed.length) return true
  return allowed.map(String).indexOf(String(stationId || '')) !== -1
}

// ---------------------------------------------------------------------------
// 控制台管理员会话
// ---------------------------------------------------------------------------

function adminRequired() {
  return !!(adminState && adminState.required)
}

function isAuthenticated(req) {
  if (!adminRequired()) return true
  const cookies = parseCookies(req.headers.cookie)
  return verifySession(adminState.secret, cookies.mrw_admin)
}

function cookieHeader(value, maxAge, secure) {
  return 'mrw_admin=' + encodeURIComponent(value) + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' +
    maxAge + (secure ? '; Secure' : '')
}

function requestIsSecure(req) {
  if (config.admin.secureCookie) return true
  if (req.socket && req.socket.encrypted) return true
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
  return proto === 'https'
}

function requireAdmin(req, res) {
  if (!adminRequired()) return true
  if (isAuthenticated(req)) {
    req.admin = true
    return true
  }
  drainRequest(req)
  sendError(res, 401, 'ADMIN_REQUIRED', '需要管理员口令登录后才能访问控制台')
  return false
}

async function refreshAdminState() {
  try {
    adminState = await ensureAdmin({ config: config, repo: repo, log: log })
  } catch (error) {
    log('[admin] 重新初始化失败：' + error.message)
  }
}

function readJsonBody(req, limitBytes) {
  return readBody(req, limitBytes).then(function (raw) {
    if (!raw || raw.length === 0) return {}
    return JSON.parse(raw.toString('utf8'))
  })
}

function handleSessionGet(req, res) {
  sendJson(res, 200, {
    required: adminRequired(),
    authenticated: isAuthenticated(req),
    enabled: !!(adminState && adminState.hasPassword),
    generated: !!(adminState && adminState.generatedPassword),
  })
}

async function handleSessionLogin(req, res) {
  if (!adminRequired()) {
    sendJson(res, 200, { ok: true, required: false })
    return
  }
  const ip = String(req.socket.remoteAddress || 'unknown')
  const now = Date.now()
  const attempts = (loginAttempts.get(ip) || []).filter(function (time) { return now - time < 5 * 60 * 1000 })
  if (attempts.length >= 5) {
    drainRequest(req)
    sendError(res, 429, 'TOO_MANY_ATTEMPTS', '登录失败次数过多，请 5 分钟后再试')
    return
  }
  let body
  try {
    body = await readJsonBody(req, 8 * 1024)
  } catch (error) {
    sendError(res, 400, 'INVALID_BODY', '请求体不是合法 JSON')
    return
  }
  if (!body || typeof body.password !== 'string' || !verifyPassword(body.password, adminState.passwordHash)) {
    attempts.push(now)
    loginAttempts.set(ip, attempts)
    sendError(res, 401, 'INVALID_PASSWORD', '管理员口令不正确')
    return
  }
  loginAttempts.delete(ip)
  const token = signSession(adminState.secret, config.admin.sessionDays)
  res.note = 'admin login'
  sendJson(res, 200, { ok: true, required: true }, {
    'Set-Cookie': cookieHeader(token, Math.round(config.admin.sessionDays * 24 * 60 * 60),
      requestIsSecure(req)),
  })
}

function handleSessionLogout(req, res) {
  sendJson(res, 200, { ok: true }, {
    'Set-Cookie': cookieHeader('', 0, requestIsSecure(req)),
  })
}

async function handlePasswordChange(req, res) {
  let body
  try {
    body = await readJsonBody(req, 8 * 1024)
  } catch (error) {
    sendError(res, 400, 'INVALID_BODY', '请求体不是合法 JSON')
    return
  }
  const current = body && typeof body.current === 'string' ? body.current : ''
  const next = body && typeof body.next === 'string' ? body.next : ''
  if (next.length < 8) {
    sendError(res, 400, 'WEAK_PASSWORD', '新口令至少 8 个字符')
    return
  }
  if (adminState.hasPassword && !verifyPassword(current, adminState.passwordHash)) {
    sendError(res, 401, 'INVALID_PASSWORD', '当前口令不正确')
    return
  }
  await setPassword(repo, next)
  await refreshAdminState()
  sendJson(res, 200, { ok: true })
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
    name: 'Meteor Master Observatory',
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

async function handlePing(req, res) {
  if (!await requireAuth(req, res)) return
  // MMA 会带一个空 JSON body；不读也必须消费掉，否则 keep-alive 连接会卡住。
  req.resume()
  stats.ping++
  sendJson(res, 200, {
    ok: true,
    platform: 'Meteor Master Observatory',
    account: req.authToken ? req.authToken.label : 'local',
    token_id: req.authToken ? req.authToken.id : null,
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
  if (!await requireAuth(req, res)) return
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
  const previousKey = await repo.idempotency.get(idempotencyKey)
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

  const stationId = body.site && body.site.station_id
  if (!tokenAllowsStation(req.authToken, stationId)) {
    stats.unauthorized++
    sendError(res, 403, 'TOKEN_SCOPE_DENIED',
      '该 Token 不允许上报站点 ' + stationId, null, { token_id: req.authToken.id })
    return
  }

  const eventId = String(body.event_id)
  const revision = Number(body.revision)
  const unknownFields = unknownRootFields(body)
  const expectedKey = eventId + ':' + revision
  const keyFormatOk = idempotencyKey === expectedKey
  const tokenId = req.authToken ? req.authToken.id : 'config'
  const existing = await repo.events.getState(eventId)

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
      await repo.idempotency.set({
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

  const nowMs = Date.now()
  const now = new Date(nowMs).toISOString()
  const payloadJson = JSON.stringify(body)
  const normalized = normalizeEvent({
    body: body,
    receivedAtMs: nowMs,
    tokenId: tokenId,
    unknownFields: unknownFields,
    keyFormatOk: keyFormatOk,
    bodyHash: bodyHash,
    payloadJson: payloadJson,
    timezone: config.timezone,
    nightStartHour: config.nightStartHour,
  })
  const row = normalized.row
  row.first_received_at_ms = existing ? existing.first_received_at_ms : nowMs
  row.updated_at_ms = nowMs

  const response = {
    id: eventId,
    duplicate: false,
    revision: revision,
    received_at: now,
  }
  if (unknownFields.length) response.unknown_fields = unknownFields
  if (!keyFormatOk) response.expected_idempotency_key = expectedKey

  await repo.events.save({
    row: row,
    revisions: [{
      revision: revision,
      body_hash: bodyHash,
      received_at_ms: nowMs,
      token_id: tokenId,
      payload: payloadJson,
      payload_available: true,
    }],
    classes: normalized.classes,
    showers: normalized.showers,
    idempotency: {
      key: idempotencyKey,
      hash: bodyHash,
      response: response,
      createdAt: nowMs,
      eventId: eventId,
      revision: revision,
    },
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
  if (!await requireAuth(req, res)) return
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
  const record = await repo.events.getState(eventId)
  if (!record) {
    stats.notFound++
    drainRequest(req)
    sendError(res, 404, 'EVENT_NOT_FOUND', 'Event ' + eventId + ' does not exist')
    return
  }
  if (!tokenAllowsStation(req.authToken, record.station_id)) {
    stats.unauthorized++
    drainRequest(req)
    sendError(res, 403, 'TOKEN_SCOPE_DENIED',
      '该 Token 不允许操作站点 ' + record.station_id + ' 的媒体', null, { token_id: req.authToken.id })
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

  const localKey = mediaKey(eventId, kind, contentType)
  const activeName = storage.activeName()
  const activeStore = storage.active()
  const isLocalActive = activeStore.driver === 'local'
  const newCloudKey = isLocalActive ? null : storage.keyFor(activeName, eventId, kind, contentType)
  const localRoot = isLocalActive ? activeStore.dir : config.mediaDir
  const finalPath = path.join(localRoot, localKey)
  const dir = path.dirname(finalPath)
  const tmpPath = finalPath + '.tmp-' + process.pid + '-' + Date.now()
  const previousMedia = await repo.events.getMedia(eventId, kind)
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
  if (previousMedia) {
    const previousLocal = resolveMediaPath(
      previousMedia.storage === 'local' ? storage.profile('local').dir : config.mediaDir,
      previousMedia.local_key || previousMedia.file
    )
    if (previousLocal && previousLocal !== finalPath) {
      try {
        fs.rmSync(previousLocal, { force: true })
      } catch (cleanupError) {
        // 旧本地文件清理失败不影响新文件，doctor 会再找出来。
      }
    }
    if (previousMedia.storage !== 'local' && previousMedia.file &&
        (previousMedia.storage !== activeName || previousMedia.file !== newCloudKey)) {
      // 旧云对象不在这里删：新对象同步成功前删掉会丢失唯一副本。
      // 换 profile / 重传产生的孤儿对象留给未来的 storage:doctor 清理。
      log('[storage] 保留旧云对象 ' + previousMedia.storage + ':' + previousMedia.file)
    }
  }

  const meta = {
    file: localKey,
    file_key: localKey,
    local_key: localKey,
    size: size,
    sha256: digest,
    content_type: contentType,
    uploaded_at: nowIso(),
    storage: 'local',
    sync_state: isLocalActive ? 'none' : 'pending',
    sync_target: isLocalActive ? null : activeName,
    local_expires_at_ms: null,
    synced_at_ms: null,
  }
  await repo.events.setMedia(eventId, kind, meta, {
    sync: isLocalActive ? null : { targetProfile: activeName },
  })

  let syncResult = null
  if (!isLocalActive && config.storage.sync.mode === 'sync') {
    syncResult = await mediaSync.syncOne(eventId, kind)
    if (syncResult && syncResult.skipped) {
      const current = await repo.events.getMedia(eventId, kind)
      if (current && current.sync_state === 'synced') syncResult = { ok: true }
    }
    if (!syncResult || !syncResult.ok) {
      stats.mediaRejected++
      sendError(res, 503, 'MEDIA_STORAGE_UNAVAILABLE',
        '媒体已保存在本地，但同步到云存储失败，稍后会重试；' +
        (syncResult && syncResult.error ? syncResult.error : ''))
      return
    }
  }

  stats.mediaBytes += size
  res.note = kind + ' ' + size + 'B sha256=' + digest.slice(0, 12) + '…'
  sendJson(res, 200, {
    ok: true,
    kind: kind,
    size: size,
    sha256: digest,
    content_type: contentType,
    storage: 'local',
    target_storage: isLocalActive ? null : activeName,
    sync_state: isLocalActive ? 'none' : (syncResult && syncResult.ok ? 'synced' : 'pending'),
  })
}

// 返回 null（无 Range）、'invalid'（不可满足）或 { start, end }。
function parseByteRange(header, size) {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim())
  if (!match) return 'invalid'
  const hasStart = match[1] !== ''
  const hasEnd = match[2] !== ''
  if (!hasStart && !hasEnd) return 'invalid'
  let start
  let end
  if (!hasStart) {
    const suffix = Number(match[2])
    if (!suffix) return 'invalid'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = hasEnd ? Number(match[2]) : size - 1
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 'invalid'
  if (start >= size) return 'invalid'
  if (end >= size) end = size - 1
  if (start > end) return 'invalid'
  return { start: start, end: end }
}

async function handleMediaGet(req, res, eventId, kind) {
  const meta = await repo.events.getMedia(eventId, kind)
  if (!meta) {
    stats.notFound++
    sendError(res, 404, 'MEDIA_NOT_FOUND', 'Event ' + eventId + ' 没有已上传的 ' + kind + ' 媒体')
    return
  }

  const localKey = meta.local_key || (meta.storage === 'local' ? meta.file : null)
  const localRoot = meta.storage === 'local' ? storage.profile('local').dir : config.mediaDir
  const localFile = localKey ? resolveMediaPath(localRoot, localKey) : null
  const localExpired = meta.sync_state === 'synced' &&
    meta.local_expires_at_ms !== null &&
    meta.local_expires_at_ms <= Date.now()
  const localUsable = localFile && fs.existsSync(localFile) && !localExpired

  let size = Number(meta.size) || 0
  if (localUsable) {
    try {
      size = fs.statSync(localFile).size
    } catch (error) {
      // fall through to cloud
    }
  }

  const safeType = safeContentType(meta.content_type)
  const extension = path.extname(meta.file || meta.local_key || '').replace(/^\./, '') || 'bin'
  const etag = '"' + (meta.sha256 || (size + '-0')) + '"'
  const headers = Object.assign(baseHeaders(), {
    'Content-Type': safeType || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, no-cache',
    'ETag': etag,
    'Content-Disposition': 'inline; filename="' + kind + '.' + extension + '"',
  })
  if (!safeType) headers['Content-Disposition'] = 'attachment'

  const ifNoneMatch = String(req.headers['if-none-match'] || '')
  if (ifNoneMatch && ifNoneMatch.split(',').map(function (item) { return item.trim() }).indexOf(etag) !== -1) {
    res.writeHead(304, headers)
    res.end()
    return
  }

  const range = parseByteRange(req.headers.range, size || 1)
  if (range === 'invalid') {
    res.writeHead(416, Object.assign(headers, {
      'Content-Range': 'bytes */' + size,
      'Content-Length': 0,
    }))
    res.end()
    return
  }

  function finishStream(stream, contentRange, streamSize) {
    if (range) {
      headers['Content-Range'] = contentRange ||
        'bytes ' + range.start + '-' + range.end + '/' + size
      headers['Content-Length'] = range.end - range.start + 1
      res.writeHead(206, headers)
    } else {
      headers['Content-Length'] = streamSize || size
      res.writeHead(200, headers)
    }
    stream.on('error', function () {
      if (!res.destroyed) res.destroy()
    })
    stream.pipe(res)
  }

  if (localUsable) {
    finishStream(fs.createReadStream(localFile, range ? { start: range.start, end: range.end } : undefined))
    return
  }

  if (meta.storage === 'local') {
    stats.notFound++
    sendError(res, 404, 'MEDIA_NOT_FOUND', 'Event ' + eventId + ' 的 ' + kind + ' 本地媒体文件不存在')
    return
  }

  let store
  try {
    store = storage.profile(meta.storage)
  } catch (error) {
    sendError(res, 500, 'MEDIA_STORAGE_ERROR', '媒体存储配置不可用：' + error.message)
    return
  }

  const autoRedirect = config.storage.delivery === 'redirect' ||
    (config.storage.delivery === 'auto' &&
      kind === 'video' &&
      size >= Number(config.storage.redirectThresholdMb) * 1024 * 1024 &&
      typeof store.presignGet === 'function')
  if (autoRedirect && typeof store.presignGet === 'function') {
    try {
      const url = await store.presignGet(meta.file, config.storage.redirectTtlSec)
      if (url) {
        res.writeHead(302, Object.assign(baseHeaders(), {
          'Location': url,
          'Cache-Control': 'no-store',
        }))
        res.end()
        return
      }
    } catch (error) {
      log('[storage] 生成签名 URL 失败，回退 proxy：' + error.message)
    }
  }

  try {
    const result = await store.openRead(meta.file, range || null)
    if (!result || !result.stream) {
      stats.notFound++
      sendError(res, 404, 'MEDIA_NOT_FOUND', '媒体对象不存在：' + kind)
      return
    }
    finishStream(result.stream, result.contentRange, result.size)
  } catch (error) {
    log('[storage] 读取媒体失败：' + error.message)
    sendError(res, 502, 'MEDIA_STORAGE_UNAVAILABLE', '读取云存储失败，请稍后重试')
  }
}

async function openMediaStream(meta) {
  const localKey = meta.local_key || (meta.storage === 'local' ? meta.file : null)
  const localRoot = meta.storage === 'local' ? storage.profile('local').dir : config.mediaDir
  const localFile = localKey ? resolveMediaPath(localRoot, localKey) : null
  const localExpired = meta.sync_state === 'synced' &&
    meta.local_expires_at_ms !== null &&
    meta.local_expires_at_ms <= Date.now()
  if (localFile && fs.existsSync(localFile) && !localExpired) {
    return { stream: fs.createReadStream(localFile), size: fs.statSync(localFile).size }
  }
  if (meta.storage === 'local') return null
  const store = storage.profile(meta.storage)
  const result = await store.openRead(meta.file, null)
  if (!result || !result.stream) return null
  return { stream: result.stream, size: Number(result.size) || Number(meta.size) || 0 }
}

async function handleState(req, res) {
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
      version: pkg.version,
      node: process.version,
      pid: process.pid,
      dataDir: config.dataDir,
      mediaDir: config.mediaDir,
      publicDir: config.publicDir,
      auth: {
        required: adminRequired(),
        authenticated: isAuthenticated(req),
      },
      database: {
        driver: db.driver,
        file: db.driver === 'sqlite' ? db.file : null,
        sizeBytes: typeof db.sizeBytes === 'function' ? db.sizeBytes() : 0,
      },
      lanExposed: config.host === '0.0.0.0' || config.host === '::',
    },
    limits: {
      jsonLimitKb: config.jsonLimitKb,
      maxMediaMb: config.maxMediaMb,
      mediaReject: config.mediaReject,
    },
    contract: view,
    stats: Object.assign({}, stats, {
      events: await repo.events.count(),
      media: await repo.events.mediaCount(),
      mediaBytes: await repo.events.mediaBytes(),
      uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
    }),
    events: await repo.events.listSummaries(200),
    requests: requestLog.slice(0, 50),
  })
}

async function handleEventDetail(req, res, eventId) {
  const record = await repo.events.get(eventId)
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
    pinned: !!record.pinned,
    note: record.note || '',
    token_id: record.token_id || null,
  })
}

// ---------------------------------------------------------------------------
// 控制台查询 API（M2）
// ---------------------------------------------------------------------------

function queryParams(req) {
  try {
    return new URL(req.url || '/', 'http://localhost').searchParams
  } catch (error) {
    return new URLSearchParams()
  }
}

function parseTimeParam(value, endOfDay) {
  if (!value) return null
  const text = String(value).trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const date = new Date(text + (endOfDay ? 'T23:59:59.999' : 'T00:00:00.000'))
    return Number.isNaN(date.getTime()) ? null : date.getTime()
  }
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : null
}

function readFilters(params) {
  const options = {
    limit: Math.min(100, Math.max(1, Number(params.get('limit')) || 50)),
    sort: params.get('sort') || 'received_at',
    order: (params.get('order') || 'desc').toLowerCase() === 'asc' ? 'asc' : 'desc',
    cursor: params.get('cursor') || null,
    deleted: params.get('deleted') || 'active',
    test: params.get('test') || 'exclude',
    media: params.get('media') || '',
    issue: params.get('issue') || '',
    q: (params.get('q') || '').slice(0, 200),
    station: params.get('station') || '',
    camera: params.get('camera') || '',
    token: params.get('token') || '',
    night: params.get('night') || '',
    className: params.get('class') || '',
    shower: params.get('shower') || '',
    fromMs: null,
    toMs: null,
    invalid: false,
  }
  const pinned = params.get('pinned')
  if (pinned === '1' || pinned === 'true') options.pinned = true
  else if (pinned === '0' || pinned === 'false') options.pinned = false

  if (params.has('from')) {
    options.fromMs = parseTimeParam(params.get('from'), false)
    if (options.fromMs === null) options.invalid = true
  }
  if (params.has('to')) {
    options.toMs = parseTimeParam(params.get('to'), true)
    if (options.toMs === null) options.invalid = true
  }
  if (options.night && !/^\d{4}-\d{2}-\d{2}$/.test(options.night)) options.invalid = true
  if (['active', 'trash', 'all'].indexOf(options.deleted) === -1) options.invalid = true
  if (['exclude', 'include', 'only'].indexOf(options.test) === -1) options.invalid = true
  if (['', 'any', 'none', 'preview', 'track_image', 'video'].indexOf(options.media) === -1) options.invalid = true
  if (['', 'unknown', 'key_format', 'no_media'].indexOf(options.issue) === -1) options.invalid = true
  if (['received_at', 'observed_at', 'updated_at', 'night_date', 'event_id'].indexOf(options.sort) === -1) {
    options.invalid = true
  }
  return options
}

async function handleEventsList(req, res) {
  const options = readFilters(queryParams(req))
  if (options.invalid) {
    sendError(res, 400, 'INVALID_QUERY', '筛选参数不合法（时间 / night / test / media / sort 等）')
    return
  }
  const result = await repo.events.search(options)
  if (result.invalidCursor) {
    sendError(res, 400, 'INVALID_CURSOR', '分页游标已失效，请从第一页重新加载')
    return
  }
  sendJson(res, 200, result)
}

async function handleEventRevision(req, res, eventId, revisionText) {
  const revision = Number(revisionText)
  if (!Number.isInteger(revision) || revision <= 0) {
    sendError(res, 400, 'INVALID_REVISION', 'revision 必须是正整数')
    return
  }
  const item = await repo.events.getRevision(eventId, revision)
  if (!item || !item.payload_available || !item.payload) {
    stats.notFound++
    sendError(res, 404, 'REVISION_PAYLOAD_UNAVAILABLE',
      'Event ' + eventId + ' 的 revision ' + revision + ' 没有保留 payload（v0.1 旧数据只保留了哈希）')
    return
  }
  sendJson(res, 200, item)
}

async function handleEventPatch(req, res, eventId) {
  if (!requireSameOrigin(req, res)) return
  let raw
  try {
    raw = await readBody(req, 64 * 1024)
  } catch (error) {
    sendError(res, 413, 'PAYLOAD_TOO_LARGE', '备注请求体过大')
    return
  }
  let body
  try {
    body = JSON.parse(raw.toString('utf8') || '{}')
  } catch (error) {
    sendError(res, 400, 'INVALID_JSON', '请求体不是合法 JSON')
    return
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    sendError(res, 400, 'INVALID_BODY', '请求体必须是对象')
    return
  }
  const patch = {}
  if (body.pinned !== undefined) patch.pinned = body.pinned === true
  if (body.note !== undefined) {
    if (body.note !== null && typeof body.note !== 'string') {
      sendError(res, 400, 'INVALID_NOTE', 'note 必须是字符串或 null')
      return
    }
    patch.note = body.note === null ? '' : String(body.note).slice(0, 2000)
  }
  if (!Object.keys(patch).length) {
    sendError(res, 400, 'EMPTY_PATCH', '只支持 pinned / note')
    return
  }
  const result = await repo.events.updateMeta(eventId, patch)
  if (!result) {
    sendError(res, 404, 'EVENT_NOT_FOUND', 'Event ' + eventId + ' does not exist')
    return
  }
  res.note = 'patched ' + eventId
  sendJson(res, 200, Object.assign({ ok: true, id: eventId }, result))
}

async function handleFacets(req, res) {
  const options = readFilters(queryParams(req))
  if (options.invalid) {
    sendError(res, 400, 'INVALID_QUERY', '筛选参数不合法')
    return
  }
  sendJson(res, 200, await repo.events.facets(options))
}

async function tokenEventCounts() {
  const counts = new Map()
  const rows = await repo.db.all(
    'SELECT token_id, COUNT(*) AS n FROM events WHERE token_id IS NOT NULL GROUP BY token_id'
  )
  for (const row of rows) counts.set(row.token_id, Number(row.n) || 0)
  return counts
}

function publicToken(token, counts) {
  return {
    id: token.id,
    label: token.label,
    prefix: token.token_prefix,
    scopes: token.scopes,
    created_at: token.created_at,
    last_used_at: token.last_used_at,
    revoked: token.revoked,
    revoked_at: token.revoked_at,
    note: token.note,
    event_count: counts && counts.get(token.id) || 0,
  }
}

function normalizeScopes(input) {
  if (input === null || input === undefined) return null
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('scopes 必须是对象或 null')
  }
  const stationIds = Array.isArray(input.station_ids)
    ? input.station_ids.map(String).map(function (item) { return item.trim() }).filter(Boolean).slice(0, 100)
    : []
  return stationIds.length ? { station_ids: stationIds } : null
}

async function handleTokensList(req, res) {
  const counts = await tokenEventCounts()
  sendJson(res, 200, {
    tokens: (await repo.tokens.list()).map(function (token) {
      return publicToken(token, counts)
    }),
  })
}

async function handleTokenCreate(req, res) {
  if (!requireSameOrigin(req, res)) return
  let body
  try {
    body = await readJsonBody(req, 16 * 1024)
  } catch (error) {
    sendError(res, 400, 'INVALID_BODY', '请求体不是合法 JSON')
    return
  }
  const label = body && body.label ? String(body.label).trim().slice(0, 80) : ''
  if (!label) {
    sendError(res, 400, 'MISSING_LABEL', '请给 Token 起一个标签（例如“张三-主站”）')
    return
  }
  let scopes = null
  try {
    scopes = normalizeScopes(body.scopes)
  } catch (error) {
    sendError(res, 400, 'INVALID_SCOPES', error.message)
    return
  }
  const created = await repo.tokens.create({
    label: label,
    scopes: scopes,
    note: body.note ? String(body.note).slice(0, 500) : '',
  })
  res.note = 'token created ' + created.id
  sendJson(res, 201, {
    ok: true,
    token: created.token,
    item: publicToken(created, await tokenEventCounts()),
  })
}

async function handleTokenPatch(req, res, tokenId) {
  if (!requireSameOrigin(req, res)) return
  let body
  try {
    body = await readJsonBody(req, 16 * 1024)
  } catch (error) {
    sendError(res, 400, 'INVALID_BODY', '请求体不是合法 JSON')
    return
  }
  const patch = {}
  if (body.label !== undefined) {
    const label = String(body.label).trim().slice(0, 80)
    if (!label) {
      sendError(res, 400, 'INVALID_LABEL', '标签不能为空')
      return
    }
    patch.label = label
  }
  if (body.scopes !== undefined) {
    try {
      patch.scopes = normalizeScopes(body.scopes)
    } catch (error) {
      sendError(res, 400, 'INVALID_SCOPES', error.message)
      return
    }
  }
  if (body.note !== undefined) patch.note = body.note ? String(body.note).slice(0, 500) : ''
  const updated = await repo.tokens.update(tokenId, patch)
  if (!updated) {
    sendError(res, 404, 'TOKEN_NOT_FOUND', 'Token 不存在')
    return
  }
  sendJson(res, 200, { ok: true, item: publicToken(updated, await tokenEventCounts()) })
}

async function handleTokenRevoke(req, res, tokenId) {
  if (!requireSameOrigin(req, res)) return
  const token = await repo.tokens.get(tokenId)
  if (!token) {
    sendError(res, 404, 'TOKEN_NOT_FOUND', 'Token 不存在')
    return
  }
  const updated = await repo.tokens.revoke(tokenId)
  res.note = 'token revoked ' + tokenId
  sendJson(res, 200, { ok: true, item: publicToken(updated, await tokenEventCounts()) })
}

function readEventIds(body) {
  if (!body || !Array.isArray(body.ids)) return []
  return body.ids.map(String).map(function (item) { return item.trim() })
    .filter(Boolean).slice(0, 500)
}

async function handleEventsDelete(req, res) {
  if (!requireSameOrigin(req, res)) return
  let body
  try {
    body = await readJsonBody(req, 64 * 1024)
  } catch (error) {
    sendError(res, 400, 'INVALID_BODY', '请求体不是合法 JSON')
    return
  }
  const ids = readEventIds(body)
  if (!ids.length) {
    sendError(res, 400, 'MISSING_IDS', '请提供 ids 数组')
    return
  }
  const deleted = await repo.events.softDelete(ids, body.reason ? String(body.reason).slice(0, 80) : 'manual')
  res.note = 'deleted ' + deleted
  sendJson(res, 200, { ok: true, deleted: deleted })
}

async function handleEventsRestore(req, res) {
  if (!requireSameOrigin(req, res)) return
  let body
  try {
    body = await readJsonBody(req, 64 * 1024)
  } catch (error) {
    sendError(res, 400, 'INVALID_BODY', '请求体不是合法 JSON')
    return
  }
  const ids = readEventIds(body)
  if (!ids.length) {
    sendError(res, 400, 'MISSING_IDS', '请提供 ids 数组')
    return
  }
  const restored = await repo.events.restore(ids)
  res.note = 'restored ' + restored
  sendJson(res, 200, { ok: true, restored: restored })
}

async function handleEventsPurge(req, res) {
  if (!requireSameOrigin(req, res)) return
  let body
  try {
    body = await readJsonBody(req, 64 * 1024)
  } catch (error) {
    sendError(res, 400, 'INVALID_BODY', '请求体不是合法 JSON')
    return
  }
  const requested = readEventIds(body)
  const ids = await repo.events.trashedIds(requested)
  const mediaRows = await repo.events.mediaRowsForEvents(ids)
  const files = await deleteMediaObjects(storage, config, mediaRows, log)
  await repo.events.purgeEvents(ids)
  res.note = 'purged ' + ids.length
  sendJson(res, 200, { ok: true, purged: ids.length, files: files.files, bytes: files.bytes })
}

async function handleLogs(req, res) {
  const params = queryParams(req)
  const result = await repo.requestLog.list({
    limit: Math.min(500, Math.max(1, Number(params.get('limit')) || 100)),
    level: params.get('level') || '',
    status: params.get('status') || '',
    eventId: params.get('eventId') || '',
    tokenId: params.get('tokenId') || '',
    cursor: params.get('cursor') || '',
  })
  sendJson(res, 200, result)
}

async function handleSettingsGet(req, res) {
  sendJson(res, 200, {
    retention: await effectiveRetention(config, repo),
    storage: Object.assign({}, storage.describe(), {
      quotaGb: await effectiveQuotaGb(config, repo),
      mediaDir: config.mediaDir,
      driver: config.storage.driver,
      localRetentionDays: storage.localRetentionDays,
    }),
    timezone: config.timezone,
    nightStartHour: config.nightStartHour,
    admin: {
      required: adminRequired(),
      hasPassword: !!(adminState && adminState.hasPassword),
    },
  })
}

async function handleSettingsPut(req, res) {
  if (!requireSameOrigin(req, res)) return
  let body
  try {
    body = await readJsonBody(req, 32 * 1024)
  } catch (error) {
    sendError(res, 400, 'INVALID_BODY', '请求体不是合法 JSON')
    return
  }
  const current = await effectiveRetention(config, repo)
  const next = Object.assign({}, current)
  const retention = body && body.retention && typeof body.retention === 'object' ? body.retention : {}
  for (const key of ['eventDays', 'imageDays', 'videoDays', 'trashDays', 'requestLogDays']) {
    if (retention[key] === undefined) continue
    const value = Number(retention[key])
    if (!Number.isInteger(value) || value < 0 || value > 36500) {
      sendError(res, 400, 'INVALID_SETTING', key + ' 必须是 0–36500 的整数')
      return
    }
    next[key] = value
  }
  await repo.settings.setJson('retention', next)

  const storageSettings = await repo.settings.getJson('storage', {}) || {}
  if (body && body.storage && body.storage.quotaGb !== undefined) {
    const quota = Number(body.storage.quotaGb)
    if (!Number.isFinite(quota) || quota < 0 || quota > 1000000) {
      sendError(res, 400, 'INVALID_SETTING', 'quotaGb 必须是 0–1000000 的数字')
      return
    }
    storageSettings.quotaGb = quota
  }
  if (body && body.storage && body.storage.localRetentionDays !== undefined) {
    const days = Number(body.storage.localRetentionDays)
    if (!Number.isInteger(days) || days < 0 || days > 3650) {
      sendError(res, 400, 'INVALID_SETTING', 'localRetentionDays 必须是 0–3650 的整数')
      return
    }
    storageSettings.localRetentionDays = days
    storage.setLocalRetentionDays(days)
  }
  if (Object.keys(storageSettings).length) {
    await repo.settings.setJson('storage', storageSettings)
  }

  sendJson(res, 200, {
    ok: true,
    retention: await effectiveRetention(config, repo),
    storage: {
      quotaGb: await effectiveQuotaGb(config, repo),
      localRetentionDays: storage.localRetentionDays,
    },
  })
}

async function handleStorageStatus(req, res) {
  sendJson(res, 200, {
    storage: storage.describe(),
    counts: await repo.events.syncCounts(),
    health: null,
  })
}

async function handleStorageHealth(req, res) {
  const health = await storage.health()
  sendJson(res, 200, { storage: storage.describe(), health: health })
}

async function handleStorageSync(req, res) {
  if (!requireSameOrigin(req, res)) return
  let body = {}
  try {
    body = await readJsonBody(req, 16 * 1024)
  } catch (error) {
    body = {}
  }
  if (!mediaSync) {
    sendError(res, 503, 'STORAGE_NOT_READY', '存储同步器尚未启动')
    return
  }
  if (body.all) await repo.events.retryMediaSync()
  let result
  if (body.eventId && body.kind) {
    result = await mediaSync.syncOne(String(body.eventId), String(body.kind))
  } else {
    result = await mediaSync.runOnce(50)
  }
  sendJson(res, 200, {
    ok: true,
    result: result,
    counts: await repo.events.syncCounts(),
  })
}

async function handleCleanup(req, res) {
  if (!requireSameOrigin(req, res)) return
  let body = {}
  try {
    body = await readJsonBody(req, 16 * 1024)
  } catch (error) {
    body = {}
  }
  const result = await runCleanup({
    repo: repo,
    config: config,
    storage: storage,
    dryRun: !!(body && body.dryRun),
    log: log,
  })
  res.note = 'cleanup' + (result.dryRun ? ' dry-run' : '')
  sendJson(res, 200, result)
}

function backupDir() {
  return path.join(config.dataDir, 'backups')
}

function listBackups() {
  const dir = backupDir()
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch (error) {
    return []
  }
  return names.filter(function (name) { return /^meteor-\d{8}-\d{6}\.db$/.test(name) })
    .sort().reverse().map(function (name) {
      const file = path.join(dir, name)
      let size = 0
      let mtime = null
      try {
        const stat = fs.statSync(file)
        size = stat.size
        mtime = stat.mtime.toISOString()
      } catch (error) {
        // ignore
      }
      return { name: name, size: size, created_at: mtime }
    })
}

async function handleBackupCreate(req, res) {
  if (!requireSameOrigin(req, res)) return
  if (db.driver !== 'sqlite') {
    sendError(res, 501, 'BACKUP_UNSUPPORTED', '当前数据库驱动不支持在线备份，请使用 mysqldump 或云数据库快照')
    return
  }
  const now = new Date()
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const file = path.join(backupDir(), 'meteor-' + stamp + '.db')
  try {
    db.backup(file)
    const manifest = {
      created_at: now.toISOString(),
      version: pkg.version,
      driver: db.driver,
      events: await repo.events.count(),
      media: await repo.events.mediaCount(),
      media_bytes: await repo.events.mediaBytes(),
      source: db.file,
    }
    fs.writeFileSync(file + '.json', JSON.stringify(manifest, null, 2))
    const stat = fs.statSync(file)
    res.note = 'backup ' + path.basename(file)
    sendJson(res, 200, {
      ok: true,
      name: path.basename(file),
      size: stat.size,
      created_at: manifest.created_at,
    })
  } catch (error) {
    log('[backup] 失败：' + error.message)
    sendError(res, 500, 'BACKUP_FAILED', '备份失败：' + error.message)
  }
}

function handleBackupList(req, res) {
  sendJson(res, 200, { backups: listBackups() })
}

function handleBackupDownload(req, res, name) {
  if (!/^meteor-\d{8}-\d{6}\.db$/.test(name)) {
    sendError(res, 400, 'INVALID_BACKUP_NAME', '备份文件名不合法')
    return
  }
  const file = path.join(backupDir(), name)
  let stat
  try {
    stat = fs.statSync(file)
  } catch (error) {
    sendError(res, 404, 'BACKUP_NOT_FOUND', '备份不存在')
    return
  }
  res.writeHead(200, Object.assign(baseHeaders(), {
    'Content-Type': 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': 'attachment; filename="' + name + '"',
    'Cache-Control': 'no-store',
  }))
  fs.createReadStream(file).pipe(res)
}

async function handleStats(req, res) {
  const params = queryParams(req)
  const options = readFilters(params)
  if (options.invalid) {
    sendError(res, 400, 'INVALID_QUERY', '筛选参数不合法')
    return
  }
  const allowed = ['night', 'station', 'class', 'shower', 'token', 'media']
  const groupBy = allowed.indexOf(params.get('groupBy')) !== -1 ? params.get('groupBy') : 'night'
  const result = await repo.events.stats(Object.assign({}, options, { groupBy: groupBy }))
  result.storage = {
    mediaBytes: await repo.events.mediaBytes(),
    quotaBytes: Math.round(await effectiveQuotaGb(config, repo) * 1024 * 1024 * 1024),
  }
  sendJson(res, 200, result)
}

async function handleOverview(req, res) {
  const now = Date.now()
  const currentNight = nightDate(now, config.timezone, config.nightStartHour)
  const previousNight = nightDate(now - 24 * 3600 * 1000, config.timezone, config.nightStartHour)
  const tonight = await repo.events.stats({ night: currentNight, test: 'include', groupBy: 'station' })
  const previous = await repo.events.stats({ night: previousNight, test: 'include', groupBy: 'station' })
  const all = await repo.events.stats({ test: 'include', groupBy: 'night' })
  const tokens = await repo.tokens.list()
  const mediaBytes = await repo.events.mediaBytes()
  const quotaBytes = Math.round(await effectiveQuotaGb(config, repo) * 1024 * 1024 * 1024)
  const syncCounts = await repo.events.syncCounts()
  const databaseBytes = typeof db.sizeBytes === 'function' ? db.sizeBytes() : 0
  const alerts = []
  if (quotaBytes > 0 && mediaBytes / quotaBytes >= 0.8) {
    alerts.push({
      level: mediaBytes >= quotaBytes ? 'error' : 'warn',
      code: 'STORAGE_QUOTA',
      message: '媒体存储已使用 ' + Math.round(mediaBytes / quotaBytes * 100) + '%，接近配额',
    })
  }
  if (contractError) alerts.push({ level: 'warn', code: 'CONTRACT', message: contractError })
  if (syncCounts.states.failed) {
    alerts.push({
      level: 'error',
      code: 'MEDIA_SYNC_FAILED',
      message: syncCounts.states.failed + ' 个媒体同步失败，本地副本仍可读；请在系统页重试',
    })
  } else if (syncCounts.queue.total) {
    alerts.push({
      level: 'info',
      code: 'MEDIA_SYNC_PENDING',
      message: syncCounts.queue.total + ' 个媒体等待同步到对象存储',
    })
  }
  if (importResult && importResult.imported) {
    alerts.push({ level: 'info', code: 'IMPORTED', message: '已从 v0.1 state.json 导入数据' })
  }
  sendJson(res, 200, {
    now: new Date(now).toISOString(),
    timezone: config.timezone,
    nightStartHour: config.nightStartHour,
    currentNight: currentNight,
    previousNight: previousNight,
    tonight: tonight.summary,
    previous: previous.summary,
    hourly: await repo.events.hourly(currentNight, config.timezone),
    total: {
      events: all.summary.events,
      test: all.summary.test,
      stations: all.summary.stations,
    },
    media: all.media,
    storage: {
      mediaBytes: mediaBytes,
      databaseBytes: databaseBytes,
      quotaBytes: quotaBytes,
      percent: quotaBytes > 0 ? mediaBytes / quotaBytes : 0,
      active: storage.activeName(),
      localRetentionDays: storage.localRetentionDays,
      sync: syncCounts,
    },
    tokens: {
      total: tokens.length,
      active: tokens.filter(function (token) { return !token.revoked }).length,
    },
    recent: await repo.events.listSummaries(10),
    contract: {
      source: contractSource,
      apiVersion: contract ? contract.apiVersion : '',
      schemaId: contract ? contract.schemaId : '',
      error: contractError,
      warnings: contract ? contract.warnings : [],
    },
    server: {
      version: pkg.version,
      node: process.version,
      uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
      baseUrl: publicBaseUrl(),
    },
    alerts: alerts,
  })
}

async function handleSystem(req, res) {
  const storageCounts = await repo.events.syncCounts()
  sendJson(res, 200, {
    server: {
      version: pkg.version,
      node: process.version,
      pid: process.pid,
      uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
      host: config.host,
      port: config.port,
      baseUrl: publicBaseUrl(),
    },
    database: {
      driver: db.driver,
      file: db.driver === 'sqlite' ? db.file : null,
      sizeBytes: typeof db.sizeBytes === 'function' ? db.sizeBytes() : 0,
    },
    media: {
      driver: config.storage.driver,
      dir: config.mediaDir,
      bytes: await repo.events.mediaBytes(),
      files: await repo.events.mediaCount(),
      quotaBytes: Math.round(await effectiveQuotaGb(config, repo) * 1024 * 1024 * 1024),
    },
    counts: {
      events: await repo.events.count(),
      idempotency: await repo.idempotency.count(),
      tokens: (await repo.tokens.list()).length,
      requestLog: await repo.requestLog.count(),
      backups: listBackups().length,
    },
    retention: await effectiveRetention(config, repo),
    storage: Object.assign({}, storage.describe(), {
      counts: storageCounts,
      sync: storageCounts,
    }),
    timezone: config.timezone,
    nightStartHour: config.nightStartHour,
    admin: {
      enabled: !!(adminState && adminState.required),
      passwordConfigured: !!(adminState && adminState.hasPassword),
      exposed: !!(adminState && adminState.exposed),
    },
    import: await repo.settings.getJson('migrated_from_v01', null),
    contract: contractView(),
  })
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text
}

function writeResponseChunk(res, chunk) {
  if (res.destroyed) return Promise.resolve(false)
  if (res.write(chunk)) return Promise.resolve(true)
  return new Promise(function (resolve) {
    const onDrain = function () { cleanup(); resolve(true) }
    const onClose = function () { cleanup(); resolve(false) }
    const cleanup = function () {
      res.removeListener('drain', onDrain)
      res.removeListener('close', onClose)
    }
    res.once('drain', onDrain)
    res.once('close', onClose)
  })
}

async function handleExportEvents(req, res) {
  const params = queryParams(req)
  const options = readFilters(params)
  if (options.invalid) {
    sendError(res, 400, 'INVALID_QUERY', '筛选参数不合法')
    return
  }
  const format = (params.get('format') || 'jsonl').toLowerCase()
  if (['csv', 'jsonl'].indexOf(format) === -1) {
    sendError(res, 400, 'INVALID_FORMAT', 'format 只支持 csv / jsonl')
    return
  }
  const stamp = new Date().toISOString().slice(0, 10)
  res.writeHead(200, Object.assign(baseHeaders(), {
    'Content-Type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
    'Content-Disposition': 'attachment; filename="meteor-events-' + stamp + '.' + format + '"',
    'Cache-Control': 'no-store',
  }))

  if (format === 'csv') {
    const headers = [
      'event_id', 'revision', 'test', 'observed_at', 'received_at', 'night_date',
      'station_id', 'station_name', 'camera_id', 'mode', 'app_version', 'target_count',
      'classes', 'shower', 'media', 'token_id', 'unknown_fields', 'pinned', 'note',
    ]
    await writeResponseChunk(res, headers.join(',') + '\r\n')
  }

  let cursor = null
  let aborted = false
  res.on('close', function () { aborted = true })
  try {
    while (!aborted) {
      const page = await repo.events.searchRows(Object.assign({}, options, {
        limit: 200,
        cursor: cursor,
        skipTotal: true,
      }))
      if (page.invalidCursor) break
      if (format === 'csv') {
        const summaries = await repo.events.summarizeRows(page.rows)
        const lines = summaries.map(function (item) {
          return [
            item.id, item.revision, item.test ? 1 : 0, item.observed_at, item.received_at,
            item.night_date, item.station_id, item.station_name, item.camera_id, item.mode,
            item.app_version, item.target_count, (item.classes || []).join('|'),
            item.primary_shower || '', (item.media || []).join('|'), item.token_id || '',
            (item.unknown_fields || []).join('|'), item.pinned ? 1 : 0, item.note || '',
          ].map(csvCell).join(',') + '\r\n'
        }).join('')
        if (lines && !(await writeResponseChunk(res, lines))) break
      } else {
        for (const row of page.rows) {
          let payload
          try {
            payload = JSON.parse(row.payload)
          } catch (error) {
            continue
          }
          payload._workbench = {
            received_at: new Date(Number(row.received_at_ms)).toISOString(),
            revision: Number(row.revision),
            token_id: row.token_id || null,
            night_date: row.night_date,
          }
          if (!(await writeResponseChunk(res, JSON.stringify(payload) + '\n'))) break
        }
      }
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
  } catch (error) {
    log('[export] 导出中断：' + (error && error.message))
  }
  if (!res.destroyed) res.end()
}

async function handleExportEventZip(req, res, eventId) {
  const record = await repo.events.get(eventId)
  if (!record) {
    stats.notFound++
    sendError(res, 404, 'EVENT_NOT_FOUND', 'Event ' + eventId + ' does not exist')
    return
  }
  const safeName = String(eventId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'event'
  res.writeHead(200, Object.assign(baseHeaders(), {
    'Content-Type': 'application/zip',
    'Content-Disposition': 'attachment; filename="' + safeName + '.zip"',
    'Cache-Control': 'no-store',
  }))
  const zip = new ZipWriter(res)
  try {
    await zip.addBuffer('event.json', Buffer.from(JSON.stringify(record.event, null, 2), 'utf8'),
      new Date(record.received_at || Date.now()))
    await zip.addBuffer('manifest.json', Buffer.from(JSON.stringify({
      event_id: record.event.event_id,
      revision: record.revision,
      received_at: record.received_at,
      updated_at: record.updated_at,
      media: record.media,
      exported_at: new Date().toISOString(),
    }, null, 2), 'utf8'), new Date())
    const kinds = ['preview', 'track_image', 'video']
    for (const kind of kinds) {
      const meta = record.media[kind]
      if (!meta) continue
      const opened = await openMediaStream(meta)
      if (!opened) continue
      const extension = path.extname(meta.file || meta.local_key || '').replace(/^\./, '') || 'bin'
      await zip.addStream(kind + '.' + extension, opened.stream,
        new Date(meta.uploaded_at || Date.now()))
    }
    await zip.finish()
  } catch (error) {
    log('[export] ZIP 生成失败：' + (error && error.message))
    if (!res.destroyed) res.destroy()
  }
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

async function handleClear(req, res) {
  if (!requireSameOrigin(req, res)) return
  const mediaRows = await repo.db.all(
    'SELECT event_id, kind, storage, file_key, local_key, size FROM event_media'
  )
  if (mediaRows.length) await deleteMediaObjects(storage, config, mediaRows, log)
  await repo.events.clearAll()
  await repo.db.run('DELETE FROM request_log')
  const mediaRoot = path.resolve(config.mediaDir)
  const dataRoot = path.resolve(config.dataDir)
  const root = path.parse(mediaRoot).root
  if (mediaRoot === root || mediaRoot.length <= root.length ||
      mediaRoot === dataRoot || dataRoot.indexOf(mediaRoot + path.sep) === 0) {
    sendError(res, 500, 'INVALID_MEDIA_DIR', '拒绝删除不安全的媒体目录：' + mediaRoot)
    return
  }
  fs.rmSync(mediaRoot, { recursive: true, force: true })
  fs.mkdirSync(mediaRoot, { recursive: true })
  const localDir = path.resolve(storage.profile('local').dir)
  if (localDir !== mediaRoot) {
    const localRootCheck = path.parse(localDir).root
    if (localDir !== localRootCheck && localDir !== dataRoot &&
        dataRoot.indexOf(localDir + path.sep) !== 0) {
      fs.rmSync(localDir, { recursive: true, force: true })
      fs.mkdirSync(localDir, { recursive: true })
    }
  }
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

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

function serveStatic(req, res, pathname) {
  let relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  try {
    relative = decodeURIComponent(relative)
  } catch (error) {
    return false
  }
  if (!relative || relative.indexOf('\0') !== -1) return false
  const segments = relative.split('/')
  if (segments.some(function (segment) { return segment === '..' || segment === '' })) return false
  const root = path.resolve(config.publicDir)
  const file = path.resolve(root, relative)
  if (file.indexOf(root + path.sep) !== 0) return false
  let stat
  try {
    stat = fs.statSync(file)
  } catch (error) {
    return false
  }
  if (!stat.isFile()) return false
  const type = STATIC_MIME[path.extname(file).toLowerCase()]
  if (!type) return false
  let content
  try {
    content = fs.readFileSync(file)
  } catch (error) {
    sendText(res, 500, '静态文件缺失：' + file, 'text/plain')
    return true
  }
  res.writeHead(200, Object.assign(baseHeaders(), {
    'Content-Type': type,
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

  const isConsolePath = pathname.indexOf('/api/') === 0 || pathname === '/api' ||
    pathname.indexOf('/media/') === 0
  if (isConsolePath && pathname !== '/api/session' && !requireAdmin(req, res)) return

  if (pathname === '/api/session') {
    if (req.method === 'GET') {
      handleSessionGet(req, res)
      return
    }
    if (req.method === 'POST') {
      await handleSessionLogin(req, res)
      return
    }
    if (req.method === 'DELETE') {
      handleSessionLogout(req, res)
      return
    }
    methodNotAllowed(res, ['GET', 'POST', 'DELETE'])
    return
  }

  if (pathname === '/api/session/password') {
    if (req.method !== 'PUT') {
      methodNotAllowed(res, ['PUT'])
      return
    }
    if (!requireSameOrigin(req, res)) return
    await handlePasswordChange(req, res)
    return
  }

  if (pathname === '/api/tokens') {
    if (req.method === 'GET') {
      await handleTokensList(req, res)
      return
    }
    if (req.method === 'POST') {
      await handleTokenCreate(req, res)
      return
    }
    methodNotAllowed(res, ['GET', 'POST'])
    return
  }

  const tokenRevokeMatch = /^\/api\/tokens\/([^/]+)\/revoke$/.exec(pathname)
  if (tokenRevokeMatch) {
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['POST'])
      return
    }
    await handleTokenRevoke(req, res, decodeURIComponent(tokenRevokeMatch[1]))
    return
  }

  const tokenMatch = /^\/api\/tokens\/([^/]+)$/.exec(pathname)
  if (tokenMatch) {
    if (req.method !== 'PATCH') {
      methodNotAllowed(res, ['PATCH'])
      return
    }
    await handleTokenPatch(req, res, decodeURIComponent(tokenMatch[1]))
    return
  }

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
    await handlePing(req, res)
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
      await handleMediaGet(req, res, decodeURIComponent(mediaGetMatch[1]), decodeURIComponent(mediaGetMatch[2]))
    } catch (error) {
      sendError(res, 400, 'INVALID_PATH', 'event_id / kind 不是合法的 URL 编码')
    }
    return
  }

  if (pathname === '/api/events/delete') {
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['POST'])
      return
    }
    await handleEventsDelete(req, res)
    return
  }

  if (pathname === '/api/events/restore') {
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['POST'])
      return
    }
    await handleEventsRestore(req, res)
    return
  }

  if (pathname === '/api/events/purge') {
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['POST'])
      return
    }
    await handleEventsPurge(req, res)
    return
  }

  if (pathname === '/api/logs') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    await handleLogs(req, res)
    return
  }

  if (pathname === '/api/storage') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    await handleStorageStatus(req, res)
    return
  }

  if (pathname === '/api/storage/health') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    await handleStorageHealth(req, res)
    return
  }

  if (pathname === '/api/storage/sync') {
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['POST'])
      return
    }
    await handleStorageSync(req, res)
    return
  }

  if (pathname === '/api/settings') {
    if (req.method === 'GET') {
      await handleSettingsGet(req, res)
      return
    }
    if (req.method === 'PUT') {
      await handleSettingsPut(req, res)
      return
    }
    methodNotAllowed(res, ['GET', 'PUT'])
    return
  }

  if (pathname === '/api/maintenance/cleanup') {
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['POST'])
      return
    }
    await handleCleanup(req, res)
    return
  }

  if (pathname === '/api/maintenance/backup') {
    if (req.method !== 'POST') {
      methodNotAllowed(res, ['POST'])
      return
    }
    await handleBackupCreate(req, res)
    return
  }

  if (pathname === '/api/maintenance/backups') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    handleBackupList(req, res)
    return
  }

  const backupMatch = /^\/api\/maintenance\/backups\/([^/]+)$/.exec(pathname)
  if (backupMatch) {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    handleBackupDownload(req, res, decodeURIComponent(backupMatch[1]))
    return
  }

  if (pathname === '/api/events') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    await handleEventsList(req, res)
    return
  }

  if (pathname === '/api/overview') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    await handleOverview(req, res)
    return
  }

  if (pathname === '/api/stats') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    await handleStats(req, res)
    return
  }

  if (pathname === '/api/facets') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    await handleFacets(req, res)
    return
  }

  if (pathname === '/api/system') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    await handleSystem(req, res)
    return
  }

  if (pathname === '/api/export/events') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    await handleExportEvents(req, res)
    return
  }

  const exportZipMatch = /^\/api\/export\/events\/([^/]+)\.zip$/.exec(pathname)
  if (exportZipMatch) {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    try {
      await handleExportEventZip(req, res, decodeURIComponent(exportZipMatch[1]))
    } catch (error) {
      sendError(res, 400, 'INVALID_PATH', 'event_id 不是合法的 URL 编码')
    }
    return
  }

  if (pathname === '/api/state') {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    await handleState(req, res)
    return
  }

  const revisionMatch = /^\/api\/events\/([^/]+)\/revisions\/([^/]+)$/.exec(pathname)
  if (revisionMatch) {
    if (req.method !== 'GET') {
      methodNotAllowed(res, ['GET'])
      return
    }
    try {
      await handleEventRevision(req, res, decodeURIComponent(revisionMatch[1]),
        decodeURIComponent(revisionMatch[2]))
    } catch (error) {
      sendError(res, 400, 'INVALID_PATH', 'event_id / revision 不是合法的 URL 编码')
    }
    return
  }

  const eventDetailMatch = /^\/api\/events\/([^/]+)$/.exec(pathname)
  if (eventDetailMatch) {
    let eventId
    try {
      eventId = decodeURIComponent(eventDetailMatch[1])
    } catch (error) {
      sendError(res, 400, 'INVALID_PATH', 'event_id 不是合法的 URL 编码')
      return
    }
    if (req.method === 'GET') {
      await handleEventDetail(req, res, eventId)
      return
    }
    if (req.method === 'PATCH') {
      await handleEventPatch(req, res, eventId)
      return
    }
    methodNotAllowed(res, ['GET', 'PATCH'])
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
    await handleClear(req, res)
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
    '  Meteor Master Observatory  v' + pkg.version,
    '  Meteor Master 流星观测台 · 自部署 MMA 上报观测台',
    '  ────────────────────────────────────────────────',
    '  控制台    ' + base + '/',
    '  Base URL  ' + base + '     ← 填到 MMA「自定义平台」',
    '  Token     ' + config.token,
    '  API       GET /v1/health · POST /v1/ping · POST /v1/events · PUT …/media/{kind}',
    '  契约      ' + (contract ? ('api ' + contract.apiVersion + ' · schema ' + contract.schemaId) : '未加载') +
      '  (' + contractLabel + ': ' + contractPath + ')',
    '  端点      ' + (contract ? contract.endpoints.length : 0) + ' 个（openapi.yaml）',
    '  数据库    ' + db.driver + ' · ' + (db.driver === 'sqlite' ? db.file : 'external'),
    '  媒体      ' + config.mediaDir,
    '  存储      ' + storage.activeName() + ' · ' +
      ((storage.config.storage.profiles[storage.activeName()] || {}).driver || 'local'),
    '  监听      ' + config.host + ':' + port,
    '  ────────────────────────────────────────────────',
    '  停止：Ctrl+C',
    '',
  ]
  if (contractError) {
    lines.splice(lines.length - 2, 0, '  ⚠ ' + contractError)
  }
  if (importResult && importResult.imported) {
    lines.splice(lines.length - 2, 0,
      '  导入      v0.1 state.json → ' + importResult.counts.events + ' 个事件')
  }
  console.log(lines.join('\n'))
}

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

async function start() {
  try {
    await db.init()
    await storage.init()
    const storageSettings = await repo.settings.getJson('storage', null)
    if (storageSettings && storageSettings.localRetentionDays !== undefined) {
      storage.setLocalRetentionDays(storageSettings.localRetentionDays)
    }
    await repo.tokens.ensureBootstrap(config.token)
    importResult = await maybeImportV01({ config: config, repo: repo, log: log })
    adminState = await ensureAdmin({ config: config, repo: repo, log: log })
    mediaSync = createMediaSync({
      repo: repo,
      storage: storage,
      config: config,
      log: log,
    })
  } catch (error) {
    console.error('[db] 初始化失败：' + error.message)
    process.exit(1)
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

  const pruneTimer = setInterval(async function () {
    try {
      const removed = await repo.idempotency.prune()
      if (removed) log('[store] 清理过期幂等键 ' + removed + ' 个')
    } catch (error) {
      log('[store] 清理幂等键失败：' + error.message)
    }
  }, 60 * 60 * 1000)
  if (pruneTimer.unref) pruneTimer.unref()
  scheduleCleanup({ repo: repo, config: config, log: log, storage: storage })
  if (mediaSync) mediaSync.start()

  server.listen(config.port, config.host, function () {
    printBanner(server)
  })
}

let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  log('[server] 收到 ' + signal + '，关闭数据库并退出…')
  if (mediaSync) mediaSync.stop()
  try {
    await db.close()
  } catch (error) {
    log('[server] 关闭数据库失败：' + error.message)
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

start().catch(function (error) {
  console.error('[server] 启动失败：' + (error && error.stack ? error.stack : error))
  process.exit(1)
})
