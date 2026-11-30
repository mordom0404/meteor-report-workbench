import { api } from '../api.js'
import {
  esc, fmtBytes, fmtNight, fmtNum, fmtTime, icon, relativeTime, badge, mediaIcons, emptyState,
} from '../util.js'

function nightParts(night) {
  const parts = String(night || '').split('-')
  return { year: parts[0] || '—', month: parts[1] || '—', day: parts[2] || '—' }
}

function renderBand(hourly, previous) {
  const buckets = Array.isArray(hourly) && hourly.length === 24
    ? hourly
    : Array.from({ length: 24 }, (_, hour) => ({ hour, real: 0, test: 0 }))
  const total = buckets.reduce((sum, bucket) => sum + (bucket.real || 0) + (bucket.test || 0), 0)
  if (!total) {
    const previousEvents = previous && previous.events ? previous.events : 0
    const note = previousEvents
      ? `本观测夜还没有收到事件；上一夜 ${previousEvents} 条，可在「事件」页按夜查阅。`
      : '本观测夜还没有收到事件；历史数据仍可在「事件」页按夜查阅。'
    return `<div class="night-empty">${icon('moon')}<span>${esc(note)}</span></div>`
  }
  const max = Math.max(1, ...buckets.map((bucket) => (bucket.real || 0) + (bucket.test || 0)))
  return `<div class="night-band" role="img" aria-label="按小时的事件分布">` +
    buckets.map((bucket, index) => {
      const real = Number(bucket.real) || 0
      const test = Number(bucket.test) || 0
      const total = real + test
      const realHeight = Math.round((real / max) * 88)
      const testHeight = Math.round((test / max) * 88)
      const showTick = index % 3 === 0
      return `<div class="hour${total ? '' : ' zero'}" title="${String(index).padStart(2, '0')}:00 · ${real} 真实 / ${test} 测试">
        ${test ? `<span class="bar test" style="height:${Math.max(2, testHeight)}%"></span>` : ''}
        ${real ? `<span class="bar" style="height:${Math.max(2, realHeight)}%"></span>` : ''}
        ${showTick ? `<span class="tick">${String(index).padStart(2, '0')}</span>` : ''}
      </div>`
    }).join('') + `</div>`
}

function renderRecent(events) {
  if (!events.length) {
    return emptyState('还没有收到事件', '在 MMA 的「流星上报 → 自定义平台」里填入接入信息，或从「渠道」页创建一个 Token。', 'moon')
  }
  return events.map((event) => {
    const hasPreview = (event.media || []).indexOf('preview') !== -1
    return `<a class="recent-row" href="#/events/${encodeURIComponent(event.id)}">
      ${hasPreview
        ? `<img class="thumb" src="/media/${encodeURIComponent(event.id)}/preview" alt="" loading="lazy" />`
        : `<span class="thumb-empty">${icon('image')}</span>`}
      <span class="body">
        <span class="id">${esc(event.id)}</span>
        <span class="where">${esc(event.station_id || '未知站点')}${event.camera_id ? ' · ' + esc(event.camera_id) : ''} · ${esc(event.classes && event.classes[0] || '—')}</span>
      </span>
      <span class="when">${esc(fmtTime(event.observed_at || event.received_at))} ${event.test ? badge('TEST', 'test', true) : ''}</span>
    </a>`
  }).join('')
}

function renderStorage(system, overview) {
  const media = overview.media || {}
  const kinds = [
    { key: 'preview', label: '预览图', color: 'var(--accent)' },
    { key: 'track_image', label: '轨迹图', color: 'var(--blue)' },
    { key: 'video', label: '视频', color: 'var(--amber)' },
  ]
  const total = kinds.reduce((sum, kind) => sum + (media[kind.key] ? media[kind.key].bytes : 0), 0)
  const quota = (system.media && system.media.quotaBytes) || 0
  const percent = quota > 0 ? Math.min(100, (total / quota) * 100) : 0
  const files = (system.media && system.media.files) || 0
  const segments = kinds.map((kind) => {
    const bytes = media[kind.key] ? media[kind.key].bytes : 0
    const width = total > 0 ? (bytes / total) * 100 : 0
    return `<span style="width:${width.toFixed(2)}%;background:${kind.color}" title="${esc(kind.label)} ${fmtBytes(bytes)}"></span>`
  }).join('')

  return `<section class="panel">
    <div class="panel-head">
      <h2>媒体存储</h2>
      <span class="meta">${fmtNum(files)} 个文件</span>
    </div>
    <div class="storage-body">
      <div class="storage-top">
        <strong>${esc(fmtBytes(total))}</strong>
        <span>${quota > 0 ? '配额 ' + esc(fmtBytes(quota)) + ' · ' + percent.toFixed(1) + '%' : '未设置配额'}</span>
      </div>
      <div class="split-bar" aria-hidden="true">${segments}</div>
      <div class="storage-kinds">
        ${kinds.map((kind) => {
          const info = media[kind.key] || { files: 0, bytes: 0 }
          return `<div class="storage-kind">
            <div class="k"><i style="background:${kind.color}"></i>${esc(kind.label)}</div>
            <div class="v">${esc(fmtBytes(info.bytes))}</div>
          </div>`
        }).join('')}
      </div>
    </div>
  </section>`
}

