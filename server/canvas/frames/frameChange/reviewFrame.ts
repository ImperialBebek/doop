import type { ComponentDef } from '../../../../shared/components.ts'
import { agentDocument } from '../../../../shared/agentFrame.ts'
import type { Frame } from '../../../../shared/types.ts'
import type { FrameDocument } from '../frameSnapshot.ts'
import { frameReuseNotes, type ReviewedCanvas } from '../../components/reuseNotes.ts'
import { documentOf } from '../workerDocument.ts'
import { workerOperation } from '../workerOperation.ts'
import { readContext } from './readFrame.ts'

export interface ReviewInput {
  canvas: ReviewedCanvas & { components: ComponentDef[] }
  frame: Pick<Frame, 'id' | 'name' | 'demo' | 'pageId'>
  document: FrameDocument
  /** the document its writer sent, to tell whether the frame reads back as that */
  sent?: string
}

/** What the writer of a whole document hears of it: what it should have reused, and whether an agent now reads the
 *  frame as it was sent. */
export function reviewFrame({ canvas, frame, document, sent }: ReviewInput) {
  return workerOperation('review frame', canvas.id, () => {
    const html = documentOf(canvas.id, document)
    const notes = frameReuseNotes(canvas, { ...frame, html })
    return {
      notes,
      asSent: sent !== undefined && sent === agentDocument(html, readContext(canvas.components), canvas.components),
    }
  })
}
