const first = (value) => (Array.isArray(value) ? value[0] : value)
const pick = (value, keys) =>
  Object.fromEntries(
    keys
      .filter((key) => value?.[key] !== undefined)
      .map((key) => [key, value[key]]),
  )
export const tierPosition = (tier) =>
  ['free', 'pro', 'premium', 'max'].indexOf(
    String(tier ?? '').trim().toLowerCase(),
  )
export const hasFeature = (access, feature) =>
  access?.features?.[feature] === true

export function accessError(code, message, statusCode = 403, requiredTier) {
  return Object.assign(new Error(message), {
    code,
    statusCode,
    required_tier: requiredTier,
    public: true,
  })
}

export function normalizeAccessError(error) {
  if (error?.public) return error
  const message = String(error?.message ?? '')
  if (
    /^The conversation (stream was interrupted|returned an empty response|stream is unavailable)/.test(
      message,
    )
  )
    return accessError('REPLY_INTERRUPTED', message, 503)
  const required = message
    .match(/PLAN_REQUIRED:(free|pro|premium|max)/i)?.[1]
    ?.toLowerCase()
  if (required)
    return accessError(
      'PLAN_REQUIRED',
      `This feature requires ${required === 'max' ? 'MAX' : required[0].toUpperCase() + required.slice(1)}.`,
      403,
      required,
    )
  const errors = {
    ADMIN_REQUIRED: [403, 'Admin access is required.'],
    INVALID_ADMIN_SETTINGS: [400, 'Choose a valid mode and test tier.'],
    TEST_REQUEST_IN_FLIGHT: [
      409,
      'Finish the current reply before changing the test allowance.',
    ],
    TEST_TIER_REQUIRED: [
      400,
      'Select a test tier before resetting test usage.',
    ],
    CREDITS_EXHAUSTED: [429, 'Your monthly reply credits have been used.'],
    CREATION_LIMIT: [403, 'You have reached this plan’s creation limit.'],
    SESSION_ACCESS_CHANGED: [
      409,
      'The plan or test allowance changed. Start a new simulation.',
    ],
    SESSION_TURN_LIMIT: [
      409,
      'This simulation has reached its reply limit. Finish it to see your feedback.',
    ],
    REPLY_LEASE_EXPIRED: [
      409,
      'The reply expired before it could be saved. Please retry.',
    ],
    SESSION_NOT_FOUND: [
      404,
      'This conversation was not found for your account.',
    ],
    CATALOG_UNAVAILABLE: [404, 'This scenario or character is unavailable.'],
    HISTORY_LIMIT: [403, 'Full simulation history requires Pro.'],
    INVALID_FEATURE_SETTINGS: [400, 'Choose valid practice feature settings.'],
    INVALID_REPORT_PERIOD: [400, 'Choose a valid report week.'],
    REPORT_TIMEZONE_CHANGED: [409, 'Your timezone changed. Reload this report.'],
    INVALID_TRAINING_REQUEST: [400, 'Choose a valid practice tool.'],
    INVALID_TRAINING_FOCUS: [400, 'Choose a communication skill.'],
    ROADMAP_NOT_FOUND: [404, 'This roadmap was not found for your account.'],
    ROADMAP_CHANGED: [409, 'Your roadmap changed. Reload it before continuing.'],
    RANK_NOT_EARNED: [403, 'Earn this rank before selecting it.'],
  }
  for (const [code, [status, text]] of Object.entries(errors)) {
    if (message.includes(code))
      return accessError(
        code,
        text,
        status,
        code === 'HISTORY_LIMIT' ? 'pro' : undefined,
      )
  }
  if (/daily practice limit/i.test(message))
    return accessError(
      'DAILY_SESSION_LIMIT',
      'You have used today’s 5 simulations.',
      429,
    )
  return error
}

export function errorResponse(
  error,
  fallback = 'This feature is temporarily unavailable. Please retry.',
) {
  const normalized = normalizeAccessError(error)
  return {
    status: normalized?.statusCode ?? 503,
    body: {
      error:
        normalized?.public ||
        (normalized?.statusCode &&
          !String(normalized.message).startsWith('supabase'))
          ? normalized.message
          : fallback,
      code: normalized?.code,
      required_tier: normalized?.required_tier,
      resets_at: normalized?.resets_at,
    },
  }
}

export function projectJudgement(judgement, access) {
  if (!judgement || hasFeature(access, 'detailed_feedback')) return judgement
  return {
    ...pick(judgement, [
      'status',
      'score',
      'tier',
      'summary',
      'rubric_version',
      '_fallback',
      'xp',
      'xp_awarded',
      'confidence',
    ]),
    ...(judgement.goal
      ? {
          goal: {
            status: judgement.goal.status,
            score: judgement.goal.score ?? null,
            why: judgement.goal.why ?? '',
            citations: [],
          },
        }
      : {}),
    tips: Array.isArray(judgement.tips) ? judgement.tips.slice(0, 1) : [],
    _meta: pick(judgement._meta, ['rewards_applied_at']),
    detail_level: 'basic',
  }
}

