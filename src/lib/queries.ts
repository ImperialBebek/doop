import { useEffect } from 'react'
import { MutationCache, QueryClient, queryOptions, useQueryClient, type UseMutationResult } from '@tanstack/react-query'
import type { ApiRouteKey } from '../../shared/api'
import { call, type CallArgs } from './api'

/* Use queries outside the live canvas. An open canvas receives updates through its room. */

type ReadKey = Extract<ApiRouteKey, `GET ${string}`>

/** A GET route of shared/api as `useQuery` takes it, kept under its key and what it is asked with. */
export const routeQuery = <Key extends ReadKey>(key: Key, ...input: CallArgs<Key>) =>
  queryOptions({ queryKey: [key, ...input], queryFn: () => call(key, ...input) })

/** Whether a list can say that something is not there: one kept from an earlier visit, or that failed to load, cannot. */
export const justRead = (query: { isSuccess: boolean; isFetching: boolean }) => query.isSuccess && !query.isFetching

/** One of several writes that share a `useMutation`, and so its busy flag and error. */
export interface Change {
  /** answers what to tell the person once the change shows, if anything */
  write: () => Promise<string | void>
  /** what to tell them when it fails and the server gave no reason */
  failed: string
}
export type Changes = UseMutationResult<string | void, Error, Change>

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
         says so at once, and the person tries again. An answer is kept while the page is open: whoever comes back to a
         screen sees it at once, and it is read again. */
      queries: { networkMode: 'always', retry: false, refetchOnWindowFocus: false, gcTime: Infinity },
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
