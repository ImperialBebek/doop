import { constants, PerformanceObserver } from 'node:perf_hooks'

/**
 * Logs a garbage collection that paused the process for long. A stall with no
 * JavaScript to blame (the stack arrives only once the thread is back, or
 * shows whatever happened to allocate) is often one of these, and V8 reports
 * each collection after it ends: `[gc] a major collection paused the process
 * for 3,210 ms`.
 */

const KINDS: Record<number, string> = {
  [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
  [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
  [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weak-callback',
}

/** Watch until the returned function is called. */
export function watchGcPauses(options: { minMs: number; log: (line: string) => void }): () => void {
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.duration < options.minMs) continue
      const kind = KINDS[(entry as { detail?: { kind?: number } }).detail?.kind ?? -1] ?? 'unnamed'
      options.log(
        `[gc] a ${kind} collection paused the process for ${Math.round(entry.duration).toLocaleString('en-US')} ms`,
      )
    }
  })
  observer.observe({ entryTypes: ['gc'] })
  return () => observer.disconnect()
}