export function projectSession(row, access) {
  if (!row) return row
  const canReplay = !row.completed_at || hasFeature(access, 'replay')
  const result = pick(row, [
    'id',
    'user_id',
    'scenario_id',
    'character_id',
    'created_at',
    'completed_at',
    'status',
    'version',
    'client_request_id',
    'progress_synced_at',
    'xp_awarded',
    'scenario',
    'character',
    'usage',
  ])
  result.messages = canReplay ? (row.messages ?? []) : []
  result.replay_locked = !canReplay
  result.judgement = projectJudgement(row.judgement ?? row.ai_feedback, access)
  result.ai_feedback = result.judgement
  result.meta = {
    ...pick(row.meta, [
      'session_context',
      'completion_reason',
      'is_onboarding',
      'access_context',
    ]),
    scenario_snapshot: pick(row.meta?.scenario_snapshot, [
      'id',
      'slug',
      'title',
      'description',
      'user_visible_description',
      'difficulty',
      'minimum_tier',
    ]),
    character_snapshot: pick(row.meta?.character_snapshot, [
      'id',
      'name',
      'role',
      'description',
      'avatar_path',
      'avatar_url',
      'minimum_tier',
    ]),
  }
  return result
}

const endpointFeatures = {
  '/model-response': ['detailed_feedback', 'pro'],
  '/insights/pattern': ['pattern_insights', 'pro'],
  '/detect-weak-spots': ['behavioural_analytics', 'premium'],
  '/training/reports': ['weekly_reports', 'premium'],
  '/training/roadmap': ['personal_roadmap', 'premium'],
  '/training/roadmap/start': ['personal_roadmap', 'premium'],
  '/training/ranks': ['exclusive_ranks', 'pro'],
  '/training/ranks/select': ['exclusive_ranks', 'pro'],
  '/training/releases': ['priority_features', 'premium'],
  '/training/preferences': ['priority_features', 'premium'],
}

export function authorizeAccess(path, access) {
  path = String(path ?? '')
    .replace(/\/+$/, '')
    .toLowerCase()
  if (path.startsWith('/admin/') || path === '/metricsz') {
    if (
      !access?.is_admin ||
      (path !== '/admin/test-settings' && access.mode !== 'admin')
    ) {
      throw accessError(
        'ADMIN_REQUIRED',
        'Switch to Admin mode to open this screen.',
        403,
      )
    }
  }
  const feature = endpointFeatures[path]
  if (feature && !hasFeature(access, feature[0])) {
    throw accessError(
      'PLAN_REQUIRED',
      `This feature requires ${feature[1] === 'pro' ? 'Pro' : 'Premium'}.`,
      403,
      feature[1],
    )
  }
}

export function createEntitlementService({ supabaseAdminRest }) {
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
  const service = {
    async get(req) {
      if (!req.access)
        req.access = await rpc('blur_account_entitlements', {
          p_user_id: req.userId,
        })
      if (req.access?.user_id !== req.userId)
        throw accessError(
          'SERVICE_NOT_READY',
          'Account access could not be verified. Please retry.',
          503,
        )
      return req.access
    },
    async authorize(req) {
      authorizeAccess(req.path, await service.get(req))
    },
    snapshot: (req) => rpc('blur_account_access', { p_user_id: req.userId }),
    update: (req) =>
      rpc('update_admin_test_settings', {
        p_user_id: req.userId,
        p_changes: req.body ?? {},
      }),
    overview: (req) => rpc('blur_admin_overview', { p_user_id: req.userId }),
    async history(req) {
      const body = req.body ?? {}
      const cursor = body.cursor
      if (
        cursor &&
        (!/^\d{4}-\d{2}-\d{2}T/.test(String(cursor.completed_at)) ||
          !Number.isFinite(Date.parse(cursor.completed_at)) ||
          !/^[0-9a-f-]{36}$/i.test(String(cursor.id)))
      ) {
        throw accessError(
          'INVALID_CURSOR',
          'Reload your simulation history.',
          400,
        )
      }
      const page = await rpc('blur_history_page', {
        p_user_id: req.userId,
        p_cursor_at: cursor?.completed_at ?? null,
        p_cursor_id: cursor?.id ?? null,
        p_pending: body.pending === true,
        p_limit: body.pending === true ? 3 : 20,
      })
      const access = await service.get(req)
      return {
        ...page,
        rows: (page.rows ?? []).map((row) => projectSession(row, access)),
      }
    },
  }
  return service
}
