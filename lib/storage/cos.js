'use strict'
// 腾讯云 COS 原生 MediaStore（可选依赖 cos-nodejs-sdk-v5）。

const fs = require('fs')
const { PassThrough } = require('stream')

let COS = null

function loadSdk() {
  if (COS) return COS
  try {
    COS = require('cos-nodejs-sdk-v5')
  } catch (error) {
    throw new Error('COS 驱动未安装：请执行 `npm install cos-nodejs-sdk-v5`。原始错误：' + error.message)
  }
  return COS
}

function envValue(profile, valueKey, envKey) {
  if (profile[valueKey]) return String(profile[valueKey])
  if (profile[envKey] && process.env[profile[envKey]]) return process.env[profile[envKey]]
  return ''
}

function call(client, method, params) {
  return new Promise(function (resolve, reject) {
    client[method](params, function (error, data) {
      if (error) reject(error)
      else resolve(data)
    })
  })
}

class CosStore {
  constructor(name, profile) {
    const COSClient = loadSdk()
    this.id = name
    this.driver = 'cos'
    this.profile = profile || {}
    this.bucket = String(this.profile.bucket || '')
    this.region = String(this.profile.region || '')
    if (!this.bucket) throw new Error('COS profile ' + name + ' 缺少 bucket（含 APPID）')
    if (!this.region) throw new Error('COS profile ' + name + ' 缺少 region')
    const secretId = envValue(this.profile, 'secretId', 'secretIdEnv') ||
      process.env.MMA_COS_SECRET_ID || ''
    const secretKey = envValue(this.profile, 'secretKey', 'secretKeyEnv') ||
      process.env.MMA_COS_SECRET_KEY || ''
    if (!secretId || !secretKey) {
      throw new Error('COS profile ' + name + ' 缺少 SecretId/SecretKey（建议用环境变量）')
    }
    this.client = new COSClient({
      SecretId: secretId,
      SecretKey: secretKey,
      Protocol: this.profile.secure === false ? 'http:' : 'https:',
      Timeout: Math.max(5000, Number(this.profile.timeoutMs) || 120000),
    })
    if (this.profile.sessionToken) this.client.options.SessionToken = this.profile.sessionToken
  }

  async init() {}

  params(extra) {
    return Object.assign({ Bucket: this.bucket, Region: this.region }, extra || {})
  }

  async health() {
    const started = Date.now()
    try {
      await call(this.client, 'headBucket', this.params())
      return {
        ok: true,
        driver: 'cos',
        provider: 'tencent-cos',
        bucket: this.bucket,
        region: this.region,
        latencyMs: Date.now() - started,
      }
    } catch (error) {
      return {
        ok: false,
        driver: 'cos',
        provider: 'tencent-cos',
        bucket: this.bucket,
        region: this.region,
        message: error.message,
        latencyMs: Date.now() - started,
      }
    }
  }

  async put(options) {
    if (Number(options.size) >= 16 * 1024 * 1024) {
      await call(this.client, 'sliceUploadFile', this.params({
        Key: options.key,
        FilePath: options.filePath,
        PartSize: Math.max(1, Number(this.profile.partSizeMb) || 8) * 1024 * 1024,
        AsyncLimit: Math.max(1, Number(this.profile.concurrency) || 3),
        Headers: {
          'Content-Type': options.contentType || 'application/octet-stream',
          'x-cos-meta-sha256': options.sha256 || '',
        },
      }))
    } else {
      await call(this.client, 'putObject', this.params({
        Key: options.key,
        Body: fs.createReadStream(options.filePath),
        ContentLength: Number(options.size) || fs.statSync(options.filePath).size,
        ContentType: options.contentType || 'application/octet-stream',
        Headers: { 'x-cos-meta-sha256': options.sha256 || '' },
      }))
    }
    return { key: options.key, size: options.size, storage: this.id }
  }

  async stat(key) {
    try {
      const data = await call(this.client, 'headObject', this.params({ Key: key }))
      const headers = data.headers || {}
      return {
        size: Number(headers['content-length']) || 0,
        etag: headers.etag || null,
        contentType: headers['content-type'] || null,
        lastModified: headers['last-modified'] || null,
      }
    } catch (error) {
      if (error && (error.statusCode === 404 || error.code === 'NoSuchKey')) return null
      throw error
    }
  }

  async openRead(key, range) {
    const head = await this.stat(key)
    if (!head) return null
    const stream = new PassThrough()
    const params = this.params({ Key: key, Output: stream, Headers: {} })
    if (range) params.Range = 'bytes=' + range.start + '-' + range.end
    this.client.getObject(params, function (error) {
      if (error) stream.destroy(error)
    })
    return {
      stream: stream,
      size: head.size,
      range: range || null,
      contentType: head.contentType,
      etag: head.etag,
      contentRange: range ? 'bytes ' + range.start + '-' + range.end + '/' + head.size : null,
    }
  }

  async delete(key) {
    await call(this.client, 'deleteObject', this.params({ Key: key }))
  }

  async deleteMany(keys) {
    if (!keys || !keys.length) return
    for (let i = 0; i < keys.length; i += 1000) {
      await call(this.client, 'deleteMultipleObject', this.params({
        Objects: keys.slice(i, i + 1000).map(function (key) { return { Key: key } }),
      }))
    }
  }

  async presignGet(key, ttlSeconds) {
    const result = this.client.getObjectUrl(this.params({
      Key: key,
      Sign: true,
      Expires: Math.max(30, Number(ttlSeconds) || 300),
    }))
    return typeof result === 'string' ? result : (result && result.Url) || null
  }

  async list(prefix) {
    const out = []
    let marker = null
    do {
      const data = await call(this.client, 'getBucket', this.params({
        Prefix: prefix,
        Marker: marker || undefined,
        MaxKeys: 1000,
      }))
      for (const item of data.Contents || []) out.push({ key: item.Key, size: Number(item.Size) || 0 })
      marker = data.NextMarker || null
    } while (marker)
    return out
  }

  describe() {
    return {
      id: this.id,
      driver: 'cos',
      provider: 'tencent-cos',
      bucket: this.bucket,
      region: this.region,
      prefix: this.profile.prefix || '',
    }
  }
}

module.exports = { CosStore }
