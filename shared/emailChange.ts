/* Changing the sign-in email (server/accounts/emailChange.ts): both of its links land
   on Settings → Your account, which reads this parameter to say how far the
   change got, and `error` beside it when a link did not work. */

export const EMAIL_CHANGE_PARAM = 'email-change'

/** better-auth's link endpoint. Opened signed out, a link goes to the sign-in
 *  page with `redirect_to` set to itself and carries on after sign-in. */
export const VERIFY_EMAIL_PATH = '/api/auth/verify-email'

/** `confirmed`: the current address approved, the new one has its link.
 *  `done`: the new address is the sign-in email. */
export type EmailChangeStep = 'confirmed' | 'done'

export function emailChangeLanding(step: EmailChangeStep): string {
  return `/settings?pane=account&${EMAIL_CHANGE_PARAM}=${step}`
}

/** Why the server refused a change, as `error.code` on the request and as
 *  `?error=` on a landing. better-auth's own link codes (`TOKEN_EXPIRED`,
 *  `INVALID_USER`, …) can arrive there too. */
export const EMAIL_CHANGE_REFUSALS = {
  /** no SMTP on a production server: nothing could deliver the links */
  unavailable: 'EMAIL_CHANGE_UNAVAILABLE',
  /** the account signs in only through a provider, which owns its address */
  passwordRequired: 'PASSWORD_REQUIRED',
  /** an unproven address cannot approve a change, so it is verified first */
  notVerified: 'EMAIL_NOT_VERIFIED',
  invalidPassword: 'INVALID_PASSWORD',
  sameEmail: 'EMAIL_IS_SAME',
  /** SIGNUP_EMAIL_DOMAINS: the new address is outside the instance's domains,
   *  listed in the refusal's `domains` */
  domainRestricted: 'EMAIL_DOMAIN_RESTRICTED',
  /** another account signs in with the new address */
  inUse: 'EMAIL_IN_USE',
  /** a link opened in an admin's view-as session */
  viewingAs: 'VIEWING_AS',
} as const
