'use strict'

// 状态页逻辑：只依赖 /api/state 与 /api/* 调试接口，无框架、无构建。

var latest = null
var refreshTimer = null
var refreshing = false
var tokenVisible = false
var currentDetail = null
var currentDetailId = null
var conformanceBusy = false
var eventsSignature = ''
var requestsSignature = ''

// 样例事件用的预览图：浏览器里画一张「夜空 + 流星」的小图，方便在详情里肉眼确认。
// canvas 不可用时回退到 1x1 PNG（仍然是合法 PNG）。
var PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

async function makeSamplePreview(eventId) {
  try {
    var canvas = document.createElement('canvas')
    canvas.width = 480
    canvas.height = 270
    var ctx = canvas.getContext('2d')
    if (!ctx) return null

    var sky = ctx.createLinearGradient(0, 0, 0, 270)
    sky.addColorStop(0, '#0a1422')
    sky.addColorStop(1, '#11202f')
    ctx.fillStyle = sky
    ctx.fillRect(0, 0, 480, 270)

    for (var i = 0; i < 120; i++) {
      var x = (i * 89 + 13) % 480
      var y = (i * 47 + 29) % 270
      var alpha = 0.25 + ((i * 37) % 60) / 100
      ctx.fillStyle = 'rgba(220, 235, 255, ' + alpha.toFixed(2) + ')'
      ctx.fillRect(x, y, 1.4, 1.4)
    }

    ctx.strokeStyle = 'rgba(120, 220, 255, 0.25)'
    ctx.lineWidth = 7
    ctx.beginPath()
    ctx.moveTo(84, 214)
    ctx.lineTo(392, 66)
    ctx.stroke()

    var streak = ctx.createLinearGradient(84, 214, 392, 66)
    streak.addColorStop(0, 'rgba(255, 255, 255, 0)')
    streak.addColorStop(0.55, 'rgba(235, 252, 255, 0.95)')
    streak.addColorStop(1, 'rgba(86, 212, 198, 0.95)')
    ctx.strokeStyle = streak
    ctx.lineWidth = 2.4
    ctx.beginPath()
    ctx.moveTo(84, 214)
    ctx.lineTo(392, 66)
    ctx.stroke()

    ctx.fillStyle = 'rgba(231, 238, 247, 0.82)'
    ctx.font = '12px Consolas, monospace'
    ctx.fillText('MRW TEST', 18, 252)
    ctx.fillStyle = 'rgba(86, 212, 198, 0.9)'
    ctx.font = '10px Consolas, monospace'
    ctx.fillText(eventId, 18, 23)

    var blob = await new Promise(function (resolve) {
      canvas.toBlob(resolve, 'image/png')
    })
    if (!blob) return null
    return new Uint8Array(await blob.arrayBuffer())
  } catch (error) {
    return null
  }
}

function $(id) {
  return document.getElementById(id)
}

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function pad(value) {
  return String(value).padStart(2, '0')
}

function fmtTime(iso, withDate) {
  if (!iso) return '—'
  var date = new Date(iso)
  if (isNaN(date.getTime())) return String(iso)
  var time = pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
  if (!withDate) return time
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + time
}

function fmtUptime(seconds) {
  var total = Math.max(0, Math.round(Number(seconds) || 0))
  var days = Math.floor(total / 86400)
  var hours = Math.floor((total % 86400) / 3600)
  var minutes = Math.floor((total % 3600) / 60)
  var rest = total % 60
  if (days) return days + 'd ' + hours + 'h'
  if (hours) return hours + 'h ' + minutes + 'm'
  if (minutes) return minutes + 'm ' + pad(rest) + 's'
  return rest + 's'
}

function fmtBytes(bytes) {
  var value = Number(bytes) || 0
  if (value < 1024) return value + ' B'
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
  return (value / 1024 / 1024).toFixed(1) + ' MB'
}

function fmtNumber(value) {
  var number = Number(value)
  if (!isFinite(number)) return '—'
  return Math.abs(number - Math.round(number)) < 1e-9
    ? String(Math.round(number))
    : number.toFixed(2)
}

