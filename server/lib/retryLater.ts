/** A canvas was changing too fast for what was asked of it, or the database could not take it. Nothing was done,
 *  and the same request will do in a moment: over HTTP a 503 with `Retry-After` (server/http/middleware/errors.ts), to an
 *  agent the message. */
export class RetryLaterError extends Error {}
