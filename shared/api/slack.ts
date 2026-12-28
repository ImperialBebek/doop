import type { IntegrationsStatus } from './integrations.ts'
import { json, type RouteTable } from './route.ts'

/* Slack, beyond the round trip that installs Doop there (integrations.ts). */

export const slackRoutes = {
  'DELETE /api/integrations/slack': { answer: json<IntegrationsStatus>() },
} satisfies RouteTable
