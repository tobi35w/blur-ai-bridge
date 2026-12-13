import crypto from 'node:crypto'
import { errorResponse } from '../lib/entitlements.js'
import {
  appendQueryParams,
  renderBillingCallbackHtml,
  sanitizeAppReturnUrl,
} from '../lib/billingService.js'
import { resolveBillingCallbackBaseUrl } from '../lib/httpSecurity.js'

export function registerBillingRoutes(app, { billing }) {
  const run = (task) => async (req, res) => {
    try {
      return res.json(await task(req))
    } catch (error) {
      const result = errorResponse(error)
      return res.status(result.status).json(result.body)
    }
  }

  app.post('/billing/status', run((req) => billing.status({ userId: req.userId })))

  app.post(
    '/billing/checkout',
    run((req) =>
      billing.createCheckout({
        userId: req.userId,
        tier: req.body?.tier,
        redirectUrl: req.body?.redirect_url,
        callbackBaseUrl: resolveBillingCallbackBaseUrl({ req, env: process.env }),
      }),
    ),
  )

  app.post(
    '/billing/verify',
    run((req) =>
      billing.verifyTransaction({
        userId: req.userId,
        reference: req.body?.reference,
      }),
    ),
  )

  app.post(
    '/billing/downgrade',
    run((req) =>
      billing.scheduleDowngrade({
        userId: req.userId,
        tier: req.body?.tier,
      }),
    ),
  )

  app.post('/billing/cancel', run((req) => billing.cancelSubscription({ userId: req.userId })))

  app.post('/billing/resume', run((req) => billing.resumeSubscription({ userId: req.userId })))

  app.post('/billing/portal', run((req) => billing.getPortalUrl({ userId: req.userId })))

  app.get('/billing/callback', (req, res) => {
    const reference = String(req.query?.reference ?? req.query?.trxref ?? '').trim()
    const baseReturnUrl = sanitizeAppReturnUrl(req.query?.return_to, 'blur://plans')
    const returnUrl = appendQueryParams(baseReturnUrl, reference ? { reference } : {})
    const scriptNonce = crypto.randomBytes(16).toString('base64')

    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${scriptNonce}'; base-uri 'none'; frame-ancestors 'none'`,
    )
    return res.status(200).send(
      renderBillingCallbackHtml({
        ok: true,
        title: 'Payment Received',
        message: 'Returning you to BLUR to activate your plan...',
        returnUrl,
        scriptNonce,
      }),
    )
  })

  app.post('/billing/webhook', async (req, res) => {
    try {
      const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8')
      const result = await billing.handleWebhook({
        rawBody,
        signatureHeader: req.headers['x-paystack-signature'],
      })
      return res.status(200).json(result)
    } catch (error) {
      const result = errorResponse(error, 'Webhook processing failed.')
      return res.status(result.status).json(result.body)
    }
  })
}
