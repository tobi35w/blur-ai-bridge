export const MAX_AUDIO_BYTES = 10 * 1024 * 1024
export const MIN_AUDIO_BYTES = 256
export const DEFAULT_TRANSCRIBE_MODEL = 'whisper-large-v3-turbo'
export const DEFAULT_DEEPGRAM_MODEL = 'nova-3'

const GROQ_TRANSCRIBE_URL = 'https://api.groq.com/openai/v1/audio/transcriptions'
const DEEPGRAM_GRANT_URL = 'https://api.deepgram.com/v1/auth/grant'
const DEEPGRAM_LISTEN_REST_URL = 'https://api.deepgram.com/v1/listen'
const DEEPGRAM_LISTEN_WS_URL = 'wss://api.deepgram.com/v1/listen'

export function resolveAudioDescriptor(mimeType) {
  const base = String(mimeType ?? '').split(';')[0].trim().toLowerCase()
  if (base === 'audio/mp4' || base === 'audio/m4a' || base === 'audio/x-m4a') {
    return { filename: 'recording.m4a', mimeType: 'audio/mp4' }
  }
  if (base === 'audio/ogg' || base === 'application/ogg') {
    return { filename: 'recording.ogg', mimeType: 'audio/ogg' }
  }
  if (base === 'audio/wav' || base === 'audio/wave' || base === 'audio/x-wav') {
    return { filename: 'recording.wav', mimeType: 'audio/wav' }
  }
  if (base === 'audio/mpeg' || base === 'audio/mp3') {
    return { filename: 'recording.mp3', mimeType: 'audio/mpeg' }
  }
  return { filename: 'recording.webm', mimeType: 'audio/webm' }
}

export function normalizeWhisperLanguage(langTag) {
  const raw = String(langTag ?? '').trim().toLowerCase()
  if (!raw || raw === 'auto') return null
  const match = raw.match(/^([a-z]{2})(?:[-_][a-z0-9]+)?$/)
  return match ? match[1] : null
}

export function normalizeDeepgramLanguage(langTag) {
  const raw = String(langTag ?? '').trim().toLowerCase()
  if (!raw || raw === 'auto') return 'en'
  const match = raw.match(/^([a-z]{2})(?:[-_][a-z0-9]+)?$/)
  if (!match) return 'en'
  return match[1] === 'en' ? 'en' : match[1]
}

