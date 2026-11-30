'use strict'
// 阿里云 OSS 原生 MediaStore（可选依赖 ali-oss）。

const fs = require('fs')

let OSS = null

function loadSdk() {
  if (OSS) return OSS
  try {
    OSS = require('ali-oss')
  } catch (error) {
    throw new Error('OSS 驱动未安装：请执行 `npm install ali-oss`。原始错误：' + error.message)
  }
  return OSS
}

function envValue(profile, valueKey, envKey) {
  if (profile[valueKey]) return String(profile[valueKey])
  if (profile[envKey] && process.env[profile[envKey]]) return process.env[profile[envKey]]
  return ''
}

class OssStore {
  constructor(name, profile) {
    const OSSClient = loadSdk()
    this.id = name
    this.driver = 'oss'
    this.profile = profile || {}
    this.bucket = String(this.profile.bucket || '')
    this.region = String(this.profile.region || '')
    if (!this.bucket) throw new Error('OSS profile ' + name + ' 缺少 bucket')
    if (!this.region && !this.profile.endpoint) {
      throw new Error('OSS profile ' + name + ' 需要 region 或 endpoint')
    }
    const accessKeyId = envValue(this.profile, 'accessKeyId', 'accessKeyIdEnv') ||
      process.env.MMA_OSS_ACCESS_KEY_ID || ''
    const accessKeySecret = envValue(this.profile, 'accessKeySecret', 'accessKeySecretEnv') ||
      process.env.MMA_OSS_ACCESS_KEY_SECRET || ''
    if (!accessKeyId || !accessKeySecret) {
      throw new Error('OSS profile ' + name + ' 缺少 accessKeyId/accessKeySecret（建议用环境变量）')
    }
    const options = {
      region: this.region || undefined,
      accessKeyId: accessKeyId,
      accessKeySecret: accessKeySecret,
      bucket: this.bucket,
      secure: this.profile.secure !== false,
      timeout: Math.max(5000, Number(this.profile.timeoutMs) || 120000),
    }
    if (this.profile.endpoint) options.endpoint = this.profile.endpoint
    if (this.profile.internal) options.internal = true
    if (this.profile.cname) options.cname = true
    if (this.profile.stsToken) options.stsToken = this.profile.stsToken
    this.client = new OSSClient(options)
  }

  async init() {}

  async health() {
    const started = Date.now()
    try {
      await this.client.getBucketInfo(this.bucket)
      return {
        ok: true,
        driver: 'oss',
        provider: 'aliyun-oss',
        bucket: this.bucket,
        region: this.region,
        latencyMs: Date.now() - started,
      }
    } catch (error) {
      return {
        ok: false,
        driver: 'oss',
        provider: 'aliyun-oss',
        bucket: this.bucket,
        region: this.region,
        message: error.message,
        latencyMs: Date.now() - started,
      }
    }
  }

  async put(options) {
    const meta = { sha256: options.sha256 || '' }
    const headers = { 'Content-Type': options.contentType || 'application/octet-stream' }
    const large = Number(options.size) >= 16 * 1024 * 1024
    if (large) {
      await this.client.multipartUpload(options.key, options.filePath, {
        partSize: Math.max(1, Number(this.profile.partSizeMb) || 8) * 1024 * 1024,
        parallel: Math.max(1, Number(this.profile.concurrency) || 3),
        headers: headers,
        meta: meta,
      })
    } else {
      await this.client.put(options.key, options.filePath, { headers: headers, meta: meta })
    }
    return { key: options.key, size: options.size, storage: this.id }
  }

  async stat(key) {
    try {
      const result = await this.client.head(key)
      const headers = result.res.headers || {}
      return {
        size: Number(headers['content-length']) || 0,
        etag: headers.etag || result.etag || null,
        contentType: headers['content-type'] || null,
        lastModified: headers['last-modified'] || null,
      }
    } catch (error) {
      if (error && (error.status === 404 || error.code === 'NoSuchKey')) return null
      throw error
    }
  }

  async openRead(key, range) {
    const headers = {}
    if (range) headers.Range = 'bytes=' + range.start + '-' + range.end
    const result = await this.client.getStream(key, { headers: headers })
    const responseHeaders = result.res.headers || {}
    return {
      stream: result.stream,
      size: Number(responseHeaders['content-length']) || 0,
      range: range || null,
      contentType: responseHeaders['content-type'] || null,
      etag: responseHeaders.etag || null,
      contentRange: responseHeaders['content-range'] || null,
    }
  }

  async delete(key) {
    await this.client.delete(key)
  }

  async deleteMany(keys) {
    if (!keys || !keys.length) return
    for (let i = 0; i < keys.length; i += 1000) {
      await this.client.deleteMulti(keys.slice(i, i + 1000), { quiet: true })
    }
  }

  async presignGet(key, ttlSeconds) {
    return this.client.signatureUrl(key, {
      expires: Math.max(30, Number(ttlSeconds) || 300),
    })
  }

  async list(prefix) {
    const out = []
    let marker = null
    do {
      const result = await this.client.list({
        prefix: prefix,
        'max-keys': 1000,
        marker: marker || undefined,
      })
      for (const item of result.objects || []) out.push({ key: item.name, size: item.size })
      marker = result.nextMarker || null
    } while (marker)
    return out
  }

  describe() {
    return {
      id: this.id,
      driver: 'oss',
      provider: 'aliyun-oss',
      bucket: this.bucket,
      region: this.region,
      prefix: this.profile.prefix || '',
    }
  }
}

module.exports = { OssStore }
