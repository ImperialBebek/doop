import express from 'express'
import { extensions } from '../../extensions.ts'
import * as workspaces from '../../workspaces/workspaces.ts'
import { reportError } from '../../ops/errorReports.ts'

export function mountWebhookRoutes(app: express.Express): void {
  /* Stripe webhooks: the signature covers the exact bytes, so this route takes
     the raw body and sits ahead of the JSON parser; no session — Stripe is the
     caller. Everything it does is in server/workspaces/workspaces.ts. */
  app.post('/stripe/webhook', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
    workspaces.handleStripeWebhook(req, res).catch((err: unknown) => {
      reportError(err, { where: 'billing.webhook_crashed', req })
      if (!res.headersSent) res.status(500).json({ error: 'webhook handling failed' })
    })
  })

  for (const extension of extensions) {
    if (extension.webhookRouter) app.use(`/webhooks/${extension.id}`, extension.webhookRouter())
  }
}
