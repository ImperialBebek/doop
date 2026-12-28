import * as elementIds from '../../../../shared/elementIds.ts'
import type { StampRequest } from '../../../../shared/elementIds.ts'
import type { FrameDocument } from '../frameSnapshot.ts'
import { currentOperation } from '../../workBudget.ts'
import { documentOf, writtenOut } from '../workerDocument.ts'
import { workerOperation } from '../workerOperation.ts'
import { noteFrameWork } from '../writeOutGuard.ts'

/** A frame of a canvas, as a job reads it. */
interface Read {
  canvasId: string
  document: FrameDocument
}

/** These parse with parse5 itself, off the work budget (shared/elementIds.ts), so the guard is told here. */
const noteParse = (html: string) => noteFrameWork('parsed', html.length, currentOperation()?.name)

export function stampOne(html: string, request: StampRequest) {
  noteParse(html)
  return elementIds.stampOne(html, request)
}

export function stampAll(html: string, selectors: readonly string[], ids?: readonly string[]) {
  noteParse(html)
  return elementIds.stampAll(html, selectors, ids)
}

export function stampElement({ canvasId, document, ...request }: Read & StampRequest) {
  return workerOperation('stamp element id', canvasId, () => {
    const html = documentOf(canvasId, document)
    return { stamped: stampOne(html, request), prior: writtenOut(document, html) }
  })
}

/** Several selectors at once, for the backfill of comments older than element ids. */
export function stampElements({
  canvasId,
  document,
  selectors,
  ids,
}: Read & { selectors: readonly string[]; ids?: readonly string[] }) {
  return workerOperation('stamp element ids', canvasId, () => {
    const html = documentOf(canvasId, document)
    return { ...stampAll(html, selectors, ids), prior: writtenOut(document, html) }
  })
}

export function hasElement(html: string, id: string): boolean {
  noteParse(html)
  return elementIds.hasElementId(html, id)
}

export function holdsElement({ canvasId, document, id }: Read & { id: string }) {
  return workerOperation('find element', canvasId, () => {
    const html = documentOf(canvasId, document)
    return { held: hasElement(html, id), prior: writtenOut(document, html) }
  })
}
