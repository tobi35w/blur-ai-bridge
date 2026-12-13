import crypto from 'node:crypto'
import WebSocket, { WebSocketServer } from 'ws'
import {
  buildDeepgramStreamUrl,
  DEFAULT_DEEPGRAM_MODEL,
  sanitizeKeyterms,
} from './transcriptionProvider.js'

const TICKET_TTL_MS = 60 * 1000
const MAX_TICKETS = 1000
const MAX_EARLY_BUFFER = 64
const MAX_RELAY_MS = 10 * 60 * 1000
const ALLOWED_CONTROL_TYPES = new Set(['KeepAlive', 'Finalize', 'CloseStream'])

function parseProtocolTicket(headerValue) {
  const parts = String(headerValue ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  if (parts.length < 2 || parts[0] !== 'blur-ticket') return null
  return parts[1]
}

function normalizeControlFrame(rawData) {
  let text
  if (typeof rawData === 'string') {
    text = rawData
  } else if (Buffer.isBuffer(rawData)) {
    text = rawData.toString('utf8')
  } else {
    return null
  }
  if (text.length > 256) return null
  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object') return null
    if (!ALLOWED_CONTROL_TYPES.has(parsed.type)) return null
    return JSON.stringify({ type: parsed.type })
  } catch {
    return null
  }
}

function rejectUpgrade(socket, statusLine) {
  try {
    socket.write(`${statusLine}\r\nConnection: close\r\n\r\n`)
  } catch {}
  try {
    socket.destroy()
  } catch {}
}

function resolveRelayWsUrl({ req, env }) {
  const configured = String(env.PUBLIC_BRIDGE_URL ?? '').trim().replace(/\/+$/, '')
  if (configured) {
    return `${configured.replace(/^http/i, 'ws')}/api/transcribe/stream`
  }
  const trustProxy = env.BRIDGE_TRUST_PROXY === '1'
  const rawProto = trustProxy
    ? (req?.get?.('x-forwarded-proto') || req?.protocol || 'https')
    : (req?.protocol || 'http')
  const proto = String(rawProto).split(',')[0].trim().toLowerCase() === 'https' ? 'wss' : 'ws'
  const rawHost = trustProxy
    ? (req?.get?.('x-forwarded-host') || req?.get?.('host'))
    : req?.get?.('host')
  const host = String(rawHost ?? '').split(',')[0].trim() || `localhost:${env.PORT || 8787}`
  return `${proto}://${host}/api/transcribe/stream`
}

