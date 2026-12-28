import { restyledFrame, type RestylePass } from '../../../../shared/tokenCommands.ts'
import { readBatchChars, type FrameDocument } from '../frameSnapshot.ts'
import { documentOf } from '../workerDocument.ts'
import type { WorkerReply } from '../workerOperation.ts'

export interface RestyleInput {
  canvasId: string
  passes: RestylePass[]
  documents: FrameDocument[]
}

/** What the passes make of the first of these frames, as many as fill one answer and always at least one: for each
 *  frame its HTML after each pass, null where the pass leaves it. Its time counts as restyling, the parsing in it
 *  included, as `restyleWork` (server/canvas/workBudget.ts) has it. */
export function restyleFrames({
  canvasId,
  passes,
  documents,
}: RestyleInput): WorkerReply<{ frames: (string | null)[][]; restyleMs: number }> {
  const started = performance.now()
  const frames: (string | null)[][] = []
  let length = 0
  for (const document of documents) {
    let html = documentOf(canvasId, document)
    length += html.length
    frames.push(
      passes.map((pass) => {
        const next = restyledFrame(html, pass)
        if (next !== null) html = next
        return next
      }),
    )
    if (length >= readBatchChars) break
  }
  return { ok: true, output: { frames, restyleMs: performance.now() - started }, parsedBytes: 0, parseMs: 0 }
}
