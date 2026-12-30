import { DEFAULT_FRAME_STATUSES, type FrameStatus } from '../../shared/frameStatuses.ts'
import { readWorkspaceFolders, type WorkspaceFolders } from '../workspaces/accessReads.ts'
import { workspaceActive } from '../workspaces/workspaceBilling.ts'
import { getWorkspace } from '../workspaces/workspaces.ts'
import { store } from './store.ts'

/**
 * What a canvas goes by of its workspace in the middle of a frame write, which cannot wait for Postgres: its folders, its
 * plan (both say which libraries serve the canvas, server/canvas/components/componentLibrary.ts) and its frame statuses.
 * Read where the canvas is opened, and read again by the next opening once 10 s have passed or a change of access,
 * billing or statuses was stored (`WorkspaceFolders.current`).
 */
interface HeldWorkspace extends WorkspaceFolders {
  /** is it on a live plan (`workspaceActive`)? */
  active: boolean
  frameStatuses: FrameStatus[]
  /** which read it came from: they count up */
  nth: number
}

let reads = 0
/** the last read before `evict` last ran */
let swept = 0
const held = new Map<string, HeldWorkspace>()

/** Undefined while no canvas of the workspace is open. */
export const heldWorkspace = (workspaceId: string): HeldWorkspace | undefined => held.get(workspaceId)

/** Undefined when what is held may still be used, else its read. */
export function holdWorkspace(workspaceId: string): Promise<void> | undefined {
  if (held.get(workspaceId)?.current()) return undefined
  const nth = ++reads
  return Promise.all([readWorkspaceFolders(workspaceId), workspaceActive(workspaceId), getWorkspace(workspaceId)]).then(
    ([read, active, workspace]) => {
      const frameStatuses = workspace?.frameStatuses ?? [...DEFAULT_FRAME_STATUSES]
      /* a slow read never replaces one that began after it */
      if (nth > (held.get(workspaceId)?.nth ?? 0)) held.set(workspaceId, { ...read, active, frameStatuses, nth })
    },
  )
}

/** Wired by server/wiring.ts: a canvas's workspace is held from when the canvas is opened, and let go once no canvas of it
 *  is in memory (store.content.keepPerCanvas). */
export const workspacesInUse = {
  load(canvasId: string): Promise<void> | undefined {
    const workspaceId = store.canvasIfLoaded(canvasId)?.workspaceId
    return workspaceId ? holdWorkspace(workspaceId) : undefined
  },
  evict() {
    const open = new Set([...store.canvases.values()].map((canvas) => canvas.workspaceId))
    /* one read since the last time stays: a canvas may be on its way into it (`moveCanvasWorkspace`) */
    for (const [workspaceId, { nth }] of held) if (nth <= swept && !open.has(workspaceId)) held.delete(workspaceId)
    swept = reads
  },
}
