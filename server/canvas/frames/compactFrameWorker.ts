import type { ComponentDef } from '../../../shared/components.ts'
import { restingMap } from '../../../shared/frameLift.ts'
import './frameRest.ts'
import { packWithDigest } from './viewDigest.ts'
import { workerOperation } from './workerOperation.ts'

type CompactInput = { canvasId: string; html: string; defs: ComponentDef[]; storedIds: string[] }

export default function compactFrame({ canvasId, html, defs, storedIds }: CompactInput) {
  const stored = new Set(storedIds)
  return workerOperation('compact frame', canvasId, () => {
    const { source, map } = restingMap(html, defs, { stored: (def) => stored.has(def.id) })
    return { source, map: map && packWithDigest(map, html, defs) }
  })
}
