import type { ComponentDef } from '../../../shared/components.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import { maxWorkerSourceChars } from '../../../shared/frameViews.ts'
import { verifiedExpandedSource } from '../../../shared/componentConversion.ts'
import { wakingHtml } from '../../../shared/frameWake.ts'
import '../components/componentEngine.ts'
import { workerOperation } from './workerOperation.ts'

type Input = { canvasId: string; frameId: string; html: string; stored?: string; defs: ComponentDef[] }

// The server's exact expansion is authoritative. Never publish a partial
// conversion, a recovered placeholder or an inferred change to the markup.
export default function verify({ canvasId, frameId, html, stored, defs }: Input) {
  return workerOperation('verify browser source', canvasId, () => {
    const source = stored ?? verifiedExpandedSource(frameId, html, defs)
    if (
      !source ||
      source.length > maxWorkerSourceChars ||
      !source.includes('<doop-use ') ||
      source.includes(DOOP_ATTR.instance) ||
      source.includes(DOOP_ATTR.component) ||
      Buffer.byteLength(JSON.stringify(source)) + 128 >= Buffer.byteLength(html)
    )
      return
    if (!stored || wakingHtml(source, defs, frameId, undefined, () => {}, { maxExpansionChars: html.length }) === html)
      return source
  })
}
