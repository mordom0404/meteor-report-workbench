import { api } from '../api.js'
import {
  esc, fmtBytes, fmtDateTime, fmtNum, fmtTime, icon, badge, mediaIcons, emptyState, toast,
  confirmDialog, copyText,
} from '../util.js'

function mediaUrl(id, kind) {
  return '/media/' + encodeURIComponent(id) + '/' + encodeURIComponent(kind)
}

function mediaSize(meta) {
  return meta && meta.size ? fmtBytes(meta.size) : '—'
}

function mediaSyncBadge(meta) {
  if (!meta) return ''
  if (meta.sync_state === 'failed') return badge('同步失败', 'error', true)
  if (meta.sync_state === 'pending') return badge('同步中', 'warn', true)
  if (meta.storage && meta.storage !== 'local') return badge('已同步', 'real', true)
  return badge('本地', 'muted')
}

function renderMediaStage(record, activeKind) {
  const media = record.media || {}
  const kinds = ['preview', 'track_image', 'video'].filter((kind) => media[kind])
  if (!kinds.length) {
    return `<div class="media-stage">${emptyState('这条事件没有媒体', 'MMA 可能只提交了事件 JSON，或媒体上传失败。', 'image')}</div>`
  }
  const kind = kinds.indexOf(activeKind) !== -1 ? activeKind : kinds[0]
  const meta = media[kind]
  const url = mediaUrl(record.event.event_id, kind)
  let content
  if (kind === 'video') {
    content = `<video controls preload="metadata" src="${esc(url)}"></video>`
  } else {
    content = `<img src="${esc(url)}" alt="${esc(kind)}" />`
  }
  return `<div class="media-stage">${content}</div>
    <div class="media-toolbar">
      <div class="tabs" role="tablist">
        ${kinds.map((item) => `<button type="button" data-media-tab="${esc(item)}" class="${item === kind ? 'active' : ''}">${
          item === 'preview' ? '预览图' : item === 'track_image' ? '轨迹图' : '视频'
        }</button>`).join('')}
      </div>
      <span class="media-meta">${esc(mediaSize(meta))} · ${esc((meta.content_type || '').replace('image/', '').replace('video/', ''))}</span>
      <span class="media-sync">${mediaSyncBadge(meta)}</span>
    </div>`
}

function renderMeta(record, tokenLabel) {
  const event = record.event || {}
  const summary = record.summary || {}
  const rows = [
    ['站点', event.site ? (event.site.name || event.site.station_id || '—') : '—'],
    ['站点 ID', event.site ? event.site.station_id || '—' : '—'],
    ['相机', event.camera ? event.camera.camera_id || '—' : '—'],
    ['观测时间', fmtDateTime(event.observed_at)],
    ['接收时间', fmtDateTime(record.received_at || summary.received_at)],
    ['会话', event.session_id || '—'],
    ['模式', event.source ? event.source.mode || '—' : '—'],
    ['MMA 版本', event.source ? event.source.version || '—' : '—'],
    ['来源 Token', tokenLabel || record.token_id || '—'],
    ['修订', 'r' + (record.revision || 1)],
    ['未知字段', (record.unknown_fields || []).length ? (record.unknown_fields || []).join(', ') : '无'],
  ]
  return rows.map(([key, value]) => `<dt>${esc(key)}</dt><dd>${esc(value)}</dd>`).join('')
}

function renderRevisions(record) {
  const history = record.history || []
  if (!history.length) return emptyState('没有修订记录', '这条事件只接收过一次。', 'clock')
  return `<div class="revision-list">${history.slice().reverse().map((revision) => {
    const current = Number(revision.revision) === Number(record.revision)
    return `<div class="revision-item${current ? ' current' : ''}">
      <span class="revision-dot"></span>
      <div>
        <div class="revision-main">
          <span class="label">r${esc(revision.revision)} ${current ? badge('当前', 'accent') : ''}</span>
          <span class="time">${esc(fmtDateTime(revision.received_at))}</span>
        </div>
        <div class="revision-sub">${esc(revision.body_hash || '')}</div>
        ${revision.payload_available
          ? `<button class="btn ghost sm" style="margin-top:7px" data-revision="${esc(revision.revision)}">${icon('chevron')}查看 payload</button>`
          : `<span class="faint" style="font-size:10px">v0.1 旧数据未保留 payload</span>`}
      </div>
    </div>`
  }).join('')}</div>
  <div id="revision-payload" style="padding:0 18px 18px"></div>`
}

