'use strict'
// 读取 docs/report-api 的机器契约。
//
// 这里是「契约同步」的核心：服务端不在代码里硬编码字段/枚举/版本，
// 而是每次启动（以及文件变化时）重新读 openapi.yaml + event.schema.json。
//  - event.schema.json 决定 POST /v1/events 的运行时校验（lib/schema-validator.js）
//  - openapi.yaml 决定 api_version / schema id / 端点清单 / 媒体类型 / 幂等头
//
// openapi.yaml 只做「行扫描」提取元信息，不引入 YAML 依赖：
// 我们需要的都是顶层或固定缩进的结构（paths / info / x-mma-*），扫描足够稳。

const fs = require('fs')
const path = require('path')

function isoNow() {
  return new Date().toISOString()
}

function stripComment(value) {
  let text = String(value == null ? '' : value).trim()
  if (!text) return ''
  // 去掉行尾注释（只处理 " #" 这种形式，避免误伤 URL 里的 #）
  const hashIndex = text.indexOf(' #')
  if (hashIndex > 0) text = text.slice(0, hashIndex).trim()
  if ((text.charAt(0) === '"' && text.charAt(text.length - 1) === '"') ||
      (text.charAt(0) === "'" && text.charAt(text.length - 1) === "'")) {
    text = text.slice(1, -1)
  }
  return text
}

function fileInfo(file) {
  try {
    const stat = fs.statSync(file)
    return {
      path: file,
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      mtimeMs: stat.mtimeMs,
      missing: false,
    }
  } catch (error) {
    return { path: file, size: 0, mtime: null, mtimeMs: 0, missing: true }
  }
}

function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
}

// 取某个键的后续块（例如 paths: / x-mma-media:）。
// 支持嵌套：自动按该键的缩进判断块结束（遇到同缩进或更浅的非空行就停）。
function blockLines(lines, key) {
  const pattern = new RegExp('^(\\s*)' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':\\s*(#.*)?$')
  let start = -1
  let indent = 0
  for (let i = 0; i < lines.length; i++) {
    const match = pattern.exec(lines[i])
    if (match) {
      start = i
      indent = match[1].length
      break
    }
  }
  if (start < 0) return []
  const out = []
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '' || /^\s*#/.test(line)) {
      out.push(line)
      continue
    }
    const lineIndent = /^\s*/.exec(line)[0].length
    if (lineIndent <= indent) break
    out.push(line)
  }
  return out
}

function parseBracketList(value) {
  const match = /^\[(.*)\]\s*$/.exec(String(value || '').trim())
  if (!match) {
    const single = stripComment(value)
    return single ? [single] : []
  }
  return match[1]
    .split(',')
    .map(function (item) { return stripComment(item) })
    .filter(Boolean)
}

