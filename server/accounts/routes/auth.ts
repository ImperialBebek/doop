import { env } from '../../env.ts'
import { SIGN_IN_PATH } from '../../../shared/signInPath.ts'
import { FIRST_CANVAS_PATH, SIGNUP_PARAM } from '../../../shared/firstCanvas.ts'
import { analyticsConfig } from '../../ops/analytics.ts'
import { anyone, redirect, routesOn } from '../../http/apiRoute.ts'
import express from 'express'
import { eq } from 'drizzle-orm'
import { toNodeHandler, fromNodeHeaders } from 'better-auth/node'
import { firstCanvasOf } from '../../canvas/canvasRows.ts'
import { auth, loginProvidersConfig } from '../auth.ts'
import { getInstanceSettings, loginPolicy } from '../instanceSettings.ts'
import { legacyOAuthRequest, OAuthRequestError } from '../mcpOAuth.ts'
import { db } from '../../db/index.ts'
import * as authSchema from '../../db/authSchema.ts'

export function mountAuthRoutes(app: express.Express): void {
  /* better-auth handles /api/auth/* — mounted before express.json (it reads
     the raw body itself) and before the session gate below. Being mounted
     earlier means it also escapes the read-only rule on /api, so an admin
     who is viewing as someone else is filtered here instead:
       - the MCP OAuth flow authorises off the browser session, so it would
         mint a long-lived agent token belonging to the person being viewed,
         outliving the 15-minute view-as session entirely;
       - every other write (update-user, change-email, revoke-sessions, …)
         would edit the account of the person being viewed while the banner
         says "read only".
     An allowlist, not a blocklist: whatever endpoints a future better-auth
     plugin adds are refused by default rather than discovered later. */
  const MCP_OAUTH_PATHS = /^\/api\/auth\/(mcp\/|oauth2\/(authorize|consent|continue|token))/
  const VIEW_AS_ALLOWED = /^\/api\/auth\/(sign-out|admin\/stop-impersonating)$/
  /* What better-auth's OAuth provider and its jwt plugin serve that Doop has no use for: client,
     consent and resource management over HTTP (clients register through /oauth2/register and
     people disconnect them in Settings), RP logout, and a JWT of the browser session. Refused
     rather than left for someone to find. What the discovery documents name stays: authorize,
     token, register, userinfo, and a client introspecting or revoking its own tokens. */
  const UNUSED_AUTH_PATHS =
    /^\/api\/auth\/(token$|admin\/oauth2\/|oauth2\/(?!(authorize|token|register|consent|continue|userinfo|introspect|revoke)$))/
  app.all('/api/auth/{*splat}', async (req, res, next) => {
    /* the endpoints of better-auth 1.6's provider, which clients and identity providers still
       call, answered by 1.7's (server/accounts/mcpOAuth.ts) */
    try {
      await legacyOAuthRequest(req)
    } catch (e) {
      if (e instanceof OAuthRequestError)
        return res.status(400).json({ error: 'invalid_request', error_description: e.message })
      return next(e)
    }
    if (UNUSED_AUTH_PATHS.test(req.path)) return res.status(404).json({ error: 'not found' })
    /* Admin → Sign-in turned email/password sign-up off: the form is hidden,
       and the call it would make is refused too. Sign-in, password resets and
       provider sign-ups go on as before. */
    if (req.path === '/api/auth/sign-up/email' && !(await getInstanceSettings()).emailPasswordSignup) {
      return res
        .status(403)
        .json({ code: 'SIGNUP_DISABLED', message: 'Sign-up with email and password is off on this instance.' })
    }
    const restricted = MCP_OAUTH_PATHS.test(req.path) || (req.method !== 'GET' && !VIEW_AS_ALLOWED.test(req.path))
    if (restricted) {
      const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) }).catch(() => null)
      if (session && (session.session as { impersonatedBy?: string | null }).impersonatedBy) {
        return res.status(403).json({ error: 'viewing as another user — read only' })
      }
    }
    toNodeHandler(auth)(req, res).catch(next)
  })
}

export function mountPublicAccountRoutes(app: express.Express): void {
  const on = routesOn(app)

  /* Where a brand-new account lands: the canvas signup created for it
     (server/accounts/auth.ts databaseHooks), where the demo agent is waiting to
     perform. better-auth sends new Google / Microsoft / GitHub / SSO users here as
     their newUserCallbackURL and the email form comes here too, so every
     signup path shares one landing. Signed out, or without a canvas of their
     own any more, the dashboard will do. Ahead of the /api session guard:
     a browser arrives here, so a missing session is a redirect, not a 401. */
  on('GET /api/welcome', anyone, async ({ req, query: { connect, signup } }) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) }).catch(() => null)
    /* ?connect=1 rides along: the lifecycle emails link here with a static URL
       and the canvas page opens the Connect AI modal on it. Signed out (an
       email opened in a fresh browser), the sign-in page gets this URL as its
       redirect_to, so the destination survives the sign-in. The bare path
       keeps sending a signed-out browser to the dashboard as before. */
    if (!session) {
      const back = encodeURIComponent(`${FIRST_CANVAS_PATH}?connect=1`)
      return redirect(connect ? `${SIGN_IN_PATH}?redirect_to=${back}` : '/')
    }
    /* ?signup=<method>: a provider sign-in that just created this account
       (src/pages/AuthPage.tsx). It rides on to wherever the account lands so
       the app can report the signup with its method, then drops it. */
    const landing = new URLSearchParams({ ...(connect && { connect }), ...(signup && { [SIGNUP_PARAM]: signup }) })
    const search = landing.size ? `?${landing}` : ''
    const canvasId = await firstCanvasOf(session.user.id)
    return redirect(canvasId ? `/c/${canvasId}${search}` : `/${search}`)
  })

  on('POST /api/account-exists', anyone, async ({ body: { email } }) => {
    const [row] = await db
      .select({ id: authSchema.user.id })
      .from(authSchema.user)
      .where(eq(authSchema.user.email, email))
    return { exists: !!row }
  })

  /* Is SSO configured, and what should the login button say? Static build
     shared across self-hosted deploys can't know this at build time. */
  on('GET /api/oidc-config', anyone, async () => {
    const providers = loginProvidersConfig()
    return { ...providers, ...(await loginPolicy(providers.enabled)) }
  })

  /* The interface language for visitors who have not picked one. The client
     asks before its first render, so sign-in already speaks it. */
  on('GET /api/locale-config', anyone, () => ({ defaultLocale: env.DEFAULT_LOCALE }))

  on('GET /api/analytics-config', anyone, analyticsConfig)
}