function setOutput(text) {
  var output = $('action-output')
  output.textContent = text
  output.scrollTop = 0
}

function appendOutput(text) {
  var output = $('action-output')
  output.textContent = output.textContent + '\n' + text
}

function setOnline(online) {
  var dot = $('status-dot')
  dot.classList.toggle('offline', !online)
  $('offline-banner').hidden = online
}

// ---------------------------------------------------------------------------
// 数据刷新
// ---------------------------------------------------------------------------

async function refresh() {
  if (refreshing) return
  refreshing = true
  try {
    var response = await fetch('/api/state', { cache: 'no-store' })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    latest = await response.json()
    render()
    setOnline(true)
  } catch (error) {
    setOnline(false)
  } finally {
    refreshing = false
  }
}

function render() {
  if (!latest) return
  renderHeader()
  renderStats()
  renderAccess()
  renderContract()
  renderEvents()
  renderRequests()
}

function renderHeader() {
  var server = latest.server || {}
  var contract = latest.contract || {}
  $('header-base').textContent = server.baseUrl || '—'
  $('header-schema').textContent = contract.schemaId || 'schema 未加载'
  $('pill-uptime').textContent = '运行 ' + fmtUptime(server.uptimeSec)

  var pill = $('pill-contract')
  if (contract.apiVersion) {
    pill.textContent = '契约 ' + contract.apiVersion
    pill.className = 'pill ' + (contract.error ? 'warn' : 'ok')
    pill.title = contract.error || ('已加载 rev ' + contract.revision)
  } else {
    pill.textContent = '契约未加载'
    pill.className = 'pill error'
    pill.title = contract.error || ''
  }
}

function renderStats() {
  var stats = latest.stats || {}
  var rejected = (Number(stats.invalid) || 0) + (Number(stats.conflicts) || 0)
  var cards = [
    { label: '已接收事件', value: stats.events, cls: 'green', hint: 'events' },
    { label: '媒体文件', value: stats.media, cls: 'blue', hint: 'preview / video' },
    { label: '幂等重复', value: stats.duplicates, cls: 'amber', hint: '本次运行 · duplicate=true' },
    { label: '拒绝 / 冲突', value: rejected, cls: rejected ? 'red' : '', hint: '本次运行 · 4xx' },
    { label: 'API 请求', value: stats.total, cls: '', hint: '本次运行 · 不含轮询' },
  ]
  $('stats').innerHTML = cards.map(function (card) {
    return '<div class="stat ' + card.cls + '">' +
      '<div class="label">' + esc(card.label) + '</div>' +
      '<div class="value">' + esc(fmtNumber(card.value)) + '</div>' +
      '<div class="label" style="font-size:10.5px;color:var(--faint)">' + esc(card.hint) + '</div>' +
      '</div>'
  }).join('')
}

function renderAccess() {
  var server = latest.server || {}
  var limits = latest.limits || {}
  $('base-url').textContent = server.baseUrl || '—'
  $('token-value').textContent = tokenVisible
    ? (server.token || '(未设置)')
    : (server.token ? '•'.repeat(Math.min(18, Math.max(6, server.token.length))) : '(未设置)')
  $('token-value').classList.toggle('secret', !tokenVisible)
  $('toggle-token').textContent = tokenVisible ? '隐藏' : '显示'
  $('media-limit').textContent = (limits.maxMediaMb || 0) + ' MB / 文件 · JSON ' +
    (limits.jsonLimitKb || 0) + ' KB'

  var reject = limits.mediaReject || {}
  var forced = Object.keys(reject).filter(function (kind) {
    return Number(reject[kind]) > 0
  }).map(function (kind) {
    return kind + ' → ' + reject[kind]
  })
  var rejectBox = $('media-reject')
  rejectBox.hidden = forced.length === 0
  rejectBox.textContent = forced.length
    ? '媒体 PUT 被强制拒绝：' + forced.join('，') + '（REJECT_*_STATUS 手动冒烟开关，重启即失效）'
    : ''
}

