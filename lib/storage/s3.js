'use strict'
// S3 兼容 MediaStore：AWS S3 / R2 / B2 / MinIO / Spaces / Wasabi / OSS / COS / 七牛。
// 使用可选依赖 @aws-sdk/client-s3、@aws-sdk/lib-storage、@aws-sdk/s3-request-presigner。

const fs = require('fs')

let sdk = null
let Upload = null
let getSignedUrl = null

function loadSdk() {
  if (sdk) return sdk
  try {
    sdk = require('@aws-sdk/client-s3');
    ({ Upload } = require('@aws-sdk/lib-storage'));
    ({ getSignedUrl } = require('@aws-sdk/s3-request-presigner'));
  } catch (error) {
    throw new Error(
      'S3 驱动未安装：请在项目目录执行 `npm install`（需要 @aws-sdk/client-s3、' +
      '@aws-sdk/lib-storage、@aws-sdk/s3-request-presigner）。原始错误：' + error.message
    )
  }
  return sdk
}

function bool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  return value === true || value === '1' || value === 'true'
}

function envValue(profile, valueKey, envKey) {
  if (profile[valueKey]) return String(profile[valueKey])
  if (profile[envKey] && process.env[profile[envKey]]) return process.env[profile[envKey]]
  return ''
}

function endpointFor(profile) {
  if (profile.endpoint) return String(profile.endpoint).replace(/\/+$/, '')
  const region = profile.region || ''
  switch (profile.provider) {
    case 'cloudflare-r2':
      return profile.accountId ? 'https://' + profile.accountId + '.r2.cloudflarestorage.com' : ''
    case 'backblaze-b2':
      return region ? 'https://s3.' + region + '.backblazeb2.com' : ''
    case 'digitalocean-spaces':
      return region ? 'https://' + region + '.digitaloceanspaces.com' : ''
    case 'wasabi':
      return region ? 'https://s3.' + region + '.wasabisys.com' : ''
    case 'aliyun-oss':
      return region
        ? 'https://s3.oss-' + region + (profile.internal ? '-internal' : '') + '.aliyuncs.com'
        : ''
    case 'tencent-cos':
      return region ? 'https://cos.' + region + '.myqcloud.com' : ''
    default:
      return ''
  }
}

function forcePathStyleFor(profile) {
  if (profile.forcePathStyle !== undefined) return bool(profile.forcePathStyle, false)
  if (['minio', 'cloudflare-r2', 'backblaze-b2'].indexOf(profile.provider) !== -1) return true
  return false
}

