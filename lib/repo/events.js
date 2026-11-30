'use strict'
// 事件 / 修订 / 媒体元数据的读写。所有 SQL 集中在这里，SQLite 与 MySQL
// 共用同一套方法签名（异步）。
const { isoFromMs, searchText } = require('../event-fields')

const EVENT_COLUMNS = [
  'event_id', 'schema_id', 'revision', 'first_received_at_ms', 'received_at_ms', 'updated_at_ms',
  'observed_at_ms', 'detected_at_ms', 'night_date', 'station_id', 'station_name', 'camera_id',
  'mode', 'app_version', 'session_id', 'is_test', 'target_count', 'primary_class', 'primary_shower',
  'token_id', 'last_token_id', 'body_hash', 'key_format_ok', 'unknown_fields', 'payload', 'search_text',
]

const MEDIA_ORDER = { preview: 0, track_image: 1, video: 2 }

function placeholders(count) {
  return new Array(count).fill('?').join(',')
}

function mediaMeta(row) {
  if (!row) return null
  return {
    file: row.file_key,
    storage: row.storage || 'local',
    local_key: row.local_key || null,
    size: Number(row.size) || 0,
    sha256: row.sha256 || '',
    content_type: row.content_type || '',
    uploaded_at: isoFromMs(row.uploaded_at_ms),
    sync_state: row.sync_state || 'none',
    sync_target: row.sync_target || null,
    sync_attempts: Number(row.sync_attempts) || 0,
    sync_error: row.sync_error || null,
    synced_at: isoFromMs(row.synced_at_ms),
    local_expires_at: isoFromMs(row.local_expires_at_ms),
    local_expires_at_ms: row.local_expires_at_ms === null || row.local_expires_at_ms === undefined
      ? null
      : Number(row.local_expires_at_ms),
  }
}

function parseJson(value, fallback) {
  if (!value) return fallback
  try {
    return JSON.parse(value)
  } catch (error) {
    return fallback
  }
}

const SORTS = {
  received_at: { expr: 'received_at_ms', value: function (row) { return Number(row.received_at_ms) } },
  updated_at: { expr: 'updated_at_ms', value: function (row) { return Number(row.updated_at_ms) } },
  observed_at: { expr: 'COALESCE(observed_at_ms, -1)', value: function (row) { return row.observed_at_ms === null ? -1 : Number(row.observed_at_ms) } },
  night_date: { expr: 'night_date', value: function (row) { return row.night_date || '' } },
  event_id: { expr: 'event_id', value: function (row) { return row.event_id } },
}

function encodeCursor(sort, order, value, id) {
  return Buffer.from(JSON.stringify({ s: sort, o: order, v: value, i: id })).toString('base64url')
}

function decodeCursor(raw) {
  if (!raw) return null
  try {
    const parsed = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || !parsed.s || !parsed.o || !parsed.i) return null
    return parsed
  } catch (error) {
    return null
  }
}

function escapeLike(value) {
  return String(value).replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_')
}

function buildWhere(options) {
  const where = []
  const params = []
  const deleted = options.deleted || 'active'
  if (deleted === 'active') where.push('deleted_at_ms IS NULL')
  else if (deleted === 'trash') where.push('deleted_at_ms IS NOT NULL')
  else if (deleted !== 'all') where.push('deleted_at_ms IS NULL')

  if (options.fromMs !== null && options.fromMs !== undefined) {
    where.push('received_at_ms >= ?')
    params.push(Number(options.fromMs))
  }
  if (options.toMs !== null && options.toMs !== undefined) {
    where.push('received_at_ms <= ?')
    params.push(Number(options.toMs))
  }
  if (options.night) {
    where.push('night_date = ?')
    params.push(String(options.night))
  }
  if (options.station) {
    where.push('station_id = ?')
    params.push(String(options.station))
  }
  if (options.camera) {
    where.push('camera_id = ?')
    params.push(String(options.camera))
  }
  if (options.token) {
    where.push('token_id = ?')
    params.push(String(options.token))
  }
  const test = options.test || 'exclude'
  if (test === 'exclude') where.push('is_test = 0')
  else if (test === 'only') where.push('is_test = 1')

  if (options.pinned === true || options.pinned === '1') where.push('pinned = 1')
  if (options.pinned === false || options.pinned === '0') where.push('pinned = 0')

  if (options.className) {
    where.push('EXISTS (SELECT 1 FROM event_classes ec WHERE ec.event_id = events.event_id AND ec.class = ?)')
    params.push(String(options.className))
  }
  if (options.shower) {
    where.push('EXISTS (SELECT 1 FROM event_showers es WHERE es.event_id = events.event_id AND es.designation = ?)')
    params.push(String(options.shower))
  }
  if (options.media === 'any') {
    where.push('EXISTS (SELECT 1 FROM event_media em WHERE em.event_id = events.event_id)')
  } else if (options.media === 'none') {
    where.push('NOT EXISTS (SELECT 1 FROM event_media em WHERE em.event_id = events.event_id)')
  } else if (options.media === 'preview' || options.media === 'video' || options.media === 'track_image') {
    where.push('EXISTS (SELECT 1 FROM event_media em WHERE em.event_id = events.event_id AND em.kind = ?)')
    params.push(String(options.media))
  }
  if (options.issue === 'unknown') {
    where.push("unknown_fields <> '[]' AND unknown_fields <> ''")
  } else if (options.issue === 'key_format') {
    where.push('key_format_ok = 0')
  } else if (options.issue === 'no_media') {
    where.push('NOT EXISTS (SELECT 1 FROM event_media em WHERE em.event_id = events.event_id)')
  }
  if (options.q) {
    where.push("search_text LIKE ? ESCAPE '!'")
    params.push('%' + escapeLike(String(options.q).toLowerCase()) + '%')
  }
  return {
    sql: where.length ? 'WHERE ' + where.join(' AND ') : '',
    params: params,
  }
}

function summarizeStatsRow(row) {
  const key = row.group_key === null || row.group_key === undefined ? '' : String(row.group_key)
  return {
    key: key,
    label: row.label === null || row.label === undefined ? '' : String(row.label),
    events: Number(row.events) || 0,
    test: Number(row.test) || 0,
    media_bytes: Number(row.media_bytes) || 0,
  }
}