function renderContract() {
  var contract = latest.contract || {}
  $('c-api').textContent = contract.apiVersion || '—'
  $('c-schema').textContent = contract.schemaId || '—'
  $('c-media').textContent = (contract.mediaKinds || []).join(' / ') || '—'
  var sourceText = contract.source === 'snapshot'
    ? '内置快照 contract/（主目录不可用）'
    : 'docs/report-api（实时读取）'
  $('c-source').textContent = sourceText + (contract.revision ? ' · rev ' + contract.revision : '')
  $('c-loaded').textContent = contract.loadedAt
    ? fmtTime(contract.loadedAt, true) + ' · 已重载 ' + contract.reloads + ' 次'
    : '—'
  $('c-dir').textContent = contract.dir || '—'
  $('c-dir').title = contract.dir || ''

  var items = []
  if (!contract.apiVersion) {
    $('endpoints').innerHTML = '<li><span class="path">契约未加载，无法对照端点</span></li>'
  } else {
    ;(contract.implemented || []).forEach(function (item) {
      items.push({
        method: item.method,
        path: item.path,
        state: item.inContract ? 'ok' : 'warn',
        text: item.inContract ? '已实现' : '契约中已移除？',
      })
    })
    ;(contract.notImplemented || []).forEach(function (item) {
      items.push({
        method: item.method,
        path: item.path,
        state: 'bad',
        text: '契约新增，未实现',
      })
    })
    $('endpoints').innerHTML = items.map(function (item) {
      return '<li>' +
        '<span class="method">' + esc(item.method) + '</span>' +
        '<span class="path" title="' + esc(item.path) + '">' + esc(item.path) + '</span>' +
        '<span class="state ' + item.state + '">' + esc(item.text) + '</span>' +
        '</li>'
    }).join('')
  }

  var warnings = (contract.warnings || []).slice()
  if (contract.source === 'snapshot') {
    warnings.unshift('正在使用本地快照；修好主契约目录后会自动切回。')
  }
  var warnBox = $('contract-warnings')
  warnBox.hidden = warnings.length === 0
  warnBox.textContent = warnings.join('\n')

  var errorBox = $('contract-error')
  var showError = !!contract.error && !contract.apiVersion
  errorBox.hidden = !showError
  errorBox.textContent = showError ? contract.error : ''
}

function renderEvents() {
  var events = latest.events || []
  var total = latest.stats && Number.isFinite(Number(latest.stats.events))
    ? Number(latest.stats.events)
    : events.length
  $('event-count').textContent = String(total)
  // 2s 轮询时数据没变就不要重建表格：否则鼠标按下的行会在 click 前被替换掉。
  var signature = JSON.stringify(events) + '#' + total
  if (signature === eventsSignature) return
  eventsSignature = signature
  var body = $('events-body')
  if (!events.length) {
    body.innerHTML = '<tr><td colspan="8" class="empty">还没有收到事件 —— 在 MMA 里点「测试连接」后再上报一条，或点上方「发送样例事件」</td></tr>'
    return
  }
  body.innerHTML = events.map(function (event) {
    var badges = []
    if (event.test) badges.push('<span class="badge test">TEST</span>')
    if (event.unknown_fields && event.unknown_fields.length) {
      badges.push('<span class="badge unknown" title="' + esc(event.unknown_fields.join(', ')) + '">未知字段 ' + event.unknown_fields.length + '</span>')
    }
    if (event.key_format_ok === false) {
      badges.push('<span class="badge unknown" title="Idempotency-Key 应为 event_id:revision">key 格式</span>')
    }
    var media = (event.media || []).map(function (kind) {
      return '<span class="badge media">' + esc(kind) + '</span>'
    }).join('')
    return '<tr data-id="' + esc(event.id) + '">' +
      '<td class="id" title="' + esc(event.id) + '">' + esc(event.id) + ' ' + badges.join('') + '</td>' +
      '<td><span class="badge mono">r' + esc(event.revision) + '</span>' +
        (event.revision_count > 1 ? '<span class="badge mono" title="修订次数">' + event.revision_count + 'x</span>' : '') +
      '</td>' +
      '<td>' + esc(event.mode || '—') + '</td>' +
      '<td title="' + esc(event.station_id) + '">' + esc(event.station_id || '—') + '</td>' +
      '<td>' + esc(event.target_count) + ' · ' + esc((event.classes || []).join(' / ') || '—') + '</td>' +
      '<td>' + (media || '<span style="color:var(--faint)">—</span>') + '</td>' +
      '<td class="time">' + esc(fmtTime(event.observed_at, true)) + '</td>' +
      '<td class="time">' + esc(fmtTime(event.received_at, true)) + '</td>' +
      '</tr>'
  }).join('')
}

