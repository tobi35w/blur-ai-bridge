import {
  groundedCategoryScores,
  isEvaluatedJudgement,
  RUBRIC_VERSION,
} from '../prompts/judgeRules.mjs'
import { sessionData } from '../prompts/promptContext.js'
import { projectJudgement, errorResponse } from '../lib/entitlements.js'

// Share overlapping requests within one bridge. The reward RPC independently
// serializes the same session across bridge instances and app retries.
export function registerFinalizeRoute(
  app,
  {
    getUserIdFromRequest,
    supabaseRest,
    supabaseAdminRest,
    callJudgeLLM,
    completeOnboardingIfNeeded,
    syncAchievements,
    sessions,
    training,
  },
) {
  const inFlight = new Map()
  const finalize = async ({ token, userId, sessionId, reserveAiBudget, req, onAssessment }) => {
    const filter = `id=eq.${encodeURIComponent(sessionId)}&user_id=eq.${encodeURIComponent(userId)}`
    const select =
      'id,user_id,messages,meta,completed_at,progress_synced_at,judgement,ai_feedback,earned_exp,xp_awarded,scenario:scenarios(id,slug,title,description,difficulty,tags,ai_behavior_framing,start_prompt),character:characters(id,name,age,role,description,warmth,directness,patience,humor,strictness,psychology)'
    const read = () => sessions ? sessions.readRaw(req, sessionId) .then(row => [row]) : supabaseRest({
        path: `/rest/v1/simulation_history?${filter}&select=${encodeURIComponent(select)}&limit=1`,
        token,
      })
    let row = (await read())?.[0]
    if (!row)
      throw Object.assign(new Error('Session not found'), { statusCode: 404 })
    if (!row.completed_at)
      throw Object.assign(
        new Error('Finish this conversation before requesting feedback.'),
        { statusCode: 409 },
      )
    const sessionContext = sessionData(
      row.meta?.session_context ?? row.meta ?? {},
      row.scenario,
    )
    let judgement = row.judgement ?? row.ai_feedback
    if (
      !isEvaluatedJudgement(judgement) ||
      (judgement.rubric_version !== RUBRIC_VERSION &&
        !judgement?._meta?.rewards_applied_at)
    ) {
      const assessed = await callJudgeLLM(
        {
          scenario: row.meta?.scenario_snapshot ?? row.scenario,
          character: row.meta?.character_snapshot ?? row.character,
          messages: row.messages ?? [],
          userProfile: row.meta?.profile_snapshot ?? {},
          sessionContext,
        },
        reserveAiBudget,
      )
      judgement = {
        ...assessed,
        _meta: {
          ...assessed._meta,
          judged_at: new Date().toISOString(),
          session_context: sessionContext,
        },
      }
      // A late concurrent attempt must not replace a completed assessment or its
      // atomic reward marker. Unavailable assessments remain eligible for retry.
      const written = await supabaseAdminRest({
        path: `/rest/v1/simulation_history?${filter}&judgement->_meta->>rewards_applied_at=is.null&or=${encodeURIComponent('(judgement.is.null,judgement->>status.in.(unavailable,insufficient_evidence),judgement->>rubric_version.is.null,judgement->>rubric_version.neq.evidence-v2)')}&select=${encodeURIComponent(select)}`,
        method: 'PATCH',
        prefer: 'return=representation',
        body: {
          judgement,
          ai_feedback: judgement,
          status: isEvaluatedJudgement(judgement)
            ? 'completed'
            : 'awaiting_assessment',
          tier: judgement.tier,
          ai_tier: judgement.tier,
          ai_score: judgement.score,
          earned_exp: 0,
          xp_awarded: 0,
          judge_categories: groundedCategoryScores(judgement),
        },
      })
      row = written?.[0] ?? (await read())?.[0] ?? row
      judgement = row.judgement ?? row.ai_feedback ?? judgement
    }
    const evaluated = isEvaluatedJudgement(judgement)
    onAssessment?.(judgement)
    let reward = null,
      rewardsPending = false
    const alreadyApplied = Boolean(judgement?._meta?.rewards_applied_at)
    if (evaluated && !alreadyApplied) {
      try {
        const result = await supabaseRest({
          path: '/rest/v1/rpc/apply_session_rewards_v2',
          method: 'POST',
          token,
          body: { p_session_id: sessionId },
        })
        reward = Array.isArray(result) ? result[0] : result
        if (!reward) throw new Error('Missing reward result')
        const fresh = (await read())?.[0]
        if (fresh) {
          row = fresh
          judgement = fresh.judgement ?? fresh.ai_feedback ?? judgement
        }
      } catch {
        rewardsPending = true
      }
    }
    const rewardsApplied = alreadyApplied || Boolean(reward)
    let progressPending = evaluated && !rewardsApplied
    let completedChallenges = []
    const syncProgress = async () => {
      if (evaluated && rewardsApplied && !row.progress_synced_at) {
        try {
          await supabaseAdminRest({
            path: '/rest/v1/rpc/refresh_practice_stats',
            method: 'POST',
            body: { p_user_id: userId },
          })
          await supabaseAdminRest({
            path: '/rest/v1/rpc/evaluate_challenges',
            method: 'POST',
            body: {
              p_user_id: userId,
              p_session_id: sessionId,
              p_xp_earned: judgement.xp_awarded ?? 0,
              p_tier: judgement.tier,
              p_scenario_id: row.scenario?.id ?? null,
              p_difficulty: sessionContext.difficulty,
            },
          })
          const completed = await supabaseRest({
            path: `/rest/v1/user_challenges?user_id=eq.${encodeURIComponent(userId)}&completed=eq.true&claimed=eq.false&select=id,title,description,period_type,type,xp_reward,target,progress`,
            token,
          })
          // Claims are atomic and independent; wait for all before marking synced.
          for (let offset = 0; offset < (completed?.length ?? 0); offset += 4) {
            const batch = completed.slice(offset, offset + 4)
            const claims = await Promise.allSettled(batch.map(challenge => supabaseRest({
              path: '/rest/v1/rpc/claim_challenge_reward_v3',
              method: 'POST',
              token,
              body: { p_challenge_id: challenge.id },
            })))
            claims.forEach((result, index) => {
              if (result.status !== 'fulfilled') return
              const claim = Array.isArray(result.value) ? result.value[0] : result.value
              if (!claim?.already_claimed) {
                const challenge = batch[index]
                completedChallenges.push({
                  id: challenge.id,
                  title: challenge.title,
                  description: challenge.description,
                  period_type: challenge.period_type,
                  type: challenge.type,
                  xp_reward: challenge.xp_reward ?? 0,
                  xp_awarded: claim?.xp_awarded ?? challenge.xp_reward ?? 0,
                })
              }
            })
            const failed = claims.find(result => result.status === 'rejected')
            if (failed) throw failed.reason
          }
          await supabaseAdminRest({
            path: `/rest/v1/simulation_history?${filter}`,
            method: 'PATCH',
            body: { progress_synced_at: new Date().toISOString() },
            prefer: 'return=minimal',
          })
        } catch {
          progressPending = true
        }
      }
    }
    let newlyUnlocked = []
    await Promise.all([
      syncProgress(),
      evaluated ? completeOnboardingIfNeeded({
        userId,
        sessionId,
        scenarioSlug: row.meta?.scenario_snapshot?.slug ?? row.scenario?.slug,
        token,
      }) : Promise.resolve(),
    ])
    // Sync achievements after stats, challenge XP, and onboarding state are saved.
    if (evaluated && syncAchievements) {
      await syncAchievements({ userId, token })
        .then(result => { newlyUnlocked = result?.newly_unlocked ?? [] })
        .catch(() => {})
    }
    if (evaluated && training) {
      void training.afterReview(req).catch(() => {})
    }
    let profile = null
    try {
      profile = (
        await supabaseRest({
          path: `/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=id,exp,level,rank,onboarding_done,onboarding_step&limit=1`,
          token,
        })
      )?.[0]
    } catch {
      /* Profile refresh can retry in the app. */
    }
    return {
      ok: true,
      judgement,
      xp_awarded: rewardsApplied
        ? Number(row.xp_awarded ?? judgement.xp_awarded ?? 0)
        : 0,
      rewards_applied: rewardsApplied,
      rewards_pending: rewardsPending,
      progress_pending: progressPending,
      newly_unlocked: newlyUnlocked,
      completed_challenges: completedChallenges,
      profile,
      new_exp_total: profile?.exp ?? reward?.new_exp_total ?? null,
      new_level: profile?.level ?? reward?.new_level ?? null,
      new_rank: profile?.rank ?? reward?.new_rank ?? null,
    }
  }
  app.post('/finalize-session', async (req, res) => {
    const stream = req.body?.stream === true
    const emit = event => {
      if (res.destroyed || res.writableEnded) return
      if (!res.headersSent) {
        res.setHeader('Content-Type', 'text/event-stream')
        res.setHeader('Cache-Control', 'no-cache, no-transform')
        res.setHeader('X-Accel-Buffering', 'no')
        res.flushHeaders?.()
      }
      res.write(`data: ${JSON.stringify(event)}\n\n`)
    }
    try {
      const token = String(req.headers.authorization ?? '')
        .replace(/^Bearer\s+/i, '')
        .trim()
      const sessionId = String(req.body?.sessionId ?? '').trim()
      if (!token)
        return res.status(401).json({ error: 'Sign in to finish this session' })
      if (!sessionId)
        return res.status(400).json({ error: 'Missing sessionId' })
      const userId = await getUserIdFromRequest(req)
      const key = `${userId}:${sessionId}`
      if (!inFlight.has(key)) {
        const promise = finalize({
          token,
          userId,
          sessionId,
          reserveAiBudget: req.reserveAiBudget,
          req,
          onAssessment: stream ? judgement => emit({ type: 'assessment', judgement: req.access ? projectJudgement(judgement, req.access) : judgement }) : undefined,
        }).finally(() => inFlight.delete(key))
        inFlight.set(key, promise)
      }
      const result = await inFlight.get(key)
      const projected = req.access ? { ...result, judgement: projectJudgement(result.judgement, req.access) } : result
      if (stream) { emit({ done: true, result: projected }); return res.end() }
      return res.json(projected)
    } catch (error) {
      const result = errorResponse(error, 'Unable to finish this session. Your conversation is saved; please retry.')
      if (res.headersSent) { emit({ ...result.body, status: result.status }); return res.end() }
      return res.status(result.status).json({ ok: false, ...result.body })
    }
  })
}
