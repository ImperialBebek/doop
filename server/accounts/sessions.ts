import type { IncomingHttpHeaders } from 'node:http'
import type { Response } from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import { auth } from './auth.ts'

type FromBrowser = { headers: IncomingHttpHeaders }

/** For a caller that cannot answer with a cookie. Renewing there would extend the stored session and leave the
 *  browser's cookie to run out. */
export function readSession(req: FromBrowser) {
  return auth.api.getSession({ headers: fromNodeHeaders(req.headers), query: { disableRefresh: true } })
}

/** Never on a response a shared cache may keep: it can carry the session cookie. */
export async function readAndRenewSession(req: FromBrowser, res: Response) {
  const { response: session, headers } = await auth.api.getSession({
    headers: fromNodeHeaders(req.headers),
    returnHeaders: true,
  })
  if (session) for (const cookie of headers.getSetCookie()) res.append('Set-Cookie', cookie)
  return session
}
