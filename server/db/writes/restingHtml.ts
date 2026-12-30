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

let components: (canvasId: string) => readonly ComponentDef[] | undefined = () => undefined

/** An undefined component list means store the HTML as supplied. */
export function restFramesThrough(read: (canvasId: string) => readonly ComponentDef[] | undefined) {
  components = read
}

/** The components a canvas's frames are stored as references into, if they are. */
export const restingComponents = (canvasId: string) => components(canvasId)

/** Is a definition stored as it stands, so that a frame's row may name it? Each backend says
 *  which of its canvases' are (server/canvas/canvasBackend.ts). */
export type IsStored = (def: ComponentDef) => boolean

/* Avoid reparsing unchanged HTML on metadata-only writes. Include definition state in the cache key. */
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

/**
 * Conversion needs a fresh budget because the save queue can inherit the original edit's async context. If
 * compaction fails, rendered HTML is still a valid storage format.
 */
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