function renderRequests() {
  var requests = latest.requests || []
  var signature = JSON.stringify(requests)
  if (signature === requestsSignature) return
  requestsSignature = signature
  var box = $('requests')
  if (!requests.length) {
    box.innerHTML = '<div class="empty-log">还没有请求。健康检查、测试连接和事件上报会出现在这里。</div>'
    return
  }
  box.innerHTML = requests.map(function (item) {
    var status = Number(item.status) || 0
    var statusClass = status >= 500 ? 's5' : (status >= 400 ? 's4' : 's2')
    var note = item.note
      ? '<span class="req-note">' + esc(item.note) + '</span>'
      : ''
    return '<div class="req-row" title="' + esc(item.request_id || '') + '">' +
      '<span class="req-time">' + esc(fmtTime(item.at, false)) + '</span>' +
      '<span class="req-method">' + esc(item.method) + '</span>' +
      '<span class="req-path" title="' + esc(item.path) + '">' + esc(item.path) + '</span>' +
      '<span class="req-status ' + statusClass + '">' + esc(status) + '</span>' +
      '<span class="req-ms">' + esc(item.ms) + 'ms</span>' +
      note +
      '</div>'
  }).join('')
}

// ---------------------------------------------------------------------------
// 详情抽屉
// ---------------------------------------------------------------------------

async function openDetail(eventId) {
  try {
    var response = await fetch('/api/events/' + encodeURIComponent(eventId), { cache: 'no-store' })
    var data = await response.json()
    if (!response.ok) throw new Error((data.error && data.error.message) || ('HTTP ' + response.status))
    currentDetail = data
    currentDetailId = eventId
    renderDetail(data)
    $('drawer').hidden = false
    $('backdrop').hidden = false
  } catch (error) {
    setOutput('打开事件详情失败：' + error.message)
  }
}

function closeDetail() {
  $('drawer').hidden = true
  $('backdrop').hidden = true
  currentDetail = null
  currentDetailId = null
}

