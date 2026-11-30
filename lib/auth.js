'use strict'
// 控制台管理员口令 + 会话 Cookie。
//
// 这不是用户账号系统：整个控制台只有一个管理员口令。私域用户仍然只拿
// MMA 客户端 Token，不登录网页。口令用 scrypt 哈希存 settings 表；会话是
// HMAC 签名的 HttpOnly Cookie。

const crypto = require('crypto')

const scryptOptions = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64url')
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16)
  const key = crypto.scryptSync(String(password), salt, 64, scryptOptions)
  return 'scrypt$' + scryptOptions.N + '$' + scryptOptions.r + '$' + scryptOptions.p +
    '$' + salt.toString('hex') + '$' + key.toString('hex')
}

function verifyPassword(password, stored) {
  if (!stored) return false
  const parts = String(stored).split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const N = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  const salt = Buffer.from(parts[4], 'hex')
  const expected = Buffer.from(parts[5], 'hex')
  try {
    const actual = crypto.scryptSync(String(password), salt, expected.length, {
      N: N, r: r, p: p, maxmem: 64 * 1024 * 1024,
    })
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
  } catch (error) {
    return false
  }
}

function generatePassword() {
  return 'mrw-' + crypto.randomBytes(9).toString('base64url')
}

function isExposedHost(host) {
  return host === '0.0.0.0' || host === '::' || host === ''
}

async function getSessionSecret(repo) {
  let secret = await repo.settings.get('admin.session_secret')
  if (!secret) {
    secret = crypto.randomBytes(32).toString('hex')
    await repo.settings.set('admin.session_secret', secret)
  }
  return secret
}

function signSession(secret, days) {
  const payload = base64url(JSON.stringify({
    sub: 'admin',
    exp: Date.now() + Math.max(1, Number(days) || 7) * 24 * 60 * 60 * 1000,
  }))
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('base64url')
  return payload + '.' + signature
}

function verifySession(secret, token) {
  if (!token) return false
  const parts = String(token).split('.')
  if (parts.length !== 2) return false
  const expected = crypto.createHmac('sha256', secret).update(parts[0]).digest('base64url')
  const actual = Buffer.from(parts[1])
  const wanted = Buffer.from(expected)
  if (actual.length !== wanted.length || !crypto.timingSafeEqual(actual, wanted)) return false
  try {
    const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
    return payload && payload.sub === 'admin' && Number(payload.exp) > Date.now()
  } catch (error) {
    return false
  }
}

function parseCookies(header) {
  const cookies = {}
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (name) cookies[name] = decodeURIComponent(value)
  }
  return cookies
}

async function ensureAdmin(options) {
  const config = options.config
  const repo = options.repo
  const log = options.log || function () {}
  const settings = repo.settings
  let hash = await settings.get('admin.password_hash')
  let generatedPassword = null

  if (config.admin.password) {
    if (!hash || !verifyPassword(config.admin.password, hash)) {
      hash = hashPassword(config.admin.password)
      await settings.set('admin.password_hash', hash)
      log('[admin] 已根据 MMA_ADMIN_PASSWORD 更新管理员口令哈希')
    }
  }

  const exposed = isExposedHost(config.host)
  if (!hash && config.admin.enabled && exposed) {
    generatedPassword = generatePassword()
    hash = hashPassword(generatedPassword)
    await settings.set('admin.password_hash', hash)
    log('[admin] 检测到对外监听但没有管理员口令，已生成一次性口令：' + generatedPassword)
    log('[admin] 请把它保存好；可用 MMA_ADMIN_PASSWORD 环境变量覆盖，或在控制台里修改。')
  }

  return {
    required: !!config.admin.enabled && !!hash,
    hasPassword: !!hash,
    passwordHash: hash,
    secret: await getSessionSecret(repo),
    generatedPassword: generatedPassword,
    exposed: exposed,
  }
}

async function setPassword(repo, password) {
  const hash = hashPassword(password)
  await repo.settings.set('admin.password_hash', hash)
  return hash
}

module.exports = {
  hashPassword,
  verifyPassword,
  generatePassword,
  getSessionSecret,
  signSession,
  verifySession,
  parseCookies,
  ensureAdmin,
  setPassword,
  isExposedHost,
}
