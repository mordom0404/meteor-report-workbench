#!/usr/bin/env node
'use strict'
// 用 MMA 自己的投递代码（utils-main/report-channel/deliver.js）打一遍本服务。
// 这是最接近「真实 App 上报」的检查（需要本机同时有 MMA 源码仓库）：
//   health → ping → POST event → PUT preview → PUT track_image → PUT video
//
//   npm run deliver-check
//   npm run deliver-check -- http://127.0.0.1:8787 test-token

const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const { loadConfig } = require('../lib/config')

const config = loadConfig()
const BASE = String(process.argv[2] || ('http://127.0.0.1:' + config.port)).replace(/\/+$/, '')
const TOKEN = String(process.argv[3] || config.token)

const REPO_CANDIDATES = [
  path.resolve(config.contractPrimaryDir, '..', '..'),
  path.resolve(config.root, '..', 'meteormaster'),
]
const REPO_ROOT = REPO_CANDIDATES.find(function (candidate) {
  return fs.existsSync(path.join(candidate, 'utils-main', 'report-channel', 'deliver.js'))
})
if (!REPO_ROOT) {
  console.log('[deliver-check] 未找到 MMA 源码仓库，跳过（该检查只用于 MMA 联调，独立运行不需要）')
  process.exit(0)
}
const DELIVER_PATH = path.join(REPO_ROOT, 'utils-main', 'report-channel', 'deliver.js')

if (!fs.existsSync(DELIVER_PATH)) {
  console.error('[deliver-check] 找不到 MMA 投递模块：' + DELIVER_PATH)
  process.exit(1)
}

const { createHttpClient, deliverEvent, testChannel } = require(DELIVER_PATH)

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)
const VIDEO_BYTES = Buffer.from('fake-mp4-video-for-deliver-check', 'utf8')

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

async function main() {
  const event = JSON.parse(fs.readFileSync(path.join(config.examplesDir, 'event-full.json'), 'utf8'))
  event.event_id = 'mma-client-' + Date.now().toString(36)
  event.revision = 1
  event.test = true
  event.observed_at = new Date().toISOString()

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mma-report-deliver-'))
  const previewPath = path.join(tempDir, 'preview.png')
  const trackPath = path.join(tempDir, 'track_image.png')
  const videoPath = path.join(tempDir, 'video.mp4')
  fs.writeFileSync(previewPath, PNG_1X1)
  fs.writeFileSync(trackPath, PNG_1X1)
  fs.writeFileSync(videoPath, VIDEO_BYTES)

  const files = {
    preview: { path: previewPath, name: event.event_id + '-preview.png', contentType: 'image/png', size: PNG_1X1.length, sha256: sha256(PNG_1X1) },
    track_image: { path: trackPath, name: event.event_id + '-track.png', contentType: 'image/png', size: PNG_1X1.length, sha256: sha256(PNG_1X1) },
    video: { path: videoPath, name: event.event_id + '-video.mp4', contentType: 'video/mp4', size: VIDEO_BYTES.length, sha256: sha256(VIDEO_BYTES) },
  }

  // 事件声明三种媒体；MMA 只会在「通道勾选 + 本地文件存在」时才 PUT。
  event.media = {
    preview: { name: files.preview.name, content_type: 'image/png', size: files.preview.size, sha256: files.preview.sha256 },
    track_image: { name: files.track_image.name, content_type: 'image/png', size: files.track_image.size, sha256: files.track_image.sha256 },
    video: { name: files.video.name, content_type: 'video/mp4', size: files.video.size, sha256: files.video.sha256 },
  }

  const client = createHttpClient({
    fetchImpl: fetch,
    log: function (message) { console.log('[client] ' + message) },
  })
  const channel = {
    baseUrl: BASE,
    token: TOKEN,
    media: { preview: true, track_image: true, video: true },
  }

  try {
    const tested = await testChannel(channel, { client: client })
    console.log('testChannel:', tested.ok ? 'OK' : 'FAIL', tested.stage || '',
      tested.error || ('platform=' + (tested.ping && tested.ping.platform || '-')))
    if (!tested.ok) process.exit(1)

    const result = await deliverEvent({
      event: event,
      preview: files.preview,
      trackImage: files.track_image,
      video: files.video,
    }, channel, { client: client, fs: fs, log: function (message) { console.log('[client] ' + message) } })

    console.log('deliverEvent:', JSON.stringify(result))
    const expected = ['preview', 'track_image', 'video']
    for (const kind of expected) {
      if (!result.media || result.media[kind] !== 'uploaded') {
        throw new Error(kind + ' 未上传成功：' + JSON.stringify(result.media))
      }
    }
    if (result.mediaError) throw new Error('mediaError: ' + result.mediaError)

    // 再从平台侧读回，确认三份文件都真的落盘且大小正确。
    const detailResponse = await fetch(BASE + '/api/events/' + encodeURIComponent(event.event_id))
    const detail = await detailResponse.json()
    if (!detailResponse.ok) throw new Error('读取事件详情失败：' + JSON.stringify(detail))
    for (const kind of expected) {
      const media = detail.media && detail.media[kind]
      if (!media) throw new Error('平台没有保存 ' + kind)
      if (media.size !== files[kind].size) throw new Error(kind + ' 大小不一致：' + media.size)
      if (media.sha256 !== files[kind].sha256) throw new Error(kind + ' sha256 不一致')
    }

    console.log('平台已保存: ' + expected.map(function (kind) {
      return kind + '=' + files[kind].size + 'B'
    }).join(', '))
    console.log('')
    console.log('[deliver-check] 通过：MMA 客户端路径可以完成 health / ping / event / 三媒体上传')
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

main().catch(function (error) {
  console.error('[deliver-check] 失败：' + (error && error.stack ? error.stack : error))
  process.exit(1)
})
