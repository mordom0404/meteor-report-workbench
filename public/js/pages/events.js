import { api } from '../api.js'
import {
  esc, fmtNum, fmtTime, fmtDateTime, icon, badge, mediaIcons, emptyState, debounce, toast,
  confirmDialog,
} from '../util.js'

function option(value, label, selected) {
  return `<option value="${esc(value)}"${String(value) === String(selected) ? ' selected' : ''}>${esc(label)}</option>`
}

function readState(params) {
  return {
    q: params.get('q') || '',
    night: params.get('night') || '',
    station: params.get('station') || '',
    camera: params.get('camera') || '',
    className: params.get('class') || '',
    shower: params.get('shower') || '',
    token: params.get('token') || '',
    test: params.get('test') || 'exclude',
    media: params.get('media') || '',
    issue: params.get('issue') || '',
    deleted: params.get('deleted') || 'active',
  }
}

function toQuery(state, extra) {
  const query = Object.assign({}, state, extra || {})
  if (query.className) {
    query.class = query.className
    delete query.className
  }
  return query
}

function renderOptions(list, selected, emptyLabel, labelFn) {
  return option('', emptyLabel || '全部', selected) +
    (list || []).map((item) => option(item.id, labelFn ? labelFn(item) : item.id, selected)).join('')
}

function renderRow(event, tokenLabels, trash) {
  const hasPreview = (event.media || []).indexOf('preview') !== -1
  const tokenLabel = (event.token_id && tokenLabels.get(event.token_id)) || event.token_id || '—'
  const flags = []
  if (event.unknown_fields && event.unknown_fields.length) flags.push(badge('未知字段 ' + event.unknown_fields.length, 'warn'))
  if (event.key_format_ok === false) flags.push(badge('key 格式', 'warn'))
  const actions = trash
    ? `<div class="event-row-actions">
        <button class="icon-btn" data-restore="${esc(event.id)}" title="恢复">${icon('refresh')}</button>
        <button class="icon-btn" data-purge="${esc(event.id)}" title="彻底删除">${icon('trash')}</button>
      </div>`
    : `<div class="event-row-actions"><a class="icon-btn" href="#/events/${encodeURIComponent(event.id)}" title="打开详情">${icon('chevron')}</a></div>`

  return `<tr class="clickable" data-open="${esc(event.id)}">
    <td>
      ${hasPreview
        ? `<img class="mini-preview" src="/media/${encodeURIComponent(event.id)}/preview" alt="" loading="lazy" />`
        : `<span class="thumb-empty">${icon('image')}</span>`}
    </td>
    <td>
      <div class="id" title="${esc(event.id)}">${esc(event.id)}</div>
      <span class="sub">${esc(event.session_id || event.mode || '—')} · r${esc(event.revision)}</span>
      <span class="sub mobile-station">${esc(event.station_id || '未知站点')} · ${esc(event.camera_id || '—')}</span>
    </td>
    <td>
      <div class="event-time">${esc(fmtTime(event.observed_at || event.received_at))}<small>${esc(fmtDateTime(event.received_at).slice(5, 10))}</small></div>
    </td>
    <td class="event-station">
      <span class="name">${esc(event.station_name || event.station_id || '未知站点')}</span>
      <span class="sub">${esc(event.camera_id || '—')}</span>
    </td>
    <td class="event-targets"><strong>${esc(fmtNum(event.target_count))}</strong> 目标${event.primary_shower ? ` · ${esc(event.primary_shower)}` : ''}</td>
    <td>${mediaIcons(event.media || [])}</td>
    <td>${event.test ? badge('TEST', 'test', true) : badge('真实', 'real', true)}</td>
    <td class="truncate" style="max-width:130px" title="${esc(tokenLabel)}">${esc(tokenLabel)}</td>
    <td>${flags.join(' ')}</td>
    <td>${actions}</td>
  </tr>`
}

