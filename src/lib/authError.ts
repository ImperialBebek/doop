/** A proxy can return a numeric status in error.code where the auth client expects a string. */

/** The error better-auth's client resolves with: the response body, widened. */
export interface AuthClientError {
  code?: unknown
  message?: unknown
}

/** A code we did not send, i.e. a body from in front of the app. */
function foreign(error: AuthClientError): boolean {
  return error.code !== undefined && error.code !== null && typeof error.code !== 'string'
}

/** The call's own error code, or '' when the body wasn't one of ours. */
export function authErrorCode(error: AuthClientError): string {
  return typeof error.code === 'string' ? error.code : ''
}

/** Avoid showing infrastructure errors as account problems. */
export function authErrorMessage(error: AuthClientError, fallback: string, unreachable: string): string {
  if (foreign(error)) return unreachable
  return typeof error.message === 'string' ? error.message : fallback
}
