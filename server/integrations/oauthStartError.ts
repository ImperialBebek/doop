/** Thrown by an OAuth start the person cannot get past (the provider app
 *  is not configured on this server): the core answers `status` with the
 *  message. Any other error with a numeric `status` is answered the same. */
export class OAuthStartError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}