function renderDetail(data) {
  var event = data.event || {}
  var summary = data.summary || {}
  var media = data.media || {}
  $('detail-id').textContent = summary.id || '—'

  var camera = event.camera || {}
  var rows = [
    ['修订', 'r' + summary.revision + (summary.revision_count > 1 ? '（共 ' + summary.revision_count + ' 个修订）' : '')],
    ['测试事件', summary.test ? '是' : '否'],
    ['模式', summary.mode || '—'],
    ['MMA 版本', summary.app_version || '—'],
    ['站点', summary.station_id || '—'],
    ['相机', summary.camera_id || '—'],
    ['已标定', camera.calibrated === true ? '是' : '否'],
    ['事件时间', fmtTime(summary.observed_at, true)],
    ['检出时间', summary.detected_at ? fmtTime(summary.detected_at, true) : '—'],
    ['接收时间', fmtTime(summary.received_at, true)],
    ['会话', summary.session_id || '—'],
    ['幂等键', summary.key_format_ok === false ? '格式不符合 event_id:revision' : '正常'],
  ]
  var html = '<dl class="detail-grid">' + rows.map(function (row) {
    return '<dt>' + esc(row[0]) + '</dt><dd>' + esc(row[1]) + '</dd>'
  }).join('') + '</dl>'

  if (data.unknown_fields && data.unknown_fields.length) {
    html += '<div class="notice warn">schema 里还没有的字段（已按契约忽略）：' +
      esc(data.unknown_fields.join(', ')) + '</div>'
  }

  if (media.preview) {
    var previewUrl = '/media/' + encodeURIComponent(summary.id) + '/preview?t=' +
      encodeURIComponent(media.preview.uploaded_at || '')
    html += '<div class="detail-section"><h4>预览图 · ' + fmtBytes(media.preview.size) + '</h4>' +
      '<img class="preview-img" src="' + esc(previewUrl) + '" alt="事件预览图" />' +
      '<div class="detail-actions">' +
      '<a class="btn" href="' + esc(previewUrl) + '" target="_blank" rel="noreferrer">新标签打开</a>' +
      '</div></div>'
  }

  var otherMedia = Object.keys(media).filter(function (kind) { return kind !== 'preview' })
  if (otherMedia.length) {
    html += '<div class="detail-section"><h4>其他媒体</h4>' + otherMedia.map(function (kind) {
      var meta = media[kind] || {}
      return '<div class="detail-actions"><a class="btn" href="/media/' +
        encodeURIComponent(summary.id) + '/' + encodeURIComponent(kind) + '" target="_blank" rel="noreferrer">' +
        esc(kind) + ' · ' + esc(fmtBytes(meta.size)) + '</a></div>'
    }).join('') + '</div>'
  }

  var targets = Array.isArray(event.targets) ? event.targets : []
  html += '<div class="detail-section"><h4>目标 · ' + targets.length + '</h4>'
  if (targets.length) {
    html += '<table class="targets"><thead><tr><th>#</th><th>类型</th><th>起点</th><th>终点</th><th>流星雨</th></tr></thead><tbody>' +
      targets.map(function (target, index) {
        var start = target.start || {}
        var end = target.end || {}
        var shower = target.meteor_shower
          ? (target.meteor_shower.designation_cn || target.meteor_shower.designation || target.meteor_shower.iau_no || '')
          : ''
        return '<tr><td>' + (index + 1) + '</td><td>' + esc(target.class) + '</td>' +
          '<td>' + esc(fmtNumber(start.x)) + ', ' + esc(fmtNumber(start.y)) + '</td>' +
          '<td>' + esc(fmtNumber(end.x)) + ', ' + esc(fmtNumber(end.y)) + '</td>' +
          '<td>' + esc(shower || '—') + '</td></tr>'
      }).join('') + '</tbody></table>'
  } else {
    html += '<div class="empty-log">无</div>'
  }
  html += '</div>'

  var history = data.history || []
  if (history.length) {
    html += '<div class="detail-section"><h4>修订历史</h4><table class="targets"><tbody>' +
      history.slice().reverse().map(function (item) {
        return '<tr><td>r' + esc(item.revision) + '</td><td>' + esc(fmtTime(item.received_at, true)) + '</td></tr>'
      }).join('') + '</tbody></table></div>'
  }

  html += '<div class="detail-section"><h4>原始 payload</h4>' +
    '<pre class="json-block">' + esc(JSON.stringify(event, null, 2)) + '</pre>' +
    '<div class="detail-actions"><button class="btn" id="detail-copy-json">复制 JSON</button></div></div>'

  $('detail-body').innerHTML = html
  var copyButton = $('detail-copy-json')
  if (copyButton) {
    copyButton.addEventListener('click', function () {
      copyText(JSON.stringify(event, null, 2), 'payload JSON')
    })
  }
}

// ---------------------------------------------------------------------------
// 操作
// ---------------------------------------------------------------------------

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text)
    setOutput('已复制 ' + (label || '内容'))
  } catch (error) {
    var area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    try {
      document.execCommand('copy')
      setOutput('已复制 ' + (label || '内容'))
    } catch (copyError) {
      setOutput('复制失败，请手动选择文本')
    }
    document.body.removeChild(area)
  }
}

