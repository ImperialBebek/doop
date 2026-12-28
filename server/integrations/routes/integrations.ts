import express from 'express'
import { redirect, refuse, routesOn, signedIn, type Gate, type SessionUser } from '../../http/apiRoute.ts'
import * as meta from '../meta.ts'
import { OAuthStartError } from '../oauthStartError.ts'
import { extensions, type OAuthCallbackQuery, type OAuthConnect } from '../../extensions.ts'
import { integrationRoutes, type IntegrationsStatus } from '../../../shared/api/integrations.ts'
import {
  DESKTOP_CONNECT_PATH,
  isDesktopState,
  markDesktopState,
  unmarkDesktopState,
} from '../../../shared/desktopConnect.ts'

/**
 * The Integrations page's surface, mounted at /api/integrations (behind the
 * session gate). Connections are per user — an integration is a thing you
 * hold, and automations you own draw on it. Each provider gets its own
 * sub-path and its own key in the status object.
 */
export const integrationsRouter = express.Router()
const on = routesOn(integrationsRouter, '/api/integrations')

async function statusFor(userId: string): Promise<IntegrationsStatus> {
  const metaRow = await meta.getConnection(userId)
  const status: IntegrationsStatus = { meta: { enabled: meta.metaEnabled(), ...meta.connectionInfo(metaRow) } }
  for (const extension of extensions) {
    if (extension.connectionStatus) status[extension.id] = await extension.connectionStatus(userId)
  }
  return status
}

on('GET /api/integrations', signedIn, ({ user }) => statusFor(user.id))

/* Meta's round trip. The state proves it began here for THIS user — a code
   pasted from someone else's browser binds nothing. */
const metaOAuth: OAuthConnect = {
  start: async (userId) => {
    if (!meta.metaEnabled()) throw new OAuthStartError('the Meta app is not configured on this server')
    return meta.authorizeUrl(meta.signState(userId))
  },
  finish: async (userId, query) => {
    const fail = (reason: string) => `/integrations?metaError=${encodeURIComponent(reason)}`
    const state = meta.verifyState(query.state ?? '')
    if (!state || state.userId !== userId) return fail('the Meta handoff expired — try connecting again')
    if (!query.code) return fail(query.error_description ?? query.error ?? 'Meta sent no code back')
    try {
      await meta.connect(userId, query.code)
    } catch (err) {
      return fail(err instanceof Error ? err.message : 'Meta rejected the connection')
    }
    return '/integrations?meta=connected'
  },
}

on('DELETE /api/integrations/meta', signedIn, async ({ user }) => {
  await meta.disconnect(user.id)
  return statusFor(user.id)
})

/** Every OAuth integration by its URL segment: Meta, plus each extension
 *  that brings one. */
const oauthConnections = new Map<string, OAuthConnect>([
  ['meta', metaOAuth],
  ...extensions.flatMap((e): [string, OAuthConnect][] => (e.oauth ? [[e.id, e.oauth]] : [])),
])

function startErrorStatus(error: unknown): number | undefined {
  if (error instanceof OAuthStartError) return error.status
  const status = (error as { status?: unknown } | null)?.status
  return error instanceof Error && typeof status === 'number' ? status : undefined
}

/** A provider's finish never leaves the person on a bare error page: an
 *  unexpected failure lands on Integrations with a reason, like any other. */
async function finishOrExplain(id: string, oauth: OAuthConnect, userId: string, query: OAuthCallbackQuery) {
  try {
    return await oauth.finish(userId, query)
  } catch (error) {
    console.error(`[integrations] ${id} connect failed`, error)
    return `/integrations?${id}Error=${encodeURIComponent('Could not finish connecting. Try again.')}`
  }
}

/* Each extension's other connect routes mount under its id; success responses that should show
   the fresh status get it from statusFor. Ahead of the round trip below, whose paths are any
   provider's. */
for (const extension of extensions) {
  if (extension.connectRouter) {
    integrationsRouter.use(
      `/${extension.id}`,
      extension.connectRouter({
        statusFor,
        respondWithStatus: async (req, res) => {
          res.json(await statusFor(req.user!.id))
        },
      }),
    )
  }
}

/** The OAuth integration in the path. */
const oauthIn: Gate<{ provider: string }, { id: string; oauth: OAuthConnect; user: SessionUser }> = {
  admit: (req) => {
    const id = req.params.provider
    const oauth = oauthConnections.get(id)
    return oauth ? { id, oauth, user: req.user! } : refuse(404, 'not found')
  },
}

/* `desktop` marks the state so the provider's redirect is relayed back to the app instead of
   finishing in the browser */
on('POST /api/integrations/:provider/start', oauthIn, async ({ oauth, user, body: { desktop } }) => {
  try {
    const url = await oauth.start(user.id)
    return { url: desktop ? markDesktopState(url) : url }
  } catch (error) {
    const status = startErrorStatus(error)
    if (status === undefined) throw error
    return refuse(status, (error as Error).message)
  }
})

on('GET /api/integrations/:provider/callback', oauthIn, async ({ id, oauth, user, query }) =>
  redirect(await finishOrExplain(id, oauth, user.id, query)),
)

/* the desktop app finishing a round trip the system browser relayed to it */
on('POST /api/integrations/:provider/complete', oauthIn, async ({ id, oauth, user, body: { query }, res }) => {
  const own = query.state ? { ...query, state: unmarkDesktopState(query.state) } : query
  res.set('Cache-Control', 'no-store')
  return { to: await finishOrExplain(id, oauth, user.id, own) }
})

/**
 * Mounted ahead of the session gate: a provider redirect whose state was
 * begun in the desktop app goes back to the app untouched (step 2 in
 * shared/desktopConnect.ts). The browser's own session, if any, plays no
 * part — it may well be another account. Anything else falls through to
 * the gated callback above.
 */
export const relayDesktopCallback: express.RequestHandler<{ provider: string }> = (req, res, next) => {
  const { provider } = req.params
  if (!oauthConnections.has(provider) || !isDesktopState(req.query.state)) return next()
  const query = integrationRoutes['GET /api/integrations/:provider/callback'].query.parse(req.query)
  res.set('Cache-Control', 'no-store')
  res.redirect(`${DESKTOP_CONNECT_PATH}?${new URLSearchParams({ ...query, provider })}`)
}
