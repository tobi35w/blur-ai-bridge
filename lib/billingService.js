import crypto from 'node:crypto'
import { accessError, tierPosition } from './entitlements.js'
import { sanitizeCallbackBaseUrl } from './httpSecurity.js'

const PAID_TIERS = ['pro', 'premium', 'max']
const PAYSTACK_API_BASE = 'https://api.paystack.co'
const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_AMOUNT_MINOR = {
  pro: 1999,
  premium: 2999,
  max: 4999,
}

function parsePositiveAmount(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function sanitizeAppReturnUrl(rawUrl, fallback = 'blur://plans') {
  const candidate = String(rawUrl ?? '').trim()
  if (!candidate) return fallback
  for (let i = 0; i < candidate.length; i += 1) {
    const code = candidate.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return fallback
  }
  if (/[<>"'`\s]/.test(candidate)) return fallback

  let parsed
  try {
    parsed = new URL(candidate)
  } catch {
    return fallback
  }

  if (parsed.username || parsed.password) return fallback

  const protocol = parsed.protocol.toLowerCase()
  if (/^(blur|exp\+blur[-a-z0-9]*):$/i.test(protocol)) return candidate
  if (
    (protocol === 'http:' || protocol === 'https:') &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
  ) {
    return candidate
  }
  return fallback
}

export function appendQueryParams(baseUrl, params = {}) {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== '')
  if (entries.length === 0) return baseUrl
  const sep = baseUrl.includes('?') ? '&' : '?'
  const qs = entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&')
  return `${baseUrl}${sep}${qs}`
}

export function renderBillingCallbackHtml({
  ok = true,
  title,
  message,
  returnUrl = 'blur://plans',
  scriptNonce = '',
}) {
  const safeUrl = sanitizeAppReturnUrl(returnUrl)
  const accent = ok ? '#00FF88' : '#FF758F'
  const safeTitle = escapeHtml(title || (ok ? 'Payment Verified' : 'Return to BLUR'))
  const safeMessage = escapeHtml(
    message || (ok ? 'Your subscription has been updated. Returning to BLUR...' : 'Tap below to return to BLUR.'),
  )
  const nonceAttr = scriptNonce ? ` nonce="${escapeHtml(scriptNonce)}"` : ''

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>BLUR Billing</title>
  <style>
    body { margin: 0; background: #030706; color: #F2F7F4; font-family: -apple-system, BlinkMacSystemFont, sans-serif; display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 24px; box-sizing: border-box; }
    .card { width: 100%; max-width: 380px; background: #08130E; border: 1px solid #1E4C35; border-radius: 20px; padding: 24px; text-align: center; }
    .badge { display: inline-block; font-family: monospace; font-size: 11px; font-weight: 800; letter-spacing: 1px; color: ${accent}; border: 1px solid ${accent}55; background: ${accent}18; padding: 5px 10px; border-radius: 999px; margin-bottom: 14px; }
    h1 { font-size: 20px; margin: 0 0 10px; }
    p { font-size: 14px; line-height: 1.5; color: #96AEA2; margin: 0 0 20px; }
    a.btn { display: block; text-decoration: none; background: #00FF88; color: #030706; font-weight: 800; font-size: 15px; padding: 14px 18px; border-radius: 12px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">BLUR BILLING</div>
    <h1>${safeTitle}</h1>
    <p>${safeMessage}</p>
    <a class="btn" id="returnLink" href="${escapeHtml(safeUrl)}">Return to BLUR</a>
  </div>
  <script${nonceAttr}>
    (function () {
      var link = document.getElementById('returnLink');
      var target = link ? link.getAttribute('href') : null;
      if (target) setTimeout(function () { window.location.replace(target); }, 150);
    })();
  </script>
</body>
</html>`
}

export function readPaystackConfig(env = process.env) {
  const secretKey = String(env.PAYSTACK_SECRET_KEY ?? '').trim()
  const webhookSecret = String(env.PAYSTACK_WEBHOOK_SECRET ?? secretKey).trim()
  const currency = String(env.PAYSTACK_CURRENCY ?? '').trim().toUpperCase() || null
  const planByTier = {
    pro: String(env.PAYSTACK_PLAN_PRO ?? '').trim(),
    premium: String(env.PAYSTACK_PLAN_PREMIUM ?? '').trim(),
    max: String(env.PAYSTACK_PLAN_MAX ?? '').trim(),
  }
  const tierByPlan = Object.fromEntries(
    Object.entries(planByTier)
      .filter(([, planCode]) => Boolean(planCode))
      .map(([tier, planCode]) => [String(planCode), tier]),
  )
  const amountByTier = {
    pro: parsePositiveAmount(env.PAYSTACK_AMOUNT_PRO, DEFAULT_AMOUNT_MINOR.pro),
    premium: parsePositiveAmount(env.PAYSTACK_AMOUNT_PREMIUM, DEFAULT_AMOUNT_MINOR.premium),
    max: parsePositiveAmount(env.PAYSTACK_AMOUNT_MAX, DEFAULT_AMOUNT_MINOR.max),
  }
  const testMode = secretKey ? secretKey.startsWith('sk_test_') : env.NODE_ENV !== 'production'

  return {
    secretKey,
    webhookSecret,
    currency,
    planByTier,
    tierByPlan,
    amountByTier,
    testMode,
    checkoutConfigured: Boolean(secretKey),
    webhookConfigured: Boolean(webhookSecret),
  }
}

export function verifyPaystackSignature({ rawBody, signatureHeader, secret }) {
  const cleanSecret = String(secret ?? '').trim()
  const cleanSig = String(signatureHeader ?? '').trim().toLowerCase()
  if (!cleanSecret || !cleanSig || !rawBody) return false

  const payload = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8')
  const expectedHex = crypto
    .createHmac('sha512', cleanSecret)
    .update(payload)
    .digest('hex')
    .toLowerCase()

  const sigBuf = Buffer.from(cleanSig, 'utf8')
  const expBuf = Buffer.from(expectedHex, 'utf8')
  if (sigBuf.length !== expBuf.length) return false
  return crypto.timingSafeEqual(sigBuf, expBuf)
}

export function extractPaystackPeriod({ paidAt, createdAt, nextPaymentDate }, nowMs = Date.now()) {
  const startCandidate = Date.parse(paidAt || createdAt || '')
  const startMs = Number.isFinite(startCandidate) ? startCandidate : nowMs

  const nextCandidate = Date.parse(nextPaymentDate || '')
  let endMs = Number.isFinite(nextCandidate) ? nextCandidate : startMs + 30 * DAY_MS

  if (!Number.isFinite(endMs) || endMs <= startMs) {
    endMs = Math.max(startMs, nowMs) + 30 * DAY_MS
  }

  return {
    period_start: new Date(startMs).toISOString(),
    period_end: new Date(endMs).toISOString(),
  }
}

export function isActivePaidSubscription(accSub, nowMs = Date.now()) {
  if (!accSub) return false
  const tier = String(accSub.tier ?? '').trim().toLowerCase()
  if (!PAID_TIERS.includes(tier)) return false
  if (accSub.status !== 'active') return false
  const startMs = Date.parse(accSub.period_start || '')
  const endMs = Date.parse(accSub.period_end || '')
  return Number.isFinite(startMs) && Number.isFinite(endMs) && startMs <= nowMs && endMs > nowMs
}

export function mapPaystackEventToSubscription({
  eventName,
  data = {},
  tierByPlan = {},
  existingSubscription = null,
  matchedSubscription = null,
  nowMs = Date.now(),
}) {
  const metadata = data?.metadata || {}
  const planCode =
    (typeof data?.plan === 'string' ? data.plan : data?.plan?.plan_code) ||
    data?.plan_object?.plan_code ||
    matchedSubscription?.plan?.plan_code ||
    existingSubscription?.provider_variant_id ||
    null

  const metaTier = String(metadata?.target_tier ?? '').trim().toLowerCase()
  const mappedTier =
    (planCode && tierByPlan[String(planCode)]) ||
    (PAID_TIERS.includes(metaTier) ? metaTier : null) ||
    existingSubscription?.tier ||
    null

  const period = extractPaystackPeriod(
    {
      paidAt: data?.paid_at || data?.paidAt,
      createdAt: data?.created_at || data?.createdAt,
      nextPaymentDate:
        data?.next_payment_date ||
        matchedSubscription?.next_payment_date ||
        (eventName === 'charge.success' ? null : existingSubscription?.renews_at),
    },
    nowMs,
  )

  const subCode =
    data?.subscription_code ||
    matchedSubscription?.subscription_code ||
    existingSubscription?.provider_subscription_id ||
    null
  const emailToken =
    data?.email_token ||
    matchedSubscription?.email_token ||
    existingSubscription?.provider_email_token ||
    null
  const customerCode =
    data?.customer?.customer_code ||
    (typeof data?.customer === 'string' ? data.customer : null) ||
    existingSubscription?.provider_customer_id ||
    null
  const reference = data?.reference || existingSubscription?.provider_order_id || null

  const auth = data?.authorization || matchedSubscription?.authorization || null
  const reusableAuth = auth?.reusable && auth?.authorization_code ? String(auth.authorization_code) : null
  const authorizationCode = reusableAuth || existingSubscription?.authorization_code || null
  const paymentChannel = data?.channel || auth?.channel || existingSubscription?.payment_channel || null

  let accountTier = mappedTier || 'free'
  let accountStatus = 'active'
  let billingStatus = String(data?.status ?? 'active').trim().toLowerCase() || 'active'
  let cancelAtPeriodEnd = Boolean(existingSubscription?.cancel_at_period_end)
  let scheduledTier = existingSubscription?.scheduled_tier || null
  let scheduledChangeAt = existingSubscription?.scheduled_change_at || null
  let endsAt = existingSubscription?.ends_at || null
  let autoRenew = Boolean(
    matchedSubscription || data?.subscription_code || auth?.reusable || existingSubscription?.auto_renew,
  )

  if (eventName === 'subscription.not_renew') {
    if (existingSubscription?.scheduled_tier && existingSubscription.scheduled_tier !== 'free') {
      billingStatus = 'downgrade_scheduled'
      cancelAtPeriodEnd = false
      scheduledTier = existingSubscription.scheduled_tier
    } else {
      billingStatus = 'non-renewing'
      cancelAtPeriodEnd = true
      scheduledTier = 'free'
    }
    endsAt = data?.next_payment_date || period.period_end
    scheduledChangeAt = endsAt
    autoRenew = false
    if (!PAID_TIERS.includes(accountTier)) accountTier = 'free'
    accountStatus = 'active'
  } else if (eventName === 'subscription.disable') {
    const endIso =
      data?.next_payment_date ||
      existingSubscription?.scheduled_change_at ||
      existingSubscription?.ends_at ||
      existingSubscription?.renews_at
    const endMs = Date.parse(endIso || '')
    const hasPaidTail = Number.isFinite(endMs) && endMs > nowMs && PAID_TIERS.includes(accountTier)

    if (existingSubscription?.scheduled_tier && hasPaidTail) {
      // Preserves scheduled downgrade/cancel state until current period ends.
      billingStatus =
        existingSubscription.scheduled_tier === 'free' ? 'cancelled' : 'downgrade_scheduled'
      cancelAtPeriodEnd = existingSubscription.scheduled_tier === 'free'
      endsAt = existingSubscription.scheduled_tier === 'free' ? new Date(endMs).toISOString() : null
      scheduledChangeAt = new Date(endMs).toISOString()
      accountStatus = 'active'
    } else if (hasPaidTail) {
      billingStatus = 'cancelled'
      cancelAtPeriodEnd = true
      scheduledTier = 'free'
      endsAt = new Date(endMs).toISOString()
      scheduledChangeAt = endsAt
      autoRenew = false
      accountStatus = 'active'
    } else {
      billingStatus = 'expired'
      cancelAtPeriodEnd = false
      scheduledTier = null
      scheduledChangeAt = null
      endsAt = null
      autoRenew = false
      accountTier = 'free'
      accountStatus = 'active'
    }
  } else if (eventName === 'invoice.payment_failed') {
    billingStatus = 'past_due'
    accountStatus = 'expired'
    autoRenew = false
  } else {
    // charge.success / subscription.create / verify -> fresh active cycle
    billingStatus = 'active'
    cancelAtPeriodEnd = false
    scheduledTier = null
    scheduledChangeAt = null
    endsAt = null
    if (!PAID_TIERS.includes(accountTier)) {
      accountTier = 'free'
    }
  }

  return {
    providerSubscriptionId: subCode ? String(subCode) : null,
    providerEmailToken: emailToken ? String(emailToken) : null,
    providerCustomerId: customerCode ? String(customerCode) : null,
    providerVariantId: planCode ? String(planCode) : null,
    providerOrderId: reference ? String(reference) : null,
    authorizationCode,
    paymentChannel,
    autoRenew,
    billingStatus,
    cancelAtPeriodEnd,
    scheduledTier,
    scheduledChangeAt,
    customerPortalUrl: existingSubscription?.customer_portal_url || null,
    updatePaymentMethodUrl: existingSubscription?.update_payment_method_url || null,
    renewsAt: data?.next_payment_date || matchedSubscription?.next_payment_date || period.period_end,
    endsAt,
    accountTier,
    accountStatus,
    periodStart: accountTier === 'free' ? null : period.period_start,
    periodEnd: accountTier === 'free' ? null : endsAt || period.period_end,
  }
}

export function createBillingService({
  supabaseAdminRest,
  fetchImpl = globalThis.fetch,
  getConfig = () => readPaystackConfig(),
} = {}) {
  const requireAdminDb = () => {
    if (typeof supabaseAdminRest !== 'function') {
      throw accessError('BILLING_UNAVAILABLE', 'Billing service is unavailable right now.', 503)
    }
  }

  const paystackFetch = async (path, { method = 'GET', body, secretKey }) => {
    if (typeof fetchImpl !== 'function') {
      throw accessError('BILLING_UNAVAILABLE', 'HTTP client is unavailable.', 503)
    }
    let response
    try {
      response = await fetchImpl(`${PAYSTACK_API_BASE}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${secretKey}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(15000),
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw accessError(
          'BILLING_PROVIDER_TIMEOUT',
          'Paystack did not respond in time. Please retry.',
          504,
        )
      }
      throw accessError('BILLING_PROVIDER_ERROR', 'Could not reach Paystack right now.', 502)
    }
    const text = await response.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    if (!response.ok || json?.status === false) {
      const detail = json?.message || `HTTP ${response.status}`
      throw Object.assign(
        accessError('BILLING_PROVIDER_ERROR', `Paystack error: ${detail}`, 502),
        { upstreamStatus: response.status, upstreamMessage: detail },
      )
    }
    return json
  }

  const loadAccountSubscription = async (userId) => {
    if (!userId || typeof supabaseAdminRest !== 'function') return null
    const rows = await supabaseAdminRest({
      path: `/rest/v1/account_subscriptions?user_id=eq.${encodeURIComponent(userId)}&select=*&limit=1`,
    })
    return Array.isArray(rows) && rows[0] ? rows[0] : null
  }

  const loadBillingSubscription = async ({ userId, providerSubscriptionId, providerCustomerId }) => {
    requireAdminDb()
    let filter = ''
    if (userId) filter = `user_id=eq.${encodeURIComponent(userId)}`
    else if (providerSubscriptionId) {
      filter = `provider_subscription_id=eq.${encodeURIComponent(providerSubscriptionId)}`
    } else if (providerCustomerId) {
      filter = `provider_customer_id=eq.${encodeURIComponent(providerCustomerId)}`
    }
    if (!filter) return null

    const rows = await supabaseAdminRest({
      path: `/rest/v1/billing_subscriptions?${filter}&select=*&limit=1`,
    })
    return Array.isArray(rows) && rows[0] ? rows[0] : null
  }

  const loadAuthUserEmail = async (userId) => {
    try {
      const user = await supabaseAdminRest({
        path: `/auth/v1/admin/users/${encodeURIComponent(userId)}`,
      })
      return user?.email || null
    } catch {
      return null
    }
  }

  const listCustomerPaystackSubscriptions = async ({ secretKey, customerIdOrCode }) => {
    if (!secretKey || !customerIdOrCode) return []
    try {
      const res = await paystackFetch(
        `/subscription?customer=${encodeURIComponent(String(customerIdOrCode))}&perPage=20`,
        { method: 'GET', secretKey },
      )
      return Array.isArray(res?.data) ? res.data : []
    } catch {
      return []
    }
  }

  const isAlreadyInactivePaystackError = (error) => {
    if (error?.upstreamStatus === 404) return true
    const msg = String(error?.upstreamMessage || error?.message || '')
    return /already\s+(disabled|cancelled|canceled|inactive|not\s+active)|not\s+found|does\s+not\s+exist/i.test(
      msg,
    )
  }

  const disablePaystackSubscription = async ({ secretKey, code, emailToken }) => {
    if (!secretKey || !code) return { ok: false, skipped: true }
    let token = emailToken
    if (!token) {
      try {
        const detail = await paystackFetch(`/subscription/${encodeURIComponent(code)}`, {
          method: 'GET',
          secretKey,
        })
        token = detail?.data?.email_token || null
      } catch (error) {
        if (isAlreadyInactivePaystackError(error)) {
          return { ok: true, alreadyInactive: true }
        }
        return { ok: false, error }
      }
    }
    if (!token) {
      return { ok: false, error: new Error(`Missing Paystack email token for ${code}`) }
    }
    try {
      await paystackFetch('/subscription/disable', {
        method: 'POST',
        secretKey,
        body: { code, token },
      })
      return { ok: true, alreadyInactive: false }
    } catch (error) {
      if (isAlreadyInactivePaystackError(error)) {
        return { ok: true, alreadyInactive: true }
      }
      return { ok: false, error }
    }
  }

  const disableAllActiveSubscriptions = async ({
    secretKey,
    customerCode,
    storedSubCode,
    storedEmailToken,
  }) => {
    if (!secretKey) return { disabledCount: 0, failures: [] }
    const targets = new Map()
    let listError = null
    if (customerCode) {
      try {
        const res = await paystackFetch(
          `/subscription?customer=${encodeURIComponent(String(customerCode))}&perPage=20`,
          { method: 'GET', secretKey },
        )
        const subs = Array.isArray(res?.data) ? res.data : []
        for (const s of subs) {
          if (s?.status === 'active' && s?.subscription_code) {
            targets.set(String(s.subscription_code), s.email_token || null)
          }
        }
      } catch (error) {
        listError = error
      }
    }
    if (storedSubCode && !targets.has(String(storedSubCode))) {
      targets.set(String(storedSubCode), storedEmailToken || null)
    }
    const failures = []
    let disabledCount = 0
    for (const [code, emailToken] of targets.entries()) {
      const outcome = await disablePaystackSubscription({ secretKey, code, emailToken })
      if (outcome.ok) disabledCount += 1
      else failures.push({ code, error: outcome.error })
    }
    if (listError) {
      failures.push({ code: null, error: listError })
    }
    return { disabledCount, failures }
  }

  const validatePaidTransaction = ({ data, targetTier, config }) => {
    if (!PAID_TIERS.includes(targetTier)) {
      throw accessError('INVALID_TIER', 'Unrecognized subscription tier.', 400)
    }
    if (config.currency) {
      const paidCurrency = String(data?.currency ?? '').trim().toUpperCase()
      if (!paidCurrency || paidCurrency !== config.currency) {
        throw accessError(
          'PAYMENT_CURRENCY_MISMATCH',
          'Payment currency does not match the configured plan currency.',
          400,
        )
      }
    }
    const expectedAmount = config.amountByTier?.[targetTier]
    const paidAmount = Number(data?.amount)
    if (
      !Number.isFinite(paidAmount) ||
      !Number.isFinite(expectedAmount) ||
      paidAmount < expectedAmount
    ) {
      throw accessError(
        'PAYMENT_AMOUNT_MISMATCH',
        'Payment amount does not cover the selected plan.',
        400,
      )
    }
  }

  const persistSubscriptionUpdate = async ({ userId, mapped, eventKey, eventName, payload }) => {
    const nowIso = new Date().toISOString()

    await supabaseAdminRest({
      path: '/rest/v1/billing_subscriptions?on_conflict=user_id',
      method: 'POST',
      body: {
        user_id: userId,
        provider: 'paystack',
        provider_customer_id: mapped.providerCustomerId,
        provider_subscription_id: mapped.providerSubscriptionId,
        provider_email_token: mapped.providerEmailToken,
        provider_variant_id: mapped.providerVariantId,
        provider_order_id: mapped.providerOrderId,
        authorization_code: mapped.authorizationCode,
        payment_channel: mapped.paymentChannel,
        auto_renew: mapped.autoRenew,
        tier: mapped.accountTier,
        status: mapped.billingStatus,
        cancel_at_period_end: mapped.cancelAtPeriodEnd,
        scheduled_tier: mapped.scheduledTier,
        scheduled_change_at: mapped.scheduledChangeAt,
        customer_portal_url: mapped.customerPortalUrl,
        update_payment_method_url: mapped.updatePaymentMethodUrl,
        renews_at: mapped.renewsAt,
        ends_at: mapped.endsAt,
        updated_at: nowIso,
      },
      prefer: 'resolution=merge-duplicates,return=minimal',
    })

    await supabaseAdminRest({
      path: '/rest/v1/account_subscriptions?on_conflict=user_id',
      method: 'POST',
      body: {
        user_id: userId,
        tier: mapped.accountTier,
        status: mapped.accountStatus,
        period_start: mapped.periodStart,
        period_end: mapped.periodEnd,
        updated_at: nowIso,
      },
      prefer: 'resolution=merge-duplicates,return=minimal',
    })

    if (eventKey) {
      await supabaseAdminRest({
        path: '/rest/v1/billing_webhook_events?on_conflict=event_key',
        method: 'POST',
        body: {
          event_key: eventKey,
          provider: 'paystack',
          event_name: eventName,
          user_id: userId,
          provider_subscription_id: mapped.providerSubscriptionId,
          payload,
          processed_at: nowIso,
        },
        prefer: 'resolution=ignore-duplicates,return=minimal',
      })
    }
  }

  /** Executes scheduled downgrades or cancellations when the current billing period has elapsed. */
  const reconcileAccount = async (userId, nowMs = Date.now()) => {
    if (!userId || typeof supabaseAdminRest !== 'function') return null
    try {
      const [accSub, billSub] = await Promise.all([
        loadAccountSubscription(userId),
        loadBillingSubscription({ userId }),
      ])

      const accTier = String(accSub?.tier ?? 'free').trim().toLowerCase()
      if (!accSub || accTier === 'free') return accSub

      const endMs = Date.parse(accSub.period_end || '')
      if (!Number.isFinite(endMs) || endMs > nowMs) {
        return accSub
      }

      const config = getConfig()
      const scheduledTier = String(billSub?.scheduled_tier ?? '').trim().toLowerCase()

      if (PAID_TIERS.includes(scheduledTier)) {
        const planCode = config.planByTier[scheduledTier]
        const customerCode = billSub?.provider_customer_id
        const authCode = billSub?.authorization_code

        if (config.secretKey && planCode && customerCode && authCode) {
          try {
            const subRes = await paystackFetch('/subscription', {
              method: 'POST',
              secretKey: config.secretKey,
              body: {
                customer: customerCode,
                plan: planCode,
                authorization: authCode,
              },
            })
            const nextData = subRes?.data || {}
            const periodStart = new Date(nowMs).toISOString()
            const nextPayMs = Date.parse(nextData.next_payment_date || '')
            const periodEnd = new Date(
              Number.isFinite(nextPayMs) && nextPayMs > nowMs ? nextPayMs : nowMs + 30 * DAY_MS,
            ).toISOString()

            await persistSubscriptionUpdate({
              userId,
              mapped: {
                providerSubscriptionId: nextData.subscription_code || null,
                providerEmailToken: nextData.email_token || null,
                providerCustomerId: customerCode,
                providerVariantId: planCode,
                providerOrderId: billSub.provider_order_id || null,
                authorizationCode: authCode,
                paymentChannel: billSub.payment_channel || 'card',
                autoRenew: true,
                billingStatus: 'active',
                cancelAtPeriodEnd: false,
                scheduledTier: null,
                scheduledChangeAt: null,
                customerPortalUrl: billSub.customer_portal_url || null,
                updatePaymentMethodUrl: billSub.update_payment_method_url || null,
                renewsAt: periodEnd,
                endsAt: null,
                accountTier: scheduledTier,
                accountStatus: 'active',
                periodStart,
                periodEnd,
              },
            })
            return { tier: scheduledTier, status: 'active', period_start: periodStart, period_end: periodEnd }
          } catch {
            // If recurring card charge/subscription fails at renewal, drop safely to Free rather than granting unpaid access.
          }
        }
      }

      // Period elapsed after cancellation or non-reusable expiry -> revert cleanly to Free.
      await persistSubscriptionUpdate({
        userId,
        mapped: {
          providerSubscriptionId: null,
          providerEmailToken: null,
          providerCustomerId: billSub?.provider_customer_id || null,
          providerVariantId: null,
          providerOrderId: billSub?.provider_order_id || null,
          authorizationCode: billSub?.authorization_code || null,
          paymentChannel: billSub?.payment_channel || null,
          autoRenew: false,
          billingStatus: 'expired',
          cancelAtPeriodEnd: false,
          scheduledTier: null,
          scheduledChangeAt: null,
          customerPortalUrl: null,
          updatePaymentMethodUrl: null,
          renewsAt: null,
          endsAt: null,
          accountTier: 'free',
          accountStatus: 'active',
          periodStart: null,
          periodEnd: null,
        },
      })
      return { tier: 'free', status: 'active', period_start: null, period_end: null }
    } catch {
      return null
    }
  }

  return {
    reconcileAccount,

    async status({ userId }) {
      const config = getConfig()
      if (userId) await reconcileAccount(userId)

      let subscription = null
      let accSub = null
      if (userId && typeof supabaseAdminRest === 'function') {
        try {
          ;[subscription, accSub] = await Promise.all([
            loadBillingSubscription({ userId }),
            loadAccountSubscription(userId),
          ])
        } catch {
          subscription = null
        }
      }

      const activePaid = isActivePaidSubscription(accSub)
      return {
        provider: 'paystack',
        configured: config.checkoutConfigured,
        test_mode: config.testMode,
        subscription: subscription
          ? {
              tier: activePaid ? accSub.tier : subscription.tier,
              status: subscription.status,
              auto_renew: Boolean(subscription.auto_renew),
              payment_channel: subscription.payment_channel || null,
              has_reusable_card: Boolean(subscription.authorization_code),
              cancel_at_period_end: Boolean(subscription.cancel_at_period_end),
              scheduled_tier: subscription.scheduled_tier || null,
              scheduled_change_at:
                subscription.scheduled_change_at || accSub?.period_end || subscription.ends_at || null,
              renews_at: subscription.renews_at || accSub?.period_end || null,
              ends_at: subscription.ends_at || null,
              can_cancel: activePaid && !subscription.cancel_at_period_end && subscription.scheduled_tier !== 'free',
              can_resume:
                activePaid &&
                (Boolean(subscription.cancel_at_period_end) || Boolean(subscription.scheduled_tier)),
              has_portal: Boolean(
                subscription.provider_subscription_id || subscription.customer_portal_url,
              ),
            }
          : null,
      }
    },

    async createCheckout({ userId, tier, redirectUrl, callbackBaseUrl }) {
      if (!userId) {
        throw accessError('AUTH_REQUIRED', 'Sign in to upgrade your plan.', 401)
      }
      const targetTier = String(tier ?? '').trim().toLowerCase()
      if (!PAID_TIERS.includes(targetTier)) {
        throw accessError('INVALID_TIER', 'Choose Pro, Premium, or Max to upgrade.', 400)
      }

      const config = getConfig()
      if (!config.secretKey) {
        throw accessError(
          'BILLING_NOT_CONFIGURED',
          'Paystack is not configured yet. Add PAYSTACK_SECRET_KEY to blur-ai-bridge/.env.',
          503,
        )
      }

      requireAdminDb()
      await reconcileAccount(userId)

      const [accSub, billSub] = await Promise.all([
        loadAccountSubscription(userId),
        loadBillingSubscription({ userId }),
      ])
      if (isActivePaidSubscription(accSub)) {
        const currentTier = String(accSub.tier).toLowerCase()
        if (currentTier === targetTier && !billSub?.cancel_at_period_end && !billSub?.scheduled_tier) {
          throw accessError('ALREADY_SUBSCRIBED', `You are already on ${targetTier.toUpperCase()}.`, 400)
        }
        if (tierPosition(targetTier) < tierPosition(currentTier)) {
          throw accessError(
            'DOWNGRADE_REQUIRES_SCHEDULE',
            `Downgrading from ${currentTier.toUpperCase()} to ${targetTier.toUpperCase()} takes effect after your current period ends. Use Schedule Downgrade instead.`,
            400,
          )
        }
      }

      const email = await loadAuthUserEmail(userId)
      if (!email) {
        throw accessError(
          'EMAIL_REQUIRED',
          'An account email address is required for Paystack checkout.',
          400,
        )
      }

      const safeReturnUrl = sanitizeAppReturnUrl(redirectUrl)
      const safeCallbackBase = callbackBaseUrl
        ? sanitizeCallbackBaseUrl(callbackBaseUrl, { allowLoopback: true })
        : null
      const effectiveCallbackUrl = safeCallbackBase
        ? `${safeCallbackBase}/billing/callback?return_to=${encodeURIComponent(safeReturnUrl)}`
        : safeReturnUrl

      const body = {
        email,
        amount: String(config.amountByTier[targetTier]),
        callback_url: effectiveCallbackUrl,
        metadata: {
          user_id: String(userId),
          target_tier: targetTier,
        },
      }
      if (config.currency) body.currency = config.currency
      if (config.planByTier[targetTier]) body.plan = config.planByTier[targetTier]

      const result = await paystackFetch('/transaction/initialize', {
        method: 'POST',
        secretKey: config.secretKey,
        body,
      })

      const checkoutUrl = result?.data?.authorization_url || null
      const reference = result?.data?.reference || null
      if (!checkoutUrl) {
        throw accessError('BILLING_PROVIDER_ERROR', 'Paystack checkout URL was not returned.', 502)
      }

      return {
        provider: 'paystack',
        tier: targetTier,
        test_mode: config.testMode,
        reference,
        checkout_url: checkoutUrl,
      }
    },

    async verifyTransaction({ userId, reference }) {
      if (!userId) {
        throw accessError('AUTH_REQUIRED', 'Sign in to verify payment.', 401)
      }
      const cleanRef = String(reference ?? '').trim()
      if (!cleanRef) {
        throw accessError('INVALID_REFERENCE', 'Missing Paystack transaction reference.', 400)
      }

      const config = getConfig()
      if (!config.secretKey) {
        throw accessError('BILLING_NOT_CONFIGURED', 'Paystack is not configured yet.', 503)
      }

      requireAdminDb()
      const verified = await paystackFetch(`/transaction/verify/${encodeURIComponent(cleanRef)}`, {
        method: 'GET',
        secretKey: config.secretKey,
      })

      const data = verified?.data || {}
      if (String(data.status || '').toLowerCase() !== 'success') {
        return {
          ok: false,
          paid: false,
          status: data.status || 'pending',
        }
      }

      const metaUserId = String(data?.metadata?.user_id ?? '').trim()
      if (!metaUserId || metaUserId !== String(userId)) {
        throw accessError('FORBIDDEN', 'This payment does not belong to your account.', 403)
      }

      const eventKey = `paystack:verify:${cleanRef}`
      const existingEvent = await supabaseAdminRest({
        path: `/rest/v1/billing_webhook_events?event_key=eq.${encodeURIComponent(eventKey)}&select=event_key&limit=1`,
      })
      const existingSub = await loadBillingSubscription({ userId })

      const planCode =
        (typeof data?.plan === 'string' ? data.plan : data?.plan?.plan_code) ||
        data?.plan_object?.plan_code ||
        config.planByTier[String(data?.metadata?.target_tier ?? '').toLowerCase()] ||
        null

      const customerLookupId = data?.customer?.id || data?.customer?.customer_code || null
      const customerSubs = await listCustomerPaystackSubscriptions({
        secretKey: config.secretKey,
        customerIdOrCode: customerLookupId,
      })

      const matchingSub =
        customerSubs.find(
          (s) =>
            s?.status === 'active' &&
            (!planCode || String(s?.plan?.plan_code || '') === String(planCode)),
        ) || null

      const mapped = mapPaystackEventToSubscription({
        eventName: 'charge.success',
        data,
        tierByPlan: config.tierByPlan,
        existingSubscription: existingSub,
        matchedSubscription: matchingSub,
      })

      validatePaidTransaction({
        data,
        targetTier: mapped.accountTier,
        config,
      })

      // When upgrading immediately to a new plan, disable any older active Paystack subscriptions on other plans so the user is never double-charged.
      const supersededSubs = customerSubs.filter(
        (s) =>
          s?.subscription_code &&
          s?.status === 'active' &&
          (!matchingSub || s.subscription_code !== matchingSub.subscription_code) &&
          (!planCode || String(s?.plan?.plan_code || '') !== String(planCode)),
      )
      for (const oldSub of supersededSubs) {
        await disablePaystackSubscription({
          secretKey: config.secretKey,
          code: oldSub.subscription_code,
          emailToken: oldSub.email_token,
        })
      }

      if (!Array.isArray(existingEvent) || existingEvent.length === 0) {
        await persistSubscriptionUpdate({
          userId,
          mapped,
          eventKey,
          eventName: 'transaction.verify',
          payload: verified,
        })
      }

      return {
        ok: true,
        paid: true,
        tier: mapped.accountTier,
        status: mapped.accountStatus,
        auto_renew: mapped.autoRenew,
      }
    },

    async scheduleDowngrade({ userId, tier }) {
      if (!userId) {
        throw accessError('AUTH_REQUIRED', 'Sign in to change your plan.', 401)
      }
      const targetTier = String(tier ?? '').trim().toLowerCase()
      if (!PAID_TIERS.includes(targetTier)) {
        throw accessError('INVALID_TIER', 'Choose Pro or Premium to schedule a downgrade.', 400)
      }

      requireAdminDb()
      await reconcileAccount(userId)

      const [accSub, billSub] = await Promise.all([
        loadAccountSubscription(userId),
        loadBillingSubscription({ userId }),
      ])
      if (!isActivePaidSubscription(accSub)) {
        throw accessError('SUBSCRIPTION_NOT_FOUND', 'No active paid subscription to downgrade.', 404)
      }

      const currentTier = String(accSub.tier).toLowerCase()
      if (tierPosition(targetTier) >= tierPosition(currentTier)) {
        throw accessError(
          'INVALID_DOWNGRADE',
          'Use Upgrade to switch to a higher tier immediately.',
          400,
        )
      }

      const config = getConfig()
      if (config.secretKey) {
        const { failures } = await disableAllActiveSubscriptions({
          secretKey: config.secretKey,
          customerCode: billSub?.provider_customer_id,
          storedSubCode: billSub?.provider_subscription_id,
          storedEmailToken: billSub?.provider_email_token,
        })
        if (failures.length > 0) {
          throw accessError(
            'BILLING_PROVIDER_ERROR',
            'Could not disable recurring billing with Paystack right now. Please retry.',
            502,
          )
        }
      }

      const effectiveAt = accSub.period_end
      await persistSubscriptionUpdate({
        userId,
        mapped: {
          providerSubscriptionId: billSub?.provider_subscription_id || null,
          providerEmailToken: billSub?.provider_email_token || null,
          providerCustomerId: billSub?.provider_customer_id || null,
          providerVariantId: billSub?.provider_variant_id || null,
          providerOrderId: billSub?.provider_order_id || null,
          authorizationCode: billSub?.authorization_code || null,
          paymentChannel: billSub?.payment_channel || null,
          autoRenew: Boolean(billSub?.authorization_code),
          billingStatus: 'downgrade_scheduled',
          cancelAtPeriodEnd: false,
          scheduledTier: targetTier,
          scheduledChangeAt: effectiveAt,
          customerPortalUrl: billSub?.customer_portal_url || null,
          updatePaymentMethodUrl: billSub?.update_payment_method_url || null,
          renewsAt: effectiveAt,
          endsAt: null,
          accountTier: currentTier,
          accountStatus: 'active',
          periodStart: accSub.period_start,
          periodEnd: accSub.period_end,
        },
      })

      return {
        ok: true,
        current_tier: currentTier,
        scheduled_tier: targetTier,
        effective_at: effectiveAt,
      }
    },

    async cancelSubscription({ userId }) {
      if (!userId) {
        throw accessError('AUTH_REQUIRED', 'Sign in to cancel your subscription.', 401)
      }

      requireAdminDb()
      await reconcileAccount(userId)

      const [accSub, billSub] = await Promise.all([
        loadAccountSubscription(userId),
        loadBillingSubscription({ userId }),
      ])
      if (!isActivePaidSubscription(accSub)) {
        throw accessError('SUBSCRIPTION_NOT_FOUND', 'No active paid subscription to cancel.', 404)
      }

      const config = getConfig()
      if (config.secretKey) {
        const { failures } = await disableAllActiveSubscriptions({
          secretKey: config.secretKey,
          customerCode: billSub?.provider_customer_id,
          storedSubCode: billSub?.provider_subscription_id,
          storedEmailToken: billSub?.provider_email_token,
        })
        if (failures.length > 0) {
          throw accessError(
            'BILLING_PROVIDER_ERROR',
            'Could not disable recurring billing with Paystack right now. Please retry.',
            502,
          )
        }
      }

      const currentTier = String(accSub.tier).toLowerCase()
      const endsAt = accSub.period_end
      await persistSubscriptionUpdate({
        userId,
        mapped: {
          providerSubscriptionId: billSub?.provider_subscription_id || null,
          providerEmailToken: billSub?.provider_email_token || null,
          providerCustomerId: billSub?.provider_customer_id || null,
          providerVariantId: billSub?.provider_variant_id || null,
          providerOrderId: billSub?.provider_order_id || null,
          authorizationCode: billSub?.authorization_code || null,
          paymentChannel: billSub?.payment_channel || null,
          autoRenew: false,
          billingStatus: 'cancelled',
          cancelAtPeriodEnd: true,
          scheduledTier: 'free',
          scheduledChangeAt: endsAt,
          customerPortalUrl: billSub?.customer_portal_url || null,
          updatePaymentMethodUrl: billSub?.update_payment_method_url || null,
          renewsAt: null,
          endsAt,
          accountTier: currentTier,
          accountStatus: 'active',
          periodStart: accSub.period_start,
          periodEnd: endsAt,
        },
      })

      return {
        ok: true,
        tier: currentTier,
        cancel_at_period_end: true,
        ends_at: endsAt,
      }
    },

    async resumeSubscription({ userId }) {
      if (!userId) {
        throw accessError('AUTH_REQUIRED', 'Sign in to resume your subscription.', 401)
      }

      requireAdminDb()
      await reconcileAccount(userId)

      const [accSub, billSub] = await Promise.all([
        loadAccountSubscription(userId),
        loadBillingSubscription({ userId }),
      ])
      if (!isActivePaidSubscription(accSub) || !billSub) {
        throw accessError('SUBSCRIPTION_NOT_FOUND', 'No active subscription to resume.', 404)
      }

      const config = getConfig()
      const currentTier = String(accSub.tier).toLowerCase()
      const planCode = config.planByTier[currentTier]
      let subCode = billSub.provider_subscription_id
      let emailToken = billSub.provider_email_token

      if (
        config.secretKey &&
        ((subCode && emailToken) ||
          (billSub.provider_customer_id && planCode && billSub.authorization_code))
      ) {
        let resumedRemote = false
        if (subCode && emailToken) {
          try {
            await paystackFetch('/subscription/enable', {
              method: 'POST',
              secretKey: config.secretKey,
              body: { code: subCode, token: emailToken },
            })
            resumedRemote = true
          } catch {
            // If Paystack already permanently cancelled the old sub, try creating a scheduled sub starting at period_end when reusable card exists.
          }
        }
        if (
          !resumedRemote &&
          billSub.provider_customer_id &&
          planCode &&
          billSub.authorization_code
        ) {
          try {
            const recreated = await paystackFetch('/subscription', {
              method: 'POST',
              secretKey: config.secretKey,
              body: {
                customer: billSub.provider_customer_id,
                plan: planCode,
                authorization: billSub.authorization_code,
                start_date: accSub.period_end,
              },
            })
            subCode = recreated?.data?.subscription_code || subCode
            emailToken = recreated?.data?.email_token || emailToken
            resumedRemote = true
          } catch {
            // Handled below via resumedRemote check.
          }
        }
        if (!resumedRemote) {
          throw accessError(
            'BILLING_PROVIDER_ERROR',
            'Could not re-enable recurring billing with Paystack right now. Please retry or update your card.',
            502,
          )
        }
      }

      await persistSubscriptionUpdate({
        userId,
        mapped: {
          providerSubscriptionId: subCode,
          providerEmailToken: emailToken,
          providerCustomerId: billSub.provider_customer_id || null,
          providerVariantId: planCode || billSub.provider_variant_id || null,
          providerOrderId: billSub.provider_order_id || null,
          authorizationCode: billSub.authorization_code || null,
          paymentChannel: billSub.payment_channel || null,
          autoRenew: Boolean(subCode || billSub.authorization_code),
          billingStatus: 'active',
          cancelAtPeriodEnd: false,
          scheduledTier: null,
          scheduledChangeAt: null,
          customerPortalUrl: billSub.customer_portal_url || null,
          updatePaymentMethodUrl: billSub.update_payment_method_url || null,
          renewsAt: accSub.period_end,
          endsAt: null,
          accountTier: currentTier,
          accountStatus: 'active',
          periodStart: accSub.period_start,
          periodEnd: accSub.period_end,
        },
      })

      return {
        ok: true,
        tier: currentTier,
        cancel_at_period_end: false,
        scheduled_tier: null,
        renews_at: accSub.period_end,
      }
    },

    async getPortalUrl({ userId }) {
      if (!userId) {
        throw accessError('AUTH_REQUIRED', 'Sign in to manage your subscription.', 401)
      }
      const config = getConfig()
      const existing = await loadBillingSubscription({ userId })
      if (!existing) {
        throw accessError(
          'SUBSCRIPTION_NOT_FOUND',
          'No active Paystack subscription was found for this account.',
          404,
        )
      }

      let portalUrl = existing.customer_portal_url || null
      if (existing.provider_subscription_id && config.secretKey) {
        try {
          const fresh = await paystackFetch(
            `/subscription/${encodeURIComponent(existing.provider_subscription_id)}/manage/link`,
            { method: 'GET', secretKey: config.secretKey },
          )
          if (fresh?.data?.link) {
            portalUrl = fresh.data.link
            await supabaseAdminRest({
              path: `/rest/v1/billing_subscriptions?user_id=eq.${encodeURIComponent(userId)}`,
              method: 'PATCH',
              body: {
                customer_portal_url: portalUrl,
                updated_at: new Date().toISOString(),
              },
              prefer: 'return=minimal',
            })
          }
        } catch {
          // Fall back to cached manage link if available.
        }
      }

      if (!portalUrl) {
        throw accessError(
          'PORTAL_UNAVAILABLE',
          'Card management link is available for recurring card subscriptions.',
          503,
        )
      }

      return {
        provider: 'paystack',
        portal_url: portalUrl,
      }
    },

    async handleWebhook({ rawBody, signatureHeader }) {
      const config = getConfig()
      if (!config.webhookSecret) {
        throw accessError('BILLING_NOT_CONFIGURED', 'Paystack secret key is not configured.', 503)
      }
      const valid = verifyPaystackSignature({
        rawBody,
        signatureHeader,
        secret: config.webhookSecret,
      })
      if (!valid) {
        throw accessError('INVALID_WEBHOOK_SIGNATURE', 'Invalid Paystack webhook signature.', 401)
      }

      let payload
      try {
        const text = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody)
        payload = JSON.parse(text)
      } catch {
        throw accessError('INVALID_WEBHOOK_PAYLOAD', 'Invalid JSON webhook payload.', 400)
      }

      const eventName = String(payload?.event ?? '').trim()
      if (!eventName) {
        throw accessError('INVALID_WEBHOOK_PAYLOAD', 'Missing Paystack event name.', 400)
      }

      const handledEvents = new Set([
        'charge.success',
        'subscription.create',
        'subscription.not_renew',
        'subscription.disable',
        'invoice.payment_failed',
      ])
      if (!handledEvents.has(eventName)) {
        return { ok: true, ignored: true, event_name: eventName }
      }

      requireAdminDb()
      const data = payload?.data || {}
      const eventToken = data?.reference || data?.subscription_code || data?.id || ''
      const eventTime = data?.paid_at || data?.createdAt || data?.created_at || ''
      const eventKey = `paystack:${eventName}:${eventToken}:${eventTime}`

      const existingEvent = await supabaseAdminRest({
        path: `/rest/v1/billing_webhook_events?event_key=eq.${encodeURIComponent(eventKey)}&select=event_key&limit=1`,
      })
      if (Array.isArray(existingEvent) && existingEvent.length > 0) {
        return { ok: true, duplicate: true, event_name: eventName }
      }

      const metaUserId = String(data?.metadata?.user_id ?? '').trim() || null
      const subCode = data?.subscription_code ? String(data.subscription_code) : null
      const customerCode = data?.customer?.customer_code ? String(data.customer.customer_code) : null

      const existingSub = await loadBillingSubscription({
        userId: metaUserId,
        providerSubscriptionId: subCode,
        providerCustomerId: customerCode,
      })
      const userId = metaUserId || existingSub?.user_id || null
      if (!userId) {
        return { ok: true, ignored: true, reason: 'missing_user_id', event_name: eventName }
      }

      const mapped = mapPaystackEventToSubscription({
        eventName,
        data,
        tierByPlan: config.tierByPlan,
        existingSubscription: existingSub,
      })

      if (eventName === 'charge.success' && PAID_TIERS.includes(mapped.accountTier)) {
        validatePaidTransaction({
          data,
          targetTier: mapped.accountTier,
          config,
        })
      }

      await persistSubscriptionUpdate({
        userId,
        mapped,
        eventKey,
        eventName,
        payload,
      })

      return {
        ok: true,
        event_name: eventName,
        user_id: userId,
        tier: mapped.accountTier,
        status: mapped.accountStatus,
      }
    },

    async cancelForAccountDeletion({ userId }) {
      if (!userId) return { cancelled: 0 }
      const billSub = await loadBillingSubscription({ userId })
      if (!billSub || (!billSub.provider_subscription_id && !billSub.provider_customer_id)) {
        return { cancelled: 0 }
      }
      const config = getConfig()
      if (!config.secretKey) {
        return { cancelled: 0 }
      }
      const { disabledCount, failures } = await disableAllActiveSubscriptions({
        secretKey: config.secretKey,
        customerCode: billSub.provider_customer_id,
        storedSubCode: billSub.provider_subscription_id,
        storedEmailToken: billSub.provider_email_token,
      })
      if (failures.length > 0) {
        throw accessError(
          'BILLING_CANCEL_FAILED',
          'Could not cancel your active subscription before deleting your account. Please cancel your plan first or try again.',
          502,
        )
      }
      return { cancelled: disabledCount }
    },
  }
}
