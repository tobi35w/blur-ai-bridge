import {
  accessError,
  hasFeature,
  normalizeAccessError,
} from './entitlements.js'
import {
  PRACTICE_RELEASES,
  TRAINING_SKILLS,
  roadmapStages,
} from '../prompts/trainingCatalog.mjs'
import {
  assessedSessions,
  buildPatternInsight,
  buildRoadmap,
  buildWeeklyReport,
  recommendFocus,
  skillSummary,
  trainingSignature,
} from './trainingRules.js'

const first = (value) => (Array.isArray(value) ? value[0] : value)
const invalid = (message) =>
  accessError('INVALID_TRAINING_REQUEST', message, 400)
export function createTrainingService({ supabaseAdminRest, entitlements }) {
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
  const ensureContext = (access, data) => {
    if (data?.usage_scope !== access.usage_scope || data?.tier !== access.tier)
      throw accessError(
        'SESSION_ACCESS_CHANGED',
        'Your plan changed. Reload this screen.',
        409,
      )
    return data
  }
  const requireFeature = async (req, feature, tier) => {
    const access = await entitlements.get(req)
    if (!hasFeature(access, feature))
      throw accessError(
        'PLAN_REQUIRED',
        `This feature requires ${tier === 'max' ? 'MAX' : tier[0].toUpperCase() + tier.slice(1)}.`,
        403,
        tier,
      )
    return access
  }
  const source = async (req, kind, options = {}) => {
    const access = await entitlements.get(req)
    const result = await rpc('blur_training_source', {
      p_user_id: req.userId,
      p_kind: kind,
      ...options,
    })
    return ensureContext(access, result)
  }
  const readRoadmap = async (req, track = 'personal') => {
    if (!['personal', 'advanced'].includes(track))
      throw invalid('Choose a valid roadmap.')
    await requireFeature(
      req,
      track === 'advanced' ? 'advanced_roadmap' : 'personal_roadmap',
      track === 'advanced' ? 'max' : 'premium',
    )
    const program = await rpc('blur_read_roadmap', {
      p_user_id: req.userId,
      p_track: track,
    })
    const data = await source(req, 'roadmap', {
      p_program_id: program?.id ?? null,
    })
    if (program)
      return { roadmap: buildRoadmap(program, data.rows), recommendation: null }
    const recent = assessedSessions(data.rows).slice(-20)
    const recommendation = recommendFocus(recent)
    return {
      roadmap: null,
      recommendation,
      baseline: skillSummary(recent),
      stages: roadmapStages(track, recommendation?.id ?? 'clarity'),
    }
  }
  const service = {
    async pattern(req) {
      await requireFeature(req, 'pattern_insights', 'pro')
      const limit = Math.max(
        1,
        Math.min(20, Number.parseInt(req.query?.limit, 10) || 5),
      )
      return buildPatternInsight((await source(req, 'insights')).rows, limit)
    },
    async patternHistory(req) {
      await requireFeature(req, 'behavioural_analytics', 'premium')
      const data = await source(req, 'insights')
      return [...data.rows]
        .reverse()
        .slice(0, 40)
        .map((row) => ({
          ...row,
          scenario: { title: row.title },
          meta: { session_context: row.context },
        }))
    },
    async savePatterns(req, weakSpots) {
      const access = await requireFeature(
        req,
        'behavioural_analytics',
        'premium',
      )
      await rpc('blur_store_practice_patterns', {
        p_user_id: req.userId,
        p_expected_scope: access.usage_scope,
        p_weak_spots: weakSpots,
      })
    },
    async afterReview(req) {
      const access = await entitlements.get(req)
      return Promise.allSettled([
        ...(hasFeature(access, 'exclusive_ranks') ? [service.ranks(req)] : []),
        ...(hasFeature(access, 'weekly_reports')
          ? [service.reports({ ...req, body: { weeksAgo: 0 } })]
          : []),
      ])
    },
    async reports(req) {
      const access = await requireFeature(req, 'weekly_reports', 'premium')
      const weeksAgo = req.body?.weeksAgo ?? 0
      if (!Number.isInteger(weeksAgo) || weeksAgo < 0 || weeksAgo > 520)
        throw invalid('Choose a valid report week.')
      const data = await source(req, 'reports', { p_weeks_ago: weeksAgo })
      const report = buildWeeklyReport(data)
      await rpc('blur_save_weekly_report', {
        p_user_id: req.userId,
        p_expected_scope: access.usage_scope,
        p_timezone: data.timezone,
        p_week_start: data.week_start,
        p_signature: trainingSignature(report),
        p_content: report,
      })
      return { report, weeks_ago: weeksAgo, usage_scope: access.usage_scope }
    },
    roadmap: (req) => readRoadmap(req, req.body?.track ?? 'personal'),
    async startRoadmap(req) {
      const track = req.body?.track ?? 'personal'
      const before = await readRoadmap(req, track)
      const access = await entitlements.get(req)
      const focus = req.body?.focus ?? before.recommendation?.id ?? 'clarity'
      if (!Object.hasOwn(TRAINING_SKILLS, focus))
        throw invalid('Choose one communication skill.')
      const replace = req.body?.replaceId ?? null
      if (replace != null && !/^[0-9a-f-]{36}$/i.test(replace))
        throw invalid('Reload your roadmap before replacing it.')
      const data = await source(req, 'roadmap')
      const baseline = skillSummary(
        assessedSessions(data.rows).slice(-20),
      ).find((skill) => skill.id === focus)
      const program = await rpc('blur_start_roadmap', {
        p_user_id: req.userId,
        p_track: track,
        p_focus: focus,
        p_baseline: baseline,
        p_expected_scope: access.usage_scope,
        p_replace_id: replace,
      })
      const history = await source(req, 'roadmap', { p_program_id: program.id })
      return {
        roadmap: buildRoadmap(program, history.rows),
        recommendation: null,
      }
    },
    async ranks(req) {
      const access = await requireFeature(req, 'exclusive_ranks', 'pro')
      return ensureContext(
        access,
        await rpc('blur_sync_subscriber_ranks', { p_user_id: req.userId }),
      )
    },
    async selectRank(req) {
      const access = await requireFeature(req, 'exclusive_ranks', 'pro')
      if (
        !Object.hasOwn(req.body ?? {}, 'rankId') ||
        (req.body.rankId !== null && typeof req.body.rankId !== 'string')
      )
        throw invalid('Choose an earned rank.')
      return ensureContext(
        access,
        await rpc('blur_select_subscriber_rank', {
          p_user_id: req.userId,
          p_rank_id: req.body.rankId,
          p_expected_scope: access.usage_scope,
        }),
      )
    },
    async releases(req) {
      const access = await requireFeature(req, 'priority_features', 'premium')
      const preferences = await rpc('blur_feature_preferences', {
        p_user_id: req.userId,
      })
      return {
        preferences,
        releases: PRACTICE_RELEASES.map((release) => ({
          ...release,
          available: hasFeature(access, release.feature),
        })),
      }
    },
    async updatePreferences(req) {
      const access = await requireFeature(req, 'priority_features', 'premium')
      await rpc('blur_update_feature_preferences', {
        p_user_id: req.userId,
        p_changes: req.body ?? {},
        p_expected_scope: access.usage_scope,
      })
      return service.releases(req)
    },
    async sessionContext(req, body) {
      await entitlements.get(req)
      const mode = body.practiceMode ?? 'standard'
      if (!['standard', 'focus', 'reality'].includes(mode))
        throw invalid('Choose a valid practice mode.')
      if (
        body.experiment != null &&
        body.experiment !== '' &&
        body.experiment !== 'pressure_shift'
      )
        throw invalid('Choose a valid experiment.')
      const context = { practice_mode: mode }
      let preferences
      const prefs = async () =>
        (preferences ??= await rpc('blur_feature_preferences', {
          p_user_id: req.userId,
        }))
      if (mode === 'reality') {
        await requireFeature(req, 'reality_mode', 'max')
        context.mode = 'chat'
        context.hint_level = 'off'
      }
      if (mode === 'focus') {
        await requireFeature(req, 'priority_features', 'premium')
        if (!(await prefs()).early_access)
          throw accessError(
            'FEATURE_NOT_ENABLED',
            'Enable Focus drills in Practice Lab first.',
            409,
          )
        if (!Object.hasOwn(TRAINING_SKILLS, body.focusSkill))
          throw invalid('Choose a focus for this drill.')
        context.focus_skill = body.focusSkill
      }
      if (body.experiment === 'pressure_shift') {
        await requireFeature(req, 'experimental_features', 'max')
        if (!(await prefs()).pressure_shift)
          throw accessError(
            'FEATURE_NOT_ENABLED',
            'Enable Pressure shift in Practice Lab first.',
            409,
          )
        context.experiment = 'pressure_shift'
      }
      if (body.roadmapId != null) {
        if (!/^[0-9a-f-]{36}$/i.test(body.roadmapId))
          throw invalid('Choose a valid roadmap.')
        const data = await source(req, 'roadmap', {
          p_program_id: body.roadmapId,
        })
        if (data.program?.status !== 'active')
          throw accessError(
            'ROADMAP_CHANGED',
            'This roadmap has been replaced. Open your current roadmap.',
            409,
          )
        const roadmap = buildRoadmap(data.program, data.rows)
        const step = roadmap.current_step
        if (!step || step.index !== Number(body.roadmapStep))
          throw accessError(
            'ROADMAP_CHANGED',
            'This roadmap has advanced. Open the next step.',
            409,
          )
        if (step.mode === 'reality')
          await requireFeature(req, 'reality_mode', 'max')
        Object.assign(context, {
          roadmap_id: data.program.id,
          roadmap_step: step.index,
          roadmap_track: data.program.track,
          focus_skill: data.program.focus,
          difficulty: step.difficulty,
          practice_mode: step.mode,
          mode: step.guided
            ? body.mode === 'choice'
              ? 'choice'
              : 'chat'
            : 'chat',
          ...(step.mode === 'reality' ? { hint_level: 'off' } : {}),
        })
      } else if (body.roadmapStep != null)
        throw invalid('Choose a roadmap before starting a step.')
      // Feature ids and scope are resolved from the account; client metadata never grants access.
      if (
        context.practice_mode === 'reality' &&
        Object.keys(body.personality ?? {}).length
      )
        throw invalid('Reality Mode uses the character’s original personality.')
      return context
    },
  }
  return service
}
