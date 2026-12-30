import type { WorkspaceDetail } from '../../shared/types'
import { api } from './api'

/* A refresh after a write must not reuse a request sent before the write. */
/* a failed fetch leaves `detail: null` at its number, so an older answer
   landing after it cannot bring the dropped detail back */
const details = new Map<string, { detail: WorkspaceDetail | null; seq: number }>()
const warming = new Set<string>()
let lastSeq = 0

export function cachedWorkspace(id: string): WorkspaceDetail | null {
  return details.get(id)?.detail ?? null
}

/** Fetches a workspace's detail afresh and keeps it unless a newer answer already landed. */
export async function fetchWorkspace(id: string): Promise<WorkspaceDetail> {
  const seq = ++lastSeq
  const keep = (detail: WorkspaceDetail | null) => {
    if (seq > (details.get(id)?.seq ?? 0)) details.set(id, { detail, seq })
  }
  try {
    const detail = await api.getWorkspace(id)
    keep(detail)
    return detail
  } catch (error) {
    keep(null)
    throw error
  }
}

/** Warms the cache, one warm-up per workspace at a time; a failure is the Workspace page's to report. */
export function prefetchWorkspace(id: string): void {
  if (warming.has(id)) return
  warming.add(id)
  fetchWorkspace(id)
    .catch(() => undefined)
    .finally(() => warming.delete(id))
}