export function sanitizeKeyterms(keyterms) {
  if (!Array.isArray(keyterms)) return []
  const seen = new Set()
  const cleaned = []
  for (const item of keyterms) {
    const term = String(item ?? '')
      .replace(/[^a-zA-Z0-9'\-\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (term.length < 2 || term.length > 40) continue
    const lower = term.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    cleaned.push(term)
    if (cleaned.length >= 15) break
  }
  return cleaned
}

export function buildDeepgramStreamUrl({
  model = DEFAULT_DEEPGRAM_MODEL,
  language,
  encoding,
  sampleRate,
  channels = 1,
  keyterms,
} = {}) {
  const params = new URLSearchParams({
    model: String(model || DEFAULT_DEEPGRAM_MODEL).trim() || DEFAULT_DEEPGRAM_MODEL,
    language: normalizeDeepgramLanguage(language),
    smart_format: 'true',
    punctuate: 'true',
    interim_results: 'true',
    endpointing: '400',
    utterance_end_ms: '1200',
    vad_events: 'true',
  })
  if (encoding === 'linear16') {
    const rate = Number(sampleRate)
    const clampedRate =
      Number.isFinite(rate) && rate >= 8000 && rate <= 48000 ? Math.floor(rate) : 16000
    params.set('encoding', 'linear16')
    params.set('sample_rate', String(clampedRate))
    params.set('channels', String(Number(channels) === 2 ? 2 : 1))
  }
  for (const term of sanitizeKeyterms(keyterms)) {
    params.append('keyterm', term)
  }
  return `${DEEPGRAM_LISTEN_WS_URL}?${params.toString()}`
}

function parsePositiveMs(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 1000 ? Math.floor(n) : fallback
}

export function createTranscriptionProvider({
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const getGroqModel = () =>
    String(env.GROQ_MODEL_TRANSCRIBE ?? '').trim() || DEFAULT_TRANSCRIBE_MODEL
  const getDeepgramModel = () =>
    String(env.DEEPGRAM_MODEL_TRANSCRIBE ?? '').trim() || DEFAULT_DEEPGRAM_MODEL
  const timeoutMs = parsePositiveMs(
    env.DEEPGRAM_TRANSCRIBE_TIMEOUT_MS || env.GROQ_TRANSCRIBE_TIMEOUT_MS,
    30000,
  )

  const getDeepgramKey = () => String(env.DEEPGRAM_API_KEY ?? '').trim()
  const getGroqKey = () => String(env.GROQ_API_KEY ?? '').trim()

  const issueStreamToken = async ({ language } = {}) => {
    const apiKey = getDeepgramKey()
    if (!apiKey) {
      throw Object.assign(
        new Error(
          'Add DEEPGRAM_API_KEY to blur-ai-bridge/.env to enable live Deepgram voice transcription.',
        ),
        { statusCode: 503, code: 'DEEPGRAM_NOT_CONFIGURED' },
      )
    }

    const model = getDeepgramModel()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15000)

    try {
      const response = await fetchImpl(DEEPGRAM_GRANT_URL, {
        method: 'POST',
        headers: {
          Authorization: `Token ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl_seconds: 60 }),
        signal: controller.signal,
      })

      if (!response.ok) {
        await response.text().catch(() => '')
        if (response.status === 401 || response.status === 403) {
          throw Object.assign(
            new Error('Deepgram rejected the API key. Check DEEPGRAM_API_KEY permissions (needs Member or Admin to grant tokens).'),
            { statusCode: 503, code: 'DEEPGRAM_AUTH_ERROR' },
          )
        }
        if (response.status === 429) {
          throw Object.assign(
            new Error('Voice transcription is busy right now. Please try again shortly.'),
            { statusCode: 429, code: 'TRANSCRIPTION_RATE_LIMIT' },
          )
        }
        throw Object.assign(
          new Error('Could not start live voice stream right now. Please retry.'),
          { statusCode: 502, code: 'TRANSCRIPTION_UPSTREAM_ERROR' },
        )
      }

      const data = await response.json()
      const token = String(data?.access_token ?? '').trim()
      if (!token) {
        throw Object.assign(
          new Error('Deepgram did not return a stream token. Please retry.'),
          { statusCode: 502, code: 'TRANSCRIPTION_UPSTREAM_ERROR' },
        )
      }

      return {
        provider: 'deepgram',
        token,
        auth_scheme: 'bearer',
        expires_in: Number(data?.expires_in) || 60,
        model,
        ws_url: buildDeepgramStreamUrl({ model, language }),
      }
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted) {
        throw Object.assign(
          new Error('Timed out starting live voice transcription. Please retry.'),
          { statusCode: 504, code: 'TRANSCRIPTION_TIMEOUT' },
        )
      }
      if (error?.statusCode) throw error
      throw Object.assign(
        new Error('Could not connect to Deepgram right now.'),
        { statusCode: 502, code: 'TRANSCRIPTION_NETWORK_ERROR' },
      )
    } finally {
      clearTimeout(timer)
    }
  }

  const transcribe = async ({ buffer, mimeType, language } = {}) => {
    const deepgramKey = getDeepgramKey()
    const groqKey = getGroqKey()
    const model = deepgramKey ? getDeepgramModel() : getGroqModel()

    if (!Buffer.isBuffer(buffer)) {
      throw Object.assign(new Error('Missing audio recording payload.'), {
        statusCode: 400,
        code: 'INVALID_AUDIO_PAYLOAD',
      })
    }
    if (buffer.length > MAX_AUDIO_BYTES) {
      throw Object.assign(
        new Error('Voice clip is too large. Please keep clips under 10 MB.'),
        { statusCode: 413, code: 'AUDIO_TOO_LARGE' },
      )
    }
    if (buffer.length < MIN_AUDIO_BYTES) {
      return { text: '', model, skipped: true }
    }

    if (!deepgramKey && !groqKey) {
      throw Object.assign(
        new Error('Voice transcription service is not configured right now.'),
        { statusCode: 503, code: 'TRANSCRIPTION_UNAVAILABLE' },
      )
    }

    const descriptor = resolveAudioDescriptor(mimeType)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const startedAt = Date.now()

    try {
      if (deepgramKey) {
        const params = new URLSearchParams({
          model,
          language: normalizeDeepgramLanguage(language),
          smart_format: 'true',
          punctuate: 'true',
        })
        const response = await fetchImpl(
          `${DEEPGRAM_LISTEN_REST_URL}?${params.toString()}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Token ${deepgramKey}`,
              'Content-Type': descriptor.mimeType,
            },
            body: buffer,
            signal: controller.signal,
          },
        )

        if (!response.ok) {
          await response.text().catch(() => '')
          if (response.status === 429) {
            throw Object.assign(
              new Error('Voice transcription is busy right now. Please try again shortly.'),
              { statusCode: 429, code: 'TRANSCRIPTION_RATE_LIMIT' },
            )
          }
          throw Object.assign(
            new Error('Deepgram transcription failed upstream. Please retry or type your message.'),
            { statusCode: 502, code: 'TRANSCRIPTION_UPSTREAM_ERROR' },
          )
        }

        const data = await response.json()
        const transcript =
          data?.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? ''
        return {
          text: String(transcript).trim(),
          model,
          provider: 'deepgram',
          duration_ms: Math.max(0, Date.now() - startedAt),
        }
      }

      const form = new FormData()
      form.append(
        'file',
        new Blob([buffer], { type: descriptor.mimeType }),
        descriptor.filename,
      )
      form.append('model', model)
      form.append('response_format', 'json')

      const isoLang = normalizeWhisperLanguage(language)
      if (isoLang) {
        form.append('language', isoLang)
      }

      const response = await fetchImpl(GROQ_TRANSCRIBE_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${groqKey}`,
        },
        body: form,
        signal: controller.signal,
      })

      if (!response.ok) {
        await response.text().catch(() => '')
        if (response.status === 429) {
          throw Object.assign(
            new Error('Voice transcription is busy right now. Please try again shortly.'),
            { statusCode: 429, code: 'TRANSCRIPTION_RATE_LIMIT' },
          )
        }
        throw Object.assign(
          new Error('Voice transcription failed upstream. Please retry or type your message.'),
          { statusCode: 502, code: 'TRANSCRIPTION_UPSTREAM_ERROR' },
        )
      }

      const data = await response.json()
      return {
        text: String(data?.text ?? '').trim(),
        model,
        provider: 'groq',
        duration_ms: Math.max(0, Date.now() - startedAt),
      }
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted) {
        throw Object.assign(
          new Error('Voice transcription timed out. Please retry with a shorter clip.'),
          { statusCode: 504, code: 'TRANSCRIPTION_TIMEOUT' },
        )
      }
      if (error?.statusCode) throw error
      throw Object.assign(
        new Error('Could not complete voice transcription right now.'),
        { statusCode: 502, code: 'TRANSCRIPTION_NETWORK_ERROR' },
      )
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    transcribe,
    issueStreamToken,
    isConfigured: () => Boolean(getDeepgramKey() || getGroqKey()),
    isDeepgramConfigured: () => Boolean(getDeepgramKey()),
  }
}
