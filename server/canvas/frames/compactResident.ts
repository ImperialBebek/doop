import { rememberBrowserSource } from './browserSource.ts'
import { renderNotices } from '../components/componentRenderReports.ts'
import { createHash } from 'node:crypto'
import { slotsOf } from '../../../shared/componentEngine.ts'
import type { ComponentDef } from '../../../shared/components.ts'
import { isDeleted, isHollow, renderRevOf } from '../../../shared/components.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import { componentsUsedBy } from '../../../shared/frameCompose.ts'
import type { SourceHtml } from '../../../shared/frameHtml.ts'
import { restingHtml } from '../../../shared/frameRest.ts'
import { readStored, wakingHtml } from '../../../shared/frameWake.ts'
import { sameStored } from '../../../shared/slotKeys.ts'
import type { Frame } from '../../../shared/types.ts'
import { env } from '../../env.ts'
import { WORKER_THRESHOLD } from './frameThread.ts'
import { resident, setResidentSource } from './frameHtml.ts'
import { runOperation } from '../workBudget.ts'

const digest = (text: string) => createHash('sha256').update(text, 'utf16le').digest('hex')

// Do not capture the verified expansion or an entire canvas in the getter.
// A new definition replaces the object. Existing views remain stable until
// propagation publishes their next rendering, even after a cache eviction.
function reader(canvasId: string, frameId: string, source: SourceHtml, defs: ComponentDef[], expected: string) {
  return () =>
    runOperation('expand resident frame ' + frameId, canvasId, () => {
      const view = wakingHtml(source, defs, frameId)
      if (digest(view) !== expected) throw new Error('Resident rendering changed for frame ' + frameId)
      return view
    })
}

/** Return indices into the exact snapshot that rendered the frame. Only the
 * main thread owns live definitions and can install a getter over them. */
export function verifyCompactRead(
  canvasId: string,
  id: string,
  stored: string,
  view: string,
  defs: readonly ComponentDef[],
) {
  if (
    view.length >= WORKER_THRESHOLD ||
    stored.length >= WORKER_THRESHOLD ||
    !stored.includes('<doop-use ') ||
    stored.includes(DOOP_ATTR.instance) ||
    stored.includes(DOOP_ATTR.component) ||
    view.includes(DOOP_ATTR.lostUse)
  )
    return
  try {
    return runOperation('verify resident frame ' + id, canvasId, () => {
      const used = componentsUsedBy(view, defs)
      if (
        !used.length ||
        used.some((def) => isHollow(def) || isDeleted(def) || def.template.length >= WORKER_THRESHOLD)
      )
        return
      const source = stored as SourceHtml
      if (!sameStored(restingHtml(view, used), source) || wakingHtml(source, used, id) !== view) return
      return { source, expected: digest(view), indices: used.map((def) => defs.indexOf(def)) }
    })
  } catch {
    // Verification is optional. The frame is already loaded and readable.
  }
}

/** Page loads have already checked the expansion on the worker. A standalone
 * read does its own check. Keep the compatible view if verification failed. */
export function retainCompactRead(
  frame: Frame,
  stored: string,
  view: string,
  defs: readonly ComponentDef[],
  verified = verifyCompactRead(frame.canvasId, frame.id, stored, view, defs) ?? null,
) {
  if (view.length >= WORKER_THRESHOLD) return rememberBrowserSource(frame, stored)
  if (!verified) return
  const { source, expected, indices } = verified
  const used = indices.map((i) => defs[i]!)
  setResidentSource(frame, source, reader(frame.canvasId, frame.id, source, used, expected), view, expected, used)
}

// A getter and its dependencies move together, including on journal rollback.
// A changed main does not change the stored reference. The first actual
// reader pays for its expansion, as on a cold read of the same row.
export type ResidentRefresh = (frame: Frame) => void

// Definitions are replaced on save. Scan their text once even when a
// template is used thousands of times, without keeping an old revision alive.
const shapes = new WeakMap<ComponentDef, { assets: boolean; children: string; slots: string }>()
function shape(def: ComponentDef) {
  const cached = shapes.get(def)
  if (cached) return cached
  const assets = [def.template, def.css, ...def.head, JSON.stringify(def.props), JSON.stringify(def.slots)].some(
    (text) => text.includes('/a/') || text.includes('/icons/iconify/'),
  )
  // Even with the same component attribute, a nested override can swap
  // a descendant to a definition outside the previous closure. Compare
  // the full opening tags, including quoted values containing ">".
  const children = JSON.stringify(def.template.match(/<doop-use\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi) ?? [])
  const value = { assets, children, slots: JSON.stringify(slotsOf(def.template)) }
  shapes.set(def, value)
  return value
}

// undefined asks for ordinary propagation. Keep its asset bookkeeping,
// recovery, and revalidation for structural changes to the references.
export function refreshResident(
  frame: Frame,
  followed: readonly string[],
  defs: readonly ComponentDef[],
): ResidentRefresh | 'unchanged' | undefined {
  const before = resident(frame)
  if (!before?.defs || !env.DOOP_LEAN_FRAME_STORAGE) return
  if (!before.defs.some((old) => followed.includes(old.id))) return 'unchanged'
  const next: ComponentDef[] = []
  let different = false
  for (const old of before.defs) {
    const def = defs.find((candidate) => candidate.id === old.id)
    if (!def || isHollow(def) || isDeleted(def) || def.template.length >= WORKER_THRESHOLD) return
    if (renderRevOf(def) !== renderRevOf(old)) {
      const [now, then] = [shape(def), shape(old)]
      if (def.name !== old.name || now.children !== then.children || now.slots !== then.slots) return
      different = true
    }
    next.push(def)
  }
  if (!different) return 'unchanged'
  if (
    before.source.includes('/a/') ||
    before.defs.some((def) => shape(def).assets) ||
    next.some((def) => shape(def).assets)
  )
    return
  return installRefresh(frame.canvasId, frame.id, before.source, next)
}

function installRefresh(canvasId: string, id: string, source: SourceHtml, defs: ComponentDef[]): ResidentRefresh {
  return (frame) => {
    // Do not close over the previous getter or its cache. Until measured,
    // use the worker threshold to budget any later restyle conservatively.
    const read: Parameters<typeof setResidentSource>[2] = (entry) =>
      runOperation('refresh resident frame ' + id, canvasId, () => {
        const result = readStored(source, defs, id, { notify: renderNotices(canvasId, id) })
        if (!result.lost && !result.failure && !result.overBudget) {
          const hash = digest(result.html)
          if (entry.digest && entry.digest !== hash) throw new Error('Resident rendering changed for frame ' + id)
          entry.digest = hash
        }
        return result.html
      })
    setResidentSource(frame, source, read, WORKER_THRESHOLD, undefined, defs)
  }
}
