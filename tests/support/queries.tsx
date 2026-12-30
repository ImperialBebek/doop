import { notifyManager, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { createQueryClient } from '../../src/lib/queries'

/* An answer is drawn in the act scope it arrives in, not a timer later. */
notifyManager.setScheduler((flush) => flush())

/** What a test renders, with an empty query client of its own around it as src/main.tsx has the app's. */
export function withQueries(node: ReactNode) {
  return <QueryClientProvider client={createQueryClient()}>{node}</QueryClientProvider>
}
