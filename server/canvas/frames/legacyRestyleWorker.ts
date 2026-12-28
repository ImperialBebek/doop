import { createHash } from 'node:crypto'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import { composeFrame, type ComposeOptions, type FrameResources } from '../../../shared/frameCompose.ts'
import type { Actor } from '../../../shared/types.ts'
import { readBatchChars, type FrameDocument } from './frameSnapshot.ts'
import { documentOf } from './workerDocument.ts'

/** Shared by the initial send and the worker so both compare the same bytes. */
export function composeLegacy(source: string, resources: FrameResources, options?: ComposeOptions) {
  const { html, shared } = composeFrame(source, resources, options)
  return { html, key: createHash('sha1').update(shared).digest('base64') }
}

type Edit = { actor: Actor; order: number }
export interface LegacyChanges {
  components: Map<string, Edit>
  tokens: Map<string, Edit>
}

interface Snapshot {
  resources: FrameResources
  changes: LegacyChanges
}

type Batch =
  | { jobId: number; canvasId: string; documents: FrameDocument[]; snapshot?: Snapshot }
  | { jobId: number; release: true }

/** A token can be used directly or through a component's stylesheet. Check the
 * stylesheets once per revision. Attribute a merged update to the most recent
 * edit that reaches that frame, even when another person edited elsewhere. */
function prepare({ resources, changes }: Snapshot) {
  const markers = [...changes.tokens]
  const components = new Map(changes.components)
  if (markers.length) {
    for (const { id, css } of resources.components)
      for (const [name, edit] of markers)
        if (css.includes(name) && (components.get(id)?.order ?? 0) < edit.order) components.set(id, edit)
  }
  for (const [id, edit] of components) markers.push([` ${DOOP_ATTR.instance}="${id}"`, edit])
  markers.sort((a, b) => b[1].order - a[1].order)
  return { resources, markers }
}

// Interleaved rooms each keep only their current revision, until their drain ends.
const active = new Map<number, ReturnType<typeof prepare>>()

export default function restyle(batch: Batch) {
  const { jobId } = batch
  if ('release' in batch) {
    active.delete(jobId)
    return null
  }
  if (batch.snapshot) active.set(jobId, prepare(batch.snapshot))
  const state = active.get(jobId)
  if (!state) return null // Piscina replaced the worker. Ask for this revision again.
  const { resources, markers } = state
  // Styles and tokens can make the reply much larger than the input.
  // Return the prefix that fits this turn, always finishing at least one.
  const results = []
  let size = 0
  for (const document of batch.documents) {
    const source = documentOf(batch.canvasId, document)
    const match = markers.find(([marker]) => source.includes(marker))
    const result = match && { ...composeLegacy(source, resources), actor: match[1].actor }
    results.push(result)
    /* writing a frame out is work too, whether or not the change reaches it */
    size += Math.max(source.length, result?.html.length ?? 0)
    if (size >= readBatchChars) break
  }
  return results
}
