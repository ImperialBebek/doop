import { createHash } from 'node:crypto'
import { readStored, wakingHtml } from '../../../shared/frameWake.ts'
import type { FrameDocument } from './frameSnapshot.ts'
import '../components/componentEngine.ts'
import { runOperation } from '../workBudget.ts'

// A resident frame can still need its first expansion. Use the definitions
// captured by its getter, including while a component change is propagating.
export function documentOf(canvasId: string, frame: FrameDocument) {
  if ('html' in frame) return frame.html
  const { id, source, defs, digest } = frame
  return runOperation('expand snapshot frame ' + id, canvasId, () => {
    if (!digest) return readStored(source, defs, id).html
    const html = wakingHtml(source, defs, id)
    if (createHash('sha256').update(html, 'utf16le').digest('hex') !== digest)
      throw new Error('Resident rendering changed for frame ' + id)
    return html
  })
}

/** The document of a frame held as its references, for the main thread, which then need not write it out itself
 *  (`changeFrames` keeps it as the job's `prior`). */
export function writtenOut(frame: FrameDocument, html: string): string | undefined {
  return 'html' in frame ? undefined : html
}
