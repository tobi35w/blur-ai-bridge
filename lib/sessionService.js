import { randomUUID } from 'node:crypto'
import { sessionData } from '../prompts/promptContext.js'
import { DAILY_SESSIONS, canonicalAccessPath } from './accessPolicy.js'
import { practicePressure } from './trainingRules.js'
import {
  accessError,
  normalizeAccessError,
  projectSession,
  hasFeature,
} from './entitlements.js'

const fail = (message, statusCode = 400) =>
  Object.assign(new Error(message), { statusCode })
const first = (value) => (Array.isArray(value) ? value[0] : value)
const id = (value) => {
  const result = String(value ?? '').trim()
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      result,
    )
  )
    throw fail('Invalid session or catalog identifier.')
  return result
}
const key = (value) => {
  const result = String(value ?? '')
  if (!/^[a-zA-Z0-9_-]{8,100}$/.test(result))
    throw fail(
      'A request identifier is required. Reopen this conversation and retry.',
    )
  return result
}

export function createSessionService({
  supabaseRest,
  supabaseAdminRest,
  getUserIdFromRequest,
  entitlements,
  training,
}) {
  const actor = async (req) => req.userId ?? getUserIdFromRequest(req)
  const rpc = async (name, body) => {
    try {
      return first(
        await supabaseAdminRest({
          path: `/rest/v1/rpc/${name}`,
          method: 'POST',
          body,
        }),
      )
    } catch (error) {
      throw normalizeAccessError(error)
    }
  }
  const token = (req) =>
    String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
  const readRaw = async (req, sessionId) => {
    const userId = await actor(req)
    const row = await rpc('blur_read_session', {
      p_user_id: userId,
      p_session_id: id(sessionId),
    })
    if (!row)
      throw fail('This conversation was not found for your account.', 404)
    return row
  }
  const access = (req) =>
    entitlements
      ? entitlements.get(req)
      : Promise.resolve(
          req.access ?? { features: { replay: true, detailed_feedback: true } },
        )
  const present = async (req, row) => projectSession(row, await access(req))
  const read = async (req, sessionId) =>
    present(req, await readRaw(req, sessionId))
  const inputFrom = (row) => ({
    scenario: row.meta?.scenario_snapshot ?? {},
    character: row.meta?.character_snapshot ?? {},
    sessionContext: row.meta?.session_context ?? {},
    userProfile: row.meta?.profile_snapshot ?? {},
    messages: row.messages ?? [],
  })
  const cacheWrites = new Map()
  const saveTaskCache = ({ userId, sessionId, cacheKey, entry }) => {
    if (!supabaseAdminRest || !userId || !sessionId || !cacheKey) return Promise.resolve()
    const idKey = String(sessionId)
    const prev = cacheWrites.get(idKey) ?? Promise.resolve()
    const next = prev
      .catch(() => {})
      .then(async () => {
        const filter = `id=eq.${encodeURIComponent(idKey)}&user_id=eq.${encodeURIComponent(userId)}&completed_at=not.is.null`
        const existing = first(
          await supabaseAdminRest({
            path: `/rest/v1/simulation_history?${filter}&select=meta&limit=1`,
          }),
        )
        if (!existing) return
        const currentMeta = existing.meta && typeof existing.meta === 'object' ? existing.meta : {}
        const nextMeta = {
          ...currentMeta,
          ai_cache: {
            ...(currentMeta.ai_cache && typeof currentMeta.ai_cache === 'object' ? currentMeta.ai_cache : {}),
            [cacheKey]: entry,
          },
        }
        await supabaseAdminRest({
          path: `/rest/v1/simulation_history?${filter}`,
          method: 'PATCH',
          body: { meta: nextMeta },
          prefer: 'return=minimal',
        })
      })
      .catch(() => {})
      .finally(() => {
        if (cacheWrites.get(idKey) === next) cacheWrites.delete(idKey)
      })
    cacheWrites.set(idKey, next)
    return next
  }
  return {
    read,
    readRaw,
    present,
    inputFrom,
    saveTaskCache,
    async usage(req) {
      return rpc('practice_usage', {
        p_user_id: await actor(req),
        p_daily_limit: DAILY_SESSIONS,
      })
    },
    async start(req) {
      const userId = await actor(req)
      const body = req.body ?? {}
      const requestKey = key(body.requestId)
      const existing = first(
        await supabaseAdminRest({
          path: `/rest/v1/simulation_history?user_id=eq.${encodeURIComponent(userId)}&client_request_id=eq.${requestKey}&select=*&limit=1`,
        }),
      )
      if (existing) return read(req, existing.id)
      const selectCatalog = async (table, value, slug) => {
        const filter = value
          ? `id=eq.${id(value)}`
          : `slug=eq.${encodeURIComponent(String(slug ?? '').slice(0, 100))}`
        const row = first(
          await supabaseRest({
            path: `/rest/v1/${table}?${filter}&select=*&limit=1`,
            token: token(req),
          }),
        )
        if (!row || !(row.is_system_default || row.creator_id === userId || row.is_public))
          throw fail('This scenario or character is unavailable.', 404)
        return row
      }
      const [scenario, character, profileRows] = await Promise.all([
        selectCatalog('scenarios', body.scenarioId, body.scenario_slug),
        selectCatalog('characters', body.characterId, body.character_slug),
        supabaseRest({
          path: `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=id,first_name,last_name,username,level,timezone,onboarding_done,practice_preferences&limit=1`,
          token: token(req),
        }),
      ])
      const profile = first(profileRows)
      if (!profile)
        throw fail('Your profile is unavailable. Please retry.', 503)
      if (character.is_active === false)
        throw fail('This character is unavailable.', 404)
      if (
        scenario.is_onboarding_only &&
        (profile.onboarding_done || !body.is_onboarding)
      )
        throw fail('Choose a scenario from your practice library.', 403)
      if (
        character.is_onboarding_locked &&
        (profile.onboarding_done ||
          character.locked_to_scenario_id !== scenario.id)
      )
        throw fail('This character is reserved for the introduction.', 403)
      const context = sessionData({
        mode: body.mode ?? profile.practice_preferences?.mode,
        difficulty: body.difficulty ?? scenario.difficulty,
        hint_level: profile.practice_preferences?.hints,
      })
      const account = await access(req)
      const practiceContext = training ? await training.sessionContext(req, body) : {}
      const overrides = body.personality ?? {}
      if (
        !overrides ||
        typeof overrides !== 'object' ||
        Array.isArray(overrides)
      )
        throw fail('Invalid personality settings.')
      const allowedTraits = hasFeature(account, 'advanced_customization')
        ? ['warmth', 'directness', 'patience', 'humor', 'strictness']
        : ['warmth', 'patience']
      for (const [trait, value] of Object.entries(overrides)) {
        if (!allowedTraits.includes(trait))
          throw accessError(
            'PLAN_REQUIRED',
            'Advanced personality customization requires Pro.',
            403,
            'pro',
          )
        if (!Number.isInteger(value) || value < 0 || value > 100)
          throw fail('Personality values must be between 0 and 100.')
        character[trait] = value
      }
      if (body.hints != null || body.turnLimit != null) {
        if (!hasFeature(account, 'advanced_controls'))
          throw accessError(
            'PLAN_REQUIRED',
            'Advanced simulation controls require Premium.',
            403,
            'premium',
          )
        if (body.hints != null && !['low', 'mid', 'high'].includes(body.hints))
          throw fail('Choose a valid coaching level.')
        if (body.hints != null) context.hint_level = body.hints
      }
      const maxTurns = account.limits?.turn_limit ?? 30
      const turnLimit =
        body.turnLimit == null ? maxTurns : Number(body.turnLimit)
      if (!Number.isInteger(turnLimit) || turnLimit < 5 || turnLimit > maxTurns)
        throw fail(`Choose a session length between 5 and ${maxTurns} replies.`)
      Object.assign(context, practiceContext)
      context.turn_limit = context.practice_mode === 'focus' ? Math.min(10, turnLimit) : turnLimit
      const row = await rpc('start_practice_session', {
        p_user_id: userId,
        p_request_id: requestKey,
        p_scenario_id: scenario.id,
        p_character_id: character.id,
        p_meta: {
          session_context: context,
          scenario_snapshot: scenario,
          character_snapshot: character,
          profile_snapshot: (() => {
            const first = String(profile.first_name ?? '').trim()
            const last = String(profile.last_name ?? '').trim()
            const username = String(profile.username ?? '').trim()
            const displayName = [first, last].filter(Boolean).join(' ') || username
            return {
              first_name: first || username,
              last_name: last,
              username,
              display_name: displayName,
            }
          })(),
          is_onboarding: Boolean(scenario.is_onboarding_only),
        },
        p_daily_limit: DAILY_SESSIONS,
      })
      return present(req, row)
    },
    async begin(req) {
      const row = await readRaw(req, req.body?.sessionId)
      const opening = req.body?.phase === 'opening'
      const playerText = opening ? '' : String(req.body?.text ?? '').trim()
      if (!opening && (!playerText || playerText.length > 600))
        throw fail('Write a reply of 1–600 characters.')
      const requestKey = key(req.body?.requestId)
      const lease = randomUUID()
      const result = await rpc('begin_practice_turn', {
        p_user_id: row.user_id,
        p_session_id: row.id,
        p_request_id: requestKey,
        p_text: playerText,
        p_lease: lease,
      })
      if (result?.busy)
        throw fail(
          'The previous reply is still being saved. Please retry in a moment.',
          409,
        )
      if (result?.error) throw fail(result.error, 409)
      if (result?.replay)
        return {
          replay:
            row.completed_at && !hasFeature(await access(req), 'replay')
              ? { assistant_text: '', ended: true }
              : result.turn,
          session: await present(req, result.session),
          input: { ...inputFrom(result.session), phase: 'replay' },
        }
      const saved = result?.session ?? row
      const input = inputFrom(saved)
      input.messages = [
        ...input.messages,
        ...(playerText ? [{ role: 'user', content: playerText }] : []),
      ]
      input.phase = playerText ? 'reply' : 'opening'
      input.sessionContext = practicePressure(input.sessionContext, input.messages.filter((message) => message.role === 'user').length)
      input.turn_limit = result.turn_limit ?? 30
      input.subscription_tier = result.tier ?? (await access(req)).tier
      let committed = false
      return {
        input,
        async commit(content, metadata) {
          const session = await rpc('complete_practice_turn', {
            p_user_id: row.user_id,
            p_session_id: row.id,
            p_request_id: requestKey,
            p_lease: lease,
            p_reply: content,
            p_ended: Boolean(metadata.ended),
            p_end_reason: metadata.completionReason,
            p_charge: metadata._moderated !== true,
          })
          if (!session?.id)
            throw fail(
              'Your reply could not be saved. Retry to recover it.',
              503,
            )
          committed = true
          return present(req, session)
        },
        async fail() {
          if (!committed)
            await rpc('fail_practice_turn', {
              p_user_id: row.user_id,
              p_session_id: row.id,
              p_request_id: requestKey,
              p_lease: lease,
            }).catch(() => {})
        },
      }
    },
    async finish(req) {
      const row = await rpc('finish_practice_session', {
        p_user_id: await actor(req),
        p_session_id: id(req.body?.sessionId),
      })
      return present(req, row)
    },
    async taskInput(req) {
      const row = await readRaw(req, req.body?.sessionId)
      const taskName = req.body?.task
      if (
        canonicalAccessPath(req.path) === '/ai/task' &&
        taskName !== 'subtext_xray' &&
        row.status !== 'active'
      )
        throw fail('This simulation has finished.', 409)
      if (canonicalAccessPath(req.path) === '/ai/task' && taskName === 'choices' && row.meta?.session_context?.practice_mode === 'reality')
        throw accessError('REALITY_UNGUIDED', 'Guided replies are unavailable in Reality Mode.', 403)
      if (canonicalAccessPath(req.path) === '/ai/task' && (taskName === 'draft_coach' || taskName === 'subtext_xray')) {
        const account = await access(req)
        if (!hasFeature(account, 'detailed_feedback')) {
          throw accessError('PLAN_REQUIRED', 'This feature requires Pro.', 403, 'pro')
        }
      }
      return {
        ...inputFrom(row),
        sessionId: row.id,
        userId: row.user_id,
        completedAt: row.completed_at ?? null,
        sessionMeta: row.meta ?? {},
        task: taskName,
        ...(req.body?.draftText != null ? { draftText: String(req.body.draftText) } : {}),
        ...(req.body?.situationText != null ? { situationText: String(req.body.situationText) } : {}),
        conversation: row.messages ?? [],
        judgeResult: row.judgement ?? row.ai_feedback,
      }
    },
  }
}
