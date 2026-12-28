import { withoutImportIdentity } from '../../communityOrigins.ts'
import { workerOperation } from '../workerOperation.ts'

/** A frame's HTML as Community shares it. */
export function withoutImports({ canvasId, html }: { canvasId: string; html: string }) {
  return workerOperation('leave out where a frame was imported from', canvasId, () => withoutImportIdentity(html))
}
