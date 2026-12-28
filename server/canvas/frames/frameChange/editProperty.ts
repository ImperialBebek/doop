import { attrOf, findMarked, splice } from '../../../../shared/componentEngine.ts'
import {
  propertyRequest,
  type PropertyPatch,
  type PropertySnapshot,
  type StoredEdit,
} from '../../../../shared/componentPropertyCommand.ts'
import { DOOP_ATTR } from '../../../../shared/doopAttrs.ts'
import { replaceReferences } from '../../../../shared/frameLift.ts'
import type { FrameMap } from '../../../../shared/frameMap.ts'
import { wakingHtml } from '../../../../shared/frameWake.ts'
import { workerOperation } from '../workerOperation.ts'

export interface PropertyInput {
  snapshot: PropertySnapshot
  principal: string
  command: unknown
  /** the edit it takes back */
  prior?: StoredEdit
  /** the source it is made on, where that was checked already */
  verified?: PropertySnapshot['source'] | null
}

/** What a property edit makes of a frame's stored source. */
export const prepareProperty = ({ snapshot, principal, command, prior, verified }: PropertyInput) =>
  workerOperation('edit a property', snapshot.canvasId, () => {
    const request = propertyRequest('server', snapshot.canvasId, principal, command)
    return request.kind === 'request' ? request.prepare(snapshot, prior, verified) : request
  })

/** The references a property edit changes, and what they render from. */
export type ReferencePatch = Pick<
  Extract<PropertyPatch, { references: unknown }>,
  'canvasId' | 'frameId' | 'references' | 'required'
>

/** Each of them with what it showed and what it shows now, or undefined when that cannot be told or is the same. */
function renderedReferences({ references, required, frameId }: ReferencePatch) {
  const report = { lost: 0, revived: [] }
  const renders = new Map(
    [...references].map(([id, { before, after }]) => {
      const shown = wakingHtml(before, required, frameId, report)
      return [id, { before, after, shown, shows: wakingHtml(after, required, frameId, report) }]
    }),
  )
  if (!renders.size || report.lost || [...renders.values()].some(({ after, shows }) => after === shows))
    return undefined
  return renders
}

/** The frame with a property edit in it, from its map alone: that says where each reference stands. */
export function editedByMap(patch: ReferencePatch, map: FrameMap): FrameMap | undefined {
  const renders = renderedReferences(patch)
  return (
    renders && replaceReferences(map, new Map([...renders.values()].map((one) => [one.before, one])), patch.required)
  )
}

/** The frame's HTML with a property edit in it, where each instance it changes stands once and shows what its reference
 *  renders. It parses the whole of it, and writes nothing else of it anew. */
export function editedView(html: string, patch: ReferencePatch): string | undefined {
  const renders = renderedReferences(patch)
  if (!renders) return undefined
  const edits: { start: number; end: number; text: string }[] = []
  const found = new Set<string>()
  for (const { el, start, end } of findMarked(html, DOOP_ATTR.instance)) {
    const id = attrOf(el, DOOP_ATTR.id)
    const change = id ? renders.get(id) : undefined
    if (!id || !change) continue
    if (found.has(id) || html.slice(start, end) !== change.shown) return undefined
    found.add(id)
    edits.push({ start, end, text: change.shows })
  }
  return found.size === renders.size ? splice(html, edits) : undefined
}

export const showProperty = ({ html, patch }: { html: string; patch: ReferencePatch }) =>
  workerOperation('show a property edit', patch.canvasId, () => ({ view: editedView(html, patch) }))
