import type { UseQueryResult } from '@tanstack/react-query'
import { errorMessage } from '../lib/api'
import { ErrorFallback } from './ui/error-boundary'

/** Says that a query (src/lib/queries.ts) could not be loaded, with Retry; nothing while it has not failed.
 *  `fallback` is what it says when the server gave no reason. */
export function LoadFailed({
  query,
  fallback,
  className,
}: {
  query: Pick<UseQueryResult, 'error' | 'refetch'>
  fallback: string
  className?: string
}) {
  if (!query.error) return null
  return (
    <ErrorFallback retry={() => void query.refetch()} className={className}>
      {errorMessage(query.error, fallback)}
    </ErrorFallback>
  )
}
