import {
  achievementEligible,
  prepareAchievementContext,
} from './achievementRules.js'
import { normalizeTimeZone } from '../prompts/challengeRules.js'
import { tierPosition } from './entitlements.js'
export { achievementEligible } from './achievementRules.js'

export function createAchievementService({ supabaseRest, supabaseAdminRest }) {
  const pending = new Map()
  return ({ userId, token }) => {
    if (pending.has(userId)) return pending.get(userId)
    const encodedUserId = encodeURIComponent(userId)
    const task = (async () => {
      const [profiles, statsRows, definitions, existingRows, user, access] =
        await Promise.all([
          supabaseAdminRest({
            path: `/rest/v1/profiles?id=eq.${encodedUserId}&select=*&limit=1`,
          }),
          supabaseRest({
            path: `/rest/v1/user_stats?user_id=eq.${encodedUserId}&select=*&limit=1`,
            token,
          }),
          supabaseRest({
            path: '/rest/v1/achievements_v2?select=*&hidden=eq.false',
            token,
          }),
          supabaseRest({
            path: `/rest/v1/user_achievements_v2?user_id=eq.${encodedUserId}&select=achievement_id,xp_awarded_at`,
            token,
          }),
          supabaseRest({ path: '/auth/v1/user', token }),
          supabaseAdminRest({
            path: '/rest/v1/rpc/blur_account_entitlements',
            method: 'POST',
            body: { p_user_id: userId },
          }),
        ])
      const unlockedIds = new Set(
        (existingRows ?? []).map((row) => row.achievement_id),
      )
      const hasUnclaimed = (existingRows ?? []).some(
        (row) => row.xp_awarded_at == null,
      )
      const accessTierPos =
        access?.catalog_position ?? tierPosition(access?.tier ?? 'free')
      const candidates = (definitions ?? []).filter(
        (definition) =>
          !unlockedIds.has(definition.id) &&
          tierPosition(definition.minimum_tier ?? 'free') <= accessTierPos,
      )
      let eligible = []
      if (candidates.length > 0) {
        const needsIncomplete = candidates.some(
          (definition) => definition.condition?.type === 'first_message_sent',
        )
        const completedFilter = needsIncomplete ? '' : '&completed_at=not.is.null'
        const sessions = []
        for (let offset = 0; ; offset += 500) {
          const page = await supabaseAdminRest({
            path: `/rest/v1/simulation_history?user_id=eq.${encodedUserId}${completedFilter}&select=id,status,messages,meta,completed_at,judgement,ai_feedback,ai_score,ai_tier,tier,scenario_id,character_id,scenario:scenarios(tags,difficulty),character:characters(strictness)&order=completed_at.desc.nullslast,id&limit=500&offset=${offset}`,
          })
          sessions.push(...(page ?? []))
          if (!page || page.length < 500) break
        }
        const profile = profiles?.[0] ?? {},
          stats = statsRows?.[0] ?? {}
        const context = prepareAchievementContext({
          profile,
          stats,
          sessions,
          joinedAt: user?.created_at,
          timeZone: normalizeTimeZone(profile.timezone),
        })
        eligible = candidates.filter((definition) =>
          achievementEligible(definition.condition, context),
        )
      }
      const inserted = eligible.length
        ? await supabaseAdminRest({
            path: '/rest/v1/user_achievements_v2?on_conflict=user_id,achievement_id',
            method: 'POST',
            body: eligible.map((item) => ({
              user_id: userId,
              achievement_id: item.id,
            })),
            prefer: 'resolution=ignore-duplicates,return=representation',
          })
        : []
      const shouldClaim = (inserted?.length ?? 0) > 0 || hasUnclaimed
      const reward = shouldClaim
        ? await supabaseRest({
            path: '/rest/v1/rpc/claim_achievement_rewards_v2',
            method: 'POST',
            body: { p_user_id: userId },
            token,
          })
        : null
      const insertedIds = new Set(
        (inserted ?? []).map((row) => row.achievement_id),
      )
      return {
        newly_unlocked: eligible.filter((item) => insertedIds.has(item.id)),
        reward: Array.isArray(reward) ? reward[0] : reward,
      }
    })().finally(() => pending.delete(userId))
    pending.set(userId, task)
    return task
  }
}
