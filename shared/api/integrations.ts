import { z } from 'zod'
import { orIgnored } from './fields.ts'
import { json, sent, type RouteTable } from './route.ts'

/* A person's connections to other services. Each brings what is its own (server/extensions.ts):
   the routes here are those every one of them shares, and Meta's. */

/** Each connection's state. One the server has no app credentials for reports `enabled: false`. */
export interface IntegrationsStatus {
  meta: {
    enabled: boolean
    connected: boolean
    accountName?: string
    accounts?: { id: string; name: string }[]
    connectedAt?: number
    expiresAt?: number | null
  }
  /** one key per extension, whose client module knows its shape (src/integrations) */
  [integration: string]: unknown
}

const status = json<IntegrationsStatus>()

/** What a provider sent back with the browser. It is text: anything else in it is left out */
const callback = z
  .record(z.string(), z.unknown())
  .transform((sent) =>
    Object.fromEntries(Object.entries(sent).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
  )

export const integrationRoutes = {
  'GET /api/integrations': { answer: status },
  'DELETE /api/integrations/meta': { answer: status },
  /** the provider's page to go to. `desktop`: the app asked, and is handed the outcome back */
  'POST /api/integrations/:provider/start': {
    body: z.object({ desktop: orIgnored(z.boolean()) }),
    answer: json<{ url: string }>(),
  },
  /** where the provider sends the browser: on to Integrations, saying how it went */
  'GET /api/integrations/:provider/callback': { query: callback, answer: sent('text/html') },
  /** the same for the desktop app, which was handed the provider's answer: where to go in it */
  'POST /api/integrations/:provider/complete': {
    body: z.object({ query: callback.catch({}).default({}) }),
    answer: json<{ to: string }>(),
  },
} satisfies RouteTable
