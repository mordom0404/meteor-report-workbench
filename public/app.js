import { api } from './js/api.js'
import * as overviewPage from './js/pages/overview.js'
import * as eventsPage from './js/pages/events.js'
import * as detailPage from './js/pages/detail.js'
import * as statsPage from './js/pages/stats.js'
import * as tokensPage from './js/pages/tokens.js'
import * as systemPage from './js/pages/system.js'
import {
  $, esc, icon, toast, modal, copyText,
} from './js/util.js'

const appState = {
  system: null,
  session: null,
}

let routeController = null
let currentCleanup = null
let booted = false

const TITLES = {
  overview: '总览',
  events: '事件',
  stats: '统计',
  tokens: '渠道',
  system: '系统',
  detail: '事件详情',
}

function setMeta(text) {
  const meta = $('#page-meta')
  if (!meta) return
  meta.textContent = text || ''
  meta.title = text || ''
}

function setActiveNav(name) {
  document.querySelectorAll('[data-nav]').forEach((item) => {
    item.classList.toggle('active', item.getAttribute('data-nav') === name)
  })
}

function updateRail() {
  const system = appState.system
  const dot = $('#rail-dot')
  const text = $('#rail-status-text')
  const meta = $('#rail-meta')
  if (!system) {
    dot.className = 'dot warn'
    text.textContent = '未连接'
    meta.textContent = '—'
    return
  }
  dot.className = 'dot ok'
  text.textContent = '已连接'
  meta.innerHTML = `${esc(system.server.version)} · ${esc(system.database.driver)}<br/>${esc(system.server.host)}:${esc(system.server.port)}`
  const logout = $('#btn-logout')
  logout.hidden = !(appState.session && appState.session.required)
}

function showLogin() {
  $('#login').hidden = false
  $('#app').setAttribute('aria-hidden', 'true')
  const input = $('#login-password')
  if (input) {
    input.value = ''
    setTimeout(() => input.focus(), 60)
  }
}

function hideLogin() {
  $('#login').hidden = true
  $('#app').removeAttribute('aria-hidden')
}

function setSubmitBusy(busy) {
  const button = $('#login-submit')
  const input = $('#login-password')
  if (button) {
    button.disabled = busy
    button.textContent = busy ? '验证中…' : '进入控制台'
  }
  if (input) input.disabled = busy
}

async function login(password) {
  setSubmitBusy(true)
  const errorBox = $('#login-error')
  errorBox.hidden = true
  try {
    const result = await api.post('/api/session', { password })
    appState.session = Object.assign({ authenticated: true }, result)
    await enterApp()
  } catch (error) {
    errorBox.textContent = error.message || '登录失败'
    errorBox.hidden = false
    setSubmitBusy(false)
    $('#login-password').focus()
  }
}

async function logout() {
  try {
    await api.del('/api/session')
  } catch (error) {
    // 会话可能已过期，忽略。
  }
  appState.session = null
  appState.system = null
  if (currentCleanup) currentCleanup()
  currentCleanup = null
  showLogin()
  $('#view').innerHTML = ''
}

