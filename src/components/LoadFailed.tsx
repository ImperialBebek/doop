import type { UseQueryResult } from '@tanstack/react-query'
import { errorMessage } from '../lib/api'
import { ErrorFallback } from './ui/error-boundary'

/** Says that something a screen loads (src/lib/queries.ts) could not be loaded, with Retry for all of it that failed;
 *  nothing while none has. `fallback` is what it says when the server gave no reason. */
export function LoadFailed({
  queries,
  fallback,
  className,
}: {
  queries: readonly Pick<UseQueryResult, 'error' | 'isEnabled' | 'refetch'>[]
  fallback: string
  className?: string
}) {
  /* one that is switched off here can hold an error from another screen */
  const failed = queries.filter((query) => query.isEnabled && query.error)
  if (!failed[0]) return null
  return (
    <ErrorFallback retry={() => failed.forEach((query) => void query.refetch())} className={className}>
      {errorMessage(failed[0].error, fallback)}
    </ErrorFallback>
  )
}