class S3Store {
  constructor(name, profile) {
    loadSdk()
    this.id = name
    this.driver = 's3'
    this.profile = profile || {}
    this.bucket = String(this.profile.bucket || '')
    if (!this.bucket) throw new Error('S3 profile ' + name + ' 缺少 bucket')
    const accessKeyId = envValue(this.profile, 'accessKeyId', 'accessKeyIdEnv') ||
      process.env.MMA_S3_ACCESS_KEY_ID || ''
    const secretAccessKey = envValue(this.profile, 'secretAccessKey', 'secretAccessKeyEnv') ||
      process.env.MMA_S3_SECRET_ACCESS_KEY || ''
    if (!accessKeyId || !secretAccessKey) {
      throw new Error('S3 profile ' + name + ' 缺少 accessKeyId/secretAccessKey（建议用环境变量）')
    }
    const endpoint = endpointFor(this.profile)
    const options = {
      region: this.profile.region || 'us-east-1',
      forcePathStyle: forcePathStyleFor(this.profile),
      credentials: {
        accessKeyId: accessKeyId,
        secretAccessKey: secretAccessKey,
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    }
    if (this.profile.sessionToken) options.credentials.sessionToken = this.profile.sessionToken
    if (endpoint) options.endpoint = endpoint
    this.client = new sdk.S3Client(options)
  }

  async init() {
    // 延迟到 health/第一次请求时验证，避免启动被网络阻塞。
  }

  async health() {
    const started = Date.now()
    try {
      await this.client.send(new sdk.HeadBucketCommand({ Bucket: this.bucket }))
      return {
        ok: true,
        driver: 's3',
        provider: this.profile.provider || 's3',
        bucket: this.bucket,
        endpoint: this.profile.endpoint || null,
        latencyMs: Date.now() - started,
      }
    } catch (error) {
      return {
        ok: false,
        driver: 's3',
        provider: this.profile.provider || 's3',
        bucket: this.bucket,
        message: error.message,
        latencyMs: Date.now() - started,
      }
    }
  }

  async put(options) {
    const metadata = { sha256: options.sha256 || '' }
    const params = {
      Bucket: this.bucket,
      Key: options.key,
      Body: fs.createReadStream(options.filePath),
      ContentLength: options.size,
      ContentType: options.contentType || 'application/octet-stream',
      Metadata: metadata,
    }
    if (this.profile.sse) params.ServerSideEncryption = this.profile.sse
    if (this.profile.sseKmsKeyId) {
      params.ServerSideEncryption = 'aws:kms'
      params.SSEKMSKeyId = this.profile.sseKmsKeyId
    }
    const upload = new Upload({
      client: this.client,
      params: params,
      partSize: Math.max(5, Number(this.profile.partSizeMb) || 8) * 1024 * 1024,
      queueSize: Math.max(1, Number(this.profile.concurrency) || 3),
      leavePartsOnError: false,
    })
    await upload.done()
    return { key: options.key, size: options.size, storage: this.id }
  }

  async stat(key) {
    try {
      const result = await this.client.send(new sdk.HeadObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }))
      return {
        size: Number(result.ContentLength) || 0,
        etag: result.ETag || null,
        contentType: result.ContentType || null,
        lastModified: result.LastModified ? result.LastModified.toISOString() : null,
      }
    } catch (error) {
      if (error && (error.name === 'NotFound' || error.$metadata && error.$metadata.httpStatusCode === 404)) return null
      throw error
    }
  }

  async openRead(key, range) {
    const input = { Bucket: this.bucket, Key: key }
    if (range) input.Range = 'bytes=' + range.start + '-' + range.end
    const result = await this.client.send(new sdk.GetObjectCommand(input))
    return {
      stream: result.Body,
      size: Number(result.ContentLength) || 0,
      range: range || null,
      contentType: result.ContentType || null,
      etag: result.ETag || null,
      contentRange: result.ContentRange || null,
      lastModified: result.LastModified ? result.LastModified.toISOString() : null,
    }
  }

  async delete(key) {
    await this.client.send(new sdk.DeleteObjectCommand({
      Bucket: this.bucket,
      Key: key,
    }))
  }

  async deleteMany(keys) {
    for (let i = 0; i < (keys || []).length; i += 1000) {
      const batch = keys.slice(i, i + 1000)
      if (!batch.length) continue
      await this.client.send(new sdk.DeleteObjectsCommand({
        Bucket: this.bucket,
        Delete: { Objects: batch.map(function (key) { return { Key: key } }) },
      }))
    }
  }

  async presignGet(key, ttlSeconds) {
    return getSignedUrl(this.client, new sdk.GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
    }), { expiresIn: Math.max(30, Number(ttlSeconds) || 300) })
  }

  async list(prefix) {
    const out = []
    let token = null
    do {
      const result = await this.client.send(new sdk.ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        ContinuationToken: token || undefined,
      }))
      for (const item of result.Contents || []) out.push({ key: item.Key, size: item.Size })
      token = result.NextContinuationToken || null
    } while (token)
    return out
  }

  describe() {
    return {
      id: this.id,
      driver: 's3',
      provider: this.profile.provider || 's3',
      bucket: this.bucket,
      endpoint: this.profile.endpoint || null,
      prefix: this.profile.prefix || '',
      forcePathStyle: forcePathStyleFor(this.profile),
    }
  }
}

module.exports = { S3Store, endpointFor, forcePathStyleFor, loadSdk }