export async function render(root, context) {
  const state = readState(context.params)
  const tokenLabels = new Map()
  let items = []
  let nextCursor = null
  let total = 0
  let loading = false
  let disposed = false
  const signal = context.signal

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h1>事件</h1>
        <p class="lede">按观测夜、站点、类别与来源查阅上报记录。打开详情可看原始 payload、修订历史和媒体。</p>
      </div>
      <div class="head-actions">
        <a class="btn ghost" href="#/system">${icon('gear')}<span>系统</span></a>
      </div>
    </div>
    <section class="panel filter-panel">
      <form class="filter-grid" id="filter-form">
        <label class="field search-field">
          <span>搜索</span>
          <input name="q" type="search" value="${esc(state.q)}" placeholder="事件 ID、会话、站点、相机、备注…" autocomplete="off" />
        </label>
        <label class="field">
          <span>观测夜</span>
          <select name="night" id="filter-night">${renderOptions([], state.night, '全部夜晚')}</select>
        </label>
        <label class="field">
          <span>站点</span>
          <select name="station" id="filter-station">${renderOptions([], state.station, '全部站点')}</select>
        </label>
        <label class="field">
          <span>相机</span>
          <select name="camera" id="filter-camera">${renderOptions([], state.camera, '全部相机')}</select>
        </label>
        <label class="field">
          <span>类别</span>
          <select name="class" id="filter-class">${renderOptions([], state.className, '全部类别')}</select>
        </label>
        <label class="field">
          <span>流星雨</span>
          <select name="shower" id="filter-shower">${renderOptions([], state.shower, '全部流星雨')}</select>
        </label>
        <label class="field">
          <span>上报来源</span>
          <select name="token" id="filter-token">${renderOptions([], state.token, '全部 Token')}</select>
        </label>
        <label class="field">
          <span>测试事件</span>
          <select name="test">
            ${option('exclude', '排除测试', state.test)}
            ${option('include', '包含测试', state.test)}
            ${option('only', '只看测试', state.test)}
          </select>
        </label>
        <label class="field">
          <span>媒体</span>
          <select name="media">
            ${option('', '全部', state.media)}
            ${option('any', '有媒体', state.media)}
            ${option('none', '无媒体', state.media)}
            ${option('preview', '有预览图', state.media)}
            ${option('video', '有视频', state.media)}
          </select>
        </label>
        <label class="field">
          <span>质量</span>
          <select name="issue">
            ${option('', '全部', state.issue)}
            ${option('unknown', '未知字段', state.issue)}
            ${option('key_format', 'key 格式异常', state.issue)}
            ${option('no_media', '缺少媒体', state.issue)}
          </select>
        </label>
      </form>
      <div class="filter-foot">
        <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
          <label class="filter-inline">
            <span>范围</span>
            <select id="filter-deleted">
              ${option('active', '活跃事件', state.deleted)}
              ${option('trash', '回收站', state.deleted)}
              ${option('all', '全部', state.deleted)}
            </select>
          </label>
          <div class="filter-chips" id="filter-chips"></div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <button class="btn ghost sm" id="btn-reset" type="button">重置</button>
          <button class="btn ghost sm" id="btn-export-csv" type="button">${icon('download')}CSV</button>
          <button class="btn ghost sm" id="btn-export-jsonl" type="button">${icon('download')}JSONL</button>
        </div>
      </div>
    </section>
    <section class="panel table-panel">
      <div class="table-wrap">
        <table class="data events-table">
          <thead>
            <tr><th></th><th>事件</th><th>时间</th><th>站点 / 相机</th><th>目标</th><th>媒体</th><th>类型</th><th>来源</th><th>质量</th><th></th></tr>
          </thead>
          <tbody id="events-body"><tr><td colspan="10">${emptyState('正在加载', '从数据库读取事件…', 'clock')}</td></tr></tbody>
        </table>
      </div>
      <div class="pager">
        <span class="count" id="event-count">—</span>
        <button class="btn ghost sm" id="btn-more" type="button" hidden>加载更多</button>
      </div>
    </section>
  `

  const form = root.querySelector('#filter-form')
  const body = root.querySelector('#events-body')
  const chips = root.querySelector('#filter-chips')
  const count = root.querySelector('#event-count')
  const more = root.querySelector('#btn-more')
  const nightSelect = root.querySelector('#filter-night')
  const stationSelect = root.querySelector('#filter-station')
  const cameraSelect = root.querySelector('#filter-camera')
  const classSelect = root.querySelector('#filter-class')
  const showerSelect = root.querySelector('#filter-shower')
  const tokenSelect = root.querySelector('#filter-token')
  const deletedSelect = root.querySelector('#filter-deleted')

  function updateFormFromState() {
    for (const key of Object.keys(state)) {
      if (key === 'deleted') continue
      const field = form.elements.namedItem(key === 'className' ? 'class' : key)
      if (field) field.value = state[key]
    }
    if (deletedSelect) deletedSelect.value = state.deleted
  }

  function activeChips() {
    const labels = [
      ['q', state.q ? '搜索：' + state.q : ''],
      ['night', state.night ? '夜：' + state.night : ''],
      ['station', state.station ? '站点：' + state.station : ''],
      ['camera', state.camera ? '相机：' + state.camera : ''],
      ['className', state.className ? '类别：' + state.className : ''],
      ['shower', state.shower ? '流星雨：' + state.shower : ''],
      ['token', state.token ? '来源：' + ((tokenLabels.get(state.token) || state.token)) : ''],
      ['test', state.test === 'only' ? '只看测试' : state.test === 'include' ? '包含测试' : ''],
      ['media', state.media ? '媒体：' + state.media : ''],
      ['issue', state.issue ? '质量：' + state.issue : ''],
      ['deleted', state.deleted !== 'active' ? (state.deleted === 'trash' ? '回收站' : '全部范围') : ''],
    ].filter((item) => item[1])
    chips.innerHTML = labels.map(([key, label]) =>
      `<span class="chip">${esc(label)}<button type="button" data-clear="${esc(key)}" aria-label="移除筛选">${icon('close')}</button></span>`
    ).join('') || '<span class="faint" style="font-size:11px">未设置筛选</span>'
  }

  function syncUrl() {
    const query = new URLSearchParams()
    Object.keys(state).forEach((key) => {
      if (key === 'className') return
      if (state[key] && state[key] !== 'exclude' && state[key] !== 'active') query.set(key, state[key])
      if (key === 'test' && state[key] !== 'exclude') query.set(key, state[key])
      if (key === 'deleted' && state[key] !== 'active') query.set(key, state[key])
    })
    if (state.className) query.set('class', state.className)
    const hash = '#/events' + (query.toString() ? '?' + query.toString() : '')
    history.replaceState(null, '', hash)
  }

  function reset(falseOnly) {
    state.q = ''
    state.night = ''
    state.station = ''
    state.camera = ''
    state.className = ''
    state.shower = ''
    state.token = ''
    state.test = 'exclude'
    state.media = ''
    state.issue = ''
    state.deleted = 'active'
    if (!falseOnly) {
      updateFormFromState()
      syncUrl()
      reload()
    }
  }

  async function loadFacets() {
    try {
      const facets = await api.get('/api/facets', {}, signal)
      nightSelect.innerHTML = renderOptions(facets.nights, state.night, '全部夜晚',
        (item) => item.id + ' · ' + item.events + ' 条')
      stationSelect.innerHTML = renderOptions(facets.stations, state.station, '全部站点',
        (item) => (item.name || item.id) + ' · ' + item.events)
      cameraSelect.innerHTML = renderOptions(facets.cameras, state.camera, '全部相机',
        (item) => item.id + (item.station_id ? ' · ' + item.station_id : ''))
      classSelect.innerHTML = renderOptions(facets.classes, state.className, '全部类别',
        (item) => item.id + ' · ' + item.events)
      showerSelect.innerHTML = renderOptions(facets.showers, state.shower, '全部流星雨',
        (item) => (item.name ? item.name + ' / ' : '') + item.id)
      tokenSelect.innerHTML = renderOptions(facets.tokens, state.token, '全部 Token',
        (item) => (item.label || item.id) + ' · ' + item.events)
      for (const token of facets.tokens || []) tokenLabels.set(token.id, token.label || token.id)
      updateFormFromState()
      activeChips()
    } catch (error) {
      if (error.name !== 'AbortError') console.warn(error)
    }
  }

  async function fetchPage(cursor) {
    return api.get('/api/events', toQuery(state, {
      limit: 50,
      sort: 'received_at',
      order: 'desc',
      cursor: cursor || undefined,
    }), signal)
  }

  async function reload() {
    if (loading) return
    loading = true
    items = []
    nextCursor = null
    body.innerHTML = `<tr><td colspan="10">${emptyState('正在加载', '从数据库读取事件…', 'clock')}</td></tr>`
    try {
      const page = await fetchPage(null)
      items = page.items || []
      nextCursor = page.nextCursor
      total = page.total || 0
      renderRows()
    } catch (error) {
      if (error.name === 'AbortError') return
      body.innerHTML = `<tr><td colspan="10">${emptyState('加载失败', error.message || '请稍后重试', 'alert')}</td></tr>`
    } finally {
      loading = false
    }
  }

  function renderRows() {
    if (!items.length) {
      body.innerHTML = `<tr><td colspan="10">${emptyState(
        state.deleted === 'trash' ? '回收站是空的' : '没有符合条件的事件',
        state.deleted === 'trash' ? '被删除的事件会在这里保留一段时间，可恢复或彻底删除。' : '换一个观测夜或清除筛选条件再试。',
        'moon')}</td></tr>`
    } else {
      body.innerHTML = items.map((event) => renderRow(event, tokenLabels, state.deleted === 'trash')).join('')
    }
    count.textContent = `已显示 ${items.length} 条 · 共 ${total} 条`
    more.hidden = !nextCursor
    activeChips()
    bindRows()
  }

  function bindRows() {
    body.querySelectorAll('[data-open]').forEach((row) => {
      row.addEventListener('click', (event) => {
        if (event.target.closest('button, a')) return
        location.hash = '#/events/' + encodeURIComponent(row.getAttribute('data-open'))
      })
    })
    body.querySelectorAll('[data-restore]').forEach((button) => {
      button.addEventListener('click', async (event) => {
        event.stopPropagation()
        const id = button.getAttribute('data-restore')
        try {
          await api.post('/api/events/restore', { ids: [id] })
          toast('事件已恢复', 'ok')
          reload()
        } catch (error) {
          toast(error.message, 'error')
        }
      })
    })
    body.querySelectorAll('[data-purge]').forEach((button) => {
      button.addEventListener('click', async (event) => {
        event.stopPropagation()
        const id = button.getAttribute('data-purge')
        const ok = await confirmDialog({
          title: '彻底删除事件',
          message: '事件 ' + id + ' 及其媒体文件将被永久删除，无法恢复。',
          confirmLabel: '彻底删除',
          danger: true,
        })
        if (!ok) return
        try {
          await api.post('/api/events/purge', { ids: [id] })
          toast('已彻底删除', 'ok')
          reload()
        } catch (error) {
          toast(error.message, 'error')
        }
      })
    })
  }

  async function loadMore() {
    if (!nextCursor || loading) return
    loading = true
    more.disabled = true
    try {
      const page = await fetchPage(nextCursor)
      items = items.concat(page.items || [])
      nextCursor = page.nextCursor
      total = page.total || total
      renderRows()
    } catch (error) {
      toast(error.message, 'error')
    } finally {
      loading = false
      more.disabled = false
    }
  }

  form.addEventListener('change', () => {
    const formData = new FormData(form)
    state.q = String(formData.get('q') || '').trim()
    state.night = String(formData.get('night') || '')
    state.station = String(formData.get('station') || '')
    state.camera = String(formData.get('camera') || '')
    state.className = String(formData.get('class') || '')
    state.shower = String(formData.get('shower') || '')
    state.token = String(formData.get('token') || '')
    state.test = String(formData.get('test') || 'exclude')
    state.media = String(formData.get('media') || '')
    state.issue = String(formData.get('issue') || '')
    syncUrl()
    reload()
  })

  deletedSelect.addEventListener('change', () => {
    state.deleted = deletedSelect.value || 'active'
    syncUrl()
    reload()
  })

  form.elements.q.addEventListener('input', debounce(() => {
    state.q = form.elements.q.value.trim()
    syncUrl()
    reload()
  }, 280))

  form.addEventListener('submit', (event) => event.preventDefault())

  chips.addEventListener('click', (event) => {
    const button = event.target.closest('[data-clear]')
    if (!button) return
    const key = button.getAttribute('data-clear')
    if (key === 'className') state.className = ''
    else if (key === 'test') state.test = 'exclude'
    else if (key === 'deleted') state.deleted = 'active'
    else state[key] = ''
    updateFormFromState()
    syncUrl()
    reload()
  })

  root.querySelector('#btn-reset').addEventListener('click', () => reset(false))
  more.addEventListener('click', loadMore)
  root.querySelector('#btn-export-csv').addEventListener('click', () => {
    const query = new URLSearchParams(toQuery(state, { format: 'csv' }))
    location.href = '/api/export/events?' + query.toString()
  })
  root.querySelector('#btn-export-jsonl').addEventListener('click', () => {
    const query = new URLSearchParams(toQuery(state, { format: 'jsonl' }))
    location.href = '/api/export/events?' + query.toString()
  })

  updateFormFromState()
  await loadFacets()
  await reload()
  context.setMeta(`${total || 0} 条匹配`)

  return () => {
    disposed = true
  }
}
