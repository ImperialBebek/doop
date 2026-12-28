import { propertyEditSource } from '../../../shared/componentConversion.ts'
import { wakingHtml } from '../../../shared/frameWake.ts'
import type { SourceHtml } from '../../../shared/frameHtml.ts'
import type { PropertySnapshot } from '../../../shared/componentPropertyCommand.ts'
import '../components/componentEngine.ts'
import { workerOperation } from './workerOperation.ts'

export default function normalize({
  canvasId,
  frameId,
  source,
  components,
  candidate,
}: PropertySnapshot & { candidate?: SourceHtml }) {
  return workerOperation('verify stored instances', canvasId, () => {
    // The read worker only sees current wire definitions. Recheck against
    // the writer's complete set, including history, before using its work.
    if (candidate) {
      const report = { lost: 0, revived: [] }
      const view = wakingHtml(candidate, components, frameId, report, () => {}, { maxExpansionChars: source.length })
      if (!report.lost && !report.revived.length && view === String(source)) return candidate
    }
    return propertyEditSource(frameId, source, components)
  })
}
