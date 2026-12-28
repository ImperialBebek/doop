import { z } from 'zod'
import { WEBHOOK_EVENTS, type WebhookDeliveryResult, type WebhookInfo } from '../webhooks.ts'
import { worded } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* A person's outbound webhooks. The secret is answered once, when a webhook is made or its secret
   is rotated. */

const webhook = z.object({ url: z.string().trim().min(1), events: z.array(z.enum(WEBHOOK_EVENTS)).min(1) })
const change = webhook
  .extend({ enabled: z.boolean() })
  .partial()
  .refine((fields) => Object.keys(fields).length > 0)

export const webhookRoutes = {
  'GET /api/webhooks': { answer: json<WebhookInfo[]>() },
  'POST /api/webhooks': {
    body: worded('a URL and at least one event are required', webhook),
    answer: json<WebhookInfo & { secret: string }>(),
  },
  'PATCH /api/webhooks/:id': { body: worded('invalid webhook change', change), answer: json<WebhookInfo>() },
  'DELETE /api/webhooks/:id': { answer: json<{ ok: true }>() },
  'POST /api/webhooks/:id/rotate': { answer: json<{ secret: string }>() },
  /** sends it an event and says what came back */
  'POST /api/webhooks/:id/test': { answer: json<WebhookDeliveryResult>() },
} satisfies RouteTable
