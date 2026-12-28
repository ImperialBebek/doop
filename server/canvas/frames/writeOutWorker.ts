import { readBatchChars, type FrameDocument } from './frameSnapshot.ts'
import { documentOf } from './workerDocument.ts'

/** The HTML of the first of these frames, as many as fill one answer: references of a few
 *  characters can stand for a large document. Always at least one. */
export default function writeOut({ canvasId, documents }: { canvasId: string; documents: FrameDocument[] }): string[] {
  const written: string[] = []
  let length = 0
  for (const document of documents) {
    const html = documentOf(canvasId, document)
    written.push(html)
    length += html.length
    if (length >= readBatchChars) break
  }
  return written
}
