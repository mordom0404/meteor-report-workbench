import { api } from '../api.js'
import { esc, fmtBytes, fmtNum, icon, emptyState, qs } from '../util.js'

const GROUPS = [
  { id: 'night', label: '观测夜' },
  { id: 'station', label: '站点' },
  { id: 'class', label: '类别' },
  { id: 'shower', label: '流星雨' },
  { id: 'token', label: '上报来源' },
  { id: 'media', label: '媒体类型' },
]

const RANGES = [
  { id: '7', label: '近 7 天', days: 7 },
  { id: '30', label: '近 30 天', days: 30 },
  { id: '90', label: '近 90 天', days: 90 },
  { id: 'all', label: '全部时间', days: 0 },
]

function fromIso(days) {
  if (!days) return ''
  const date = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  return date.toISOString()
}

function filterLink(groupBy, key, from, to) {
  if (!key) return '#/events'
  if (groupBy === 'night') return '#/events' + qs({ night: key, test: 'include' })
  if (groupBy === 'station') return '#/events' + qs({ station: key, test: 'include' })
  if (groupBy === 'class') return '#/events' + qs({ class: key, test: 'include' })
  if (groupBy === 'shower') return '#/events' + qs({ shower: key, test: 'include' })
  if (groupBy === 'token') return '#/events' + qs({ token: key, test: 'include' })
  return '#/events'
}

function renderChart(data) {
  const groups = (data.groups || []).filter((group) => group.events > 0)
  if (!groups.length) return emptyState('这个范围内没有数据', '换一个时间范围，或先让 MMA 上报几条事件。', 'chart')
  const isMedia = data.groupBy === 'media'
  const max = Math.max(1, ...groups.map((group) => isMedia ? group.media_bytes : group.events))
  return `<div class="bar-chart">${groups.map((group) => {
    const value = isMedia ? group.media_bytes : group.events
    const width = Math.max(1.5, (value / max) * 100)
    const label = group.label || group.key || '未分类'
    return `<a class="bar-row" href="${esc(filterLink(data.groupBy, group.key, data.from, data.to))}" title="${esc(label)} · ${isMedia ? fmtBytes(value) : fmtNum(value) + ' 条'}">
      <span class="label">${esc(label)}</span>
      <span class="track"><span class="fill${data.groupBy === 'class' ? ' test' : ''}" style="width:${width}%"></span></span>
      <span class="value">${isMedia ? esc(fmtBytes(value)) : esc(fmtNum(value))}</span>
    </a>`
  }).join('')}</div>`
}

function renderStorageSplit(data) {
  const media = data.media || {}
  const kinds = [
    { key: 'preview', label: '预览图', color: 'var(--accent)' },
    { key: 'track_image', label: '轨迹图', color: 'var(--blue)' },
    { key: 'video', label: '视频', color: 'var(--amber)' },
  ]
  const total = kinds.reduce((sum, kind) => sum + ((media[kind.key] || {}).bytes || 0), 0)
  const segments = kinds.map((kind) => {
    const bytes = (media[kind.key] || {}).bytes || 0
    return `<span style="width:${total ? (bytes / total) * 100 : 0}%;background:${kind.color}" title="${esc(kind.label)} ${esc(fmtBytes(bytes))}"></span>`
  }).join('')
  return `<div class="storage-split-head"><strong>${esc(fmtBytes(total))}</strong><span class="faint" style="font-size:11px">媒体总占用</span></div>
    <div class="split-bar" aria-hidden="true">${segments}</div>
    <div class="storage-split-legend">
      ${kinds.map((kind) => {
        const info = media[kind.key] || { files: 0, bytes: 0 }
        return `<span><i style="background:${kind.color}"></i>${esc(kind.label)} · ${esc(fmtBytes(info.bytes))} · ${fmtNum(info.files)} 个文件</span>`
      }).join('')}
    </div>`
}

