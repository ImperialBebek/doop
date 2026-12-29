import type { ComponentDef } from '../../../../shared/components.ts'
import { composeFrameHtml, type FrameResources } from '../../../../shared/frameCompose.ts'
import { wakeFrame } from '../frameRest.ts'
import type { FrameDocument } from '../frameSnapshot.ts'
import { documentOf, writtenOut } from '../workerDocument.ts'
import { workerOperation } from '../workerOperation.ts'
import { onCopy, prepareOnCopy, type CanvasCopy } from './canvasCopy.ts'

export interface RestoreInput extends CanvasCopy {
  frameId: string
  /** the frame before the restore */
  document: FrameDocument
  /** the version as it is stored: its instances as references */
  version: string
  by: string
}

/** Prepare a write of an earlier version, its references rendered from the components as they are now. */
export function restoreFrame(input: RestoreInput) {
  const { canvasId, frameId, document, version, defs, supplies, by } = input
  return workerOperation('restore frame version', canvasId, () => {
    const prior = documentOf(canvasId, document)
    const restore = onCopy(input, (snapshot, saved) => {
      /* what waking it mints is the restore's own, as on a canvas actor (shared/frameWake.ts `ReadIds`) */
      const html = wakeFrame(canvasId, frameId, version, defs, undefined, { ownIds: true })
      const edit = { saved, ...prepareOnCopy(snapshot, supplies, { frameId, html, prior, by }) }
      return { edit, unchanged: html === prior }
    })
    if (restore.needs) return { needs: restore.needs }
    return { restored: restore.done, prior: writtenOut(document, prior) }
  })
}

export interface ShowVersionInput {
  canvasId: string
  frameId: string
  version: string
  resources: FrameResources & { components: readonly ComponentDef[] }
}

/** An earlier version as a document of its own, with the components and styles of the canvas as they are now. */
export function showVersion({ canvasId, frameId, version, resources }: ShowVersionInput) {
  return workerOperation('show frame version', canvasId, () =>
    composeFrameHtml(wakeFrame(canvasId, frameId, version, resources.components), resources),
  )
}
