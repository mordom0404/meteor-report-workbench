#!/usr/bin/env node
'use strict'
// S3 兼容存储的连接自检。可对 MinIO / R2 / B2 / OSS(S3 模式) / COS(S3 模式) 运行。
//
//   MMA_STORAGE_TEST_ENDPOINT=http://127.0.0.1:9000 \
//   MMA_STORAGE_TEST_BUCKET=meteor-test \
//   MMA_STORAGE_TEST_ACCESS_KEY_ID=minioadmin \
//   MMA_STORAGE_TEST_SECRET_ACCESS_KEY=minioadmin \
//   node scripts/storage-check.js
//
// 需要 bucket 已存在；加 --required 时缺少环境变量会失败，否则跳过。

const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { S3Store } = require('../lib/storage/s3')

const required = process.argv.indexOf('--required') !== -1
const endpoint = process.env.MMA_STORAGE_TEST_ENDPOINT || ''
const bucket = process.env.MMA_STORAGE_TEST_BUCKET || ''
const accessKeyId = process.env.MMA_STORAGE_TEST_ACCESS_KEY_ID || ''
const secretAccessKey = process.env.MMA_STORAGE_TEST_SECRET_ACCESS_KEY || ''

if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
  const message = '缺少 MMA_STORAGE_TEST_ENDPOINT / BUCKET / ACCESS_KEY_ID / SECRET_ACCESS_KEY'
  if (required) {
    console.error('[storage-check] ' + message)
    process.exit(1)
  }
  console.log('[storage-check] skip: ' + message)
  process.exit(0)
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function main() {
  const prefix = (process.env.MMA_STORAGE_TEST_PREFIX || 'storage-check/').replace(/^\/+/, '')
  const profile = {
    driver: 's3',
    provider: process.env.MMA_STORAGE_TEST_PROVIDER || 's3',
    endpoint: endpoint,
    region: process.env.MMA_STORAGE_TEST_REGION || 'us-east-1',
    bucket: bucket,
    prefix: prefix,
    forcePathStyle: process.env.MMA_STORAGE_TEST_FORCE_PATH_STYLE !== '0',
    accessKeyId: accessKeyId,
    secretAccessKey: secretAccessKey,
  }
  const store = new S3Store('test', profile)
  const health = await store.health()
  assert(health.ok, 'health failed: ' + (health.message || 'unknown'))
  console.log('[storage-check] health ok ' + bucket + ' ' + health.latencyMs + 'ms')

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mrw-storage-check-'))
  const key = prefix + 'check-' + Date.now() + '.bin'
  const small = Buffer.from('meteor-console-storage-check')
  const smallPath = path.join(workDir, 'small.bin')
  fs.writeFileSync(smallPath, small)
  const smallSha = crypto.createHash('sha256').update(small).digest('hex')

  await store.put({
    key: key,
    filePath: smallPath,
    size: small.length,
    contentType: 'application/octet-stream',
    sha256: smallSha,
  })
  console.log('[storage-check] put ok ' + key)

  const stat = await store.stat(key)
  assert(stat && stat.size === small.length, 'stat size mismatch')

  const full = await store.openRead(key, null)
  const chunks = []
  for await (const chunk of full.stream) chunks.push(chunk)
  assert(Buffer.concat(chunks).equals(small), 'full read mismatch')
  console.log('[storage-check] get ok')

  const ranged = await store.openRead(key, { start: 0, end: 6 })
  const rangeChunks = []
  for await (const chunk of ranged.stream) rangeChunks.push(chunk)
  assert(Buffer.concat(rangeChunks).toString('utf8') === 'meteor-', 'range read mismatch')
  console.log('[storage-check] range ok')

  const url = await store.presignGet(key, 60)
  assert(url && /^https?:/.test(url), 'presign failed')
  const response = await fetch(url)
  assert(response.ok, 'presigned GET failed: ' + response.status)
  assert(Buffer.from(await response.arrayBuffer()).equals(small), 'presigned body mismatch')
  console.log('[storage-check] presign ok')

  const bigSize = 17 * 1024 * 1024
  const bigPath = path.join(workDir, 'big.bin')
  fs.writeFileSync(bigPath, Buffer.alloc(bigSize, 7))
  const bigKey = prefix + 'multipart-' + Date.now() + '.bin'
  await store.put({
    key: bigKey,
    filePath: bigPath,
    size: bigSize,
    contentType: 'application/octet-stream',
    sha256: crypto.createHash('sha256').update(fs.readFileSync(bigPath)).digest('hex'),
  })
  const bigStat = await store.stat(bigKey)
  assert(bigStat && bigStat.size === bigSize, 'multipart size mismatch')
  console.log('[storage-check] multipart ok')

  await store.deleteMany([key, bigKey])
  assert(!(await store.stat(key)), 'delete failed')
  console.log('[storage-check] delete ok')
  fs.rmSync(workDir, { recursive: true, force: true })
  console.log('[storage-check] all checks passed')
}

main().catch(function (error) {
  console.error('[storage-check] failed: ' + (error && error.stack ? error.stack : error))
  process.exit(1)
})
