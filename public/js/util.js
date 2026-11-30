const ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

export function esc(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/[&<>"']/g, (char) => ESCAPE_MAP[char])
}

export function $(selector, root) {
  return (root || document).querySelector(selector)
}

export function $$(selector, root) {
  return Array.from((root || document).querySelectorAll(selector))
}

export function icon(name, className) {
  return `<svg class="icon${className ? ' ' + esc(className) : ''}" aria-hidden="true"><use href="#i-${esc(name)}"/></svg>`
}

export function fmtNum(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '—'
  return new Intl.NumberFormat('zh-CN').format(number)
}

export function fmtBytes(bytes) {
  const value = Number(bytes) || 0
  if (value < 1024) return value + ' B'
  if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
  if (value < 1024 * 1024 * 1024) return (value / 1024 / 1024).toFixed(1) + ' MB'
  return (value / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}

export function fmtDate(iso) {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso)
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date)
}

export function fmtDateTime(iso) {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso)
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(date)
}

export function fmtTime(iso) {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return String(iso)
  return new Intl.DateTimeFormat('zh-CN', {
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date)
}

export function fmtNight(night) {
  if (!night) return '—'
  const [year, month, day] = String(night).split('-')
  if (!year || !month || !day) return String(night)
  return `${year}.${month}.${day}`
}

export function fmtDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (days) return `${days} 天 ${hours} 小时`
  if (hours) return `${hours} 小时 ${minutes} 分`
  if (minutes) return `${minutes} 分`
  return `${total} 秒`
}

export function relativeTime(iso) {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  const diff = Date.now() - date.getTime()
  const minutes = Math.round(diff / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.round(hours / 24)
  if (days < 30) return `${days} 天前`
  return fmtDate(iso)
}

export function badge(text, tone, dot) {
  return `<span class="badge${tone ? ' ' + tone : ''}">${dot ? '<span class="dot"></span>' : ''}${esc(text)}</span>`
}

export function mediaIcons(kinds) {
  const present = new Set(kinds || [])
  return `<span class="media-icons" title="预览图 / 轨迹图 / 视频">` +
    ['preview', 'track', 'video'].map((kind) => {
      const actual = kind === 'track' ? 'track_image' : kind
      return icon(kind, present.has(actual) ? 'on' : 'off')
    }).join('') + '</span>'
}

export function debounce(fn, wait) {
  let timer = null
  return function debounced(...args) {
    clearTimeout(timer)
    timer = setTimeout(() => fn.apply(this, args), wait)
  }
}

export function toast(message, type) {
  const root = $('#toast-root')
  if (!root) return
  const node = document.createElement('div')
  node.className = 'toast' + (type ? ' ' + type : '')
  node.textContent = message
  root.appendChild(node)
  setTimeout(() => {
    node.style.opacity = '0'
    node.style.transform = 'translateY(4px)'
    setTimeout(() => node.remove(), 180)
  }, 3200)
}

export function modal(options) {
  const root = $('#modal-root')
  root.innerHTML = ''
  root.classList.add('open')
  root.innerHTML = `
    <div class="modal-backdrop" data-close></div>
    <div class="modal${options.wide ? ' wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(options.title)}">
      <div class="modal-head">
        <div>
          <h2>${esc(options.title)}</h2>
          ${options.description ? `<p>${esc(options.description)}</p>` : ''}
        </div>
        <button class="icon-btn" data-close aria-label="关闭">${icon('close')}</button>
      </div>
      <div class="modal-body">${options.body || ''}</div>
      ${options.footer ? `<div class="modal-foot">${options.footer}</div>` : ''}
    </div>`
  const close = () => {
    root.classList.remove('open')
    root.innerHTML = ''
    document.removeEventListener('keydown', onKey)
  }
  const onKey = (event) => {
    if (event.key === 'Escape') close()
  }
  root.addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) close()
  })
  document.addEventListener('keydown', onKey)
  return { root, close, body: root.querySelector('.modal-body') }
}

export function confirmDialog(options) {
  return new Promise((resolve) => {
    const dialog = modal({
      title: options.title || '确认操作',
      description: options.description || '',
      body: `<p style="color:var(--muted);font-size:12.5px;line-height:1.7">${esc(options.message || '')}</p>`,
      footer: `<button class="btn ghost" data-cancel>取消</button>
        <button class="btn ${options.danger ? 'danger' : 'primary'}" data-ok>${esc(options.confirmLabel || '确认')}</button>`,
    })
    dialog.root.querySelector('[data-cancel]').addEventListener('click', () => { dialog.close(); resolve(false) })
    dialog.root.querySelector('[data-ok]').addEventListener('click', () => { dialog.close(); resolve(true) })
  })
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    toast('已复制到剪贴板', 'ok')
  } catch (error) {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    try {
      document.execCommand('copy')
      toast('已复制到剪贴板', 'ok')
    } catch (copyError) {
      toast('复制失败，请手动选择文本', 'error')
    }
    area.remove()
  }
}

export function qs(params) {
  const search = new URLSearchParams()
  Object.keys(params || {}).forEach((key) => {
    const value = params[key]
    if (value === undefined || value === null || value === '' || value === false) return
    search.set(key, String(value))
  })
  const text = search.toString()
  return text ? '?' + text : ''
}

export function navTo(hash, replace) {
  if (replace) {
    history.replaceState(null, '', hash)
  } else {
    location.hash = hash
  }
}

export function pageSkeleton(kind) {
  if (kind === 'table') {
    return `<div class="panel table-panel">
      <div class="panel-head"><div class="skeleton" style="width:120px;height:14px"></div></div>
      <div style="padding:16px 18px;display:flex;flex-direction:column;gap:12px">
        ${Array.from({ length: 8 }).map(() => '<div class="skeleton" style="height:34px"></div>').join('')}
      </div>
    </div>`
  }
  return `<div class="skeleton" style="height:220px"></div>`
}

export function emptyState(title, text, iconName) {
  return `<div class="empty">${icon(iconName || 'list')}<strong>${esc(title)}</strong><p>${esc(text || '')}</p></div>`
}