async function testConnection() {
  if (!latest) return
  var token = latest.server.token || ''
  setOutput('正在检查 /v1/health 与 /v1/ping …')
  var lines = []
  try {
    var started = performance.now()
    var healthResponse = await fetch('/v1/health', { cache: 'no-store' })
    var health = await healthResponse.json().catch(function () { return null })
    lines.push('GET  /v1/health  → ' + healthResponse.status +
      (health ? '  api=' + (health.api_version || '?') + '  max_media_mb=' + (health.max_media_mb || '?') : ''))
    if (health && health.contract_error) lines.push('     contract_error: ' + health.contract_error)

    var pingResponse = await fetch('/v1/ping', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: '{}',
    })
    var ping = await pingResponse.json().catch(function () { return null })
    lines.push('POST /v1/ping    → ' + pingResponse.status +
      (ping && ping.error ? '  ' + ping.error.code + ': ' + ping.error.message : ''))
    if (healthResponse.ok && pingResponse.ok) {
      lines.push('')
      lines.push('连接成功 · 平台: ' + ((ping && ping.platform) || '-'))
      lines.push('可用媒体: ' + (((ping && ping.capabilities && ping.capabilities.media) || []).join(', ') || '-'))
      lines.push('耗时: ' + Math.round(performance.now() - started) + ' ms')
    } else {
      lines.push('')
      lines.push('连接失败：确认 MMA 里填的 Token 与本服务一致（当前 token 见上方接入信息）。')
    }
  } catch (error) {
    lines.push('连接失败：' + error.message)
  }
  setOutput(lines.join('\n'))
  refresh()
}

function base64ToBytes(base64) {
  var binary = atob(base64)
  var bytes = new Uint8Array(binary.length)
  for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function sha256Hex(bytes) {
  if (!window.crypto || !window.crypto.subtle) return null
  var digest = await window.crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest)).map(function (byte) {
    return byte.toString(16).padStart(2, '0')
  }).join('')
}

async function sendSampleEvent() {
  if (!latest) return
  var button = $('btn-sample')
  button.disabled = true
  setOutput('正在构造样例事件…')
  var lines = []
  try {
    var token = latest.server.token || ''
    var examplesResponse = await fetch('/api/examples', { cache: 'no-store' })
    var examplesPayload = await examplesResponse.json()
    if (!examplesResponse.ok) throw new Error((examplesPayload.error && examplesPayload.error.message) || '无法读取示例')
    var examples = examplesPayload.examples || {}
    var sample = examples['event-minimal.json'] || examples[Object.keys(examples)[0]]
    if (!sample) throw new Error('examples 目录里没有可用的 JSON 样例')

    var event = JSON.parse(JSON.stringify(sample))
    var eventId = 'ui-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
    event.event_id = eventId
    event.revision = 1
    event.test = true
    event.observed_at = new Date().toISOString()

    var previewBytes = await makeSamplePreview(eventId)
    if (!previewBytes) previewBytes = base64ToBytes(PNG_1X1)
    var previewSha = await sha256Hex(previewBytes)
    if (previewSha) {
      event.media = {
        preview: {
          name: eventId + '-preview.png',
          content_type: 'image/png',
          size: previewBytes.length,
          sha256: previewSha,
        },
      }
    }

    var postResponse = await fetch('/v1/events', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Idempotency-Key': eventId + ':1',
      },
      body: JSON.stringify(event),
    })
    var postBody = await postResponse.json().catch(function () { return null })
    lines.push('POST /v1/events → ' + postResponse.status + ' ' +
      (postBody && postBody.error ? postBody.error.code + ': ' + postBody.error.message : 'ok · id=' + eventId))
    if (!postResponse.ok) throw new Error('事件创建失败')

    if (previewSha) {
      var putResponse = await fetch('/v1/events/' + encodeURIComponent(eventId) + '/media/preview', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'image/png',
          'X-Content-SHA256': previewSha,
        },
        body: previewBytes,
      })
      var putBody = await putResponse.json().catch(function () { return null })
      lines.push('PUT  …/media/preview → ' + putResponse.status + ' ' +
        (putBody && putBody.error ? putBody.error.code : 'size=' + ((putBody && putBody.size) || '?')))
    }

    lines.push('')
    lines.push('样例事件已提交（test=true）。列表应在 2 秒内刷新。')
    setOutput(lines.join('\n'))
    refresh()
  } catch (error) {
    lines.push('失败：' + error.message)
    setOutput(lines.join('\n'))
  } finally {
    button.disabled = false
  }
}

