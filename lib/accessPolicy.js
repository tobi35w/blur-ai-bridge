import { errorResponse } from './entitlements.js'

const COST = Object.freeze({
  '/api/chat': 2,
  '/api/transcribe': 1,
  '/api/transcribe/token': 1,
  '/api/transcribe/polish': 1,
  '/reply': 2,
  '/ai/task': 1,
  '/judge': 3,
  '/model-response': 2,
  '/finalize-session': 3,
  '/generate-challenges': 2,
  '/detect-weak-spots': 2,
})
export const protectedPaths = new Set([
  ...Object.keys(COST),
  '/simulation/start',
  '/simulation/session',
  '/simulation/finish',
  '/simulation/usage',
  '/insights/pattern',
  '/achievements/sync',
  '/account/access',
  '/account/history',
  '/account/delete',
  '/billing/status',
  '/billing/checkout',
  '/billing/verify',
  '/billing/downgrade',
  '/billing/cancel',
  '/billing/resume',
  '/billing/portal',
  '/admin/test-settings',
  '/admin/overview',
  '/metricsz',
  '/training/reports',
  '/training/roadmap',
  '/training/roadmap/start',
  '/training/ranks',
  '/training/ranks/select',
  '/training/releases',
  '/training/preferences',
])
export const DAILY_AI_UNITS = 180
export const DAILY_SESSIONS = 5
export const canonicalAccessPath = (path) => String(path ?? '').replace(/\/+$/, '').toLowerCase() || '/'

export function createAccessPolicy({
  getUserIdFromRequest,
  supabaseAdminRest,
  dailyUnits = DAILY_AI_UNITS,
  concurrentPerUser = 2,
  concurrentControlPerUser = 8,
  entitlements,
}) {
  const activeAi = new Map()
  const activeControl = new Map()
  return async (req, res, next) => {
    const path = canonicalAccessPath(req.path)
    if (!protectedPaths.has(path) && !path.startsWith('/admin/') && !path.startsWith('/training/')) return next()
    const isAiRoute = Boolean(COST[path])
    const bucket = isAiRoute ? activeAi : activeControl
    const limit = isAiRoute ? concurrentPerUser : concurrentControlPerUser
    let userId,
      released = false,
      acquired = false
    const release = () => {
      if (released || !userId || !acquired) return
      released = true
      const count = (bucket.get(userId) ?? 1) - 1
      if (count > 0) bucket.set(userId, count)
      else bucket.delete(userId)
    }
    try {
      if (!/^Bearer\s+\S+$/i.test(String(req.headers.authorization ?? '')))
        return res.status(401).json({ error: 'Sign in to use this feature.' })
      userId = await getUserIdFromRequest(req)
      req.userId = userId
      await entitlements?.authorize(req)
      if ((bucket.get(userId) ?? 0) >= limit) {
        userId = null
        return res
          .status(429)
          .json({
            error:
              'Your previous request is still running. Please wait a moment.',
            code: 'USER_BUSY',
          })
      }
      bucket.set(userId, (bucket.get(userId) ?? 0) + 1)
      acquired = true
      res.once('finish', release)
      res.once('close', release)
      // Reserve only when a provider is needed. Replays, saved reviews and
      // deterministic fallbacks stay available even after the AI budget is spent.
      let reservation
      req.reserveAiBudget = () => {
        const units = COST[path]
        if (!units) return Promise.resolve()
        if (!reservation)
          reservation = (async () => {
            const result = await supabaseAdminRest({
              path: '/rest/v1/rpc/reserve_ai_budget',
              method: 'POST',
              body: { p_user_id: userId, p_units: units, p_limit: req.access?.tier && req.access.tier !== 'free' ? 1000 : dailyUnits },
            })
            const budget = Array.isArray(result) ? result[0] : result
            if (!budget?.allowed)
              throw Object.assign(
                new Error(
                  'Your daily AI allowance has been used. Continue after the daily reset.',
                ),
                {
                  statusCode: 429,
                  code: 'DAILY_AI_LIMIT',
                  resets_at: budget?.resets_at,
                },
              )
          })()
        return reservation
      }
      return next()
    } catch (error) {
      release()
      if (error.public) {
        const result = errorResponse(error)
        return res.status(result.status).json(result.body)
      }
      const status = error.statusCode === 401 ? 401 : 503
      return res
        .status(status)
        .json({
          error:
            status === 401
              ? 'Your sign-in has expired. Please sign in again.'
              : 'The practice service is not ready. Please retry shortly.',
          code: status === 401 ? 'AUTH_REQUIRED' : 'SERVICE_NOT_READY',
        })
    }
  }
}

export function budgetedDependencies(req, dependencies) {
  return {
    ...dependencies,
    complete: async (input) => {
      await req.reserveAiBudget?.()
      return dependencies.complete(input)
    },
  }
}
