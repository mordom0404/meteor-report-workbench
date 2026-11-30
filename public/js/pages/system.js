import { api } from '../api.js'
import {
  esc, fmtBytes, fmtDateTime, fmtDuration, fmtNum, icon, badge, emptyState, toast,
  confirmDialog, modal, relativeTime,
} from '../util.js'

function healthRows(system) {
  const server = system.server || {}
  const database = system.database || {}
  const media = system.media || {}
  const storage = system.storage || {}
  const sync = storage.sync || {}
  const states = sync.states || {}
  const counts = system.counts || {}
  const rows = [
    ['版本', server.version || '—'],
    ['Node', server.node || '—'],
    ['运行时长', fmtDuration(server.uptimeSec)],
    ['数据库', (database.driver || '—') + (database.sizeBytes ? ' · ' + fmtBytes(database.sizeBytes) : '')],
    ['数据库文件', database.file || '外部数据库'],
    ['媒体目录', media.dir || '—'],
    ['媒体占用', fmtBytes(media.bytes) + ' · ' + fmtNum(media.files) + ' 个文件'],
    ['对象存储', (storage.active || 'local') + (storage.activeDriver ? ' · ' + storage.activeDriver : '')],
    ['本地缓存', fmtBytes((sync.localCache && sync.localCache.bytes) || 0) + ' · ' + fmtNum((sync.localCache && sync.localCache.files) || 0) + ' 个文件'],
    ['同步状态', '已同步 ' + fmtNum(states.synced || 0) + ' · 待同步 ' + fmtNum(states.pending || 0) + ' · 失败 ' + fmtNum(states.failed || 0)],
    ['配额', media.quotaBytes ? fmtBytes(media.quotaBytes) : '未设置'],
    ['事件', fmtNum(counts.events)],
    ['Token', fmtNum(counts.tokens)],
    ['请求日志', fmtNum(counts.requestLog)],
    ['备份', fmtNum(counts.backups)],
  ]
  return rows.map(([name, value]) => `<div class="health-row"><span class="name">${esc(name)}</span><span class="value">${esc(value)}</span></div>`).join('')
}

function contractRows(contract) {
  const endpoints = contract.endpoints || []
  const implemented = new Map((contract.implemented || []).map((item) => [item.method + ' ' + item.path, item]))
  return endpoints.map((endpoint) => {
    const item = implemented.get(endpoint.method + ' ' + endpoint.path)
    return `<div class="contract-row">
      <span class="method">${esc(endpoint.method)}</span>
      <span class="path" title="${esc(endpoint.path)}">${esc(endpoint.path)}</span>
      <span class="state${item && !item.inContract ? ' bad' : ''}">${item ? '已实现' : '未实现'}</span>
    </div>`
  }).join('') || '<div class="faint" style="font-size:11px">契约未加载</div>'
}

function backupRows(backups) {
  if (!backups.length) return emptyState('还没有备份', '点上方「立即备份」生成一份 SQLite 快照。', 'database')
  return backups.map((backup) => `<div class="backup-row">
    <div><div class="name">${esc(backup.name)}</div><div class="meta">${esc(fmtDateTime(backup.created_at))} · ${esc(fmtBytes(backup.size))}</div></div>
    <a class="btn ghost sm" href="/api/maintenance/backups/${encodeURIComponent(backup.name)}">${icon('download')}下载</a>
  </div>`).join('')
}

function logRows(items) {
  if (!items.length) return `<tr><td colspan="6">${emptyState('没有请求日志', '上报或控制台操作后，这里会出现记录。', 'clock')}</td></tr>`
  return items.map((item) => `<tr>
    <td class="muted" style="font-size:10.5px;white-space:nowrap">${esc(fmtDateTime(item.at))}</td>
    <td class="mono" style="font-size:10.5px">${esc(item.method)}</td>
    <td class="path" title="${esc(item.path)}">${esc(item.path)}</td>
    <td class="right status-${item.status < 400 ? 'ok' : 'bad'}" style="font-family:var(--mono);font-size:10.5px">${esc(item.status)}</td>
    <td class="right" style="font-size:10.5px">${esc(item.duration_ms)}ms</td>
    <td class="muted" style="font-size:10.5px">${esc(item.error_code || item.note || '')}</td>
  </tr>`).join('')
}

