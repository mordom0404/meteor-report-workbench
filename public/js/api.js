export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message || '请求失败')
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.details = details || null
  }
}

function buildUrl(path, query) {
  const url = new URL(path, location.origin)
  Object.keys(query || {}).forEach((key) => {
    const value = query[key]
    if (value === undefined || value === null || value === '' || value === false) return
    url.searchParams.set(key, String(value))
  })
  return url.pathname + url.search
}

async function request(method, path, options) {
  const opts = options || {}
  const response = await fetch(buildUrl(path, opts.query), {
    method,
    headers: Object.assign(
      { Accept: 'application/json' },
      opts.body !== undefined ? { 'Content-Type': 'application/json' } : {},
      opts.headers || {}
    ),
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
    cache: 'no-store',
    signal: opts.signal,
  })

  const contentType = response.headers.get('content-type') || ''
  let payload = null
  if (contentType.indexOf('application/json') !== -1) {
    try {
      payload = await response.json()
    } catch (error) {
      payload = null
    }
  }

  if (!response.ok) {
    const error = payload && payload.error ? payload.error : {}
    if (error.code === 'ADMIN_REQUIRED') {
      window.dispatchEvent(new CustomEvent('mrw:auth-required'))
    }
    throw new ApiError(response.status, error.code || 'HTTP_' + response.status,
      error.message || '请求失败（HTTP ' + response.status + '）', error.details)
  }
  return payload
}

export const api = {
  get(path, query, signal) {
    return request('GET', path, { query, signal })
  },
  post(path, body, query) {
    return request('POST', path, { body: body === undefined ? {} : body, query })
  },
  put(path, body) {
    return request('PUT', path, { body: body === undefined ? {} : body })
  },
  patch(path, body) {
    return request('PATCH', path, { body: body === undefined ? {} : body })
  },
  del(path) {
    return request('DELETE', path, {})
  },
}
