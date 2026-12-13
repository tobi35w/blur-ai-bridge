import { errorResponse } from '../lib/entitlements.js'

async function loadPaidUsers(supabaseAdminRest) {
  if (typeof supabaseAdminRest !== 'function') return []
  try {
    const subs = await supabaseAdminRest({
      path: '/rest/v1/account_subscriptions?tier=neq.free&select=user_id,tier,status,period_start,period_end,updated_at&order=updated_at.desc&limit=100',
    })
    if (!Array.isArray(subs) || subs.length === 0) return []

    const ids = [...new Set(subs.map((s) => s?.user_id).filter(Boolean))]
    const encodedIds = ids.map((id) => encodeURIComponent(id)).join(',')
    const [profilesRes, authRes] = await Promise.allSettled([
      encodedIds
        ? supabaseAdminRest({
            path: `/rest/v1/profiles?id=in.(${encodedIds})&select=id,username,first_name,last_name`,
          })
        : Promise.resolve([]),
      supabaseAdminRest({
        path: '/auth/v1/admin/users?page=1&per_page=1000',
      }),
    ])

    const profileMap = new Map()
    if (profilesRes.status === 'fulfilled' && Array.isArray(profilesRes.value)) {
      for (const p of profilesRes.value) {
        if (p?.id) profileMap.set(p.id, p)
      }
    }

    const authMap = new Map()
    const authUsers = authRes.status === 'fulfilled' ? authRes.value?.users : null
    if (Array.isArray(authUsers)) {
      for (const u of authUsers) {
        if (u?.id) authMap.set(u.id, u)
      }
    }

    const now = Date.now()
    return subs.map((sub) => {
      const profile = profileMap.get(sub.user_id)
      const authUser = authMap.get(sub.user_id)
      const fullName = [profile?.first_name, profile?.last_name].filter(Boolean).join(' ').trim()
      const periodEndMs = sub.period_end ? Date.parse(sub.period_end) : NaN
      const effectiveStatus =
        sub.status === 'active' && Number.isFinite(periodEndMs) && periodEndMs <= now
          ? 'expired'
          : sub.status || 'active'

      return {
        user_id: sub.user_id,
        email: authUser?.email || null,
        name:
          fullName ||
          profile?.username ||
          authUser?.user_metadata?.full_name ||
          authUser?.email ||
          sub.user_id,
        tier: sub.tier,
        status: effectiveStatus,
        period_start: sub.period_start || null,
        period_end: sub.period_end || null,
      }
    })
  } catch {
    return []
  }
}

export function registerAccountRoutes(app, { entitlements, billing, metrics, supabaseAdminRest }) {
  const run = (task) => async (req, res) => {
    try {
      return res.json(await task(req))
    } catch (error) {
      const result = errorResponse(error)
      return res.status(result.status).json(result.body)
    }
  }
  app.post(
    '/account/access',
    run(async (req) => {
      if (req.userId && typeof billing?.reconcileAccount === 'function') {
        await billing.reconcileAccount(req.userId)
      }
      return entitlements.snapshot(req)
    }),
  )
  app.post('/account/history', run(entitlements.history))
  app.post(
    '/account/delete',
    run(async (req) => {
      const userId = req.userId
      if (!userId) {
        throw Object.assign(new Error('Authentication required'), { statusCode: 401 })
      }
      if (String(req.body?.confirm ?? '').trim().toUpperCase() !== 'DELETE') {
        throw Object.assign(new Error('Type DELETE to confirm account deletion.'), {
          statusCode: 400,
        })
      }
      if (typeof supabaseAdminRest !== 'function') {
        throw Object.assign(new Error('Account deletion is unavailable right now.'), {
          statusCode: 503,
        })
      }

      if (typeof billing?.cancelForAccountDeletion === 'function') {
        await billing.cancelForAccountDeletion({ userId })
      }

      // Best-effort cleanup of user-owned avatar files before deleting the Auth user.
      for (const folder of ['profile', 'characters']) {
        try {
          const prefix = `${userId}/${folder}`
          const objects = await supabaseAdminRest({
            path: '/storage/v1/object/list/avatars',
            method: 'POST',
            body: { prefix, limit: 100 },
          })
          const prefixes = Array.isArray(objects)
            ? objects
                .map((obj) => (obj?.name ? `${prefix}/${obj.name}` : null))
                .filter(Boolean)
            : []
          if (prefixes.length > 0) {
            await supabaseAdminRest({
              path: '/storage/v1/object/avatars',
              method: 'DELETE',
              body: { prefixes },
            })
          }
        } catch {
          // Storage cleanup should not block user deletion.
        }
      }

      await supabaseAdminRest({
        path: `/auth/v1/admin/users/${encodeURIComponent(userId)}`,
        method: 'DELETE',
      })

      return { ok: true, deleted: true }
    }),
  )
  app.post('/admin/test-settings', run(entitlements.update))
  app.post(
    '/admin/overview',
    run(async (req) => {
      const overview = await entitlements.overview(req)
      const paidUsers = await loadPaidUsers(supabaseAdminRest)
      return {
        ...overview,
        paid_users: paidUsers,
        bridge: metrics(),
      }
    }),
  )
  app.get(
    '/metricsz',
    run(async () => metrics()),
  )
}