export async function render(root, context) {
  root.innerHTML = `<div class="skeleton" style="height:240px"></div>`
  const [system, settings, logs, backups] = await Promise.all([
    context.system || api.get('/api/system', {}, context.signal),
    api.get('/api/settings', {}, context.signal),
    api.get('/api/logs', { limit: 80 }, context.signal),
    api.get('/api/maintenance/backups', {}, context.signal),
  ])

  const contract = system.contract || {}
  const retention = settings.retention || {}
  const media = system.media || {}
  const storageInfo = settings.storage || {}
  const storageSync = (system.storage && system.storage.sync) || {}
  const activeProfile = (storageInfo.profiles && storageInfo.profiles[storageInfo.active]) || {}
  const localRetentionDays = storageInfo.localRetentionDays === undefined ? 7 : storageInfo.localRetentionDays

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h1>系统</h1>
        <p class="lede">运行状态、契约、数据保留、备份与管理员口令。危险操作集中在页面底部。</p>
      </div>
      <div class="head-actions">
        <button class="btn ghost" id="btn-reload-contract">${icon('refresh')}重载契约</button>
      </div>
    </div>

    <div class="system-grid">
      <section class="panel">
        <div class="panel-head"><h2>运行状态</h2><span class="meta">${esc((system.server && system.server.baseUrl) || '')}</span></div>
        <div class="health-list">${healthRows(system)}</div>
      </section>

      <section class="panel">
        <div class="panel-head"><h2>契约</h2><span class="meta">${esc(contract.apiVersion || '未加载')}</span></div>
        <div class="panel-body">
          <dl class="kv" style="margin-bottom:14px">
            <dt>API</dt><dd>${esc(contract.apiVersion || '—')}</dd>
            <dt>Schema</dt><dd>${esc(contract.schemaId || '—')}</dd>
            <dt>来源</dt><dd>${esc(contract.source === 'snapshot' ? '内置快照' : 'live 目录')}</dd>
            <dt>目录</dt><dd style="font-family:var(--mono);font-size:10.5px">${esc(contract.dir || '—')}</dd>
          </dl>
          <div class="contract-list">${contractRows(contract)}</div>
          ${contract.error ? `<div class="notice error" style="margin-top:12px">${icon('alert')}<span>${esc(contract.error)}</span></div>` : ''}
          ${(contract.warnings || []).length ? `<div class="notice warn" style="margin-top:12px">${icon('alert')}<span>${esc((contract.warnings || []).join('；'))}</span></div>` : ''}
          <div class="maintenance-actions" style="margin-top:14px">
            <button class="btn ghost sm" id="btn-conformance">${icon('check')}运行一致性自检</button>
          </div>
          <pre class="conformance-output" id="conformance-output" hidden></pre>
        </div>
      </section>

      <section class="panel span-2">
        <div class="panel-head"><h2>保留与配额</h2><span class="meta">保存后立即生效</span></div>
        <div class="panel-body">
          <form class="settings-form" id="settings-form">
            <div class="settings-block">
              <h3>数据保留（天，0 = 永久）</h3>
              <div class="settings-days">
                <label class="field"><span>事件元数据</span><input name="eventDays" type="number" min="0" max="36500" value="${esc(retention.eventDays)}" /></label>
                <label class="field"><span>预览图 / 轨迹图</span><input name="imageDays" type="number" min="0" max="36500" value="${esc(retention.imageDays)}" /></label>
                <label class="field"><span>视频</span><input name="videoDays" type="number" min="0" max="36500" value="${esc(retention.videoDays)}" /></label>
                <label class="field"><span>回收站</span><input name="trashDays" type="number" min="0" max="36500" value="${esc(retention.trashDays)}" /></label>
                <label class="field"><span>请求日志</span><input name="requestLogDays" type="number" min="0" max="36500" value="${esc(retention.requestLogDays)}" /></label>
              </div>
            </div>
            <div class="settings-block" style="max-width:260px">
              <h3>媒体配额</h3>
              <label class="field"><span>上限（GB，0 = 不限制）</span><input name="quotaGb" type="number" min="0" step="1" value="${esc(settings.storage.quotaGb)}" /></label>
            </div>
            <div class="settings-block" style="max-width:320px">
              <h3>本地缓存</h3>
              <label class="field"><span>同步成功后保留天数（0 = 立即删除）</span><input name="localRetentionDays" type="number" min="0" max="3650" step="1" value="${esc(localRetentionDays)}" /></label>
            </div>
            <p class="faint" style="font-size:10.5px">收藏的事件不会自动清理；媒体过期只删文件，事件元数据保留。</p>
            <div class="settings-actions"><button class="btn primary" type="submit">保存设置</button></div>
          </form>
        </div>
      </section>

      <section class="panel span-2">
        <div class="panel-head"><h2>对象存储</h2><span class="meta">${esc(storageInfo.active || 'local')} · ${esc(activeProfile.driver || 'local')}</span></div>
        <div class="panel-body">
          <dl class="kv" style="margin-bottom:14px">
            <dt>Provider</dt><dd>${esc(activeProfile.provider || activeProfile.driver || 'local')}</dd>
            <dt>Bucket</dt><dd>${esc(activeProfile.bucket || '本地磁盘')}</dd>
            <dt>Prefix</dt><dd style="font-family:var(--mono);font-size:10.5px">${esc(activeProfile.prefix || '—')}</dd>
            <dt>分发</dt><dd>${esc(storageInfo.delivery || 'proxy')}${storageInfo.delivery === 'auto' ? ' · ≥ ' + esc(storageInfo.redirectThresholdMb || 32) + ' MB 视频 302' : ''}</dd>
            <dt>本地缓存</dt><dd>${esc(localRetentionDays)} 天${Number(localRetentionDays) === 0 ? '（同步成功后立即删）' : ''}</dd>
            <dt>同步队列</dt><dd>${fmtNum((storageSync.queue && storageSync.queue.total) || 0)} 条 · 待处理 ${fmtNum((storageSync.queue && storageSync.queue.due) || 0)} 条</dd>
          </dl>
          ${activeProfile.driver === 'local' ? `<div class="notice">${icon('database')}<span>当前使用本地磁盘。要启用云存储，请在 <code>config.json</code> 的 <code>storage.profiles</code> 配置 S3/OSS/COS，并把 <code>storage.active</code> 指过去；密钥只写环境变量名。</span></div>` : ''}
          <div class="maintenance-actions" style="margin-top:12px">
            <button class="btn ghost sm" id="btn-storage-health">${icon('refresh')}测试连接</button>
            <button class="btn ghost sm" id="btn-storage-sync">${icon('upload')}立即同步</button>
          </div>
          <pre class="conformance-output" id="storage-output" hidden></pre>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head"><h2>维护</h2><span class="meta">SQLite 在线快照</span></div>
        <div class="panel-body">
          <div class="maintenance-actions">
            <button class="btn ghost sm" id="btn-cleanup-preview">${icon('clock')}预览清理</button>
            <button class="btn ghost sm" id="btn-cleanup-run">${icon('trash')}立即清理</button>
            <button class="btn primary sm" id="btn-backup">${icon('database')}立即备份</button>
          </div>
          <div class="notice" style="margin-top:12px">${icon('alert')}<span>清理会按上面的天数删除过期媒体 / 事件，不可撤销；建议先用「预览清理」看影响。</span></div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head"><h2>备份</h2><span class="meta">${(backups.backups || []).length} 份</span></div>
        <div class="backup-list" id="backup-list">${backupRows(backups.backups || [])}</div>
      </section>

      <section class="panel span-2">
        <div class="panel-head"><h2>请求日志</h2><span class="meta">最近 80 条 · 错误优先看红色</span></div>
        <div class="table-wrap">
          <table class="data logs-table">
            <thead><tr><th>时间</th><th>方法</th><th>路径</th><th class="right">状态</th><th class="right">耗时</th><th>错误 / 备注</th></tr></thead>
            <tbody id="logs-body">${logRows(logs.items || [])}</tbody>
          </table>
        </div>
      </section>

      <section class="panel span-2">
        <div class="panel-head"><h2>管理员口令</h2><span class="meta">${system.admin && system.admin.required ? '已启用' : '未启用'}</span></div>
        <div class="panel-body">
          <form class="form-grid" id="password-form" style="align-items:end">
            <label class="field"><span>当前口令${system.admin && system.admin.passwordConfigured ? '' : '（未设置可留空）'}</span><input name="current" type="password" autocomplete="current-password" /></label>
            <label class="field"><span>新口令（至少 8 位）</span><input name="next" type="password" minlength="8" autocomplete="new-password" required /></label>
            <label class="field"><span>确认新口令</span><input name="confirm" type="password" minlength="8" autocomplete="new-password" required /></label>
            <button class="btn ghost" type="submit">更新口令</button>
          </form>
          <p class="faint" style="font-size:10.5px;margin-top:10px">也可以通过环境变量 <code>MMA_ADMIN_PASSWORD</code> 设置；环境变量优先于页面修改。</p>
        </div>
      </section>

      <section class="panel danger-panel span-2">
        <div class="panel-head"><h2>危险区</h2><span class="meta">不可撤销</span></div>
        <div class="panel-body danger-body">
          <p>清空所有事件、媒体与幂等键，保留 Token、设置和管理员口令。用于重新开始或处理测试数据。</p>
          <button class="btn danger" id="btn-clear-all">${icon('trash')}清空全部数据</button>
        </div>
      </section>
    </div>
  `

  root.querySelector('#btn-reload-contract').addEventListener('click', async () => {
    try {
      const result = await api.post('/api/reload-contract', {})
      toast(result.changed ? '契约已重新加载' : '契约没有变化', 'ok')
      context.refresh()
    } catch (error) {
      toast(error.message, 'error')
    }
  })

  root.querySelector('#btn-conformance').addEventListener('click', async () => {
    const button = root.querySelector('#btn-conformance')
    const output = root.querySelector('#conformance-output')
    button.disabled = true
    output.hidden = false
    output.textContent = '运行中…（最多 60 秒）'
    try {
      const result = await api.post('/api/conformance', {})
      output.textContent = result.output || (result.ok ? '通过' : '失败')
      toast(result.ok ? '一致性自检通过' : '一致性自检未通过', result.ok ? 'ok' : 'error')
    } catch (error) {
      output.textContent = error.message
      toast(error.message, 'error')
    } finally {
      button.disabled = false
    }
  })

  root.querySelector('#settings-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    const form = event.currentTarget
    const payload = {
      retention: {
        eventDays: Number(form.elements.eventDays.value),
        imageDays: Number(form.elements.imageDays.value),
        videoDays: Number(form.elements.videoDays.value),
        trashDays: Number(form.elements.trashDays.value),
        requestLogDays: Number(form.elements.requestLogDays.value),
      },
      storage: {
        quotaGb: Number(form.elements.quotaGb.value),
        localRetentionDays: Number(form.elements.localRetentionDays.value),
      },
    }
    try {
      await api.put('/api/settings', payload)
      toast('设置已保存', 'ok')
      context.refresh()
    } catch (error) {
      toast(error.message, 'error')
    }
  })

  root.querySelector('#btn-storage-health').addEventListener('click', async () => {
    const output = root.querySelector('#storage-output')
    output.hidden = false
    output.textContent = '测试连接中…'
    try {
      const result = await api.get('/api/storage/health')
      const health = result.health || {}
      output.textContent = JSON.stringify(health, null, 2)
      toast(health.ok ? '存储连接正常' : ('存储连接失败：' + (health.message || '未知错误')),
        health.ok ? 'ok' : 'error')
    } catch (error) {
      output.textContent = error.message
      toast(error.message, 'error')
    }
  })

  root.querySelector('#btn-storage-sync').addEventListener('click', async () => {
    const button = root.querySelector('#btn-storage-sync')
    const output = root.querySelector('#storage-output')
    button.disabled = true
    output.hidden = false
    output.textContent = '同步中…'
    try {
      const result = await api.post('/api/storage/sync', { all: true })
      output.textContent = JSON.stringify(result.counts || result, null, 2)
      toast('同步任务已触发', 'ok')
      context.refresh()
    } catch (error) {
      output.textContent = error.message
      toast(error.message, 'error')
    } finally {
      button.disabled = false
    }
  })

  async function runCleanup(dryRun) {
    try {
      const result = await api.post('/api/maintenance/cleanup', { dryRun })
      const summary = [
        '回收站事件：' + (result.trash.events || 0),
        '视频：' + ((result.media.video && result.media.video.files) || 0) + ' 个文件',
        '图片：' + (((result.media.preview && result.media.preview.files) || 0) + ((result.media.track_image && result.media.track_image.files) || 0)) + ' 个文件',
        '过期事件：' + (result.events.events || 0),
        '本地缓存：' + ((result.localCache && result.localCache.files) || 0) + ' 个文件',
      ].join(' · ')
      toast((dryRun ? '预览：' : '清理完成：') + summary, 'ok')
      if (!dryRun) context.refresh()
    } catch (error) {
      toast(error.message, 'error')
    }
  }

  root.querySelector('#btn-cleanup-preview').addEventListener('click', () => runCleanup(true))
  root.querySelector('#btn-cleanup-run').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '立即清理',
      message: '按当前保留策略删除过期媒体与回收站事件。此操作不可撤销，建议先预览。',
      confirmLabel: '开始清理',
      danger: true,
    })
    if (ok) runCleanup(false)
  })

  root.querySelector('#btn-backup').addEventListener('click', async () => {
    const button = root.querySelector('#btn-backup')
    button.disabled = true
    try {
      const result = await api.post('/api/maintenance/backup', {})
      toast('已生成备份 ' + result.name + ' · ' + fmtBytes(result.size), 'ok')
      context.refresh()
    } catch (error) {
      toast(error.message, 'error')
    } finally {
      button.disabled = false
    }
  })

  root.querySelector('#password-form').addEventListener('submit', async (event) => {
    event.preventDefault()
    const form = event.currentTarget
    if (form.elements.next.value !== form.elements.confirm.value) {
      toast('两次输入的新口令不一致', 'error')
      return
    }
    try {
      await api.put('/api/session/password', {
        current: form.elements.current.value,
        next: form.elements.next.value,
      })
      toast('管理员口令已更新', 'ok')
      form.reset()
    } catch (error) {
      toast(error.message, 'error')
    }
  })

  root.querySelector('#btn-clear-all').addEventListener('click', async () => {
    const dialog = modal({
      title: '清空全部数据',
      description: '事件、媒体、幂等键与请求日志会被删除；Token、设置和管理员口令保留。',
      body: `<label class="field"><span>输入 DELETE 确认</span><input id="clear-confirm" autocomplete="off" placeholder="DELETE" /></label>`,
      footer: `<button class="btn ghost" data-close>取消</button><button class="btn danger" id="btn-clear-confirm">清空数据</button>`,
    })
    dialog.root.querySelector('#btn-clear-confirm').addEventListener('click', async () => {
      const value = dialog.root.querySelector('#clear-confirm').value.trim()
      if (value !== 'DELETE') {
        toast('请输入 DELETE 确认', 'error')
        return
      }
      try {
        await api.post('/api/clear', {})
        dialog.close()
        toast('数据已清空', 'ok')
        context.refresh()
      } catch (error) {
        toast(error.message, 'error')
      }
    })
  })

  context.setMeta(`${system.server ? system.server.version : ''} · ${(system.database && system.database.driver) || ''}`)
}
