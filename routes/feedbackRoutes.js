import { runJsonTask } from '../lib/modelTasks.js'
import { budgetedDependencies } from '../lib/accessPolicy.js'
import { runAiTask } from '../lib/aiTasks.js'
import {
  buildWorkshopInput,
  normalizeWorkshop,
  preparePatternHistory,
  normalizeWeakSpots,
} from '../lib/feedback.js'
import {
  buildModelResponsePrompt,
  buildWeakSpotPrompt,
} from '../prompts/judgingPrompts.js'
import { dataBlock } from '../prompts/promptContext.js'
import { isEvaluatedJudgement, RUBRIC_VERSION } from '../prompts/judgeRules.mjs'
import { accessError, errorResponse, hasFeature } from '../lib/entitlements.js'

function safeLogMessage(error) {
  const raw = String(error?.message ?? 'unknown error')
  if (/^supabase_(?:admin_)?error:/i.test(raw)) {
    return raw.split(/\s+/)[0]
  }
  return raw.slice(0, 200)
}

export function registerFeedbackRoutes(
  app,
  { dependencies, getUserIdFromRequest, supabaseAdminRest, sessions, training },
) {
  const inFlight = new Map()
  const dedupe = (key, work) => {
    if (!key) return work()
    if (!inFlight.has(key)) {
      inFlight.set(
        key,
        Promise.resolve()
          .then(work)
          .finally(() => inFlight.delete(key)),
      )
    }
    return inFlight.get(key)
  }

  app.post('/ai/task', async (req, res) => {
    try {
      const taskName = req.body?.task
      let taskInput
      if (taskName === 'scenario_generator') {
        if (req.access && !hasFeature(req.access, 'scenario_creation')) {
          throw accessError('PLAN_REQUIRED', 'This feature requires Pro.', 403, 'pro')
        }
        taskInput = {
          task: 'scenario_generator',
          situationText: String(req.body?.situationText ?? ''),
        }
      } else if (taskName === 'draft_coach' && !req.body?.sessionId) {
        if (req.access && !hasFeature(req.access, 'detailed_feedback')) {
          throw accessError('PLAN_REQUIRED', 'This feature requires Pro.', 403, 'pro')
        }
        taskInput = {
          task: 'draft_coach',
          draftText: String(req.body?.draftText ?? ''),
          scenario: req.body?.scenario ?? {},
          character: req.body?.character ?? {},
          messages: Array.isArray(req.body?.messages) ? req.body.messages.slice(-8) : [],
        }
      } else {
        taskInput = sessions ? await sessions.taskInput(req) : (req.body ?? {})
      }
      const previousChoices = Array.isArray(req.body?.previousChoices) ? req.body.previousChoices : []
      if (taskName === 'subtext_xray' && taskInput.completedAt && taskInput.sessionId) {
        const sig = `${RUBRIC_VERSION}:${(taskInput.messages ?? []).length}`
        const cached = taskInput.sessionMeta?.ai_cache?.subtext_xray
        if (cached?.sig === sig && cached?.data) {
          return res.json(cached.data)
        }
        const userId = taskInput.userId ?? req.userId ?? 'anon'
        const result = await dedupe(`${userId}:${taskInput.sessionId}:subtext_xray`, async () => {
          const out = await runAiTask(
            { ...taskInput, ...(previousChoices.length ? { previousChoices } : {}) },
            budgetedDependencies(req, dependencies),
          )
          if (Array.isArray(out?.turns) && out.turns.length > 0 && sessions?.saveTaskCache) {
            await sessions.saveTaskCache({
              userId: taskInput.userId ?? req.userId,
              sessionId: taskInput.sessionId,
              cacheKey: 'subtext_xray',
              entry: { sig, cached_at: new Date().toISOString(), data: out },
            })
          }
          return out
        })
        return res.json(result)
      }
      return res.json(
        await runAiTask(
          { ...taskInput, ...(previousChoices.length ? { previousChoices } : {}) },
          budgetedDependencies(req, dependencies),
        ),
      )
    } catch (error) {
      console.warn('[POST /ai/task] failed:', {
        task: req.body?.task,
        statusCode: error.statusCode,
        code: error.code,
        message: safeLogMessage(error),
      })
      if (error.public) {
        const result = errorResponse(error)
        return res.status(result.status).json(result.body)
      }
      return res
        .status(error.statusCode ?? 503)
        .json({
          error:
            error.statusCode === 429
              ? error.message
              : 'This practice feature is temporarily unavailable. Please retry.',
          code: error.code,
        })
    }
  })
  app.post('/model-response', async (req, res) => {
    try {
      const body = sessions ? await sessions.taskInput(req) : (req.body ?? {})
      if (
        !Array.isArray(body.conversation) ||
        !isEvaluatedJudgement(body.judgeResult)
      )
        return res
          .status(400)
          .json({
            error: 'A completed assessment and conversation are required',
          })
      const { input, target, targetKind } = buildWorkshopInput(body)
      if (!target) return res.json(normalizeWorkshop(null, null, 'alternative'))
      const sig = `${RUBRIC_VERSION}:${target.idx}:${targetKind}:${(body.conversation ?? []).length}`
      const cached = body.completedAt ? body.sessionMeta?.ai_cache?.workshop : null
      if (cached?.sig === sig && cached?.data) {
        return res.json(cached.data)
      }
      const key = body.sessionId ? `${body.userId ?? req.userId ?? 'anon'}:${body.sessionId}:workshop` : null
      const result = await dedupe(key, async () => {
        const out = await runJsonTask({
          ...budgetedDependencies(req, dependencies),
          timeoutMs: dependencies?.judgeTimeoutMs ?? dependencies?.timeoutMs ?? 30000,
          label: 'model-response',
          system: buildModelResponsePrompt(),
          input,
          maxTokens: 1100,
          temperature: 0.5,
          validate: (raw) => normalizeWorkshop(raw, target, targetKind),
        })
        if (body.completedAt && body.sessionId && sessions?.saveTaskCache) {
          await sessions.saveTaskCache({
            userId: body.userId ?? req.userId,
            sessionId: body.sessionId,
            cacheKey: 'workshop',
            entry: { sig, cached_at: new Date().toISOString(), data: out },
          })
        }
        return out
      })
      return res.json(result)
    } catch (error) {
      return res
        .status(error.statusCode ?? 503)
        .json({
          error:
            error.statusCode === 429
              ? error.message
              : 'The response workshop is temporarily unavailable. Please retry.',
        })
    }
  })
  app.post('/detect-weak-spots', async (req, res) => {
    let userId
    try {
      userId = await getUserIdFromRequest(req)
    } catch {
      return res
        .status(401)
        .json({ error: 'Sign in to review your practice patterns' })
    }
    try {
      const rows = training ? await training.patternHistory(req) : await supabaseAdminRest({
        path: `/rest/v1/simulation_history?user_id=eq.${encodeURIComponent(userId)}&select=${encodeURIComponent('id,meta,judgement,ai_feedback,scenario:scenarios(title)')}&order=created_at.desc&limit=40`,
      })
      const history = preparePatternHistory(rows)
      const weakSpots =
        history.length < 3
          ? []
          : await runJsonTask({
              ...budgetedDependencies(req, dependencies),
              timeoutMs: dependencies?.judgeTimeoutMs ?? dependencies?.timeoutMs ?? 30000,
              label: 'practice-patterns',
              system: buildWeakSpotPrompt(),
              input: dataBlock('ASSESSED SESSIONS', history),
              maxTokens: 1100,
              temperature: 0,
              validate: (raw) => normalizeWeakSpots(raw, history),
            })
      if (training) await training.savePatterns(req, weakSpots)
      else await supabaseAdminRest({
        path: `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}`,
        method: 'PATCH',
        body: { weak_spots: weakSpots },
        prefer: 'return=minimal',
      })
      return res.json({
        weak_spots: weakSpots,
        sample_count: history.length,
        rubric_version: RUBRIC_VERSION,
      })
    } catch (error) {
      return res
        .status(error.statusCode ?? 503)
        .json({
          error:
            error.statusCode === 429
              ? error.message
              : 'Practice patterns are temporarily unavailable',
          code: error.code,
        })
    }
  })
}
