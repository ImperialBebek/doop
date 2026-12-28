import { createHash } from 'node:crypto'
import type { ComponentDef } from '../../../shared/components.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import { moveFrameMap, rendersFrom, restingMap } from '../../../shared/frameLift.ts'
import { unpackMap, type FrameMap } from '../../../shared/frameMap.ts'
import type { FrameVersion } from '../../../shared/types.ts'
import type compactFrame from '../../canvas/frames/compactFrameWorker.ts'
import { MAX_PARSE_HERE } from '../../canvas/frames/frameMaps.ts'
import { definitionSerial } from '../../canvas/frames/frameRest.ts'
import { frameThread, WORKER_THRESHOLD } from '../../canvas/frames/frameThread.ts'
import { workerOperation, type WorkerReply } from '../../canvas/frames/workerOperation.ts'

/* Frames at rest (server/canvas/frames/frameRest.ts): the HTML of a frame's row, and of a version of it,
   holds each component instance as a reference, rendered from its component when the frame
   is read. What a frame is stored as depends on its canvas's components, which the store
   holds: the server hands them over (server/wiring.ts). Without that (a script, a test of
   persist.ts alone) HTML is stored as given. */
let components: (canvasId: string) => readonly ComponentDef[] | undefined = () => undefined

/** Store frames at rest as references into these components: `read(canvasId)` is
 *  what the canvas has now, undefined for a canvas whose frames are stored as given (one
 *  the store does not hold, or whose components are not in memory). */
export function restFramesThrough(read: (canvasId: string) => readonly ComponentDef[] | undefined) {
  components = read
}

/** The components a canvas's frames are stored as references into, if they are. */
export const restingComponents = (canvasId: string) => components(canvasId)

/** Is a definition stored as it stands, so that a frame's row may name it? Each backend says
 *  which of its canvases' are (server/canvas/canvasBackend.ts). */
export type IsStored = (def: ComponentDef) => boolean

/* What HTML with no map was last stored as, by a hash of it and the state of its canvas's
   definitions: a write that changed no HTML (a move, a rename, a sign-off, a version of the
   same document) does not parse the frame again. */
const MAX_KEPT_RESTING = 300
const keptResting = new Map<string, string>()

function restingKey(canvasId: string, html: string, defs: readonly ComponentDef[], stored: IsStored) {
  const state = defs.map((def) => `${definitionSerial(def)}${stored(def) ? '' : '!'}`).join(',')
  return createHash('sha1').update(`${canvasId}\u0000${state}\u0000${html}`).digest('base64')
}

/* One worker for every canvas, one frame at a time. Only a frame with no map waits for it: one
   made or rewritten whole, or one whose components have changed since it was read. */
const compact = frameThread<Parameters<typeof compactFrame>[0], ReturnType<typeof compactFrame>>(
  new URL('../../canvas/frames/compactFrameWorker.ts', import.meta.url),
)

/** What a frame's row holds for some HTML, and how the two line up when that is known. */
export interface Resting {
  html: string
  map?: FrameMap
}

function keepResting(key: string, resting: Resting): Resting {
  if (resting.map) return resting
  keptResting.set(key, resting.html)
  if (keptResting.size > MAX_KEPT_RESTING) keptResting.delete(keptResting.keys().next().value ?? '')
  return resting
}

function compactFailed(canvasId: string, html: string, error: unknown): Resting {
  console.error('[db] a frame could not be made compact', canvasId, error)
  return { html }
}

/** A frame's HTML as its row keeps it. `prior` lines up an earlier state of the frame with what
 *  was stored for it (server/canvas/frames/frameMaps.ts): then only what changed since is converted, here.
 *  Without one the whole frame is, on a worker once it is large, and the save waits its turn
 *  there: a busy worker makes a row late, never another form of it. The definitions may change
 *  meanwhile, and what comes back stands: it is what the frame would have been stored as had
 *  its turn come sooner, and a reference renders from the component as it is when read.
 *
 *  Each conversion is an operation of its own (server/canvas/frames/workerOperation.ts). The edit that caused
 *  the save has been answered by now, but its async context reaches here through the save's
 *  timer and queue: charged to it, a conversion that had succeeded was refused for the time the
 *  edit had used.
 *
 *  Never fails a save: over that budget, or on anything the engine trips over, the rendered HTML
 *  is stored, which is always a form a read accepts. */
export function atRest(canvasId: string, html: string, stored: IsStored, prior?: FrameMap): Resting | Promise<Resting> {
  const defs = components(canvasId)
  if (!defs || !html) return { html }
  try {
    /* one that fails is no worse than none: the whole conversion below has the say */
    const moved =
      prior &&
      workerOperation('compact frame', canvasId, () =>
        moveFrameMap(prior, html, defs, { stored, maxParse: MAX_PARSE_HERE }),
      )
    if (moved?.ok && moved.output) return { html: moved.output.source, map: moved.output }
    const key = restingKey(canvasId, html, defs, stored)
    const kept = keptResting.get(key)
    if (kept !== undefined) return { html: kept }
    if (html.length < WORKER_THRESHOLD || !html.includes(DOOP_ATTR.instance)) {
      const { source, map } = convert(canvasId, () => restingMap(html, defs, { stored }))
      return keepResting(key, { html: source, map })
    }
    const list = [...defs]
    return compact({ canvasId, html, defs: list, storedIds: list.filter(stored).map((def) => def.id) })
      .then((reply) => {
        const { source, map } = converted(reply)
        return keepResting(key, { html: source, map: map && unpackMap(source, html, map, list) })
      })
      .catch((error: unknown) => compactFailed(canvasId, html, error))
  } catch (error) {
    return compactFailed(canvasId, html, error)
  }
}

function convert<T>(canvasId: string, work: () => T): T {
  return converted(workerOperation('compact frame', canvasId, work))
}

/** What a conversion answered, on either thread. */
function converted<T>(reply: WorkerReply<T>): T {
  if (reply.ok) return reply.output
  throw new Error(reply.message)
}

/** Is this map's source what its frame is stored as: every definition it names current and stored? */
export function storesAs(canvasId: string, map: FrameMap, stored: IsStored): boolean {
  const defs = components(canvasId)
  return !!defs && rendersFrom(map, defs, { stored })
}

/** The HTML an earlier version of a frame is stored as. `map` is the frame's when the version was
 *  replaced, `standing` when it was of that HTML and not of an earlier one. */
export async function restingVersion(
  { canvasId, html }: Pick<FrameVersion, 'canvasId' | 'html'>,
  stored: IsStored,
  map?: FrameMap,
  standing = false,
): Promise<string> {
  if (map && standing && storesAs(canvasId, map, stored)) return map.source
  return (await atRest(canvasId, html, stored, map)).html
}
