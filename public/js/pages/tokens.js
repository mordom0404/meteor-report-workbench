import { api } from '../api.js'
import {
  esc, fmtDateTime, fmtNum, icon, badge, emptyState, toast, modal, confirmDialog, copyText, relativeTime,
} from '../util.js'

function scopeText(token) {
  const ids = token.scopes && Array.isArray(token.scopes.station_ids) ? token.scopes.station_ids : []
  return ids.length ? ids.join(', ') : '全部站点'
}

function renderTokenRows(tokens) {
  if (!tokens.length) {
    return `<tr><td colspan="6">${emptyState('还没有 Token', '创建一个 Token 发给私域用户，让他们填进 MMA 的「自定义平台」。', 'key')}</td></tr>`
  }
  return tokens.map((token) => `<tr>
    <td>
      <div class="label">${esc(token.label)}</div>
      <div class="prefix">${esc(token.prefix)}…</div>
    </td>
    <td class="scopes">${esc(scopeText(token))}</td>
    <td class="right">${esc(fmtNum(token.event_count))}</td>
    <td class="muted" style="font-size:10.5px">${token.last_used_at ? esc(relativeTime(token.last_used_at)) : '从未使用'}</td>
    <td>${token.revoked ? badge('已吊销', 'error', true) : badge('有效', 'real', true)}</td>
    <td>
      <div class="actions">
        <button class="btn ghost sm" data-edit="${esc(token.id)}">编辑</button>
        ${token.revoked ? '' : `<button class="btn danger sm" data-revoke="${esc(token.id)}">吊销</button>`}
      </div>
    </td>
  </tr>`).join('')
}

function showTokenCreated(raw, label) {
  const dialog = modal({
    title: 'Token 已创建',
    description: '这是唯一一次显示明文，请现在复制到 MMA。关闭后只能看到前缀。',
    body: `<div class="token-reveal">
      <div class="label">${esc(label)}</div>
      <div class="copy-row">
        <code id="new-token-value">${esc(raw)}</code>
        <button class="btn ghost sm" id="btn-copy-new-token">${icon('copy')}复制</button>
      </div>
      <p class="faint" style="font-size:10.5px;margin-top:8px">把它填进 MMA「流星上报 → 自定义平台」的 Token 字段；Base URL 见右侧接入信息。</p>
    </div>`,
    footer: `<button class="btn primary" data-close>我已保存</button>`,
  })
  dialog.root.querySelector('#btn-copy-new-token').addEventListener('click', () => copyText(raw))
}

