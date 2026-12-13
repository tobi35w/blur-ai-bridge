const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i
const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1)$/i

function hasControlCharsOrSpaces(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f || code === 0x20) return true
  }
  return /\s/.test(value)
}

export function createCorsOptions(env = process.env) {
  const isProd = env.NODE_ENV === 'production'
  const allowed = new Set(
    String(env.BRIDGE_ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((item) => item.trim().replace(/\/+$/, ''))
      .filter(Boolean),
  )

  return {
    origin(origin, callback) {
      if (!origin) return callback(null, true)
      const normalized = String(origin).trim().replace(/\/+$/, '')
      if (allowed.has(normalized) || (!isProd && LOOPBACK_ORIGIN.test(normalized))) {
        return callback(null, true)
      }
      return callback(null, false)
    },
  }
}

export function securityHeadersMiddleware(_req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  next()
}

export function sanitizeCallbackBaseUrl(rawUrl, { allowLoopback = false } = {}) {
  const candidate = String(rawUrl ?? '').trim()
  if (!candidate || hasControlCharsOrSpaces(candidate)) return null

  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    return null
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null
  if (!parsed.hostname) return null

  const protocol = parsed.protocol.toLowerCase()
  const isLoopback = LOOPBACK_HOST.test(parsed.hostname)
  if (protocol === 'https:') {
    // Allowed for any valid hostname.
  } else if (protocol === 'http:' && allowLoopback && isLoopback) {
    // Allowed only for local loopback development/testing.
  } else {
    return null
  }

  const pathname = parsed.pathname.replace(/\/+$/, '')
  return `${parsed.origin}${pathname}`
}

export function resolveBillingCallbackBaseUrl({ req, env = process.env } = {}) {
  const configured = sanitizeCallbackBaseUrl(
    env.PUBLIC_BRIDGE_URL || env.BILLING_CALLBACK_BASE_URL,
    { allowLoopback: true },
  )
  if (configured) return configured

  const isProd = env.NODE_ENV === 'production'
  if (!isProd && req?.body?.callback_base_url) {
    const bodyBase = sanitizeCallbackBaseUrl(req.body.callback_base_url, {
      allowLoopback: true,
    })
    if (bodyBase) {
      try {
        if (LOOPBACK_HOST.test(new URL(bodyBase).hostname)) return bodyBase
      } catch {}
    }
  }

  const trustProxy = env.BRIDGE_TRUST_PROXY === '1'
  const rawHostHeader = trustProxy
    ? (req?.get?.('x-forwarded-host') || req?.get?.('host'))
    : req?.get?.('host')
  const host = String(rawHostHeader ?? '')
    .split(',')[0]
    .trim()
  if (!host || /[\s/?#@\\]/.test(host)) return null

  const rawProtoHeader = trustProxy
    ? (req?.get?.('x-forwarded-proto') || req?.protocol || 'https')
    : (req?.protocol || 'http')
  const protoCandidate = String(rawProtoHeader ?? '')
    .split(',')[0]
    .trim()
    .toLowerCase()
  const proto = protoCandidate === 'http' || protoCandidate === 'https' ? protoCandidate : 'https'

  return sanitizeCallbackBaseUrl(`${proto}://${host}`, { allowLoopback: !isProd })
}
