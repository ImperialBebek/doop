import type express from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import { auth } from '../../accounts/auth.ts'

/* everything else under /api requires a logged-in user; the session's user
   is authoritative for names — clients don't get to pick who they are */
interface SessionUser {
  id: string
  name: string
  email: string
  /** the profile photo's URL; shown only when avatarUrl() admits it */
  image?: string | null
  role?: string | null
}
declare global {
  namespace Express {
    interface Request {
      user?: SessionUser
      /** admin's user id when this session is a "view as" — see /api/admin */
      impersonatedBy?: string
    }
  }
}

async function readSession(req: Pick<express.Request, 'headers' | 'user' | 'impersonatedBy'>) {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) })
  if (!session) return
  req.user = session.user
  req.impersonatedBy = (session.session as { impersonatedBy?: string | null }).impersonatedBy ?? undefined
}

/** For a read a signed-out visitor may make too, mounted ahead of the gate: `req.user` is unset for them, and the
 *  route decides what they may see (`requireReader`). */
export async function optionalSession<P>(req: express.Request<P>, _res: express.Response, next: express.NextFunction) {
  try {
    await readSession(req)
    next()
  } catch (err) {
    next(err)
  }
}

export const requireSession: express.RequestHandler = async (req, res, next) => {
  try {
    await readSession(req)
    if (!req.user) return res.status(401).json({ error: 'unauthorized' })
    /* Viewing as someone else is read-only, full stop. Every doop mutation is
       a non-GET REST call — the websocket after `join` carries only cursor,
       editing and frame:drag — so this single rule covers the whole surface.
       better-auth's own routes are mounted earlier (/api/auth/*), so signing
       out and stop-impersonating are unaffected. */
    if (req.impersonatedBy && req.method !== 'GET') {
      return res.status(403).json({ error: 'viewing as another user — read only' })
    }
    next()
  } catch (err) {
    next(err)
  }
}
