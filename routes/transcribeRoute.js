import express from 'express'
import { MAX_AUDIO_BYTES, MIN_AUDIO_BYTES } from '../lib/transcriptionProvider.js'

const rawAudioParser = express.raw({
  type: ['audio/*', 'video/webm', 'application/octet-stream'],
  limit: MAX_AUDIO_BYTES,
})

function sendTranscribeError(res, error, fallback) {
  const status =
    Number.isInteger(error?.statusCode) && error.statusCode >= 400
      ? error.statusCode
      : 500
  const exposeMessage =
    status < 500 ||
    [
      'TRANSCRIPTION_UNAVAILABLE',
      'DEEPGRAM_NOT_CONFIGURED',
      'DEEPGRAM_AUTH_ERROR',
      'TRANSCRIPTION_TIMEOUT',
      'TRANSCRIPTION_UPSTREAM_ERROR',
      'BRIDGE_OVERLOADED',
    ].includes(error?.code)

  return res.status(status).json({
    error: exposeMessage && error?.message ? error.message : fallback,
    ...(error?.code ? { code: error.code } : {}),
    ...(error?.resets_at ? { resets_at: error.resets_at } : {}),
  })
}

export function registerTranscribeRoute(
  app,
  { transcribeAudio, issueRelayTicket, issueStreamToken, polishTranscript, withCapacity },
) {
  app.post('/api/transcribe/token', async (req, res) => {
    try {
      await req.reserveAiBudget?.()
      const result = await withCapacity('transcribe', () =>
        issueRelayTicket
          ? issueRelayTicket({
              userId: req.userId,
              language: req.body?.language,
              encoding: req.body?.encoding,
              sampleRate: req.body?.sample_rate,
              channels: req.body?.channels,
              keyterms: req.body?.keyterms,
              req,
            })
          : issueStreamToken({ language: req.body?.language }),
      )
      return res.json(result)
    } catch (error) {
      return sendTranscribeError(
        res,
        error,
        'Could not start live voice stream. Please try again.',
      )
    }
  })

  app.post('/api/transcribe/polish', async (req, res) => {
    try {
      const rawText = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 2000) : ''
      if (!rawText) {
        return res.json({ text: '', polished: false })
      }
      if (rawText.split(/\s+/).filter(Boolean).length < 2 || typeof polishTranscript !== 'function') {
        return res.json({ text: rawText, polished: false })
      }

      await req.reserveAiBudget?.()
      const result = await withCapacity('transcribe-polish', () =>
        polishTranscript({
          text: rawText,
          context: req.body?.context && typeof req.body.context === 'object' ? req.body.context : {},
        }),
      )
      return res.json(result)
    } catch {
      const fallback = typeof req.body?.text === 'string' ? req.body.text.trim().slice(0, 2000) : ''
      return res.json({ text: fallback, polished: false })
    }
  })

  app.post('/api/transcribe', rawAudioParser, async (req, res) => {
    try {
      if (!Buffer.isBuffer(req.body)) {
        return res.status(400).json({
          error: 'Missing audio recording payload.',
          code: 'INVALID_AUDIO_PAYLOAD',
        })
      }

      if (req.body.length < MIN_AUDIO_BYTES) {
        return res.json({ text: '', skipped: true })
      }

      await req.reserveAiBudget?.()

      const result = await withCapacity('transcribe', () =>
        transcribeAudio({
          buffer: req.body,
          mimeType: req.headers['content-type'],
          language: req.headers['x-voice-language'],
        }),
      )

      return res.json(result)
    } catch (error) {
      return sendTranscribeError(
        res,
        error,
        'Voice transcription failed. Please try again.',
      )
    }
  })
}