function renderRequests(requests) {
  if (!requests.length) return emptyState('没有相关请求', '这条事件的请求日志可能已过期，或还没有上传媒体。', 'clock')
  return `<div class="requests-list">${requests.map((item) => `<div class="request-row">
    <span class="muted">${esc(fmtDateTime(item.at))}</span>
    <span class="method">${esc(item.method)}</span>
    <span class="path" title="${esc(item.path)}">${esc(item.path)}</span>
    <span class="status ${item.status < 400 ? 'ok' : 'bad'}">${esc(item.status)}</span>
  </div>`).join('')}</div>`
}

export async function render(root, context) {
  const id = context.id || context.params.get('id')
  root.innerHTML = `<div class="skeleton" style="height:260px"></div>`

  let detail
  let tokens = { tokens: [] }
  let logs = { items: [] }
  try {
    [detail, tokens, logs] = await Promise.all([
      api.get('/api/events/' + encodeURIComponent(id), {}, context.signal),
      api.get('/api/tokens', {}, context.signal).catch(() => ({ tokens: [] })),
      api.get('/api/logs', { eventId: id, limit: 8 }, context.signal).catch(() => ({ items: [] })),
    ])
  } catch (error) {
    if (error.name === 'AbortError') return
    root.innerHTML = `<div class="detail-back"><a href="#/events">${icon('arrow-left')}返回事件</a></div>
      <section class="panel">${emptyState('事件不存在或加载失败', error.message || '请检查事件 ID', 'alert')}</section>`
    return
  }

  const record = detail
  const event = record.event || {}
  const summary = record.summary || {}
  const tokenMap = new Map((tokens.tokens || []).map((token) => [token.id, token.label]))
  const tokenLabel = (record.token_id && tokenMap.get(record.token_id)) || ''
  const mediaKinds = Object.keys(record.media || {})
  const activeKind = mediaKinds.indexOf('preview') !== -1 ? 'preview'
    : mediaKinds.indexOf('track_image') !== -1 ? 'track_image'
      : mediaKinds[0] || ''
  const classNames = summary.classes || []
  const pinned = !!record.pinned
  const jsonText = JSON.stringify(event, null, 2)

  root.innerHTML = `
    <a class="detail-back" href="#/events">${icon('arrow-left')}返回事件</a>
    <div class="detail-head">
      <div class="detail-title">
        <h1>${esc(event.event_id || id)}</h1>
        <div class="detail-badges">
          ${summary.test ? badge('TEST', 'test', true) : badge('真实事件', 'real', true)}
          ${badge('r' + (record.revision || 1), 'accent')}
          ${classNames.map((name) => badge(name, 'muted')).join('')}
          ${summary.primary_shower ? badge('流星雨 ' + summary.primary_shower, 'muted') : ''}
          ${pinned ? badge('已收藏', 'warn') : ''}
          ${record.key_format_ok === false ? badge('key 格式异常', 'warn') : ''}
        </div>
      </div>
      <div class="detail-actions">
        <button class="btn ghost" id="btn-pin">${icon('pin')}${pinned ? '取消收藏' : '收藏'}</button>
        <a class="btn ghost" href="/api/export/events/${encodeURIComponent(id)}.zip">${icon('download')}导出 ZIP</a>
        <button class="btn danger" id="btn-delete">${icon('trash')}删除</button>
      </div>
    </div>

    <div class="detail-grid">
      <section class="panel media-panel" id="media-panel">
        ${renderMediaStage(record, activeKind)}
      </section>
      <div class="detail-side">
        <section class="panel">
          <div class="panel-head"><h2>事件概要</h2><span class="meta">${esc(fmtTime(record.received_at || summary.received_at))} 接收</span></div>
          <div class="panel-body">
            <dl class="kv">${renderMeta(record, tokenLabel)}</dl>
          </div>
          <div class="panel-body" style="padding-top:0">
            <div class="note-box">
              <label class="field"><span>管理员备注</span><textarea id="note-input" maxlength="2000" placeholder="记录现场情况、复核结论或后续动作…">${esc(record.note || '')}</textarea></label>
              <div style="display:flex;justify-content:flex-end"><button class="btn ghost sm" id="btn-save-note">保存备注</button></div>
            </div>
          </div>
        </section>
        <section class="panel">
          <div class="panel-head"><h2>修订历史</h2><span class="meta">${(record.history || []).length} 个版本</span></div>
          ${renderRevisions(record)}
        </section>
      </div>
    </div>

    <section class="panel detail-tabs-panel">
      <div class="detail-tabs" role="tablist">
        <button class="active" data-tab="payload">原始 payload</button>
        <button data-tab="revisions">修订对比</button>
        <button data-tab="requests">相关请求</button>
      </div>
      <div class="detail-tab-body" data-panel="payload">
        <div class="json-toolbar">
          <span class="hint">contract payload · ${esc(jsonText.length)} bytes</span>
          <button class="btn ghost sm" id="btn-copy-json">${icon('copy')}复制</button>
        </div>
        <pre class="code-block" id="json-pre">${esc(jsonText)}</pre>
      </div>
      <div class="detail-tab-body" data-panel="revisions" hidden>
        <p class="faint" style="font-size:11.5px;margin-bottom:10px">选择上方修订查看当时保存的 payload；v0.1 迁移的历史修订只有哈希。</p>
        <div id="revision-panel">${emptyState('选择一条修订', '在右侧修订历史里点「查看 payload」。', 'clock')}</div>
      </div>
      <div class="detail-tab-body" data-panel="requests" hidden>
        ${renderRequests(logs.items || [])}
      </div>
    </section>
  `

  const mediaPanel = root.querySelector('#media-panel')
  mediaPanel.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-media-tab]')
    if (!button) return
    const kind = button.getAttribute('data-media-tab')
    const meta = record.media[kind]
    const url = mediaUrl(id, kind)
    const stage = mediaPanel.querySelector('.media-stage')
    stage.innerHTML = kind === 'video'
      ? `<video controls preload="metadata" src="${esc(url)}"></video>`
      : `<img src="${esc(url)}" alt="${esc(kind)}" />`
    mediaPanel.querySelectorAll('[data-media-tab]').forEach((item) => {
      item.classList.toggle('active', item === button)
    })
    mediaPanel.querySelector('.media-meta').textContent =
      `${mediaSize(meta)} · ${String(meta.content_type || '').replace('image/', '').replace('video/', '')}`
    const sync = mediaPanel.querySelector('.media-sync')
    if (sync) sync.innerHTML = mediaSyncBadge(meta)
  })

  root.querySelector('#btn-pin').addEventListener('click', async () => {
    try {
      await api.patch('/api/events/' + encodeURIComponent(id), { pinned: !pinned })
      toast(pinned ? '已取消收藏' : '已收藏，保留策略会跳过这条事件', 'ok')
      context.refresh()
    } catch (error) {
      toast(error.message, 'error')
    }
  })

  root.querySelector('#btn-save-note').addEventListener('click', async () => {
    const note = root.querySelector('#note-input').value
    try {
      await api.patch('/api/events/' + encodeURIComponent(id), { note })
      toast('备注已保存', 'ok')
    } catch (error) {
      toast(error.message, 'error')
    }
  })

  root.querySelector('#btn-delete').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '删除事件',
      message: '事件会移入回收站，' + (mediaKinds.length ? '媒体文件暂时保留。' : '可在回收站恢复。'),
      confirmLabel: '移入回收站',
      danger: true,
    })
    if (!ok) return
    try {
      await api.post('/api/events/delete', { ids: [id] })
      toast('已移入回收站', 'ok')
      location.hash = '#/events'
    } catch (error) {
      toast(error.message, 'error')
    }
  })

  root.querySelector('#btn-copy-json').addEventListener('click', () => copyText(jsonText))

  root.querySelectorAll('[data-tab]').forEach((button) => {
    button.addEventListener('click', () => {
      const tab = button.getAttribute('data-tab')
      root.querySelectorAll('[data-tab]').forEach((item) => item.classList.toggle('active', item === button))
      root.querySelectorAll('[data-panel]').forEach((panel) => {
        panel.hidden = panel.getAttribute('data-panel') !== tab
      })
    })
  })

  root.querySelectorAll('[data-revision]').forEach((button) => {
    button.addEventListener('click', async () => {
      const revision = button.getAttribute('data-revision')
      root.querySelectorAll('[data-tab]').forEach((item) => {
        item.classList.toggle('active', item.getAttribute('data-tab') === 'revisions')
      })
      root.querySelectorAll('[data-panel]').forEach((panel) => {
        panel.hidden = panel.getAttribute('data-panel') !== 'revisions'
      })
      const panel = root.querySelector('#revision-panel')
      panel.innerHTML = '<div class="skeleton" style="height:160px"></div>'
      try {
        const item = await api.get('/api/events/' + encodeURIComponent(id) + '/revisions/' + encodeURIComponent(revision))
        panel.innerHTML = `<div class="json-toolbar">
            <span class="hint">r${esc(item.revision)} · ${esc(fmtDateTime(item.received_at))}</span>
            <button class="btn ghost sm" id="btn-copy-revision">${icon('copy')}复制</button>
          </div>
          <pre class="code-block">${esc(JSON.stringify(item.payload, null, 2))}</pre>`
        panel.querySelector('#btn-copy-revision').addEventListener('click', () => copyText(JSON.stringify(item.payload, null, 2)))
      } catch (error) {
        panel.innerHTML = emptyState('无法读取修订', error.message, 'alert')
      }
    })
  })

  context.setMeta([summary.station_id, summary.camera_id, summary.observed_at ? fmtDateTime(summary.observed_at) : ''].filter(Boolean).join(' · '))
}
