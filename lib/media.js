'use strict'
// 媒体文件路径与扩展名。DB 只存相对 mediaDir 的 key，方便将来替换成 S3 对象 key。

const path = require('path')
const crypto = require('crypto')

function eventHash(eventId) {
  return crypto.createHash('sha1').update(String(eventId)).digest('hex').slice(0, 16)
}

function extensionFor(contentType) {
  const type = String(contentType || '').toLowerCase().split(';')[0].trim()
  const map = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'application/octet-stream': 'bin',
  }
  return map[type] || 'bin'
}

function mediaKey(eventId, kind, contentType) {
  return eventHash(eventId) + '/' + kind + '.' + extensionFor(contentType)
}

function resolveMediaPath(mediaRoot, key) {
  if (!key) return null
  const root = path.resolve(mediaRoot)
  const absolute = path.resolve(root, key)
  if (absolute !== root && absolute.indexOf(root + path.sep) !== 0) return null
  return absolute
}

module.exports = { eventHash, extensionFor, mediaKey, resolveMediaPath }