function renderSignals(system, overview) {
  const contract = overview.contract || {}
  const lastEvent = overview.recent && overview.recent[0]
  const signals = [
    { name: '数据库', value: system.database ? system.database.driver : '—', tone: 'ok' },
    { name: '契约', value: contract.apiVersion || '未加载', tone: contract.error ? 'warn' : 'ok' },
    { name: '有效 Token', value: String((overview.tokens && overview.tokens.active) || 0), tone: 'ok' },
    { name: '最近事件', value: lastEvent ? relativeTime(lastEvent.received_at) : '—' },
    { name: '保留策略', value: `图片 ${system.retention.imageDays} 天 / 视频 ${system.retention.videoDays} 天` },
    { name: '运行时长', value: system.server ? system.server.uptimeSec + ' s' : '—' },
  ]
  return `<section class="panel">
    <div class="panel-head"><h2>系统信号</h2><a class="meta" href="#/system">系统页 →</a></div>
    <div class="signal-list">
      ${signals.map((signal) => `<div class="signal-row">
        <span class="name">${esc(signal.name)}</span>
        <span class="value">${signal.tone === 'ok' ? `<span class="dot ok"></span> ` : signal.tone === 'warn' ? `<span class="dot warn"></span> ` : ''}${esc(signal.value)}</span>
      </div>`).join('')}
    </div>
  </section>`
}

function renderAlerts(alerts) {
  if (!alerts || !alerts.length) return ''
  return `<div class="alert-list">${alerts.map((alert) => `<div class="alert-item${alert.level === 'error' ? ' error' : ''}">
    ${icon(alert.level === 'error' ? 'alert' : 'alert')}
    <span>${esc(alert.message)}</span>
  </div>`).join('')}</div>`
}

export async function render(root, context) {
  root.innerHTML = `<div class="skeleton" style="height:180px"></div>`
  const overview = await api.get('/api/overview')
  const system = context.system || await api.get('/api/system')
  const night = nightParts(overview.currentNight)
  const recent = overview.recent || []
  const tonight = overview.tonight || { events: 0, test: 0, stations: 0 }
  const trueCount = Math.max(0, (tonight.events || 0) - (tonight.test || 0))
  const mediaBytes = (system.media && system.media.bytes) || 0
  const lastEvent = recent[0]
  const nightQuery = overview.currentNight

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h1>本观测夜 · ${esc(fmtNight(overview.currentNight))}</h1>
        <p class="lede">${esc(overview.timezone)} · ${overview.nightStartHour}:00 至次日 ${overview.nightStartHour}:00 · 共 ${esc(fmtNum(overview.total.events))} 条历史事件</p>
      </div>
      <div class="head-actions">
        <a class="btn ghost" href="#/events?night=${encodeURIComponent(nightQuery)}&test=include">${icon('list')}<span>本夜事件</span></a>
        <a class="btn primary" href="#/tokens">${icon('key')}<span>分发 Token</span></a>
      </div>
    </div>

    <section class="panel night-panel">
      <div class="night-summary">
        <div>
          <div class="night-date"><span class="month">${esc(night.year)}</span>${esc(night.month)}.${esc(night.day)}</div>
        </div>
        <div class="night-metrics">
          <div class="night-metric"><div class="k">事件</div><div class="v">${esc(fmtNum(tonight.events))}</div><div class="hint">本观测夜</div></div>
          <div class="night-metric"><div class="k">真实</div><div class="v">${esc(fmtNum(trueCount))}</div><div class="hint">排除 TEST</div></div>
          <div class="night-metric"><div class="k">测试</div><div class="v">${esc(fmtNum(tonight.test))}</div><div class="hint">MMA test 标记</div></div>
          <div class="night-metric"><div class="k">站点</div><div class="v">${esc(fmtNum(tonight.stations))}</div><div class="hint">本夜有上报</div></div>
          <div class="night-metric"><div class="k">媒体</div><div class="v">${esc(fmtBytes(mediaBytes))}</div><div class="hint">累计占用</div></div>
        </div>
      </div>
      <div class="night-band-wrap">
        ${tonight.events > 0 ? `<div class="night-band-head">
          <span>本夜事件分布 · 按观测时间</span>
          <span class="band-legend"><span><i></i>真实</span><span><i class="test"></i>测试</span></span>
        </div>` : ''}
        ${renderBand(overview.hourly, overview.previous)}
        ${tonight.events > 0 ? `<div class="band-foot"><span>${overview.nightStartHour}:00</span><span>${overview.nightStartHour}:00 次日</span></div>` : ''}
      </div>
    </section>

    ${renderAlerts(overview.alerts)}

    <div class="overview-grid">
      <section class="panel">
        <div class="panel-head"><h2>最近事件</h2><a class="meta" href="#/events?test=include">查看全部 →</a></div>
        <div class="recent-list">${renderRecent(recent.slice(0, 7))}</div>
      </section>
      <div style="display:flex;flex-direction:column;gap:16px">
        ${renderStorage(system, overview)}
        ${renderSignals(system, overview)}
      </div>
    </div>
  `

  context.setMeta(
    lastEvent ? `最近 ${relativeTime(lastEvent.received_at)}` : '等待第一条上报'
  )
}
