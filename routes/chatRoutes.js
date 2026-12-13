import { lastUserText, moderateMessage } from '../lib/moderation.js'
import { buildRoleplayMessages } from '../lib/roleplay.js'
import {
  generateGroundedCharacterReply,
  needsReplyGrounding,
} from '../lib/replyGrounding.js'
import {
  containsEndToken,
  shouldAcceptModelEndTag,
  stripControlTokens,
  createEndTokenFilter,
  createSseDecoder,
} from '../prompts/sessionProtocol.js'
import { isExplicitStopRequest } from '../prompts/promptContext.js'
import { errorResponse, hasFeature } from '../lib/entitlements.js'

const writeEvent = (res, payload) => {
  if (!res.destroyed && !res.writableEnded)
    res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

export function registerChatRoutes(
  app,
  {
    complete,
    withCapacity,
    measureTask,
    recordUsage,
    model,
    maxModel,
    options: defaults,
    roleplaySettings,
    roleplayCatalog,
    sessions,
  },
) {
  const handle = async (req, res, legacy = false) => {
    const highestQuality = hasFeature(req.access, 'highest_quality_ai')
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), highestQuality ? 60000 : 45000)
    const disconnect = () => controller.abort()
    res.on('close', disconnect)
    let turn
    try {
      const supplied = req.body ?? {}
      if (supplied.raw === true)
        return res
          .status(403)
          .json({ error: 'Raw provider access is not available.' })
      if (sessions) turn = await sessions.begin(req)
      const body = turn?.input ?? supplied
      if (!Array.isArray(body.messages))
        throw Object.assign(new Error('messages must be an array'), {
          statusCode: 400,
        })
      if (JSON.stringify(body.messages).length > 150000)
        throw Object.assign(new Error('Conversation is too large'), {
          statusCode: 413,
        })
      const stream = !legacy && supplied.stream === true
      const raw = false
      const opening = !raw && body.phase === 'opening'
      const checkGrounding = !raw && needsReplyGrounding(body)
      const completedMetadata = async (content, metadata) => {
        const stopped =
          !opening && isExplicitStopRequest(lastUserText(body.messages))
        const capped =
          !opening &&
          body.messages.filter((message) => message.role === 'user').length >=
            (body.turn_limit ?? 30)
        const modelEnded =
          Boolean(metadata.ended) &&
          !opening &&
          shouldAcceptModelEndTag({
            assistantContent: content,
            messages: body.messages,
          })
        const ended = Boolean(modelEnded || stopped || capped)
        const completionReason = stopped
          ? 'user_wants_to_stop'
          : capped
            ? 'turn_limit'
            : ended
              ? 'resolved'
              : null
        const session = turn?.commit
          ? await turn.commit(content, { ...metadata, ended, completionReason })
          : turn?.session
        return { ...metadata, ended, ...(session ? { session } : {}) }
      }
      const send = async (content, metadata = {}) => {
        metadata = await completedMetadata(content, metadata)
        if (stream) {
          res.setHeader('Content-Type', 'text/event-stream')
          res.setHeader('Cache-Control', 'no-cache, no-transform')
          res.flushHeaders?.()
          if (content) writeEvent(res, { delta: content })
          writeEvent(res, { done: true, ...metadata })
          return res.end()
        }
        return res.json(
          legacy
            ? { text: content, ...metadata }
            : {
                message: { role: 'assistant', content },
                done: true,
                ...metadata,
              },
        )
      }
      if (turn?.replay)
        return await send(turn.replay.assistant_text, {
          ended: turn.replay.ended,
          replayed: true,
        })
      // Structured legacy tasks have a separate payload bound. Only player turns
      // go through the unchanged single-message moderation policy.
      if (!raw && !opening) {
        const moderation = moderateMessage(lastUserText(body.messages))
        if (moderation.blocked)
          return await send(moderation.softReply, {
            ended: false,
            _moderated: true,
            reason: moderation.reason,
          })
      }
      const requestModel = highestQuality ? (maxModel || model) : model
      const requestOptions = {
        ...defaults,
        num_predict: highestQuality ? 384 : 256,
        reasoning_effort: 'low',
      }
      return await withCapacity(stream ? 'chat-stream' : 'chat', async () => {
        await req.reserveAiBudget?.()
        if (checkGrounding) {
          const reply = await generateGroundedCharacterReply({
            character: body.character,
            scenario: body.scenario,
            sessionContext: body.sessionContext,
            messages: opening ? [] : body.messages,
            phase: body.phase,
            signal: controller.signal,
          }, {
            complete,
            model: requestModel,
            withCapacity: measureTask,
            recordUsage,
            reasoningEffort: requestOptions.reasoning_effort,
            timeoutMs: highestQuality ? 60000 : 45000,
          })
          return await send(reply, { ended: false, truncated: false })
        }
        const messages = buildRoleplayMessages(
          { ...body, raw, messages: opening ? [] : body.messages },
          roleplaySettings,
          roleplayCatalog,
        )
        const request = {
          model: requestModel,
          messages,
          options: requestOptions,
          stream,
          signal: controller.signal,
        }
        const response = await complete(request)
        if (!response.ok)
          throw Object.assign(
            new Error('Conversation service is temporarily unavailable'),
            { statusCode: response.status },
          )
        if (!stream) {
          const result = await response.json()
          recordUsage?.('chat', result?.usage)
          const content = result?.choices?.[0]?.message?.content
          if (typeof content !== 'string' || !content.trim())
            throw new Error('The conversation returned an empty response')
          return await send(stripControlTokens(content), {
            ended: !opening && containsEndToken(content),
            truncated: result?.choices?.[0]?.finish_reason === 'length',
          })
        }
        if (!response.body)
          throw new Error('Conversation stream is unavailable')
        res.setHeader('Content-Type', 'text/event-stream')
        res.setHeader('Cache-Control', 'no-cache, no-transform')
        res.setHeader('Connection', 'keep-alive')
        res.flushHeaders?.()
        const filter = createEndTokenFilter()
        let ended = false,
          done = false,
          providerFinished = false,
          truncated = false,
          received = false,
          content = ''
        const emit = (delta) => {
          const next = raw ? { text: delta, ended: false } : filter.push(delta)
          if (next.text) {
            received = true
            content += next.text
            writeEvent(res, { delta: next.text })
          }
          ended ||= next.ended && !opening
        }
        const parser = createSseDecoder((event) => {
          if (event.error)
            throw new Error('The conversation stream was interrupted')
          if (event?.usage || event?.x_groq?.usage) {
            recordUsage?.('chat-stream', event.usage ?? event.x_groq.usage)
          }
          if (event.done) {
            done = true
            return
          }
          const choice = event?.choices?.[0]
          if (choice?.finish_reason) providerFinished = true
          if (choice?.finish_reason === 'length') truncated = true
          if (choice?.delta?.content) emit(choice.delta.content)
        })
        const decoder = new TextDecoder()
        for await (const chunk of response.body) {
          parser.push(decoder.decode(chunk, { stream: true }))
          if (done || ended) break
        }
        parser.push(decoder.decode(), true)
        const tail = raw ? { text: '' } : filter.push('', true)
        if (tail.text) {
          received = true
          content += tail.text
          writeEvent(res, { delta: tail.text })
        }
        if (!done && !providerFinished && !ended)
          throw new Error(
            'The conversation stream was interrupted. Please retry.',
          )
        if (!received && !ended)
          throw new Error('The conversation returned an empty response')
        const metadata = await completedMetadata(content, { ended, truncated })
        writeEvent(res, { done: true, ...metadata })
        return res.end()
      })
    } catch (error) {
      await turn?.fail?.()
      if (res.destroyed) return
      const publicError = errorResponse(error, 'The reply could not be completed. Please retry.')
      const message =
        error.name === 'AbortError'
          ? 'The conversation timed out. Please retry.'
          : publicError.body.error
      if (!res.headersSent)
        return res.status(publicError.status).json({
          ...publicError.body,
          error: message,
          code: error.code ?? publicError.body.code,
          required_tier: error.required_tier ?? publicError.body.required_tier,
          resets_at: error.resets_at ?? publicError.body.resets_at,
        })
      writeEvent(res, {
        ...publicError.body,
        error: message,
        code: error.code ?? publicError.body.code,
      })
      return res.end()
    } finally {
      clearTimeout(timeout)
      res.off('close', disconnect)
      controller.abort()
    }
  }
  app.post('/api/chat', (req, res) => handle(req, res))
  app.post('/reply', (req, res) => handle(req, res, true))
}
