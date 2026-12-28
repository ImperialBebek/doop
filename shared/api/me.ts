import { z } from 'zod'
import { MAX_AVATAR_BYTES } from '../avatar.ts'
import type { NotificationSettings } from '../notifications.ts'
import { ONBOARDING_INTENTS, ONBOARDING_ROLES, type OnboardingProfile } from '../onboarding.ts'
import { MAX_PRODUCT_FEEDBACK_CHARS } from '../productFeedback.ts'
import { orIgnored, worded } from './fields.ts'
import { json, sent, type RouteTable } from './route.ts'

/* The signed-in person: who they are, and what they set for themselves. */

/** The session as the server sees it. */
export interface Me {
  id: string
  name: string
  email: string
  /** the profile photo's URL when one was uploaded (shared/avatar.ts) */
  image?: string
  /** instance admin: renders the /admin entry point */
  admin: boolean
  /** 'team' while a member of a live paid workspace; the account menu's plan line */
  plan: 'free' | 'team'
  /** whether this server sells plans; without it nothing offers an upgrade */
  billing: boolean
  /** whether this server takes feedback notes; without it no Feedback button */
  feedback?: boolean
  /** whether the sign-in email can be changed here (server/accounts/emailChange.ts):
   *  false on a production server with no SMTP, where its links reach nobody */
  emailChange?: boolean
  /** set when this session is an admin viewing as someone else. The rest of
   *  this object then describes the person being viewed, not the admin —
   *  impersonation replaces the session cookie outright — so this flag is the
   *  only way the app can tell it is in a borrowed session. */
  impersonating?: { byName: string }
}

/** The questionnaire's answers. A question may be skipped, as null or by leaving it out; an answer
 *  that is not on offer refuses them all. */
export const onboardingAnswers = z.object({
  role: z.enum(ONBOARDING_ROLES).nullable().default(null),
  intent: z.enum(ONBOARDING_INTENTS).nullable().default(null),
})

export const meRoutes = {
  'GET /api/me': { answer: json<Me>() },
  /** tells an open dashboard that its list of canvases changed (`UserEvent`, shared/userEvents.ts) */
  'GET /api/me/events': { answer: sent('text/event-stream') },
  'POST /api/me/avatar': {
    file: MAX_AVATAR_BYTES,
    answer: json<{ image: string }>(),
    failure: 'the photo could not be saved — try again',
  },
  'DELETE /api/me/avatar': { answer: json<{ ok: true }>() },

  'GET /api/me/onboarding': { answer: json<{ profile: OnboardingProfile | null }>() },
  'PUT /api/me/onboarding': {
    body: worded('those answers are not ones the questionnaire offers', onboardingAnswers),
    answer: json<{ profile: OnboardingProfile }>(),
  },

  'GET /api/notifications': { answer: json<NotificationSettings>() },
  'PUT /api/notifications': {
    body: worded('Invalid notification preference', z.object({ commentEmails: z.boolean() })),
    answer: json<NotificationSettings>(),
  },

  'POST /api/product-feedback': {
    body: worded(
      'write a short message first',
      z.object({
        message: z.string().trim().min(1).max(MAX_PRODUCT_FEEDBACK_CHARS),
        /** the path the person was on, for context */
        page: orIgnored(z.string().min(1)).transform((path) => path?.slice(0, 300)),
      }),
    ),
    answer: json<{ ok: true }>(),
  },
} satisfies RouteTable