class EventsRepo {
  constructor(db, config) {
    this.db = db
    this.config = config || {}
  }

  async getState(eventId) {
    const row = await this.db.get(
      'SELECT event_id, revision, received_at_ms, first_received_at_ms, updated_at_ms, body_hash, station_id ' +
      'FROM events WHERE event_id = ?',
      [String(eventId)]
    )
    if (!row) return null
    return {
      event_id: row.event_id,
      revision: Number(row.revision),
      received_at: isoFromMs(row.received_at_ms),
      received_at_ms: Number(row.received_at_ms),
      first_received_at: isoFromMs(row.first_received_at_ms),
      first_received_at_ms: Number(row.first_received_at_ms),
      updated_at: isoFromMs(row.updated_at_ms),
      body_hash: row.body_hash,
      station_id: row.station_id || null,
    }
  }

  async get(eventId) {
    const row = await this.db.get('SELECT * FROM events WHERE event_id = ?', [String(eventId)])
    if (!row) return null
    const revisions = await this.db.all(
      'SELECT revision, body_hash, received_at_ms, payload_available FROM event_revisions ' +
      'WHERE event_id = ? ORDER BY revision ASC',
      [String(eventId)]
    )
    const mediaRows = await this.db.all(
      'SELECT * FROM event_media WHERE event_id = ?',
      [String(eventId)]
    )
    const media = {}
    for (const mediaRow of mediaRows) media[mediaRow.kind] = mediaMeta(mediaRow)
    return {
      event: parseJson(row.payload, {}),
      body_hash: row.body_hash,
      revision: Number(row.revision),
      received_at: isoFromMs(row.received_at_ms),
      first_received_at: isoFromMs(row.first_received_at_ms),
      updated_at: isoFromMs(row.updated_at_ms),
      observed_at: isoFromMs(row.observed_at_ms),
      detected_at: isoFromMs(row.detected_at_ms),
      night_date: row.night_date,
      history: revisions.map(function (revision) {
        return {
          revision: Number(revision.revision),
          received_at: isoFromMs(revision.received_at_ms),
          body_hash: revision.body_hash,
          payload_available: !!revision.payload_available,
        }
      }),
      media: media,
      unknown_fields: parseJson(row.unknown_fields, []),
      key_format_ok: !!row.key_format_ok,
      pinned: !!row.pinned,
      note: row.note || '',
      token_id: row.token_id || null,
      last_token_id: row.last_token_id || null,
      deleted_at: isoFromMs(row.deleted_at_ms),
    }
  }

  async listSummaries(limit) {
    const rows = await this.db.all(
      'SELECT * FROM events WHERE deleted_at_ms IS NULL ' +
      'ORDER BY received_at_ms DESC, event_id DESC LIMIT ?',
      [Math.max(1, Number(limit) || 200)]
    )
    return this.summarizeRows(rows)
  }

  async summarizeRows(rows) {
    if (!rows.length) return []
    const ids = rows.map(function (row) { return row.event_id })
    const inClause = placeholders(ids.length)

    const mediaByEvent = new Map()
    const mediaRows = await this.db.all(
      'SELECT event_id, kind, size FROM event_media WHERE event_id IN (' + inClause + ')',
      ids
    )
    for (const media of mediaRows) {
      if (!mediaByEvent.has(media.event_id)) mediaByEvent.set(media.event_id, new Map())
      mediaByEvent.get(media.event_id).set(media.kind, Number(media.size) || 0)
    }

    const classesByEvent = new Map()
    const classRows = await this.db.all(
      'SELECT event_id, class FROM event_classes WHERE event_id IN (' + inClause + ')',
      ids
    )
    for (const item of classRows) {
      if (!classesByEvent.has(item.event_id)) classesByEvent.set(item.event_id, [])
      classesByEvent.get(item.event_id).push(item.class)
    }

    const revisionCounts = new Map()
    const revisionRows = await this.db.all(
      'SELECT event_id, COUNT(*) AS n FROM event_revisions WHERE event_id IN (' + inClause + ') ' +
      'GROUP BY event_id',
      ids
    )
    for (const item of revisionRows) revisionCounts.set(item.event_id, Number(item.n) || 0)

    return rows.map(function (row) {
      const mediaMap = mediaByEvent.get(row.event_id) || new Map()
      const kinds = Array.from(mediaMap.keys()).sort(function (a, b) {
        return (MEDIA_ORDER[a] === undefined ? 9 : MEDIA_ORDER[a]) -
          (MEDIA_ORDER[b] === undefined ? 9 : MEDIA_ORDER[b])
      })
      const classes = classesByEvent.get(row.event_id) || (row.primary_class ? [row.primary_class] : [])
      const mediaInfo = {}
      for (const kind of kinds) mediaInfo[kind] = { size: mediaMap.get(kind) }
      return {
        id: row.event_id,
        revision: Number(row.revision),
        mode: row.mode || '',
        app_version: row.app_version || '',
        station_id: row.station_id || '',
        station_name: row.station_name || '',
        camera_id: row.camera_id || null,
        observed_at: isoFromMs(row.observed_at_ms) || '',
        detected_at: isoFromMs(row.detected_at_ms),
        night_date: row.night_date || '',
        received_at: isoFromMs(row.received_at_ms) || '',
        updated_at: isoFromMs(row.updated_at_ms || row.received_at_ms) || '',
        test: !!row.is_test,
        target_count: Number(row.target_count) || 0,
        classes: classes,
        primary_shower: row.primary_shower || null,
        media: kinds,
        media_info: mediaInfo,
        has_preview: mediaMap.has('preview'),
        unknown_fields: parseJson(row.unknown_fields, []),
        key_format_ok: !!row.key_format_ok,
        revision_count: revisionCounts.get(row.event_id) || 1,
        session_id: row.session_id || null,
        token_id: row.token_id || null,
        pinned: !!row.pinned,
        note: row.note || '',
        deleted_at: isoFromMs(row.deleted_at_ms),
      }
    })
  }

