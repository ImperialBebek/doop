import { createHash } from 'node:crypto'
import { isDeleted, isHollow, wireComponent, type ComponentDef } from '../../../shared/components.ts'
import { packSpans } from '../../../shared/compactSave.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import { usedComponentIds } from '../../../shared/frameCompose.ts'
import { definitionSerial } from '../../../shared/frameRest.ts'
import type { SourceHtml } from '../../../shared/frameHtml.ts'
import { rendersFrom } from '../../../shared/frameLift.ts'
import type { FrameMap } from '../../../shared/frameMap.ts'
import { viewDigest } from './viewDigest.ts'
import type { Frame } from '../../../shared/types.ts'
import { maxWorkerSourceChars, type FrameView } from '../../../shared/frameViews.ts'
import { RenderCache } from '../../../shared/renderCache.ts'
import type verify from './browserSourceWorker.ts'
import { reportRender } from '../components/componentRenderReports.ts'
import { rendersOnRead } from './frameHtml.ts'
import { currentFrameMap, mapAtHand, standingMap } from './frameMaps.ts'
import { frameThread, WORKER_THRESHOLD } from './frameThread.ts'
import { chargeWorkerWork } from '../workBudget.ts'

const verifySource = frameThread<Parameters<typeof verify>[0], ReturnType<typeof verify>>(
  new URL('./browserSourceWorker.ts', import.meta.url),
)
const sources = new RenderCache<string>(8 * 1024 * 1024, 512)
let pending = 0

function stamp(canvasId: string, id: string, updatedAt: number, rendered = 0) {
  return JSON.stringify([canvasId, id, updatedAt, rendered])
}

// A cold read has already seen the stored reference. Keep a bounded hint
// so the worker can skip reconstructing it from megabytes of expanded HTML.
// A hit still has to pass the exact same expansion check as a reconstructed source.
export function rememberBrowserSource(frame: Frame, stored: string) {
  if (stored.length > maxWorkerSourceChars || !stored.includes('<doop-use ')) return
  sources.read(stamp(frame.canvasId, frame.id, frame.updatedAt, frame.rendered), () => stored)
}

// Pick only the definitions visible in the expansion, including nested
// instances. A missing dependency or an older revision fails verification.
// No history crosses the worker boundary, just as in the editor.
function dependencies(html: string, definitions: readonly ComponentDef[]) {
  const ids = usedComponentIds(html)
  if (!ids.size || ids.size > 256) return
  const used = definitions.filter((def) => ids.has(def.id))
  if (used.length !== ids.size || used.some((def) => isHollow(def) || isDeleted(def))) return
  return used
}

function verificationKey(
  canvasId: string,
  frameId: string,
  version: number,
  digest: string,
  used: readonly ComponentDef[],
) {
  return JSON.stringify([canvasId, frameId, version, digest, used.map(definitionSerial)])
}

// Only a reconstruction from the exact expanded bytes passed the anchor checks.
// Stored hints are good for display but are never a candidate for a write.
export function cachedPropertySource(
  canvasId: string,
  frameId: string,
  version: number,
  html: string,
  defs: readonly ComponentDef[],
) {
  const used = dependencies(html, defs)
  if (!used) return
  const digest = createHash('sha256').update(html, 'utf16le').digest('hex')
  return (sources.get(verificationKey(canvasId, frameId, version, digest, used)) || undefined) as SourceHtml | undefined
}

// Size the prefix using the expanded documents first. Replacements must
// shrink it, so both the HTTP body and the browser worker's output stay
// bounded. Verification is optional and never changes a frame or its row.
export async function compactBrowserPage(canvasId: string, views: FrameView[], definitions: readonly ComponentDef[]) {
  const signal = AbortSignal.timeout(2500)
  for (const [index, view] of views.entries()) {
    if (signal.aborted) return
    if (view.kind !== 'expanded' || view.html.length < WORKER_THRESHOLD) continue
    const { frameId, html, updatedAt, rendered } = view
    if (!html.includes(DOOP_ATTR.instance) || html.includes(DOOP_ATTR.lostUse)) continue
    try {
      const used = dependencies(html, definitions)
      if (!used) continue
      const digest = createHash('sha256').update(html, 'utf16le').digest('hex')
      // Definition objects are replaced on save. This cache lives only
      // for this process and engine version. An empty result is a miss
      // that was already checked and couldn't be compacted losslessly.
      const hint = stamp(canvasId, frameId, updatedAt, rendered)
      const key = verificationKey(canvasId, frameId, updatedAt, digest, used)
      const displayKey = 'display:' + hint + key
      let source = sources.get(key) ?? sources.get(displayKey)
      if (source === undefined) {
        if (pending >= 2) continue
        const defs = used.map((def) => ({ ...wireComponent(def), history: [] }))
        if (JSON.stringify(defs).length > 2 * 1024 * 1024) continue
        pending++
        try {
          const stored = sources.get(hint)
          const reply = await verifySource({ canvasId, frameId, html, defs, stored }, { signal })
          chargeWorkerWork(reply)
          if (!reply.ok) {
            reportRender(canvasId, frameId, 'source-verification')
            continue
          }
          source = sources.read(stored ? displayKey : key, () => reply.output ?? '')
        } finally {
          pending--
        }
      }
      if (source) views[index] = { kind: 'source', source, digest, frameId, updatedAt, rendered }
    } catch {
      reportRender(canvasId, frameId, 'source-verification')
    }
  }
}

const digests = new WeakMap<FrameMap, string>()

/** The source of a loaded frame that renders it to the character, with the digest a browser
 *  checks its own rendering against and where its references stand in it. Nothing is converted or verified for it: the frame's map
 *  (server/canvas/frames/frameMaps.ts) already says so. `written` is the frame's HTML, for a frame held as its source that has no
 *  digest yet. A frame whose map takes writing it out to bring up to date has no source to send. */
export function mappedBrowserSource(frame: Frame, defs: readonly ComponentDef[], written: () => string) {
  const standing = currentStanding(frame, defs)
  /* one held as its source that is not current waits for a changed component: it has no map until then */
  const map = standing ?? (!rendersOnRead(frame) && mapAtHand(frame) ? currentFrameMap(frame, defs) : undefined)
  if (!map || !sendable(map)) return
  const digest = digestOf(map) ?? viewDigest(standing ? written() : map.view)
  digests.set(map, digest)
  return { source: map.source, digest, spans: packSpans(map.spans) }
}

/** Is `mappedBrowserSource` answered from what is in memory, without the frame's HTML? */
export function browserSourceAtHand(frame: Frame, defs: readonly ComponentDef[]): boolean {
  const map = currentStanding(frame, defs)
  return !!map && sendable(map) && digestOf(map) !== undefined
}

function currentStanding(frame: Frame, defs: readonly ComponentDef[]) {
  const map = standingMap(frame)
  return map && rendersFrom(map, defs) ? map : undefined
}

const digestOf = (map: FrameMap) => map.digest ?? digests.get(map)

const sendable = ({ exact, source }: FrameMap) =>
  exact && source.length <= maxWorkerSourceChars && !source.includes(DOOP_ATTR.component)
