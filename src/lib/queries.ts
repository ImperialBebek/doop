import { useEffect } from 'react'
import { MutationCache, QueryClient, queryOptions, useQueryClient } from '@tanstack/react-query'
import type { ApiRouteKey } from '../../shared/api'
import { call, type CallArgs } from './api'

/* How every screen outside the live canvas (settings, workspace, home, admin) loads and saves. It reads with
   `useQuery(routeQuery(…))` and writes with `useMutation`, as src/components/Skills.tsx does:

     const skills = useQuery(routeQuery('GET /api/skills', { query: { workspace } }))
     const remove = useMutation({ mutationFn: (handle: string) => api.deleteSkill(handle, workspace) })

   It keeps no answer, busy flag or error in state of its own, changes no list by hand after a write, and shows a load
   that failed with `LoadFailed`, never as an empty list. An older screen that still does moves over when the way it
   loads is changed. What is on an open canvas is not read this way: its room keeps it current in the store
   (src/lib/store.ts). */

type ReadKey = Extract<ApiRouteKey, `GET ${string}`>

/** A GET route of shared/api as `useQuery` takes it, kept under its key and what it is asked with. */
export const routeQuery = <Key extends ReadKey>(key: Key, ...input: CallArgs<Key>) =>
  queryOptions({ queryKey: [key, ...input], queryFn: () => call(key, ...input) })

/** The app has one, for as long as the page is open (src/main.tsx). */
export function createQueryClient(): QueryClient {
  const readAgain = async () => {
    /* A first load still on its way may have read the list before the write, and invalidateQueries would wait for
       that one instead of asking again. */
    await client.cancelQueries({ predicate: ({ state }) => state.data === undefined })
    await client.invalidateQueries()
  }
  const client = new QueryClient({
    /* Every write reads again what is on screen, and is pending until that is in: no screen says which lists its write
       changes, or changes them by hand. A failed one too, since part of it may have landed. */
    mutationCache: new MutationCache({ onSuccess: readAgain, onError: readAgain }),
    defaultOptions: {
      /* 'always': the server may be on this machine, which a browser that is offline still reaches. A load that fails
         says so at once, and the person tries again. */
      queries: { networkMode: 'always', retry: false, refetchOnWindowFocus: false },
      mutations: { networkMode: 'always' },
    },
  })
  return client
}

/** Forgets what was loaded for one account when another's session takes over, and loads again what is on screen.
 *  Signing out here reloads the page, but the session can also change in another tab. */
export function useQueriesOf(userId: string | undefined): void {
  const client = useQueryClient()
  useEffect(() => {
    if (userId) return () => void client.resetQueries()
  }, [userId, client])
}