  async hourly(nightDate, timezone) {
    const rows = await this.db.all(
      'SELECT observed_at_ms, received_at_ms, is_test FROM events ' +
      'WHERE night_date = ? AND deleted_at_ms IS NULL',
      [String(nightDate)]
    )
    const buckets = new Array(24)
    for (let i = 0; i < 24; i++) buckets[i] = { hour: i, real: 0, test: 0 }
    let formatter
    try {
      formatter = new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone || 'UTC',
        hour: '2-digit',
        hour12: false,
      })
    } catch (error) {
      formatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', hour12: false })
    }
    for (const row of rows) {
      const ms = row.observed_at_ms === null || row.observed_at_ms === undefined
        ? Number(row.received_at_ms)
        : Number(row.observed_at_ms)
      let hour = Number(formatter.format(new Date(ms)))
      if (!Number.isFinite(hour)) hour = 0
      if (hour === 24) hour = 0
      const bucket = buckets[hour]
      if (row.is_test) bucket.test++
      else bucket.real++
    }
    return buckets
  }

  async countSearch(options) {
    const where = buildWhere(options || {})
    const row = await this.db.get('SELECT COUNT(*) AS n FROM events ' + where.sql, where.params)
    return row ? Number(row.n) || 0 : 0
  }

  async searchRows(options) {
    const opts = options || {}
    const limit = Math.min(200, Math.max(1, Number(opts.limit) || 50))
    const sortName = SORTS[opts.sort] ? opts.sort : 'received_at'
    const sort = SORTS[sortName]
    const order = String(opts.order || 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC'
    const where = buildWhere(opts)
    let whereSql = where.sql
    const params = where.params.slice()
    const cursor = decodeCursor(opts.cursor)
    if (cursor) {
      if (cursor.s !== sortName || cursor.o !== order.toLowerCase()) {
        return {
          rows: [],
          nextCursor: null,
          total: opts.skipTotal ? null : await this.countSearch(opts),
          invalidCursor: true,
        }
      }
      const compare = order === 'DESC' ? '<' : '>'
      whereSql += (whereSql ? ' AND ' : 'WHERE ') +
        '(' + sort.expr + ' ' + compare + ' ? OR (' + sort.expr + ' = ? AND event_id ' + compare + ' ?))'
      params.push(cursor.v, cursor.v, cursor.i)
    }
    const rows = await this.db.all(
      'SELECT * FROM events ' + whereSql + ' ORDER BY ' + sort.expr + ' ' + order +
      ', event_id ' + order + ' LIMIT ?',
      params.concat([limit + 1])
    )
    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows
    const last = page[page.length - 1]
    return {
      rows: page,
      nextCursor: hasMore && last
        ? encodeCursor(sortName, order.toLowerCase(), sort.value(last), last.event_id)
        : null,
      total: opts.skipTotal ? null : await this.countSearch(opts),
    }
  }

  async search(options) {
    const result = await this.searchRows(options)
    return {
      items: await this.summarizeRows(result.rows),
      nextCursor: result.nextCursor,
      total: result.total,
      invalidCursor: !!result.invalidCursor,
    }
  }

  async getRevision(eventId, revision) {
    const row = await this.db.get(
      'SELECT * FROM event_revisions WHERE event_id = ? AND revision = ?',
      [String(eventId), Number(revision)]
    )
    if (!row) return null
    return {
      event_id: row.event_id,
      revision: Number(row.revision),
      body_hash: row.body_hash,
      received_at: isoFromMs(row.received_at_ms),
      token_id: row.token_id || null,
      payload: parseJson(row.payload, null),
      payload_available: !!row.payload_available,
    }
  }

  async facets(options) {
    const opts = options || {}
    const where = ['deleted_at_ms IS NULL']
    const params = []
    if (opts.fromMs !== null && opts.fromMs !== undefined) {
      where.push('received_at_ms >= ?')
      params.push(Number(opts.fromMs))
    }
    if (opts.toMs !== null && opts.toMs !== undefined) {
      where.push('received_at_ms <= ?')
      params.push(Number(opts.toMs))
    }
    if (opts.night) {
      where.push('night_date = ?')
      params.push(String(opts.night))
    }
    const clause = 'WHERE ' + where.join(' AND ')

    const stations = (await this.db.all(
      'SELECT station_id AS id, MAX(station_name) AS name, COUNT(*) AS n FROM events ' +
      clause + " AND station_id IS NOT NULL AND station_id <> '' " +
      'GROUP BY station_id ORDER BY n DESC, id ASC LIMIT 200',
      params
    )).map(function (row) {
      return { id: row.id, name: row.name || '', events: Number(row.n) || 0 }
    })

    const cameras = (await this.db.all(
      'SELECT camera_id AS id, MAX(station_id) AS station_id, COUNT(*) AS n FROM events ' +
      clause + " AND camera_id IS NOT NULL AND camera_id <> '' " +
      'GROUP BY camera_id ORDER BY n DESC, id ASC LIMIT 300',
      params
    )).map(function (row) {
      return { id: row.id, station_id: row.station_id || '', events: Number(row.n) || 0 }
    })

    const classRows = (await this.db.all(
      'SELECT ec.class AS id, COUNT(*) AS n FROM event_classes ec ' +
      'JOIN events e ON e.event_id = ec.event_id ' +
      'WHERE e.deleted_at_ms IS NULL' + this.rangeFor('e', opts) +
      ' GROUP BY ec.class ORDER BY n DESC, id ASC LIMIT 100',
      this.rangeParams(opts)
    )).map(function (row) {
      return { id: row.id, events: Number(row.n) || 0 }
    })

    const showerRows = (await this.db.all(
      'SELECT es.designation AS id, MAX(es.name_cn) AS name, COUNT(*) AS n FROM event_showers es ' +
      'JOIN events e ON e.event_id = es.event_id ' +
      'WHERE e.deleted_at_ms IS NULL' + this.rangeFor('e', opts) +
      ' GROUP BY es.designation ORDER BY n DESC, id ASC LIMIT 100',
      this.rangeParams(opts)
    )).map(function (row) {
      return { id: row.id, name: row.name || '', events: Number(row.n) || 0 }
    })

    const tokenRows = (await this.db.all(
      'SELECT t.id, t.label, (SELECT COUNT(*) FROM events e WHERE e.token_id = t.id ' +
      'AND e.deleted_at_ms IS NULL' + this.rangeFor('e', opts) + ') AS n ' +
      'FROM tokens t ORDER BY n DESC, t.created_at_ms ASC',
      this.rangeParams(opts)
    )).map(function (row) {
      return { id: row.id, label: row.label || '', events: Number(row.n) || 0 }
    })

    const nights = (await this.db.all(
      'SELECT night_date AS id, COUNT(*) AS n FROM events ' + clause +
      " AND night_date <> '' GROUP BY night_date ORDER BY night_date DESC LIMIT 400",
      params
    )).map(function (row) {
      return { id: row.id, events: Number(row.n) || 0 }
    })

    return {
      stations: stations,
      cameras: cameras,
      classes: classRows,
      showers: showerRows,
      tokens: tokenRows,
      nights: nights,
    }
  }

  rangeFor(alias, options) {
    const opts = options || {}
    let clause = ''
    if (opts.fromMs !== null && opts.fromMs !== undefined) clause += ' AND ' + alias + '.received_at_ms >= ?'
    if (opts.toMs !== null && opts.toMs !== undefined) clause += ' AND ' + alias + '.received_at_ms <= ?'
    if (opts.night) clause += ' AND ' + alias + '.night_date = ?'
    return clause
  }

  rangeParams(options) {
    const opts = options || {}
    const params = []
    if (opts.fromMs !== null && opts.fromMs !== undefined) params.push(Number(opts.fromMs))
    if (opts.toMs !== null && opts.toMs !== undefined) params.push(Number(opts.toMs))
    if (opts.night) params.push(String(opts.night))
    return params
  }

  async stats(options) {
    const opts = options || {}
    const where = buildWhere(Object.assign({}, opts, { deleted: 'active' }))
    const filteredSql = 'WITH filtered AS (SELECT event_id, is_test, station_id, station_name, ' +
      'camera_id, night_date, token_id, observed_at_ms FROM events ' + where.sql + ') '

    const summaryRow = await this.db.get(
      'SELECT COUNT(*) AS events, COALESCE(SUM(is_test), 0) AS test, ' +
      'COUNT(DISTINCT station_id) AS stations FROM events ' + where.sql,
      where.params
    )
    const summary = {
      events: summaryRow ? Number(summaryRow.events) || 0 : 0,
      test: summaryRow ? Number(summaryRow.test) || 0 : 0,
      stations: summaryRow ? Number(summaryRow.stations) || 0 : 0,
    }

    const mediaRows = await this.db.all(
      'SELECT kind, COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM event_media ' +
      'WHERE event_id IN (SELECT event_id FROM events ' + where.sql + ') GROUP BY kind',
      where.params
    )
    const media = {}
    for (const row of mediaRows) {
      media[row.kind] = { files: Number(row.n) || 0, bytes: Number(row.bytes) || 0 }
    }

    const groupBy = ['night', 'station', 'class', 'shower', 'token', 'media'].indexOf(opts.groupBy) !== -1
      ? opts.groupBy
      : 'night'
    let groups = []
    if (groupBy === 'night') {
      groups = await this.db.all(
        filteredSql + 'SELECT night_date AS group_key, COUNT(*) AS events, COALESCE(SUM(is_test), 0) AS test, ' +
        'COALESCE(SUM((SELECT COALESCE(SUM(m.size), 0) FROM event_media m WHERE m.event_id = filtered.event_id)), 0) AS media_bytes ' +
        'FROM filtered GROUP BY night_date ORDER BY night_date DESC LIMIT 400',
        where.params
      )
    } else if (groupBy === 'station') {
      groups = await this.db.all(
        filteredSql + 'SELECT station_id AS group_key, MAX(station_name) AS label, COUNT(*) AS events, ' +
        'COALESCE(SUM(is_test), 0) AS test, ' +
        'COALESCE(SUM((SELECT COALESCE(SUM(m.size), 0) FROM event_media m WHERE m.event_id = filtered.event_id)), 0) AS media_bytes ' +
        'FROM filtered GROUP BY station_id ORDER BY events DESC LIMIT 200',
        where.params
      )
    } else if (groupBy === 'class') {
      groups = await this.db.all(
        filteredSql + 'SELECT ec.class AS group_key, ec.class AS label, COUNT(*) AS events, ' +
        'COALESCE(SUM(filtered.is_test), 0) AS test, 0 AS media_bytes ' +
        'FROM filtered JOIN event_classes ec ON ec.event_id = filtered.event_id ' +
        'GROUP BY ec.class ORDER BY events DESC LIMIT 100',
        where.params
      )
    } else if (groupBy === 'shower') {
      groups = await this.db.all(
        filteredSql + 'SELECT es.designation AS group_key, MAX(es.name_cn) AS label, COUNT(*) AS events, ' +
        'COALESCE(SUM(filtered.is_test), 0) AS test, 0 AS media_bytes ' +
        'FROM filtered JOIN event_showers es ON es.event_id = filtered.event_id ' +
        'GROUP BY es.designation ORDER BY events DESC LIMIT 100',
        where.params
      )
    } else if (groupBy === 'token') {
      const tokenRows = await this.db.all(
        filteredSql + 'SELECT token_id AS group_key, COUNT(*) AS events, COALESCE(SUM(is_test), 0) AS test, ' +
        'COALESCE(SUM((SELECT COALESCE(SUM(m.size), 0) FROM event_media m WHERE m.event_id = filtered.event_id)), 0) AS media_bytes ' +
        'FROM filtered GROUP BY token_id ORDER BY events DESC',
        where.params
      )
      const labels = new Map()
      for (const token of await this.db.all('SELECT id, label FROM tokens')) {
        labels.set(token.id, token.label)
      }
      groups = tokenRows.map(function (row) {
        row.label = labels.get(row.group_key) || row.group_key || '未归属'
        return row
      })
    } else {
      groups = Object.keys(media).map(function (kind) {
        return {
          key: kind,
          label: kind,
          events: media[kind].files,
          test: 0,
          media_bytes: media[kind].bytes,
        }
      })
    }

    return {
      groupBy: groupBy,
      summary: summary,
      media: media,
      groups: groups.map(summarizeStatsRow),
    }
  }



  async save(payload) {
    const self = this
    return this.db.transaction(async function (tx) {
      await self.saveNoTx(tx, payload)
      return payload.row
    })
  }

  // 事务内版本，供 import 批量写入复用。
  async saveNoTx(tx, payload) {
    const row = payload.row
    const values = EVENT_COLUMNS.map(function (column) { return row[column] })
    const updates = EVENT_COLUMNS
      .filter(function (column) { return column !== 'event_id' && column !== 'first_received_at_ms' })
      .map(function (column) {
        if (column === 'token_id') return 'token_id = COALESCE(events.token_id, excluded.token_id)'
        if (column === 'last_token_id') return 'last_token_id = COALESCE(excluded.token_id, events.last_token_id)'
        return column + ' = excluded.' + column
      })
      .concat([
        'deleted_at_ms = NULL',
        'deleted_reason = NULL',
      ])

    if (tx.driver === 'mysql') {
      const mysqlUpdates = EVENT_COLUMNS
        .filter(function (column) { return column !== 'event_id' && column !== 'first_received_at_ms' })
        .map(function (column) {
          if (column === 'token_id') return 'token_id = COALESCE(token_id, VALUES(token_id))'
          if (column === 'last_token_id') return 'last_token_id = COALESCE(VALUES(token_id), last_token_id)'
          return column + ' = VALUES(' + column + ')'
        })
        .concat([
          'deleted_at_ms = NULL',
          'deleted_reason = NULL',
        ])
      await tx.run(
        'INSERT INTO events (' + EVENT_COLUMNS.join(', ') + ') VALUES (' +
        placeholders(EVENT_COLUMNS.length) + ') ON DUPLICATE KEY UPDATE ' +
        mysqlUpdates.join(', '),
        values
      )
    } else {
      await tx.run(
        'INSERT INTO events (' + EVENT_COLUMNS.join(', ') + ') VALUES (' +
        placeholders(EVENT_COLUMNS.length) + ') ON CONFLICT(event_id) DO UPDATE SET ' +
        updates.join(', '),
        values
      )
    }

    for (const revision of payload.revisions || []) {
      const revisionRow = revision.revision === undefined ? row.revision : revision.revision
      const revisionParams = [
        row.event_id,
        revisionRow,
        revision.body_hash || row.body_hash,
        revision.received_at_ms === undefined ? row.received_at_ms : revision.received_at_ms,
        revision.token_id || row.token_id || null,
        revision.payload === undefined ? null : revision.payload,
        revision.payload_available === false ? 0 : 1,
      ]
      if (tx.driver === 'mysql') {
        await tx.run(
          'INSERT INTO event_revisions ' +
          '(event_id, revision, body_hash, received_at_ms, token_id, payload, payload_available) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE ' +
          'body_hash = VALUES(body_hash), ' +
          'received_at_ms = VALUES(received_at_ms), ' +
          'token_id = COALESCE(VALUES(token_id), token_id), ' +
          'payload = COALESCE(VALUES(payload), payload), ' +
          'payload_available = GREATEST(payload_available, VALUES(payload_available))',
          revisionParams
        )
      } else {
        await tx.run(
          'INSERT INTO event_revisions ' +
          '(event_id, revision, body_hash, received_at_ms, token_id, payload, payload_available) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(event_id, revision) DO UPDATE SET ' +
          'body_hash = excluded.body_hash, ' +
          'received_at_ms = excluded.received_at_ms, ' +
          'token_id = COALESCE(excluded.token_id, event_revisions.token_id), ' +
          'payload = COALESCE(excluded.payload, event_revisions.payload), ' +
          'payload_available = MAX(event_revisions.payload_available, excluded.payload_available)',
          revisionParams
        )
      }
    }

    await tx.run('DELETE FROM event_classes WHERE event_id = ?', [row.event_id])
    for (const className of payload.classes || []) {
      await tx.run(
        tx.driver === 'mysql'
          ? 'INSERT IGNORE INTO event_classes (event_id, class) VALUES (?, ?)'
          : 'INSERT OR IGNORE INTO event_classes (event_id, class) VALUES (?, ?)',
        [row.event_id, className]
      )
    }

    await tx.run('DELETE FROM event_showers WHERE event_id = ?', [row.event_id])
    for (const shower of payload.showers || []) {
      await tx.run(
        tx.driver === 'mysql'
          ? 'INSERT IGNORE INTO event_showers (event_id, designation, iau_no, name_cn) VALUES (?, ?, ?, ?)'
          : 'INSERT OR IGNORE INTO event_showers (event_id, designation, iau_no, name_cn) VALUES (?, ?, ?, ?)',
        [row.event_id, shower.designation, shower.iau_no || null, shower.name_cn || null]
      )
    }

    if (payload.idempotency) {
      const entry = payload.idempotency
      const createdAt = Number(entry.createdAt || Date.now())
      const idempotencyParams = [
        entry.key,
        entry.hash,
        entry.eventId || row.event_id,
        entry.revision === undefined ? row.revision : entry.revision,
        JSON.stringify(entry.response || {}),
        createdAt,
        Number(entry.expiresAt || (createdAt + 7 * 24 * 60 * 60 * 1000)),
      ]
      if (tx.driver === 'mysql') {
        await tx.run(
          'INSERT INTO idempotency ' +
          '(idempotency_key, body_hash, event_id, revision, response, created_at_ms, expires_at_ms) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE ' +
          'body_hash = VALUES(body_hash), event_id = VALUES(event_id), revision = VALUES(revision), ' +
          'response = VALUES(response), created_at_ms = VALUES(created_at_ms), ' +
          'expires_at_ms = VALUES(expires_at_ms)',
          idempotencyParams
        )
      } else {
        await tx.run(
          'INSERT INTO idempotency ' +
          '(idempotency_key, body_hash, event_id, revision, response, created_at_ms, expires_at_ms) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(idempotency_key) DO UPDATE SET ' +
          'body_hash = excluded.body_hash, event_id = excluded.event_id, revision = excluded.revision, ' +
          'response = excluded.response, created_at_ms = excluded.created_at_ms, ' +
          'expires_at_ms = excluded.expires_at_ms',
          idempotencyParams
        )
      }
    }
  }

  async setMedia(eventId, kind, meta, options) {
    const self = this
    return this.db.transaction(async function (tx) {
      await self.setMediaNoTx(tx, eventId, kind, meta, options)
      return meta
    })
  }

  async setMediaNoTx(tx, eventId, kind, meta, options) {
    const touch = !options || options.touch !== false
    const uploadedAtMs = meta.uploaded_at_ms ||
      (meta.uploaded_at ? Date.parse(meta.uploaded_at) : Date.now())
    const localKey = meta.local_key || meta.file_key || meta.file || null
    const syncState = meta.sync_state || 'none'
    const syncTarget = meta.sync_target || null
    const params = [
      String(eventId),
      String(kind),
      meta.storage || 'local',
      meta.file_key || meta.file,
      Number(meta.size) || 0,
      meta.sha256 || null,
      meta.content_type || null,
      Number(uploadedAtMs) || Date.now(),
      localKey,
      syncState,
      syncTarget,
      Number(meta.sync_attempts) || 0,
      meta.sync_error || null,
      meta.synced_at_ms || null,
      meta.local_expires_at_ms || null,
    ]
    const columns = '(event_id, kind, storage, file_key, size, sha256, content_type, uploaded_at_ms, ' +
      'local_key, sync_state, sync_target, sync_attempts, sync_error, synced_at_ms, local_expires_at_ms)'
    if (tx.driver === 'mysql') {
      await tx.run(
        'INSERT INTO event_media ' + columns + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
        'ON DUPLICATE KEY UPDATE storage = VALUES(storage), file_key = VALUES(file_key), ' +
        'size = VALUES(size), sha256 = VALUES(sha256), content_type = VALUES(content_type), ' +
        'uploaded_at_ms = VALUES(uploaded_at_ms), local_key = VALUES(local_key), ' +
        'sync_state = VALUES(sync_state), sync_target = VALUES(sync_target), ' +
        'sync_attempts = VALUES(sync_attempts), sync_error = VALUES(sync_error), ' +
        'synced_at_ms = VALUES(synced_at_ms), local_expires_at_ms = VALUES(local_expires_at_ms)',
        params
      )
    } else {
      await tx.run(
        'INSERT INTO event_media ' + columns + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(event_id, kind) DO UPDATE SET ' +
        'storage = excluded.storage, file_key = excluded.file_key, size = excluded.size, ' +
        'sha256 = excluded.sha256, content_type = excluded.content_type, ' +
        'uploaded_at_ms = excluded.uploaded_at_ms, local_key = excluded.local_key, ' +
        'sync_state = excluded.sync_state, sync_target = excluded.sync_target, ' +
        'sync_attempts = excluded.sync_attempts, sync_error = excluded.sync_error, ' +
        'synced_at_ms = excluded.synced_at_ms, local_expires_at_ms = excluded.local_expires_at_ms',
        params
      )
    }

    // 同一 event/kind 重传时，旧的同步任务作废；需要时再插入新的。
    await tx.run('DELETE FROM media_sync_queue WHERE event_id = ? AND kind = ?',
      [String(eventId), String(kind)])
    if (options && options.sync && options.sync.targetProfile) {
      const now = Date.now()
      await tx.run(
        'INSERT INTO media_sync_queue ' +
        '(event_id, kind, target_profile, local_key, content_type, size, sha256, attempts, ' +
        'next_attempt_ms, last_error, created_at_ms, updated_at_ms) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?)',
        [
          String(eventId),
          String(kind),
          String(options.sync.targetProfile),
          localKey,
          meta.content_type || null,
          Number(meta.size) || 0,
          meta.sha256 || null,
          now,
          now,
        ]
      )
    }

    if (touch) {
      await tx.run('UPDATE events SET updated_at_ms = ? WHERE event_id = ?',
        [Date.now(), String(eventId)])
    }
  }

  async getMedia(eventId, kind) {
    const row = await this.db.get(
      'SELECT * FROM event_media WHERE event_id = ? AND kind = ?',
      [String(eventId), String(kind)]
    )
    return mediaMeta(row)
  }

  async mediaFor(eventIds) {
    if (!eventIds.length) return new Map()
    const rows = await this.db.all(
      'SELECT * FROM event_media WHERE event_id IN (' + placeholders(eventIds.length) + ')',
      eventIds
    )
    const result = new Map()
    for (const row of rows) {
      if (!result.has(row.event_id)) result.set(row.event_id, {})
      result.get(row.event_id)[row.kind] = mediaMeta(row)
    }
    return result
  }

  async dueSyncJobs(limit, maxAttempts) {
    return this.db.all(
      'SELECT * FROM media_sync_queue WHERE next_attempt_ms <= ? AND attempts < ? ' +
      'ORDER BY next_attempt_ms ASC, created_at_ms ASC LIMIT ?',
      [Date.now(), Math.max(1, Number(maxAttempts) || 10), Math.max(1, Number(limit) || 20)]
    )
  }

  async getSyncJob(eventId, kind) {
    return this.db.get(
      'SELECT * FROM media_sync_queue WHERE event_id = ? AND kind = ?',
      [String(eventId), String(kind)]
    )
  }

  async syncCounts() {
    const states = {}
    const rows = await this.db.all(
      'SELECT sync_state, COUNT(*) AS n FROM event_media GROUP BY sync_state'
    )
    for (const row of rows) states[row.sync_state || 'none'] = Number(row.n) || 0
    const queue = await this.db.get(
      'SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN next_attempt_ms <= ? THEN 1 ELSE 0 END), 0) AS due ' +
      'FROM media_sync_queue',
      [Date.now()]
    )
    const local = await this.db.get(
      'SELECT COALESCE(SUM(size), 0) AS bytes, COUNT(*) AS files FROM event_media WHERE local_key IS NOT NULL'
    )
    return {
      states: states,
      queue: {
        total: queue ? Number(queue.total) || 0 : 0,
        due: queue ? Number(queue.due) || 0 : 0,
      },
      localCache: {
        bytes: local ? Number(local.bytes) || 0 : 0,
        files: local ? Number(local.files) || 0 : 0,
      },
    }
  }

  async completeMediaSync(job, result) {
    const now = Date.now()
    const storage = result.storage || job.target_profile
    const fileKey = result.fileKey || result.file_key
    const localKey = result.localKey === undefined ? job.local_key : result.localKey
    const localExpiresAtMs = result.localExpiresAtMs === undefined
      ? null
      : result.localExpiresAtMs
    let applied = 0
    await this.db.transaction(async function (tx) {
      const result = await tx.run(
        'UPDATE event_media SET storage = ?, file_key = ?, local_key = ?, sync_state = ?, ' +
        'sync_target = ?, sync_attempts = ?, sync_error = NULL, synced_at_ms = ?, ' +
        'local_expires_at_ms = ? WHERE event_id = ? AND kind = ? AND sha256 = ?',
        [
          storage,
          fileKey,
          localKey,
          'synced',
          job.target_profile,
          Number(job.attempts) || 0,
          now,
          localExpiresAtMs,
          job.event_id,
          job.kind,
          job.sha256,
        ]
      )
      applied = Number(result && (result.changes !== undefined ? result.changes : result.affectedRows)) || 0
      await tx.run(
        'DELETE FROM media_sync_queue WHERE event_id = ? AND kind = ? AND target_profile = ? ' +
        'AND sha256 = ?',
        [job.event_id, job.kind, job.target_profile, job.sha256]
      )
    })
    return { applied: applied }
  }

  async failMediaSync(job, message, nextAttemptMs, maxAttempts) {
    const attempts = (Number(job.attempts) || 0) + 1
    const failed = attempts >= Math.max(1, Number(maxAttempts) || 10)
    const state = failed ? 'failed' : 'pending'
    const errorText = String(message || 'sync failed').slice(0, 500)
    await this.db.transaction(async function (tx) {
      await tx.run(
        'UPDATE event_media SET sync_state = ?, sync_attempts = ?, sync_error = ? ' +
        'WHERE event_id = ? AND kind = ? AND sha256 = ?',
        [state, attempts, errorText, job.event_id, job.kind, job.sha256]
      )
      if (failed) {
        await tx.run(
          'UPDATE media_sync_queue SET attempts = ?, last_error = ?, updated_at_ms = ? ' +
          'WHERE event_id = ? AND kind = ? AND target_profile = ? AND sha256 = ?',
          [attempts, errorText, Date.now(), job.event_id, job.kind, job.target_profile, job.sha256]
        )
      } else {
        await tx.run(
          'UPDATE media_sync_queue SET attempts = ?, next_attempt_ms = ?, last_error = ?, ' +
          'updated_at_ms = ? WHERE event_id = ? AND kind = ? AND target_profile = ? AND sha256 = ?',
          [attempts, nextAttemptMs, errorText, Date.now(), job.event_id, job.kind,
            job.target_profile, job.sha256]
        )
      }
    })
    return { attempts: attempts, failed: failed }
  }

  async retryMediaSync(eventId, kind) {
    const where = ["sync_state IN ('failed', 'pending')"]
    const params = []
    if (eventId) {
      where.push('event_id = ?')
      params.push(String(eventId))
    }
    if (kind) {
      where.push('kind = ?')
      params.push(String(kind))
    }
    const self = this
    let count = 0
    await this.db.transaction(async function (tx) {
      const rows = await tx.all(
        'SELECT event_id, kind FROM event_media WHERE ' + where.join(' AND '),
        params
      )
      for (const row of rows) {
        await tx.run(
          'UPDATE media_sync_queue SET attempts = 0, next_attempt_ms = 0, last_error = NULL, ' +
          'updated_at_ms = ? WHERE event_id = ? AND kind = ?',
          [Date.now(), row.event_id, row.kind]
        )
        await tx.run(
          'UPDATE event_media SET sync_state = ?, sync_error = NULL WHERE event_id = ? AND kind = ?',
          ['pending', row.event_id, row.kind]
        )
        count++
      }
    })
    return count
  }

  async listExpiredLocalCaches(limit) {
    return this.db.all(
      'SELECT event_id, kind, local_key, size FROM event_media ' +
      "WHERE sync_state = 'synced' AND local_key IS NOT NULL AND local_expires_at_ms IS NOT NULL " +
      'AND local_expires_at_ms <= ? LIMIT ?',
      [Date.now(), Math.max(1, Number(limit) || 500)]
    )
  }

  async countExpiredLocalCaches() {
    const row = await this.db.get(
      'SELECT COUNT(*) AS n FROM event_media ' +
      "WHERE sync_state = 'synced' AND local_key IS NOT NULL AND local_expires_at_ms IS NOT NULL " +
      'AND local_expires_at_ms <= ?',
      [Date.now()]
    )
    return row ? Number(row.n) || 0 : 0
  }

  async clearLocalKey(eventId, kind) {
    await this.db.run(
      'UPDATE event_media SET local_key = NULL, local_expires_at_ms = NULL ' +
      'WHERE event_id = ? AND kind = ?',
      [String(eventId), String(kind)]
    )
  }



  async count() {
    const row = await this.db.get('SELECT COUNT(*) AS n FROM events WHERE deleted_at_ms IS NULL')
    return row ? Number(row.n) || 0 : 0
  }

  async mediaCount() {
    const row = await this.db.get(
      'SELECT COUNT(*) AS n FROM event_media m JOIN events e ON e.event_id = m.event_id ' +
      'WHERE e.deleted_at_ms IS NULL'
    )
    return row ? Number(row.n) || 0 : 0
  }

  async mediaBytes() {
    const row = await this.db.get(
      'SELECT COALESCE(SUM(m.size), 0) AS n FROM event_media m JOIN events e ON e.event_id = m.event_id ' +
      'WHERE e.deleted_at_ms IS NULL'
    )
    return row ? Number(row.n) || 0 : 0
  }

  async updateMeta(eventId, patch) {
    const row = await this.db.get('SELECT * FROM events WHERE event_id = ?', [String(eventId)])
    if (!row) return null
    const pinned = patch.pinned === undefined ? Number(row.pinned) || 0 : (patch.pinned ? 1 : 0)
    const note = patch.note === undefined ? (row.note || null) : (patch.note || null)
    const text = searchText({
      event_id: row.event_id,
      session_id: row.session_id,
      station_id: row.station_id,
      station_name: row.station_name,
      camera_id: row.camera_id,
      note: note,
    })
    await this.db.run(
      'UPDATE events SET pinned = ?, note = ?, search_text = ?, updated_at_ms = ? WHERE event_id = ?',
      [pinned, note, text, Date.now(), String(eventId)]
    )
    return { pinned: !!pinned, note: note || '' }
  }

  async softDelete(eventIds, reason) {
    if (!eventIds.length) return 0
    let changed = 0
    const self = this
    await this.db.transaction(async function (tx) {
      const now = Date.now()
      for (const eventId of eventIds) {
        const result = await tx.run(
          'UPDATE events SET deleted_at_ms = ?, deleted_reason = ? WHERE event_id = ? AND deleted_at_ms IS NULL',
          [now, reason || 'manual', String(eventId)]
        )
        if (result && result.changes) changed += Number(result.changes)
      }
    })
    return changed
  }

  async restore(eventIds) {
    if (!eventIds.length) return 0
    let changed = 0
    await this.db.transaction(async function (tx) {
      for (const eventId of eventIds) {
        const result = await tx.run(
          'UPDATE events SET deleted_at_ms = NULL, deleted_reason = NULL WHERE event_id = ? AND deleted_at_ms IS NOT NULL',
          [String(eventId)]
        )
        if (result && result.changes) changed += Number(result.changes)
      }
    })
    return changed
  }

  async listTrashBefore(cutoffMs, limit) {
    return (await this.db.all(
      'SELECT event_id FROM events WHERE deleted_at_ms IS NOT NULL AND deleted_at_ms < ? ' +
      'ORDER BY deleted_at_ms ASC LIMIT ?',
      [Number(cutoffMs), Math.max(1, Number(limit) || 500)]
    )).map(function (row) { return row.event_id })
  }

  async listExpiredEvents(cutoffMs, limit) {
    return (await this.db.all(
      'SELECT event_id FROM events WHERE deleted_at_ms IS NULL AND pinned = 0 AND received_at_ms < ? ' +
      'ORDER BY received_at_ms ASC LIMIT ?',
      [Number(cutoffMs), Math.max(1, Number(limit) || 500)]
    )).map(function (row) { return row.event_id })
  }

  async listExpiredMedia(kind, cutoffMs, limit) {
    return this.db.all(
      'SELECT m.event_id, m.kind, m.storage, m.file_key, m.local_key, m.size FROM event_media m ' +
      'JOIN events e ON e.event_id = m.event_id ' +
      'WHERE e.deleted_at_ms IS NULL AND e.pinned = 0 AND m.kind = ? AND m.uploaded_at_ms < ? ' +
      'ORDER BY m.uploaded_at_ms ASC LIMIT ?',
      [String(kind), Number(cutoffMs), Math.max(1, Number(limit) || 500)]
    )
  }

  async countTrashBefore(cutoffMs) {
    const row = await this.db.get(
      'SELECT COUNT(*) AS n FROM events WHERE deleted_at_ms IS NOT NULL AND deleted_at_ms < ?',
      [Number(cutoffMs)]
    )
    return row ? Number(row.n) || 0 : 0
  }

  async countExpiredEvents(cutoffMs) {
    const row = await this.db.get(
      'SELECT COUNT(*) AS n FROM events WHERE deleted_at_ms IS NULL AND pinned = 0 AND received_at_ms < ?',
      [Number(cutoffMs)]
    )
    return row ? Number(row.n) || 0 : 0
  }

  async countExpiredMedia(kind, cutoffMs) {
    const row = await this.db.get(
      'SELECT COUNT(*) AS n FROM event_media m JOIN events e ON e.event_id = m.event_id ' +
      'WHERE e.deleted_at_ms IS NULL AND e.pinned = 0 AND m.kind = ? AND m.uploaded_at_ms < ?',
      [String(kind), Number(cutoffMs)]
    )
    return row ? Number(row.n) || 0 : 0
  }

  async deleteMediaRows(rows) {
    if (!rows.length) return []
    const removed = rows.map(function (row) {
      return {
        event_id: row.event_id,
        kind: row.kind,
        storage: row.storage || 'local',
        file_key: row.file_key,
        local_key: row.local_key || null,
        size: Number(row.size) || 0,
      }
    })
    await this.db.transaction(async function (tx) {
      for (const row of rows) {
        await tx.run('DELETE FROM event_media WHERE event_id = ? AND kind = ?',
          [row.event_id, row.kind])
      }
    })
    return removed
  }

  async mediaRowsForEvents(eventIds) {
    if (!eventIds.length) return []
    return this.db.all(
      'SELECT event_id, kind, storage, file_key, local_key, size FROM event_media ' +
      'WHERE event_id IN (' + placeholders(eventIds.length) + ')',
      eventIds
    )
  }

  async purgeEvents(eventIds) {
    if (!eventIds.length) return []
    const files = []
    await this.db.transaction(async function (tx) {
      const inClause = placeholders(eventIds.length)
      const media = await tx.all(
        'SELECT event_id, kind, storage, file_key, local_key, size FROM event_media ' +
        'WHERE event_id IN (' + inClause + ')',
        eventIds
      )
      for (const row of media) {
        files.push({
          event_id: row.event_id,
          kind: row.kind,
          storage: row.storage || 'local',
          file_key: row.file_key,
          local_key: row.local_key || null,
          size: Number(row.size) || 0,
        })
      }
      await tx.run('DELETE FROM event_media WHERE event_id IN (' + inClause + ')', eventIds)
      await tx.run('DELETE FROM event_revisions WHERE event_id IN (' + inClause + ')', eventIds)
      await tx.run('DELETE FROM event_classes WHERE event_id IN (' + inClause + ')', eventIds)
      await tx.run('DELETE FROM event_showers WHERE event_id IN (' + inClause + ')', eventIds)
      await tx.run('DELETE FROM media_sync_queue WHERE event_id IN (' + inClause + ')', eventIds)
      await tx.run('DELETE FROM events WHERE event_id IN (' + inClause + ')', eventIds)
    })
    return files
  }

  async trashedIds(eventIds) {
    if (!eventIds.length) return []
    return (await this.db.all(
      'SELECT event_id FROM events WHERE deleted_at_ms IS NOT NULL AND event_id IN (' +
      placeholders(eventIds.length) + ')',
      eventIds
    )).map(function (row) { return row.event_id })
  }

  async clearAll() {
    await this.db.transaction(async (tx) => {
      await tx.run('DELETE FROM event_showers')
      await tx.run('DELETE FROM event_classes')
      await tx.run('DELETE FROM event_media')
      await tx.run('DELETE FROM media_sync_queue')
      await tx.run('DELETE FROM event_revisions')
      await tx.run('DELETE FROM events')
      await tx.run('DELETE FROM idempotency')
    })
  }
}

module.exports = { EventsRepo, mediaMeta, placeholders }
