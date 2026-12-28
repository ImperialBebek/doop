import { hasElementId, stampAll, stampElementId } from '../../../../shared/elementIds.ts'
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

export interface StampRequest {
  selector: string
  /** the live element's excerpt, when known: the saved element at that path has to be the one the client saw */
  like?: string
  /** the id to write if the element has none; a fresh one without */
  id?: string
}

/** These parse with parse5 itself, off the work budget (shared/elementIds.ts), so the guard is told here. */
const noteParse = (html: string) => noteFrameWork('parsed', html.length, currentOperation()?.name)

/** The id of the element a selector names, and the document with it written in, where it was not there already. */
export function stampOne(
  html: string,
  { selector, like, id }: StampRequest,
): { id: string; html?: string } | undefined {
  noteParse(html)
  const stamped = stampElementId(html, selector, { like, id })
  return stamped && { id: stamped.id, html: stamped.html === html ? undefined : stamped.html }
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
    const prior = documentOf(canvasId, document)
    const { html, stamps } = stampAll(prior, selectors, ids)
    return { html: html === prior ? undefined : html, stamps, prior: writtenOut(document, prior) }
  })
}

export function hasElement(html: string, id: string): boolean {
  noteParse(html)
  return hasElementId(html, id)
}

export function holdsElement({ canvasId, document, id }: Read & { id: string }) {
  return workerOperation('find element', canvasId, () => {
    const html = documentOf(canvasId, document)
    return { held: hasElement(html, id), prior: writtenOut(document, html) }
  })
}
