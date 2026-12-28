import { env } from '../../env.ts'
import { SIGN_IN_PATH } from '../../../shared/signInPath.ts'
import type { LocaleConfig } from '../../../shared/locales.ts'
import { FIRST_CANVAS_PATH, SIGNUP_PARAM, parseSignupMethod } from '../../../shared/firstCanvas.ts'
import { analyticsConfig } from '../../ops/analytics.ts'
import express from 'express'
import { eq } from 'drizzle-orm'
import { toNodeHandler, fromNodeHeaders } from 'better-auth/node'
import { firstCanvasOf } from '../../canvas/canvasRows.ts'
import { auth, loginProvidersConfig } from '../auth.ts'
import { getInstanceSettings, loginPolicy } from '../instanceSettings.ts'
import { legacyOAuthRequest, OAuthRequestError } from '../mcpOAuth.ts'
import { db } from '../../db/index.ts'
import * as authSchema from '../../db/auth-schema.ts'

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
    if (req.path === '/api/auth/sign-up/email' && !getInstanceSettings().emailPasswordSignup) {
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
  /* Where a brand-new account lands: the canvas signup created for it
     (server/accounts/auth.ts databaseHooks), where the demo agent is waiting to
     perform. better-auth sends new Google / Microsoft / GitHub / SSO users here as
     their newUserCallbackURL and the email form comes here too, so every
     signup path shares one landing. Signed out, or without a canvas of their
     own any more, the dashboard will do. Ahead of the /api session guard:
     a browser arrives here, so a missing session is a redirect, not a 401. */
  app.get(FIRST_CANVAS_PATH, async (req, res) => {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) }).catch(() => null)
    /* ?connect=1 rides along: the lifecycle emails link here with a static URL
       and the canvas page opens the Connect AI modal on it. Signed out (an
       email opened in a fresh browser), the sign-in page gets this URL as its
       redirect_to, so the destination survives the sign-in. The bare path
       keeps sending a signed-out browser to the dashboard as before. */
    const connect = req.query.connect === '1' ? '?connect=1' : ''
    if (!session)
      return res.redirect(
        connect ? `${SIGN_IN_PATH}?redirect_to=${encodeURIComponent(`${FIRST_CANVAS_PATH}${connect}`)}` : '/',
      )
    /* ?signup=<method>: a provider sign-in that just created this account
       (src/pages/AuthPage.tsx). It rides on to wherever the account lands so
       the app can report the signup with its method, then drops it. */
    const method = typeof req.query[SIGNUP_PARAM] === 'string' ? parseSignupMethod(req.query[SIGNUP_PARAM]) : null
    const landing = new URLSearchParams(connect.slice(1))
    if (method) landing.set(SIGNUP_PARAM, method)
    const query = landing.size ? `?${landing}` : ''
    const canvasId = await firstCanvasOf(session.user.id)
    res.redirect(canvasId ? `/c/${canvasId}${query}` : `/${query}`)
  })

  /* Public: does an account exist for this email? Drives the login page's
     "no account found — sign up instead" prompt. Existence is already
     observable through signup's "user already exists" error, so this
     endpoint reveals nothing new. */
  app.post('/api/account-exists', async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : ''
    if (!email) return res.status(400).json({ error: 'email required' })
    const [row] = await db
      .select({ id: authSchema.user.id })
      .from(authSchema.user)
      .where(eq(authSchema.user.email, email))
    res.json({ exists: !!row })
  })

  /* Public: is SSO configured, and what should the login button say? Static
     build shared across self-hosted deploys can't know this at build time —
     see server/accounts/auth.ts loginProvidersConfig for what's safe to expose here. */
  app.get('/api/oidc-config', (req, res) => {
    const providers = loginProvidersConfig()
    res.json({ ...providers, ...loginPolicy(providers.enabled) })
  })

  /* Public: the interface language for visitors who have not picked one. The
     client asks before its first render, so sign-in already speaks it. */
  app.get('/api/locale-config', (_req, res) => {
    const config: LocaleConfig = { defaultLocale: env.DEFAULT_LOCALE }
    res.json(config)
  })

  /* Public: the PostHog project token the iOS app sends its events with,
     through /relay on this same origin. */
  app.get('/api/analytics-config', (_req, res) => {
    res.json(analyticsConfig())
  })
}
