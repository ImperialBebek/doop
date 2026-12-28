import { useEffect, useState } from 'react'
import type { Me } from '../../shared/api/me'
import { call } from './api'

/* Keyed by the signed-in user id, and never caching a failure. Both matter:
   the app mounts on the signed-out auth page, where /api/me is a 401, and
   signing in does not remount it — a cached rejection would leave every
   later caller with no `me` for the rest of the session. The key also makes
   entering and leaving a "view as" session refetch, since impersonation
   changes who the session belongs to. */
let cache: { key: string; promise: Promise<Me> } | null = null
/* the last answer for the current identity, for code outside React (the
   canvas commands) that asks synchronously */
let latest: Me | null = null

/** The signed-in account as last loaded, or null before /api/me answered. */
export function currentMe(): Me | null {
  return latest
}

/** Whether to offer Pro: the server sells plans and the account is on Free. */
export function offersUpgrade(me: Me | null | undefined): boolean {
  return !!me && me.billing && me.plan !== 'team'
}

function loadMe(key: string): Promise<Me> {
  if (cache?.key !== key) {
    const promise = call('GET /api/me')
    promise.then(
      (me) => {
        if (cache?.promise === promise) latest = me
      },
      () => {
        if (cache?.promise === promise) cache = null // retry on the next call
      },
    )
    latest = null
    cache = { key, promise }
  }
  return cache.promise
}

/** Pass the session's user id; null until /api/me answers for that identity. */
export function useMe(userId: string | undefined): Me | null {
  const [me, setMe] = useState<Me | null>(null)
  useEffect(() => {
    if (!userId) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    /* loadMe forgets failures so "the next call" retries — but with a stable
       userId this effect never runs again, so a transient /api/me failure
       would otherwise leave `me` null for the whole session (and blank any
       screen gated on it). Keep calling until it answers. */
    const attempt = () => {
      loadMe(userId)
        .then((m) => live && setMe(m))
        .catch(() => {
          if (live) timer = setTimeout(attempt, 3000)
        })
    }
    attempt()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [userId])
  /* never hand back a `me` belonging to a previous identity */
  return me && me.id === userId ? me : null
}
