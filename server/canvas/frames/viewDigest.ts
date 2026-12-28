import { createHash } from 'node:crypto'
import type { ComponentDef } from '../../../shared/components.ts'
import { packMap, type FrameMap, type PackedMap } from '../../../shared/frameMap.ts'

/** What a browser checks its own rendering of a frame's source against (src/lib/frameRender.worker.ts). */
export function viewDigest(view: string): string {
  return createHash('sha256').update(view, 'utf16le').digest('hex')
}

/** A map as a worker hands it over, with the digest of the view it is of: sending the frame to a browser then takes
 *  only its source, and not its HTML written out again (server/canvas/frames/browserSource.ts). */
export function packWithDigest(map: FrameMap, view: string, defs: readonly ComponentDef[]): PackedMap | undefined {
  const packed = packMap(map, defs)
  return packed?.exact ? { ...packed, digest: viewDigest(view) } : packed
}
