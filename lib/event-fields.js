'use strict'
// 把契约里的 event JSON 派生为数据库列。
// 这里只索引稳定的展示/筛选字段；其余字段留在 payload 里，契约升级不需要迁移。

const nightFormatters = new Map()

function toMs(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : null
  const ms = Date.parse(String(value))
  return Number.isFinite(ms) ? ms : null
}

function isoFromMs(ms) {
  return ms === null || ms === undefined ? null : new Date(Number(ms)).toISOString()
}

function formatterFor(timezone) {
  const key = String(timezone || 'UTC')
  let formatter = nightFormatters.get(key)
  if (formatter) return formatter
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: key,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
  } catch (error) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
  }
  nightFormatters.set(key, formatter)
  return formatter
}

// 观测夜：默认以当地 12:00 为界。把时间整体前移 nightStartHour 小时，
// 再取当地日期，例如 12-01 03:00 会归到 11-30 夜。
function nightDate(ms, timezone, nightStartHour) {
  if (ms === null || ms === undefined) return ''
  const hour = Number.isFinite(Number(nightStartHour)) ? Number(nightStartHour) : 12
  const shifted = new Date(Number(ms) - hour * 3600 * 1000)
  const parts = formatterFor(timezone).formatToParts(shifted)
  let year = ''
  let month = ''
  let day = ''
  for (const part of parts) {
    if (part.type === 'year') year = part.value
    else if (part.type === 'month') month = part.value
    else if (part.type === 'day') day = part.value
  }
  if (year && month && day) return year + '-' + month + '-' + day
  return shifted.toISOString().slice(0, 10)
}

function uniquePush(list, value) {
  if (!value) return
  if (list.indexOf(value) === -1) list.push(value)
}

function deriveTargets(body) {
  const targets = body && Array.isArray(body.targets) ? body.targets : []
  const classes = []
  const showers = []
  const seenShowers = new Set()
  for (const target of targets) {
    if (!target || typeof target !== 'object') continue
    uniquePush(classes, target.class)
    const shower = target.meteor_shower
    if (shower && shower.designation && !seenShowers.has(shower.designation)) {
      seenShowers.add(shower.designation)
      showers.push({
        designation: String(shower.designation),
        iau_no: shower.iau_no == null ? null : String(shower.iau_no),
        name_cn: shower.designation_cn == null ? null : String(shower.designation_cn),
      })
    }
  }
  return { targets: targets, classes: classes, showers: showers }
}

function searchText(row) {
  return [
    row.event_id,
    row.session_id,
    row.station_id,
    row.station_name,
    row.camera_id,
    row.note,
  ].filter(Boolean).join(' ').toLowerCase()
}

function normalizeEvent(input) {
  const body = input.body || {}
  const receivedAtMs = toMs(input.receivedAtMs)
  if (receivedAtMs === null) throw new Error('normalizeEvent 需要有效的 receivedAtMs')
  const observedAtMs = toMs(body.observed_at)
  const detectedAtMs = toMs(body.detected_at)
  const derived = deriveTargets(body)
  const payloadJson = input.payloadJson || JSON.stringify(body)
  const row = {
    event_id: String(body.event_id),
    schema_id: String(body.schema || ''),
    revision: Number(body.revision),
    first_received_at_ms: receivedAtMs,
    received_at_ms: receivedAtMs,
    updated_at_ms: receivedAtMs,
    observed_at_ms: observedAtMs,
    detected_at_ms: detectedAtMs,
    night_date: nightDate(observedAtMs === null ? receivedAtMs : observedAtMs,
      input.timezone, input.nightStartHour),
    station_id: body.site && body.site.station_id ? String(body.site.station_id) : null,
    station_name: body.site && body.site.name ? String(body.site.name) : null,
    camera_id: body.camera && body.camera.camera_id ? String(body.camera.camera_id) : null,
    mode: body.source && body.source.mode ? String(body.source.mode) : null,
    app_version: body.source && body.source.version ? String(body.source.version) : null,
    session_id: body.session_id ? String(body.session_id) : null,
    is_test: body.test === true ? 1 : 0,
    target_count: derived.targets.length,
    primary_class: derived.classes[0] || null,
    primary_shower: derived.showers[0] ? derived.showers[0].designation : null,
    token_id: input.tokenId || null,
    last_token_id: input.tokenId || null,
    body_hash: input.bodyHash || '',
    key_format_ok: input.keyFormatOk === false ? 0 : 1,
    unknown_fields: JSON.stringify(Array.isArray(input.unknownFields) ? input.unknownFields : []),
    payload: payloadJson,
    search_text: '',
    pinned: input.pinned ? 1 : 0,
    note: input.note || null,
  }
  row.search_text = searchText(row)
  return { row: row, classes: derived.classes, showers: derived.showers }
}

module.exports = {
  toMs,
  isoFromMs,
  nightDate,
  normalizeEvent,
  searchText,
  deriveTargets,
}
