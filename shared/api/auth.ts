import { z } from 'zod'
import { SIGNUP_METHODS } from '../firstCanvas.ts'
import type { LoginPolicy, LoginProviders } from '../instanceSettings.ts'
import type { LocaleConfig } from '../locales.ts'
import { orIgnored } from './fields.ts'
import { json, sent, type RouteTable } from './route.ts'

/* What anyone may ask, signed in or not: for the sign-in page, and for an app before its first
   screen. better-auth answers /api/auth itself. */

export const authRoutes = {
  /** where a new account lands (`FIRST_CANVAS_PATH`, shared/firstCanvas.ts): on the canvas made for it */
  'GET /api/welcome': {
    query: z.object({ connect: orIgnored(z.literal('1')), signup: orIgnored(z.enum(SIGNUP_METHODS)) }),
    answer: sent('text/html'),
  },
  /** whether an account has this address, for "no account found — sign up instead". Signing up
   *  with it says as much */
  'POST /api/account-exists': {
    body: z.object({ email: z.string('email required').trim().toLowerCase().min(1, 'email required') }),
    answer: json<{ exists: boolean }>(),
  },
  'GET /api/oidc-config': { answer: json<LoginProviders & LoginPolicy>() },
  'GET /api/locale-config': { answer: json<LocaleConfig>() },
  /** the PostHog project token the iOS app sends its events with, through /relay on this origin */
  'GET /api/analytics-config': { answer: json<{ posthogKey: string | null }>() },
} satisfies RouteTable
