import type { ComponentDef } from '../../../../shared/components.ts'
import { withCanvasSupplies, type CanvasSupplies } from '../../../../shared/frameCommands.ts'
import { prepareFrameDocument, type FrameWriteStore, type PrepareOptions } from '../../../../shared/framePipeline.ts'
import type { LibraryAttachment } from '../../../../shared/libraryCommands.ts'
import { inFrameSnapshot } from '../propagationRender.ts'

/** A canvas as a job that writes frames is sent it: a copy of its own, which it may write to. */
export interface CanvasCopy {
  canvasId: string
  defs: ComponentDef[]
  supplies: CanvasSupplies
  /** what the job asked for before (`Needs`), answered (answers.ts) */
  mains?: ReadonlyMap<string, boolean>
  library?: LibraryAttachment
}

/** What a job has to know of the rest of the canvas and its libraries before it can tell. */
export interface Needs {
  mains: string[]
  names: string[]
}

/** Run a write over the copy. `saved` fills with the definitions it writes, in order. */
export function onCopy<T>(
  { canvasId, defs, supplies, mains = new Map(), library }: CanvasCopy,
  run: (snapshot: FrameWriteStore, saved: ComponentDef[]) => T,
): { needs: Needs } | { needs?: undefined; done: T } {
  const needs = { mains: new Set<string>(), names: new Set<string>() }
  const lacks = () => needs.mains.size + needs.names.size > 0
  let ran: { done: T } | undefined
  try {
    ran = inFrameSnapshot({ canvasId, defs, supplies }, (snapshot, saved) => ({ done: run(snapshot, saved) }), {
      mains,
      library,
      needs,
    })
  } catch (error) {
    /* it may be refused only for what it lacks */
    if (!lacks()) throw error
  }
  if (lacks()) return { needs: { mains: [...needs.mains], names: [...needs.names] } }
  if (!ran) throw new Error('A change to a frame asked for something it was not sent')
  return ran
}

/** A whole document prepared for a frame, as `prepareWrite` (server/canvas/actions/components.ts) does over the live store.
 *  `icons`: the document, when it shows icons Doop serves its copies of. */
export function prepareOnCopy(
  snapshot: FrameWriteStore,
  supplies: CanvasSupplies,
  { frameId, html, prior, by }: { frameId: string; html: string; prior: string; by: string },
  options: PrepareOptions = {},
) {
  let icons: string | undefined
  const finish = (composed: string) => {
    const finished = withCanvasSupplies(composed, supplies)
    if (finished.includes('/icons/iconify/')) icons = finished
    return finished
  }
  const prepared = prepareFrameDocument(snapshot, frameId, html, by, prior, finish, options)
  return { prepared, icons }
}
