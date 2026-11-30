'use strict'
// 配置加载：config.json + 环境变量覆盖。
// 所有相对路径都相对本工具目录（例如 U:\DNG\meteor-report-workbench）解析。

const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    return null
  }
}

function numberOr(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function boolOr(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  return value === true || value === '1' || value === 'true'
}

// 仅用于手动冒烟：让某个媒体 PUT 固定返回 4xx/5xx。
function mediaRejectStatus(value) {
  const status = Number(value)
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 0
}

function hasContractFiles(dir) {
  return fs.existsSync(path.join(dir, 'openapi.yaml')) &&
    fs.existsSync(path.join(dir, 'event.schema.json'))
}

function loadConfig() {
  const configFile = process.env.MMA_TEST_CONFIG
    ? path.resolve(ROOT, process.env.MMA_TEST_CONFIG)
    : path.join(ROOT, 'config.json')
  const fileConfig = readJsonFile(configFile) || {}
  const contractConfig = fileConfig.contract && typeof fileConfig.contract === 'object'
    ? fileConfig.contract
    : {}
  const mediaRejectConfig = fileConfig.mediaReject && typeof fileConfig.mediaReject === 'object'
    ? fileConfig.mediaReject
    : {}
  const databaseConfig = fileConfig.database && typeof fileConfig.database === 'object'
    ? fileConfig.database
    : {}
  const sqliteConfig = databaseConfig.sqlite && typeof databaseConfig.sqlite === 'object'
    ? databaseConfig.sqlite
    : {}
  const mysqlConfig = databaseConfig.mysql && typeof databaseConfig.mysql === 'object'
    ? databaseConfig.mysql
    : {}
  const storageConfig = fileConfig.storage && typeof fileConfig.storage === 'object'
    ? fileConfig.storage
    : {}
  const retentionConfig = fileConfig.retention && typeof fileConfig.retention === 'object'
    ? fileConfig.retention
    : {}
  const adminConfig = fileConfig.admin && typeof fileConfig.admin === 'object'
    ? fileConfig.admin
    : {}

  const primaryContractDir = path.resolve(
    ROOT,
    process.env.MMA_REPORT_API_DIR || contractConfig.dir || '../meteormaster/docs/report-api'
  )
  // 公开仓库自带一份 contract/ 快照；没有 MMA 源码仓库时用它独立运行。
  const snapshotDir = path.join(ROOT, 'contract')
  let initialContractDir = primaryContractDir
  if (!hasContractFiles(primaryContractDir) && hasContractFiles(snapshotDir)) {
    initialContractDir = snapshotDir
  }

  const rawPort = Number(process.env.PORT || process.env.MMA_TEST_PORT || fileConfig.port || 8787)
  const dataDirEnv = process.env.MMA_TEST_DATA_DIR
  const dataDir = path.resolve(ROOT, dataDirEnv || fileConfig.dataDir || 'data')
  const mediaDir = path.resolve(
    ROOT,
    process.env.MMA_MEDIA_DIR ||
    (dataDirEnv ? path.join(dataDir, 'media') : storageConfig.mediaDir) ||
    path.join(dataDir, 'media')
  )
  const sqliteFile = path.resolve(
    ROOT,
    process.env.MMA_SQLITE_FILE ||
    (dataDirEnv ? path.join(dataDir, 'meteor.db') : sqliteConfig.file) ||
    path.join(dataDir, 'meteor.db')
  )

  const legacyStorageDriver = String(storageConfig.driver || 'local').toLowerCase()
  const profiles = {}
  const configuredProfiles = storageConfig.profiles && typeof storageConfig.profiles === 'object'
    ? storageConfig.profiles
    : {}
  for (const name of Object.keys(configuredProfiles)) {
    const profile = configuredProfiles[name]
    if (!profile || typeof profile !== 'object') continue
    profiles[name] = Object.assign({}, profile)
  }
  if (!profiles.local) profiles.local = { driver: 'local', dir: mediaDir }
  if (dataDirEnv) profiles.local.dir = mediaDir
  if (profiles.local.dir) profiles.local.dir = path.resolve(ROOT, profiles.local.dir)
  if (legacyStorageDriver !== 'local' && !profiles.default) {
    profiles.default = Object.assign({ driver: legacyStorageDriver }, storageConfig[legacyStorageDriver] || {})
  }
  const activeProfile = String(
    process.env.MMA_STORAGE_ACTIVE ||
    storageConfig.active ||
    (legacyStorageDriver !== 'local' ? 'default' : 'local')
  )
  const syncConfig = storageConfig.sync && typeof storageConfig.sync === 'object'
    ? storageConfig.sync
    : {}

  return {
    root: ROOT,
    configFile: configFile,
    host: process.env.MMA_TEST_HOST || fileConfig.host || '127.0.0.1',
    port: Number.isFinite(rawPort) && rawPort > 0 ? rawPort : 8787,
    token: String(process.env.MMA_REPORT_TOKEN || fileConfig.token || 'test-token'),
    maxMediaMb: Math.max(1, Number(process.env.MAX_MEDIA_MB || fileConfig.maxMediaMb || 200)),
    // 与官方 reference-server 对齐的手动冒烟开关（默认全关）。
    mediaReject: {
      preview: mediaRejectStatus(process.env.REJECT_PREVIEW_STATUS || mediaRejectConfig.preview),
      track_image: mediaRejectStatus(process.env.REJECT_TRACK_STATUS || mediaRejectConfig.track_image),
      video: mediaRejectStatus(process.env.REJECT_VIDEO_STATUS || mediaRejectConfig.video),
    },
    jsonLimitKb: Math.max(16, Number(fileConfig.jsonLimitKb || 2048)),
    dataDir: dataDir,
    mediaDir: mediaDir,
    database: {
      driver: String(process.env.MMA_DB_DRIVER || databaseConfig.driver || 'sqlite').toLowerCase(),
      sqliteFile: sqliteFile,
      mysql: {
        url: String(process.env.MMA_DB_URL || mysqlConfig.url || ''),
        ssl: process.env.MMA_DB_SSL
          ? boolOr(process.env.MMA_DB_SSL, false)
          : boolOr(mysqlConfig.ssl, false),
        ca: process.env.MMA_DB_CA || mysqlConfig.ca || '',
        poolSize: Math.max(1, numberOr(process.env.MMA_DB_POOL_SIZE || mysqlConfig.poolSize, 5)),
      },
    },
    storage: {
      driver: legacyStorageDriver,
      active: activeProfile,
      profiles: profiles,
      mediaDir: mediaDir,
      tempDir: path.resolve(ROOT, process.env.MMA_STORAGE_TEMP_DIR ||
        storageConfig.tempDir || path.join(dataDir, 'tmp')),
      localRetentionDays: Math.max(0, numberOr(
        process.env.MMA_STORAGE_LOCAL_RETENTION_DAYS,
        numberOr(storageConfig.localRetentionDays, 7)
      )),
      sync: {
        mode: String(process.env.MMA_STORAGE_SYNC_MODE || syncConfig.mode || 'async').toLowerCase(),
        intervalSec: Math.max(1, numberOr(syncConfig.intervalSec, 5)),
        concurrency: Math.max(1, numberOr(syncConfig.concurrency, 2)),
        maxAttempts: Math.max(1, numberOr(syncConfig.maxAttempts, 10)),
      },
      delivery: String(process.env.MMA_STORAGE_DELIVERY || storageConfig.delivery || 'proxy').toLowerCase(),
      redirectThresholdMb: Math.max(0, numberOr(storageConfig.redirectThresholdMb, 32)),
      redirectTtlSec: Math.max(30, numberOr(storageConfig.redirectTtlSec, 300)),
      quotaGb: Math.max(0, numberOr(process.env.MMA_STORAGE_QUOTA_GB || storageConfig.quotaGb,
        numberOr(retentionConfig.quotaGb, 500))),
    },
    retention: {
      eventDays: Math.max(0, numberOr(process.env.MMA_RETENTION_EVENT_DAYS ||
        retentionConfig.eventDays, 0)),
      imageDays: Math.max(0, numberOr(process.env.MMA_RETENTION_IMAGE_DAYS ||
        retentionConfig.imageDays, 365)),
      videoDays: Math.max(0, numberOr(process.env.MMA_RETENTION_VIDEO_DAYS ||
        retentionConfig.videoDays, 90)),
      trashDays: Math.max(0, numberOr(process.env.MMA_RETENTION_TRASH_DAYS ||
        retentionConfig.trashDays, 7)),
      requestLogDays: Math.max(0, numberOr(process.env.MMA_RETENTION_LOG_DAYS ||
        retentionConfig.requestLogDays, 30)),
    },
    timezone: String(process.env.MMA_TIMEZONE || fileConfig.timezone ||
      (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')),
    nightStartHour: Math.min(23, Math.max(0, numberOr(process.env.MMA_NIGHT_START_HOUR ||
      fileConfig.nightStartHour, 12))),
    admin: {
      enabled: boolOr(process.env.MMA_ADMIN_ENABLED, adminConfig.enabled !== false),
      password: String(process.env.MMA_ADMIN_PASSWORD || ''),
      sessionDays: Math.max(1, numberOr(adminConfig.sessionDays, 7)),
      secureCookie: boolOr(process.env.MMA_COOKIE_SECURE, adminConfig.secureCookie),
    },
    skipImport: process.env.MMA_SKIP_IMPORT === '1',
    contractDir: initialContractDir,
    contractPrimaryDir: primaryContractDir,
    contractFallbackDir: snapshotDir,
    contractFallbackActive: initialContractDir !== primaryContractDir,
    watchContract: contractConfig.watch !== false,
    // 内置契约快照：没有 MMA 源码仓库时独立运行。
    snapshotDir: snapshotDir,
    examplesDir: path.resolve(initialContractDir, contractConfig.examplesDir || 'examples'),
    conformanceScript: path.resolve(initialContractDir, contractConfig.conformanceScript || 'conformance/run.js'),
    publicDir: path.join(ROOT, 'public'),
  }
}

module.exports = { loadConfig, ROOT }
