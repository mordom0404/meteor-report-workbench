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
    dataDir: path.resolve(ROOT, process.env.MMA_TEST_DATA_DIR || fileConfig.dataDir || 'data'),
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