export function createTranscribeRelay({
  env = process.env,
  corsOptions,
  WebSocketImpl = WebSocket,
  WebSocketServerImpl = WebSocketServer,
  now = Date.now,
} = {}) {
  const tickets = new Map()
  const activeClosers = new Set()
  let activeWss = null

  const getApiKey = () => String(env.DEEPGRAM_API_KEY ?? '').trim()
  const getModel = () =>
    String(env.DEEPGRAM_MODEL_TRANSCRIBE ?? '').trim() || DEFAULT_DEEPGRAM_MODEL

  const pruneExpiredTickets = () => {
    const current = now()
    for (const [key, entry] of tickets.entries()) {
      if (!entry || entry.expiresAt <= current) {
        tickets.delete(key)
      }
    }
    while (tickets.size >= MAX_TICKETS) {
      tickets.delete(tickets.keys().next().value)
    }
  }

  const issueRelayTicket = async ({
    userId,
    language,
    encoding,
    sampleRate,
    channels,
    keyterms,
    req,
  } = {}) => {
    const apiKey = getApiKey()
    if (!apiKey) {
      throw Object.assign(
        new Error(
          'Add DEEPGRAM_API_KEY to blur-ai-bridge/.env to enable live Deepgram voice transcription.',
        ),
        { statusCode: 503, code: 'DEEPGRAM_NOT_CONFIGURED' },
      )
    }

    pruneExpiredTickets()
    const model = getModel()
    const ticket = crypto.randomBytes(24).toString('base64url')
    const normalizedEncoding = encoding === 'linear16' ? 'linear16' : null
    const parsedRate = Number(sampleRate)
    const normalizedSampleRate =
      Number.isFinite(parsedRate) && parsedRate >= 8000 && parsedRate <= 48000
        ? Math.floor(parsedRate)
        : 16000
    const normalizedChannels = Number(channels) === 2 ? 2 : 1
    const normalizedKeyterms = sanitizeKeyterms(keyterms)

    tickets.set(ticket, {
      userId: userId || null,
      language: String(language ?? '').trim(),
      encoding: normalizedEncoding,
      sampleRate: normalizedSampleRate,
      channels: normalizedChannels,
      keyterms: normalizedKeyterms,
      model,
      expiresAt: now() + TICKET_TTL_MS,
    })

    return {
      provider: 'deepgram',
      mode: 'relay',
      token: ticket,
      auth_scheme: 'blur-ticket',
      expires_in: Math.floor(TICKET_TTL_MS / 1000),
      model,
      ws_url: resolveRelayWsUrl({ req, env }),
    }
  }

  const attachToServer = (server) => {
    const wss = new WebSocketServerImpl({
      noServer: true,
      handleProtocols: (protocols) =>
        protocols.has('blur-ticket') ? 'blur-ticket' : false,
    })
    activeWss = wss

    const handleUpgrade = (req, socket, head) => {
      const requestPath =
        String(req.url ?? '')
          .split('?')[0]
          .replace(/\/+$/, '')
          .toLowerCase() || '/'
      if (requestPath !== '/api/transcribe/stream') return

      const origin = String(req.headers.origin ?? '').trim()
      if (origin && typeof corsOptions?.origin === 'function') {
        let originAllowed = false
        corsOptions.origin(origin, (_err, allowed) => {
          originAllowed = Boolean(allowed)
        })
        if (!originAllowed) {
          rejectUpgrade(socket, 'HTTP/1.1 403 Forbidden')
          return
        }
      }

      const ticket = parseProtocolTicket(req.headers['sec-websocket-protocol'])
      const entry = ticket ? tickets.get(ticket) : null
      if (ticket) tickets.delete(ticket)

      if (!entry || entry.expiresAt <= now()) {
        rejectUpgrade(socket, 'HTTP/1.1 401 Unauthorized')
        return
      }

      const apiKey = getApiKey()
      if (!apiKey) {
        rejectUpgrade(socket, 'HTTP/1.1 503 Service Unavailable')
        return
      }

      wss.handleUpgrade(req, socket, head, (clientWs) => {
        const wsOpenState = WebSocketImpl.OPEN ?? 1
        const wsConnectingState = WebSocketImpl.CONNECTING ?? 0
        const upstreamUrl = buildDeepgramStreamUrl({
          model: entry.model,
          language: entry.language,
          encoding: entry.encoding,
          sampleRate: entry.sampleRate,
          channels: entry.channels,
          keyterms: entry.keyterms,
        })

        const upstreamWs = new WebSocketImpl(upstreamUrl, {
          headers: {
            Authorization: `Token ${apiKey}`,
          },
        })

        const earlyBuffer = []
        let closed = false

        const closeBoth = (code = 1000, reason = '') => {
          if (closed) return
          closed = true
          clearTimeout(maxTimer)
          activeClosers.delete(closeBoth)
          earlyBuffer.length = 0
          try {
            if (upstreamWs.readyState === wsOpenState) {
              upstreamWs.send(JSON.stringify({ type: 'CloseStream' }))
            }
          } catch {}
          try {
            if (
              upstreamWs.readyState === wsOpenState ||
              upstreamWs.readyState === wsConnectingState
            ) {
              upstreamWs.close(code, reason)
            }
          } catch {}
          try {
            if (
              clientWs.readyState === wsOpenState ||
              clientWs.readyState === wsConnectingState
            ) {
              clientWs.close(code, reason)
            }
          } catch {}
        }

        const maxTimer = setTimeout(() => closeBoth(1000, 'Session timed out'), MAX_RELAY_MS)
        activeClosers.add(closeBoth)

        upstreamWs.on('open', () => {
          if (closed) return
          while (earlyBuffer.length > 0) {
            const item = earlyBuffer.shift()
            try {
              upstreamWs.send(item.payload, item.options)
            } catch {}
          }
        })

        upstreamWs.on('message', (data, isBinary) => {
          if (closed || clientWs.readyState !== wsOpenState) return
          if (!isBinary) {
            clientWs.send(typeof data === 'string' ? data : data.toString('utf8'))
          }
        })

        upstreamWs.on('close', (code) => {
          if (code >= 1002 && code !== 1005) {
            console.warn('[transcribe-relay] upstream close', code)
          }
          const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000
          closeBoth(safeCode)
        })

        upstreamWs.on('error', (err) => {
          console.warn('[transcribe-relay] upstream error', err?.message || 'unknown')
          closeBoth(1011, 'Upstream voice stream failed')
        })

        clientWs.on('message', (data, isBinary) => {
          if (closed) return
          let payload = null
          let options = undefined
          if (isBinary) {
            payload = data
            options = { binary: true }
          } else {
            const control = normalizeControlFrame(data)
            if (!control) return
            payload = control
          }

          if (upstreamWs.readyState === wsOpenState) {
            try {
              upstreamWs.send(payload, options)
            } catch {}
          } else if (upstreamWs.readyState === wsConnectingState) {
            if (earlyBuffer.length < MAX_EARLY_BUFFER) {
              earlyBuffer.push({ payload, options })
            }
          }
        })

        clientWs.on('close', () => closeBoth(1000))
        clientWs.on('error', () => closeBoth(1011))
      })
    }

    server.on('upgrade', handleUpgrade)
    return () => {
      server.off('upgrade', handleUpgrade)
    }
  }

  const close = () => {
    for (const closer of [...activeClosers]) {
      closer(1001, 'Server shutting down')
    }
    tickets.clear()
    try {
      activeWss?.close()
    } catch {}
    activeWss = null
  }

  return {
    issueRelayTicket,
    attachToServer,
    close,
  }
}