function renderTable(data) {
  const isMedia = data.groupBy === 'media'
  return `<div class="table-wrap">
    <table class="data">
      <thead><tr><th>${esc(GROUPS.find((group) => group.id === data.groupBy)?.label || '分组')}</th><th class="right">事件</th><th class="right">测试</th><th class="right">媒体占用</th></tr></thead>
      <tbody>${(data.groups || []).map((group) => `<tr>
        <td>${esc(group.label || group.key || '未分类')}</td>
        <td class="right">${isMedia ? esc(fmtNum(group.events)) + ' 个文件' : esc(fmtNum(group.events))}</td>
        <td class="right">${isMedia ? '—' : esc(fmtNum(group.test))}</td>
        <td class="right">${esc(fmtBytes(group.media_bytes))}</td>
      </tr>`).join('') || `<tr><td colspan="4">${emptyState('没有数据', '当前范围内没有事件。', 'chart')}</td></tr>`}</tbody>
    </table>
  </div>`
}

export async function render(root, context) {
  const params = context.params
  const groupBy = GROUPS.some((group) => group.id === params.get('groupBy')) ? params.get('groupBy') : 'night'
  const range = RANGES.some((item) => item.id === params.get('range')) ? params.get('range') : '30'
  const days = (RANGES.find((item) => item.id === range) || {}).days || 0
  const from = fromIso(days)

  root.innerHTML = `<div class="skeleton" style="height:240px"></div>`

  const data = await api.get('/api/stats', {
    groupBy: groupBy,
    test: 'include',
    from: from || undefined,
  }, context.signal)
  const system = context.system || await api.get('/api/system')
  const summary = data.summary || { events: 0, test: 0, stations: 0 }
  const real = Math.max(0, summary.events - summary.test)
  const mediaTotal = Object.values(data.media || {}).reduce((sum, item) => sum + (item.bytes || 0), 0)

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h1>统计</h1>
        <p class="lede">按观测夜、站点、类别、流星雨或上报来源汇总。点击条形可直接进入对应事件列表。</p>
      </div>
    </div>

    <div class="stats-controls">
      <div class="left">
        <label class="field"><span>分组</span>
          <select id="stats-group">${GROUPS.map((group) => `<option value="${group.id}"${group.id === groupBy ? ' selected' : ''}>${esc(group.label)}</option>`).join('')}</select>
        </label>
        <label class="field"><span>范围</span>
          <select id="stats-range">${RANGES.map((item) => `<option value="${item.id}"${item.id === range ? ' selected' : ''}>${esc(item.label)}</option>`).join('')}</select>
        </label>
      </div>
      <div class="right">
        <a class="btn ghost sm" href="#/events?test=include">${icon('list')}事件列表</a>
      </div>
    </div>

    <div class="stat-strip">
      <div class="stat-cell"><div class="k">事件</div><div class="v">${esc(fmtNum(summary.events))}</div></div>
      <div class="stat-cell"><div class="k">真实</div><div class="v">${esc(fmtNum(real))}</div></div>
      <div class="stat-cell"><div class="k">测试</div><div class="v">${esc(fmtNum(summary.test))}</div></div>
      <div class="stat-cell"><div class="k">站点</div><div class="v">${esc(fmtNum(summary.stations))}</div></div>
      <div class="stat-cell"><div class="k">媒体</div><div class="v">${esc(fmtBytes(mediaTotal))}<small> / ${esc(fmtBytes((system.media && system.media.quotaBytes) || 0))}</small></div></div>
    </div>

    <section class="panel" style="margin-top:16px">
      <div class="panel-head"><h2>${esc(GROUPS.find((group) => group.id === data.groupBy)?.label || '分布')}</h2><span class="meta">${esc(RANGES.find((item) => item.id === range)?.label || '')}</span></div>
      <div class="chart-panel">${renderChart(data)}</div>
    </section>

    <section class="panel storage-split-panel">
      <div class="panel-head"><h2>媒体构成</h2><span class="meta">按类型</span></div>
      <div class="panel-body">${renderStorageSplit(data)}</div>
    </section>

    <section class="panel stats-table">
      <div class="panel-head"><h2>明细</h2><span class="meta">${(data.groups || []).length} 组</span></div>
      ${renderTable(data)}
    </section>
  `

  const go = () => {
    const next = new URLSearchParams()
    next.set('groupBy', root.querySelector('#stats-group').value)
    next.set('range', root.querySelector('#stats-range').value)
    location.hash = '#/stats?' + next.toString()
  }
  root.querySelector('#stats-group').addEventListener('change', go)
  root.querySelector('#stats-range').addEventListener('change', go)
  context.setMeta(`${summary.events} 条 · ${RANGES.find((item) => item.id === range)?.label || ''}`)
}
