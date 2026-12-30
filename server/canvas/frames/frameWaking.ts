import { findComponent, wireComponent, type ComponentDef } from '../../../shared/components.ts'
import { unpackMap } from '../../../shared/frameMap.ts'
import type { Frame } from '../../../shared/types.ts'
import { env } from '../../env.ts'
import { sameDefinitions } from '../actor/actorRender.ts'
import { reportRender } from '../components/componentRenderReports.ts'
import { retainCompactRead } from './compactResident.ts'
import { setHtml } from './frameHtml.ts'
import { keepFrameMap } from './frameMaps.ts'
import { readsKeptRevisions } from './frameRest.ts'
import { framePool, TURN_TIMEOUT_MS } from './frameThread.ts'
import type preparePageFrame from './pageFrameWorker.ts'

/* Keep cold page loads off the workers used for edits and propagation. */
const pageFramesPool = framePool<Parameters<typeof preparePageFrame>[0], ReturnType<typeof preparePageFrame>>(
  new URL('./pageFrameWorker.ts', import.meta.url),
  2,
)

export async function wakeOnWorker(canvasId: string, id: string, stored: string, components: () => ComponentDef[]) {
  const snapshot = [...components()]
  const withHistory = readsKeptRevisions(stored, snapshot)
  const prepared = await pageFramesPool.run(
    {
      canvasId,
      id,
      stored,
      limits: { maxChars: env.DOOP_WORK_BUDGET_PARSE_MB * 1024 * 1024, maxMs: env.DOOP_WORK_BUDGET_MS },
      defs: withHistory ? snapshot : snapshot.map((def) => ({ ...wireComponent(def), history: [] })),
    },
    { signal: AbortSignal.timeout(TURN_TIMEOUT_MS) },
  )
  const current = () => {
    const now = components()
    if (sameDefinitions(now, snapshot)) return true
    // A hollow definition can change whether the worker receives history.
    if (!prepared.lookups || withHistory !== readsKeptRevisions(stored, now)) return false
    // Replay even missed and nested lookups. Exact id wins over name, so
    // this also covers the id-only lookups for earlier revisions.
    return [...prepared.lookups].every((ref) => findComponent(now, ref) === findComponent(snapshot, ref))
  }
  return { prepared, snapshot, current }
}

export function takeWoken(
  frame: Frame,
  stored: string,
  { prepared, snapshot }: { prepared: ReturnType<typeof preparePageFrame>; snapshot: readonly ComponentDef[] },
) {
  const { view, verified, map, notices } = prepared
  for (const [reason, componentId] of notices) reportRender(frame.canvasId, frame.id, reason, componentId)
  setHtml(frame, view ?? stored)
  if (view === undefined) return
  retainCompactRead(frame, stored, view, snapshot, verified)
  if (map) keepFrameMap(frame, unpackMap(stored, view, map, snapshot))
}
