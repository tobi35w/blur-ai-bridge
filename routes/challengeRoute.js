import {
  challengePeriods,
  validChallengeTemplates,
  buildMissingChallenges,
} from '../prompts/challengeRules.js'
import {
  buildChallengeSystemPrompt,
  buildChallengeInput,
} from '../prompts/challengePrompts.js'
import { RUBRIC_VERSION } from '../prompts/judgeRules.mjs'
import { runJsonTask } from '../lib/modelTasks.js'
import { budgetedDependencies } from '../lib/accessPolicy.js'

export function registerChallengeRoute(
  app,
  { getUserIdFromRequest, supabaseRest, supabaseAdminRest, dependencies },
) {
  const inFlight = new Map()
  const generate = async (userId, token, req) => {
    const now = new Date(),
      userFilter = `user_id=eq.${encodeURIComponent(userId)}`
    const [profiles, templateRows] = await Promise.all([
      supabaseRest({
        path: `/rest/v1/my_profile?id=eq.${encodeURIComponent(userId)}&select=weak_spots,level,timezone&limit=1`,
        token,
      }),
      supabaseRest({
        path: '/rest/v1/challenge_templates?is_active=eq.true&select=*&order=code.asc&limit=200',
        token,
      }),
    ])
    const profile = profiles?.[0] ?? {},
      periods = challengePeriods(now, profile.timezone)
    const currentQuery = `${userFilter}&or=${encodeURIComponent(`(and(period_type.eq.daily,period_start.eq.${periods.today}),and(period_type.eq.weekly,period_start.lte.${periods.today},expires_at.gt.${now.toISOString()}))`)}`
    const read = () =>
      supabaseRest({
        path: `/rest/v1/user_challenges?${currentQuery}&order=period_type.asc,slot.asc`,
        token,
      })
    const existing = await read()
    const templates = validChallengeTemplates(templateRows)
    const pendingSlots = buildMissingChallenges({
      templates,
      existing,
      periods,
      userId,
      now,
      hasUnseenScenarios: true,
    })
    if (!pendingSlots.length)
      return {
        ok: true,
        skipped: true,
        daily: existing.filter((r) => r.period_type === 'daily'),
        weekly: existing.filter((r) => r.period_type === 'weekly'),
      }
    const readHistory = supabaseAdminRest
      ? () =>
          supabaseAdminRest({
            path: `/rest/v1/simulation_history?${userFilter}&completed_at=not.is.null&order=completed_at.desc&select=${encodeURIComponent('scenario_id,tier,judgement_status:judgement->>status')}&limit=1000`,
          })
      : () =>
          supabaseRest({
            path: `/rest/v1/simulation_history?${userFilter}&completed_at=not.is.null&order=completed_at.desc&select=${encodeURIComponent('scenario_id,tier,judgement_status:judgement->>status')}&limit=1000`,
            token,
          })
    const [stats, history, scenarios] = await Promise.all([
      supabaseRest({
        path: `/rest/v1/user_stats?${userFilter}&select=streak_days,total_sessions&limit=1`,
        token,
      }),
      readHistory(),
      supabaseRest({
        path: '/rest/v1/scenarios?select=id&limit=1000',
        token,
      }),
    ])
    const completedIds = new Set((history ?? []).map((row) => row.scenario_id))
    // A capped history cannot prove that a scenario was never attempted.
    const hasUnseenScenarios =
      (history ?? []).length < 1000 &&
      (scenarios ?? []).some((row) => !completedIds.has(row.id))
    const base = {
      templates,
      existing,
      periods,
      userId,
      now,
      hasUnseenScenarios,
    }
    // Validate that the library can fill the slots before spending a model call.
    let additions = buildMissingChallenges(base)
    if (!additions.length)
      return {
        ok: true,
        skipped: true,
        daily: existing.filter((r) => r.period_type === 'daily'),
        weekly: existing.filter((r) => r.period_type === 'weekly'),
      }
    let fallback = false
    try {
      additions = await runJsonTask({
        ...budgetedDependencies(req, dependencies),
        label: 'challenges',
        system: buildChallengeSystemPrompt(),
        input: buildChallengeInput({
          level: profile.level,
          stats: stats?.[0],
          recent_sessions: (history ?? [])
            .filter((row) => (row.judgement_status ?? row.judgement?.status) === 'evaluated')
            .slice(0, 10)
            .map((row) => ({ tier: row.tier })),
          verified_patterns: (profile.weak_spots ?? []).filter(
            (spot) =>
              spot.rubric_version === RUBRIC_VERSION &&
              spot.sessions_detected >= 3,
          ),
          templates,
          existing: existing.map((row) => ({
            period: row.period_type,
            slot: row.slot,
            template_code: row.template_code,
            type: row.type,
          })),
          missing_slots: additions.map((row) => ({
            period: row.period,
            slot: row.slot,
          })),
          has_unseen_scenarios: hasUnseenScenarios,
        }),
        maxTokens: 750,
        temperature: 0.2,
        validate: (proposals) => {
          if (
            !Array.isArray(proposals?.daily) ||
            !Array.isArray(proposals?.weekly)
          )
            throw new Error('Invalid challenge selection')
          return buildMissingChallenges({ ...base, proposals })
        },
      })
    } catch {
      fallback = true /* A validated template plan remains useful offline. */
    }
    await supabaseAdminRest({
      path: '/rest/v1/user_challenges?on_conflict=user_id,period_type,period_start,slot',
      method: 'POST',
      body: additions,
      prefer: 'resolution=ignore-duplicates,return=minimal',
    })
    // Credit any sessions already completed earlier in this period before returning.
    await supabaseAdminRest({
      path: '/rest/v1/rpc/evaluate_challenges',
      method: 'POST',
      body: { p_user_id: userId, p_session_id: null },
    })
    const rows = await read()
    const daily = rows.filter((row) => row.period_type === 'daily'),
      weekly = rows.filter((row) => row.period_type === 'weekly')
    if (daily.length < 3 || weekly.length < 1)
      throw new Error('The challenge set could not be saved completely')
    return { ok: true, skipped: false, fallback, daily, weekly }
  }
  app.post('/generate-challenges', async (req, res) => {
    let userId
    try {
      userId = await getUserIdFromRequest(req)
    } catch {
      return res
        .status(401)
        .json({ ok: false, error: 'Sign in to load challenges' })
    }
    try {
      if (!inFlight.has(userId)) {
        const token = String(req.headers.authorization ?? '')
          .replace(/^Bearer\s+/i, '')
          .trim()
        inFlight.set(
          userId,
          generate(userId, token, req).finally(() => inFlight.delete(userId)),
        )
      }
      return res.json(await inFlight.get(userId))
    } catch (error) {
      console.error(
        '[generate-challenges] failed:',
        error?.code ?? error?.message ?? 'unknown error',
      )
      return res
        .status(503)
        .json({
          ok: false,
          error:
            error.code === 'INSUFFICIENT_TEMPLATES'
              ? error.message
              : 'Challenges are temporarily unavailable. Your existing progress is saved.',
        })
    }
  })
}
