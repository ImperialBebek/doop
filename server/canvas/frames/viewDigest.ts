import type { ComponentDef } from '../../../shared/components.ts'
import { packMap, type FrameMap, type PackedMap } from '../../../shared/frameMap.ts'
import { viewDigest } from '../../../shared/viewDigest.ts'

/** A map as a worker hands it over, with the digest of the view it is of: sending the frame to a browser then takes
 *  only its source, and not its HTML written out again (server/canvas/frames/browserSource.ts). */
export function packWithDigest(map: FrameMap, view: string, defs: readonly ComponentDef[]): PackedMap | undefined {
  const packed = packMap(map, defs)
  return packed?.exact ? { ...packed, digest: viewDigest(view) } : packed
}