export async function render(root, context) {
  const system = context.system || await api.get('/api/system')
  const data = await api.get('/api/tokens', {}, context.signal)
  const tokens = data.tokens || []
  const baseUrl = (system.server && system.server.baseUrl) || location.origin
  const active = tokens.filter((token) => !token.revoked).length

  root.innerHTML = `
    <div class="page-head">
      <div>
        <h1>渠道</h1>
        <p class="lede">每个私域用户或站点发一个 Token。Token 只用于 MMA 上报认证，不是账号，也不会让用户登录网页。</p>
      </div>
      <div class="head-actions">
        <span class="badge accent"><span class="dot"></span>${esc(fmtNum(active))} 个有效 Token</span>
      </div>
    </div>

    <div class="tokens-layout">
      <section class="panel">
        <div class="panel-head"><h2>Token 列表</h2><span class="meta">共 ${tokens.length} 个</span></div>
        <div class="table-wrap">
          <table class="data token-table">
            <thead><tr><th>标签 / 前缀</th><th>允许站点</th><th class="right">事件</th><th>最近使用</th><th>状态</th><th></th></tr></thead>
            <tbody id="token-body">${renderTokenRows(tokens)}</tbody>
          </table>
        </div>
      </section>

      <div style="display:flex;flex-direction:column;gap:16px">
        <section class="panel">
          <div class="panel-head"><h2>创建 Token</h2><span class="meta">明文只显示一次</span></div>
          <div class="panel-body">
            <form class="token-create" id="token-form">
              <label class="field">
                <span>标签</span>
                <input name="label" maxlength="80" placeholder="例如：张三-主站 / 丽江站" required />
              </label>
              <label class="field">
                <span>允许站点 ID（可选，逗号分隔）</span>
                <input name="stations" placeholder="留空 = 全部站点；多个用逗号分隔" />
              </label>
              <div class="actions">
                <button class="btn primary" type="submit">${icon('plus')}创建 Token</button>
              </div>
            </form>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head"><h2>接入信息</h2><span class="meta">填到 MMA</span></div>
          <div class="panel-body">
            <div class="connect-steps">
              <div class="connect-step"><span class="n">1</span><div><strong>Base URL</strong><div class="copy-row" style="margin-top:6px"><code>${esc(baseUrl)}</code><button class="btn ghost sm" id="btn-copy-base">${icon('copy')}复制</button></div></div></div>
              <div class="connect-step"><span class="n">2</span><div><strong>Token</strong><br/>用左侧创建；创建后把明文复制到 MMA，关闭窗口后不可再查看。</div></div>
              <div class="connect-step"><span class="n">3</span><div><strong>站点 / 相机 ID</strong><br/>填运营商自己的编号；允许站点留空时 Token 可上报任意站点。</div></div>
            </div>
          </div>
        </section>
      </div>
    </div>
  `

  const form = root.querySelector('#token-form')
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    const submit = form.querySelector('button[type=submit]')
    submit.disabled = true
    const label = form.elements.label.value.trim()
    const stations = form.elements.stations.value.split(',').map((item) => item.trim()).filter(Boolean)
    try {
      const created = await api.post('/api/tokens', {
        label: label,
        scopes: stations.length ? { station_ids: stations } : null,
      })
      showTokenCreated(created.token, created.item.label)
      context.refresh()
    } catch (error) {
      toast(error.message, 'error')
    } finally {
      submit.disabled = false
    }
  })

  root.querySelector('#btn-copy-base').addEventListener('click', () => copyText(baseUrl))

  root.querySelector('#token-body').addEventListener('click', async (event) => {
    const revoke = event.target.closest('[data-revoke]')
    const edit = event.target.closest('[data-edit]')
    if (revoke) {
      const id = revoke.getAttribute('data-revoke')
      const token = tokens.find((item) => item.id === id)
      const ok = await confirmDialog({
        title: '吊销 Token',
        message: '吊销后「' + (token ? token.label : id) + '」立即不能上报；历史事件与归属统计保留。',
        confirmLabel: '吊销',
        danger: true,
      })
      if (!ok) return
      try {
        await api.post('/api/tokens/' + encodeURIComponent(id) + '/revoke', {})
        toast('Token 已吊销', 'ok')
        context.refresh()
      } catch (error) {
        toast(error.message, 'error')
      }
      return
    }
    if (edit) {
      const id = edit.getAttribute('data-edit')
      const token = tokens.find((item) => item.id === id)
      const dialog = modal({
        title: '编辑 Token',
        description: '只改标签和允许站点；Token 明文不会重新显示。',
        body: `<form id="edit-token-form" style="display:flex;flex-direction:column;gap:12px">
          <label class="field"><span>标签</span><input name="label" maxlength="80" value="${esc(token.label)}" required /></label>
          <label class="field"><span>允许站点 ID（逗号分隔，留空 = 全部）</span><input name="stations" value="${esc((token.scopes && token.scopes.station_ids || []).join(', '))}" /></label>
        </form>`,
        footer: `<button class="btn ghost" data-close>取消</button><button class="btn primary" id="btn-save-token">保存</button>`,
      })
      dialog.root.querySelector('#btn-save-token').addEventListener('click', async () => {
        const editForm = dialog.root.querySelector('#edit-token-form')
        const stations = editForm.elements.stations.value.split(',').map((item) => item.trim()).filter(Boolean)
        try {
          await api.patch('/api/tokens/' + encodeURIComponent(id), {
            label: editForm.elements.label.value.trim(),
            scopes: stations.length ? { station_ids: stations } : null,
          })
          dialog.close()
          toast('已保存', 'ok')
          context.refresh()
        } catch (error) {
          toast(error.message, 'error')
        }
      })
    }
  })

  context.setMeta(`${active} 个有效 · ${tokens.length} 个总计`)
}