async function runConformance() {
  if (conformanceBusy) return
  conformanceBusy = true
  var button = $('btn-conformance')
  button.disabled = true
  setOutput('正在运行 docs/report-api/conformance/run.js …（约 1–3 秒）')
  try {
    var response = await fetch('/api/conformance', { method: 'POST' })
    var payload = await response.json().catch(function () { return null })
    if (!response.ok) {
      throw new Error((payload && payload.error && payload.error.message) || ('HTTP ' + response.status))
    }
    setOutput((payload.ok ? '✓ 一致性自检通过\n\n' : '✗ 一致性自检失败\n\n') + payload.output)
    refresh()
  } catch (error) {
    setOutput('自检无法运行：' + error.message)
  } finally {
    conformanceBusy = false
    button.disabled = false
  }
}

async function clearData() {
  if (!window.confirm('清空所有事件、媒体与幂等键？这个操作不可撤销。')) return
  try {
    var response = await fetch('/api/clear', { method: 'POST' })
    var payload = await response.json().catch(function () { return null })
    if (!response.ok) throw new Error((payload && payload.error && payload.error.message) || ('HTTP ' + response.status))
    closeDetail()
    setOutput('已清空本地数据。')
    refresh()
  } catch (error) {
    setOutput('清空失败：' + error.message)
  }
}

async function reloadContract() {
  setOutput('正在重新读取 openapi.yaml 与 event.schema.json …')
  try {
    var response = await fetch('/api/reload-contract', { method: 'POST' })
    var payload = await response.json()
    var contract = payload.contract || {}
    var lines = [
      payload.ok ? '✓ 契约已加载' : '✗ 契约加载失败',
      'api_version: ' + (contract.apiVersion || '—'),
      'schema: ' + (contract.schemaId || '—'),
      '端点: ' + ((contract.endpoints || []).length) + ' 个',
      '本次是否变化: ' + (payload.changed ? '是' : '否（文件未变）'),
    ]
    if (payload.error) lines.push('错误: ' + payload.error)
    if (payload.notice) lines.push('提示: ' + payload.notice)
    if ((contract.warnings || []).length) lines.push('警告:\n' + contract.warnings.join('\n'))
    setOutput(lines.join('\n'))
    refresh()
  } catch (error) {
    setOutput('重新加载失败：' + error.message)
  }
}

// ---------------------------------------------------------------------------
// 绑定
// ---------------------------------------------------------------------------

function setAutoRefresh(enabled) {
  if (refreshTimer) {
    clearInterval(refreshTimer)
    refreshTimer = null
  }
  if (enabled) {
    refreshTimer = setInterval(refresh, 2000)
  }
}

function init() {
  $('auto-refresh').addEventListener('change', function (event) {
    setAutoRefresh(event.target.checked)
  })

  $('btn-test').addEventListener('click', testConnection)
  $('btn-sample').addEventListener('click', sendSampleEvent)
  $('btn-conformance').addEventListener('click', runConformance)
  $('btn-clear').addEventListener('click', clearData)
  $('btn-reload').addEventListener('click', reloadContract)

  $('toggle-token').addEventListener('click', function () {
    tokenVisible = !tokenVisible
    renderAccess()
  })

  document.addEventListener('click', function (event) {
    var target = event.target.closest('[data-copy]')
    if (!target) return
    var key = target.getAttribute('data-copy')
    if (key === 'base-url') copyText($('base-url').textContent, 'Base URL')
    if (key === 'token' && latest) copyText(latest.server.token || '', 'Token')
  })

  $('events-body').addEventListener('click', function (event) {
    var row = event.target.closest('tr[data-id]')
    if (row) openDetail(row.getAttribute('data-id'))
  })

  $('detail-close').addEventListener('click', closeDetail)
  $('backdrop').addEventListener('click', closeDetail)

  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && currentDetailId) closeDetail()
  })

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) refresh()
  })

  setAutoRefresh(true)
  refresh()
}

init()