function parseOpenApi(text) {
  const lines = text.split(/\r?\n/)
  const result = {
    apiVersion: '',
    schemaId: '',
    endpoints: [],
    mediaKinds: [],
    mediaKindEnum: [],
    idempotency: { header: 'Idempotency-Key', required: true, retention: '' },
    servers: [],
    warnings: [],
  }

  // info.version（只认 info: 块里缩进 2 空格的直接子键）
  const infoBlock = blockLines(lines, 'info')
  for (const line of infoBlock) {
    const match = /^ {2}version:\s*(.+)$/.exec(line)
    if (match) {
      result.apiVersion = stripComment(match[1])
      break
    }
  }

  const schemaMatch = /^\s*x-mma-schema:\s*([^\s#]+)/m.exec(text)
  if (schemaMatch) result.schemaId = schemaMatch[1]

  // paths: 下缩进 2 的 /path 与缩进 4 的 method
  let inPaths = false
  let currentPath = null
  for (const line of lines) {
    if (/^paths:\s*(#.*)?$/.test(line)) {
      inPaths = true
      continue
    }
    if (!inPaths) continue
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    if (/^\S/.test(line)) break // 顶层结束
    const pathMatch = /^ {2}(\/[^:]*?):\s*(#.*)?$/.exec(line)
    if (pathMatch) {
      currentPath = pathMatch[1]
      continue
    }
    const methodMatch = /^ {4}(get|post|put|patch|delete|head|options):\s*(#.*)?$/.exec(line)
    if (methodMatch && currentPath) {
      result.endpoints.push({ method: methodMatch[1].toUpperCase(), path: currentPath })
    }
  }
  if (!result.endpoints.length) {
    result.warnings.push('未能从 openapi.yaml 的 paths 段解析出端点（行扫描失败）')
  }

  // servers 只用于展示，取第一个 url
  for (const line of blockLines(lines, 'servers')) {
    const match = /^\s*-\s*url:\s*(.+)$/.exec(line)
    if (match) {
      result.servers.push(stripComment(match[1]))
      break
    }
  }

  // x-mma-media: current（1.0 起的列表）/ p0 / p1（旧写法）
  // 支持行内 [a, b] 和 YAML 列表两种形式。
  const mediaBlock = blockLines(lines, 'x-mma-media')
  let mediaListOpen = false
  for (const line of mediaBlock) {
    const headMatch = /^\s{2,}(p0|p1|current):\s*(.*)$/.exec(line)
    if (headMatch) {
      const inline = headMatch[2].trim()
      mediaListOpen = !inline
      for (const kind of parseBracketList(inline)) {
        if (kind && result.mediaKinds.indexOf(kind) === -1) result.mediaKinds.push(kind)
      }
      continue
    }
    const itemMatch = /^\s+-\s*(.+)$/.exec(line)
    if (itemMatch && mediaListOpen) {
      for (const kind of parseBracketList(itemMatch[1])) {
        if (kind && result.mediaKinds.indexOf(kind) === -1) result.mediaKinds.push(kind)
      }
      continue
    }
    if (line.trim() !== '') mediaListOpen = false
  }
  if (!result.mediaKinds.length) {
    result.mediaKinds = ['preview', 'video', 'track_image']
    result.warnings.push('openapi.yaml 缺少 x-mma-media.current / p0 / p1，媒体类型回退为 preview/video/track_image')
  }

  // MediaKind 参数的 enum 才是「上传端点接受哪些 kind」的权威列表。
  for (const line of blockLines(lines, 'MediaKind')) {
    const enumMatch = /^\s+enum:\s*(.+)$/.exec(line)
    if (enumMatch) {
      result.mediaKindEnum = parseBracketList(enumMatch[1])
      break
    }
  }

  // x-mma-idempotency
  for (const line of blockLines(lines, 'x-mma-idempotency')) {
    const headerMatch = /^\s+header:\s*(.+)$/.exec(line)
    if (headerMatch) result.idempotency.header = stripComment(headerMatch[1]) || result.idempotency.header
    const requiredMatch = /^\s+required:\s*(true|false)\s*$/.exec(line)
    if (requiredMatch) result.idempotency.required = requiredMatch[1] === 'true'
    const retentionMatch = /^\s+retention:\s*(.+)$/.exec(line)
    if (retentionMatch) result.idempotency.retention = stripComment(retentionMatch[1])
  }

  return result
}

function loadContract(dir, previous, source) {
  const openapiPath = path.join(dir, 'openapi.yaml')
  const schemaPath = path.join(dir, 'event.schema.json')
  const openapiText = readText(openapiPath)
  const schemaText = readText(schemaPath)

  let schema
  try {
    schema = JSON.parse(schemaText)
  } catch (error) {
    throw new Error('event.schema.json 不是合法 JSON：' + error.message)
  }
  if (!schema || typeof schema !== 'object') {
    throw new Error('event.schema.json 顶层不是对象')
  }
  if (!schema.properties || typeof schema.properties !== 'object') {
    throw new Error('event.schema.json 缺少 properties')
  }

  const openapi = parseOpenApi(openapiText)
  const schemaId = schema.properties.schema && schema.properties.schema.const
    ? String(schema.properties.schema.const)
    : ''
  const warnings = openapi.warnings.slice()
  if (!schemaId) warnings.push('event.schema.json 缺少 properties.schema.const')
  if (openapi.schemaId && schemaId && openapi.schemaId !== schemaId) {
    warnings.push(
      'openapi.yaml 的 x-mma-schema（' + openapi.schemaId + '）与 event.schema.json 的 ' +
      'schema.const（' + schemaId + '）不一致；先跑 node docs/report-api/tools/build-schema.js'
    )
  }

  // 契约用了校验器还不支持的关键字时，明确提示「这些约束目前不会被检查」，
  // 避免将来 schema 升级后平台「看起来通过、其实没校验」。
  const unsupportedKeywords = [
    'if', 'then', 'else', 'dependentRequired', 'dependentSchemas',
    'patternProperties', 'propertyNames', 'contains', 'prefixItems',
    'unevaluatedProperties', 'unevaluatedItems', '$dynamicRef', '$recursiveRef',
  ]
  const usedUnsupported = unsupportedKeywords.filter(function (key) {
    return new RegExp('"' + key.replace(/[$]/g, '\\$') + '"\\s*:').test(schemaText)
  })
  if (usedUnsupported.length) {
    warnings.push('event.schema.json 使用了校验器尚未支持的关键字（' +
      usedUnsupported.join(', ') + '），这些约束目前不会被检查')
  }
  if (/"\$ref"\s*:\s*"(?!#)/.test(schemaText)) {
    warnings.push('event.schema.json 含有非本地 $ref，当前只能解析 #/$defs/... 形式的引用')
  }

  const allowedMediaKinds = openapi.mediaKindEnum.length
    ? openapi.mediaKindEnum
    : Array.from(new Set(openapi.mediaKinds.concat(['preview', 'video', 'track_image'])))

  return {
    dir: dir,
    source: source || 'live',
    schema: schema,
    schemaText: schemaText,
    openapiText: openapiText,
    apiVersion: openapi.apiVersion || '0.0.0',
    schemaId: schemaId || 'unknown',
    endpoints: openapi.endpoints,
    mediaKinds: openapi.mediaKinds,
    allowedMediaKinds: allowedMediaKinds,
    idempotency: openapi.idempotency,
    servers: openapi.servers,
    warnings: warnings,
    files: {
      openapi: fileInfo(openapiPath),
      schema: fileInfo(schemaPath),
    },
    loadedAt: isoNow(),
    revision: previous ? Number(previous.revision || 0) + 1 : 1,
  }
}

// 文件签名：只在内容可能变化时 reload，避免 fs.watch 的重复事件。
function contractSignature(dir) {
  const openapi = fileInfo(path.join(dir, 'openapi.yaml'))
  const schema = fileInfo(path.join(dir, 'event.schema.json'))
  return [openapi.mtimeMs, openapi.size, schema.mtimeMs, schema.size].join(':')
}

function saveSnapshot(contract, targetDir) {
  // 防止把快照目录配成契约源目录导致「写快照 → 触发重载」死循环。
  if (path.resolve(targetDir) === path.resolve(contract.dir)) return true
  try {
    fs.mkdirSync(targetDir, { recursive: true })
    const openapiPath = path.join(targetDir, 'openapi.yaml')
    const schemaPath = path.join(targetDir, 'event.schema.json')
    const metaPath = path.join(targetDir, 'meta.json')
    const writeAtomic = function (file, content) {
      const tmp = file + '.tmp-' + process.pid
      fs.writeFileSync(tmp, content, 'utf8')
      fs.renameSync(tmp, file)
    }
    writeAtomic(openapiPath, contract.openapiText)
    writeAtomic(schemaPath, contract.schemaText)
    writeAtomic(metaPath, JSON.stringify({
      savedAt: isoNow(),
      sourceDir: contract.dir,
      apiVersion: contract.apiVersion,
      schemaId: contract.schemaId,
      revision: contract.revision,
    }, null, 2))
    return true
  } catch (error) {
    return false
  }
}

// 监听两个契约文件；命名或目录变化都会触发（每 500ms 轮询）。
function watchContractFiles(dir, onChange) {
  const files = [
    path.join(dir, 'openapi.yaml'),
    path.join(dir, 'event.schema.json'),
  ]
  let timer = null
  const fire = function () {
    if (timer) clearTimeout(timer)
    timer = setTimeout(function () {
      timer = null
      onChange()
    }, 300)
  }
  files.forEach(function (file) {
    fs.watchFile(file, { interval: 500, persistent: false }, fire)
  })
  return function () {
    if (timer) clearTimeout(timer)
    files.forEach(function (file) {
      fs.unwatchFile(file, fire)
    })
  }
}

module.exports = {
  loadContract,
  contractSignature,
  saveSnapshot,
  watchContractFiles,
  fileInfo,
}
