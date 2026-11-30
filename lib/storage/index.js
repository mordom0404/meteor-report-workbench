'use strict'
// 存储 profile 注册表：把配置里的 local / s3 / oss / cos 变成 MediaStore 实例，
// 并生成对象 key。所有驱动都懒加载，未使用的 SDK 不会被 require。

const { LocalStore } = require('./local')
const { eventHash, extensionFor } = require('../media')

function normalizePrefix(prefix) {
  const value = String(prefix || '').replace(/^\/+/, '')
  if (!value) return ''
  return value.replace(/\/*$/, '/')
}

class StorageRegistry {
  constructor(config) {
    this.config = config
    this.stores = new Map()
    this.localRetentionDays = Math.max(0, Number(config.storage.localRetentionDays) || 0)
  }

  activeName() {
    return String(this.config.storage.active || 'local')
  }

  profile(name) {
    const key = String(name || this.activeName())
    const config = this.config.storage.profiles && this.config.storage.profiles[key]
    if (!config) throw new Error('未知的 storage profile: ' + key)
    if (!this.stores.has(key)) {
      const store = this.createStore(key, config)
      this.stores.set(key, store)
    }
    return this.stores.get(key)
  }

  createStore(name, profile) {
    const driver = String(profile.driver || 'local').toLowerCase()
    if (driver === 'local') {
      const { LocalStore } = require('./local')
      return new LocalStore(name, profile, this.config)
    }
    if (driver === 's3') {
      const { S3Store } = require('./s3')
      return new S3Store(name, profile)
    }
    if (driver === 'oss') {
      const { OssStore } = require('./oss')
      return new OssStore(name, profile)
    }
    if (driver === 'cos') {
      const { CosStore } = require('./cos')
      return new CosStore(name, profile)
    }
    throw new Error('未知的 storage.driver: ' + driver + '（profile ' + name + '）')
  }

  active() {
    return this.profile(this.activeName())
  }

  activeIsLocal() {
    return this.active().driver === 'local'
  }

  localProfile() {
    return this.profile('local')
  }

  async init() {
    // 只初始化 active；其他 profile 在第一次读写时初始化。
    await this.active().init()
  }

  keyFor(profileOrName, eventId, kind, contentType) {
    const profile = typeof profileOrName === 'string'
      ? this.config.storage.profiles[profileOrName] || {}
      : (profileOrName || {})
    const prefix = normalizePrefix(profile.prefix)
    return prefix + 'media/' + eventHash(eventId) + '/' + kind + '.' + extensionFor(contentType)
  }

  localKeyFor(eventId, kind, contentType) {
    return eventHash(eventId) + '/' + kind + '.' + extensionFor(contentType)
  }

  async health() {
    const store = this.active()
    const result = await store.health()
    return Object.assign(result, {
      profile: this.activeName(),
      localRetentionDays: this.localRetentionDays,
      sync: this.config.storage.sync,
      delivery: this.config.storage.delivery,
    })
  }

  describe() {
    const profiles = {}
    for (const name of Object.keys(this.config.storage.profiles || {})) {
      const profile = this.config.storage.profiles[name]
      profiles[name] = {
        driver: profile.driver || 'local',
        provider: profile.provider || null,
        bucket: profile.bucket || null,
        endpoint: profile.endpoint || null,
        prefix: profile.prefix || '',
        forcePathStyle: profile.forcePathStyle === undefined ? null : !!profile.forcePathStyle,
      }
    }
    return {
      active: this.activeName(),
      activeDriver: (this.config.storage.profiles[this.activeName()] || {}).driver || 'local',
      localRetentionDays: this.localRetentionDays,
      delivery: this.config.storage.delivery,
      redirectThresholdMb: this.config.storage.redirectThresholdMb,
      sync: this.config.storage.sync,
      profiles: profiles,
    }
  }

  setLocalRetentionDays(days) {
    this.localRetentionDays = Math.max(0, Number(days) || 0)
    return this.localRetentionDays
  }
}

function createStorage(config) {
  return new StorageRegistry(config)
}

module.exports = { createStorage, StorageRegistry, normalizePrefix }
