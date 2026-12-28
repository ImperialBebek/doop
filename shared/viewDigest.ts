import { createHash } from 'node:crypto'

/** What a browser checks its own rendering of a frame's source against (src/lib/frameRender.worker.ts). */
export function viewDigest(view: string): string {
  return createHash('sha256').update(view, 'utf16le').digest('hex')
}