function parseRoute() {
  const raw = (location.hash || '').replace(/^#/, '') || '/'
  const split = raw.split('?')
  const path = split[0] || '/'
  const params = new URLSearchParams(split[1] || '')
  if (path === '/' || path === '') {
    return { name: 'overview', page: overviewPage, params, title: TITLES.overview }
  }
  if (path === '/events') {
    return { name: 'events', page: eventsPage, params, title: TITLES.events }
  }
  if (path.indexOf('/events/') === 0) {
    let id = path.slice('/events/'.length)
    try {
      id = decodeURIComponent(id)
    } catch (error) {
      // 保留原始值
    }
    return { name: 'detail', page: detailPage, params, id, title: TITLES.detail }
  }
  if (path === '/stats') {
    return { name: 'stats', page: statsPage, params, title: TITLES.stats }
  }
  if (path === '/tokens') {
    return { name: 'tokens', page: tokensPage, params, title: TITLES.tokens }
  }
  if (path === '/system') {
    return { name: 'system', page: systemPage, params, title: TITLES.system }
  }
  return { name: 'overview', page: overviewPage, params, title: TITLES.overview, notFound: true }
}

async function ensureSystem(force) {
  if (appState.system && !force) return appState.system
  appState.system = await api.get('/api/system')
  return appState.system
}

async function route() {
  if (!appState.session) return
  if (routeController) routeController.abort()
  routeController = new AbortController()
  const signal = routeController.signal
  if (currentCleanup) currentCleanup()
  currentCleanup = null

  const routeInfo = parseRoute()
  setActiveNav(routeInfo.name)
  const pageName = $('#page-name')
  if (pageName) pageName.textContent = routeInfo.name === 'detail' ? '事件详情' : (TITLES[routeInfo.name] || '总览')
  document.title = routeInfo.title
    ? routeInfo.title + ' · Meteor Master 流星观测台'
    : 'Meteor Master 流星观测台 · Meteor Master Observatory'
  setMeta('')
  const view = $('#view')
  view.innerHTML = ''
  view.classList.remove('view-enter')
  void view.offsetWidth
  view.classList.add('view-enter')

  try {
    const system = await ensureSystem()
    const cleanup = await routeInfo.page.render(view, {
      params: routeInfo.params,
      id: routeInfo.id,
      signal,
      system,
      setMeta,
      refresh: () => {
        route()
      },
    })
    if (typeof cleanup === 'function') currentCleanup = cleanup
  } catch (error) {
    if (error.name === 'AbortError') return
    if (error.code === 'ADMIN_REQUIRED') {
      showLogin()
      return
    }
    view.innerHTML = `<section class="panel"><div class="empty">${icon('alert')}<strong>页面加载失败</strong><p>${esc(error.message || '请稍后重试')}</p><button class="btn ghost" style="margin-top:10px" id="btn-reload-page">重新加载</button></div></section>`
    view.querySelector('#btn-reload-page').addEventListener('click', () => location.reload())
    toast(error.message || '页面加载失败', 'error')
  }
}

async function enterApp() {
  const system = await ensureSystem(true)
  appState.system = system
  updateRail()
  hideLogin()
  if (!location.hash) history.replaceState(null, '', '#/')
  route()
}

async function boot() {
  if (booted) return
  booted = true
  bindChrome()
  const loginForm = $('#login-form')
  loginForm.addEventListener('submit', (event) => {
    event.preventDefault()
    const password = $('#login-password').value
    if (password) login(password)
  })
  try {
    const session = await api.get('/api/session')
    appState.session = session
    if (session.required && !session.authenticated) {
      showLogin()
      return
    }
    await enterApp()
  } catch (error) {
    showLogin()
    const errorBox = $('#login-error')
    errorBox.textContent = error.message || '无法连接服务'
    errorBox.hidden = false
  }
}

function bindChrome() {
  window.addEventListener('hashchange', () => {
    const modalRoot = $('#modal-root')
    if (modalRoot) {
      modalRoot.classList.remove('open')
      modalRoot.innerHTML = ''
    }
    if (appState.session) route()
  })

  window.addEventListener('mrw:auth-required', () => {
    if (appState.session && (!appState.session.required || appState.session.authenticated)) {
      appState.session.authenticated = false
    }
    showLogin()
  })

  $('#btn-logout').addEventListener('click', logout)

  $('#btn-refresh').addEventListener('click', () => {
    if (appState.session) route()
  })

  $('#quick-search').addEventListener('submit', (event) => {
    event.preventDefault()
    const value = $('#quick-q').value.trim()
    if (!value) return
    location.hash = '#/events?q=' + encodeURIComponent(value) + '&test=include'
    $('#quick-q').value = ''
  })

  $('#btn-connect').addEventListener('click', () => {
    const baseUrl = (appState.system && appState.system.server.baseUrl) || location.origin
    const dialog = modal({
      title: '接入信息',
      description: '把这两项填进 MMA「流星上报 → 自定义平台」。',
      body: `<div class="connect-steps">
        <div class="connect-step"><span class="n">1</span><div><strong>Base URL</strong>
          <div class="copy-row" style="margin-top:6px"><code>${esc(baseUrl)}</code><button class="btn ghost sm" id="copy-base-modal">${icon('copy')}复制</button></div>
        </div></div>
        <div class="connect-step"><span class="n">2</span><div><strong>Token</strong><br/>在「渠道」页创建，明文只显示一次。每个私域用户建议单独一个 Token。</div></div>
        <div class="connect-step"><span class="n">3</span><div><strong>测试连接</strong><br/>MMA 会先请求 <code>/v1/health</code>（不需要 Token），再请求 <code>/v1/ping</code> 校验 Token。</div></div>
      </div>`,
      footer: `<a class="btn primary" href="#/tokens">去创建 Token</a>`,
    })
    dialog.root.querySelector('#copy-base-modal').addEventListener('click', () => copyText(baseUrl))
    dialog.root.querySelector('a.btn').addEventListener('click', () => dialog.close())
  })

  $('#btn-menu').addEventListener('click', () => {
    $('.rail').classList.toggle('open')
    $('#scrim').hidden = !$('.rail').classList.contains('open')
  })
  $('#scrim').addEventListener('click', () => {
    $('.rail').classList.remove('open')
    $('#scrim').hidden = true
  })
  document.querySelectorAll('.nav-item').forEach((item) => {
    item.addEventListener('click', () => {
      $('.rail').classList.remove('open')
      $('#scrim').hidden = true
    })
  })

  document.addEventListener('error', (event) => {
    const image = event.target
    if (image && image.tagName === 'IMG' && image.closest('.media-stage')) {
      const stage = image.closest('.media-stage')
      stage.innerHTML = `<div class="empty">${icon('image')}<strong>无法预览媒体</strong><p>文件可能已损坏，或浏览器不支持该格式。可下载 ZIP 后用本地播放器打开。</p></div>`
      return
    }
    if (!image || image.tagName !== 'IMG') return
    if (!image.classList.contains('thumb') && !image.classList.contains('mini-preview')) return
    const placeholder = document.createElement('span')
    placeholder.className = 'thumb-empty'
    placeholder.innerHTML = icon('image')
    image.replaceWith(placeholder)
  }, true)

  document.addEventListener('keydown', (event) => {
    if (event.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
      if ($('#login').hidden) {
        event.preventDefault()
        $('#quick-q').focus()
      }
    }
    if (event.key === 'Escape') {
      $('.rail').classList.remove('open')
      $('#scrim').hidden = true
    }
  })
}

boot()
