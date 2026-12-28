import { z } from 'zod'
import { worded } from './fields.ts'
import { json, type RouteTable } from './route.ts'

/* The iOS app's Live Activities: the push tokens this server updates a canvas's activity with
   (server/integrations/liveActivities.ts). Where it cannot send pushes, a token is refused with a 503. */

/** An APNs token, and the APNs server it is for. */
const pushToken = z.object({
  token: z.string().regex(/^[a-f0-9]{32,512}$/),
  environment: z.enum(['sandbox', 'production']),
})
const done = json<{ ok: true }>()

export const liveActivityRoutes = {
  'GET /api/live-activities/config': { answer: json<{ enabled: boolean }>() },
  /** a token that lets the server open an activity for any canvas the person belongs to. Sent on
   *  every launch of the app, and forgotten after 30 days */
  'PUT /api/live-activities/push-to-start': {
    body: worded('invalid push-to-start registration', pushToken.extend({ origin: z.url().max(200) })),
    answer: done,
  },
  'DELETE /api/live-activities/push-to-start/:token': { answer: done },
  /** the token of one activity, on one canvas */
  'PUT /api/live-activities/:id': {
    body: worded('invalid activity registration', pushToken.extend({ canvasId: z.string().min(1).max(100) })),
    answer: done,
  },
  'DELETE /api/live-activities/:id': { answer: done },
} satisfies RouteTable
