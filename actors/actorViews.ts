import type { ComponentDef } from '../shared/components.ts'
import { tracedMap } from '../shared/frameLift.ts'
import { maxFrameViewBytes, sendableSource } from '../shared/frameViews.ts'
import { readStored, type ReadOptions, type WakeTrace } from '../shared/frameWake.ts'
import { viewDigest } from '../shared/viewDigest.ts'
import type { ActorFrame, ActorView } from './actor.ts'
import {
  chunks,
  componentVersions,
  frameDigestRows,
  STATEMENT_ROWS,
  type FrameDigestRow,
  type SqlDatabase,
} from './actor-db/rows.ts'

/** Budget expanded HTML and allow one oversized frame to ensure progress. */
export const VIEWS_ANSWER_CHARS = 2 * 1024 * 1024

type StoredFrame = Pick<ActorFrame, 'id' | 'updatedAt' | 'html'>

export type ReadView = { view: ActorView; chars: number; digest?: FrameDigestRow }

export interface ViewOptions extends Pick<ReadOptions, 'budget' | 'notify'> {
  /** answer HTML, never a source: the browser could not make the same of it */
  whole?: boolean
}

/**
 * A deploy can change rendering without changing frame or component versions. If the browser's digest differs,
 * request full HTML and refresh the digest.
 */
export function viewReader(
  db: SqlDatabase,
  ids: readonly string[],
  definitions: () => readonly ComponentDef[],
  options: ViewOptions,
): (frame: StoredFrame) => ReadView & { rendered: boolean } {
  const kept = new Map(
    chunks(ids, STATEMENT_ROWS).flatMap((some) => frameDigestRows(db, some).map((row) => [row.frameId, row] as const)),
  )
  const versions = new Map(componentVersions(db).map((held) => [held.id, versionOf(held)]))
  return (frame) => {
    const row = options.whole ? undefined : kept.get(frame.id)
    if (row?.source !== viewDigest(frame.html) || !versionsMatch(row.components)) {
      return { ...renderedView(frame, definitions(), options), rendered: true }
    }
    return { view: sourceView(frame, row.digest), chars: row.chars, rendered: false }
  }

  function versionsMatch(raw: string) {
    try {
      const entries: unknown = JSON.parse(raw)
      return Array.isArray(entries) && entries.length > 0 && entries.every(isHeld)
    } catch {
      return false
    }
  }

  function isHeld(entry: unknown) {
    if (!Array.isArray(entry) || entry.length !== 2) return false
    return typeof entry[0] === 'string' && typeof entry[1] === 'string' && versions.get(entry[0]) === entry[1]
  }
}

const versionOf = ({ rev, updatedAt }: { rev: number; updatedAt: number }) => `${rev}/${updatedAt}`

const sourceView = ({ id: frameId, updatedAt, html: source }: StoredFrame, digest: string): ActorView => ({
  frameId,
  updatedAt,
  kind: 'source',
  source,
  digest,
})

/** An incomplete render sends the browser back to the server. */
export function renderedView(
  frame: StoredFrame,
  defs: readonly ComponentDef[],
  { whole, ...options }: ViewOptions,
): ReadView {
  const { id: frameId, updatedAt, html: stored } = frame
  const trace: WakeTrace = { spans: [], used: new Set() }
  const { html, failure, lost, upgraded } = readStored(stored, defs, frameId, { ...options, trace })
  if (failure !== undefined || lost) return { view: { frameId, kind: 'unavailable' }, chars: 0 }
  if (html.length > maxFrameViewBytes) return { view: { frameId, kind: 'too-large' }, chars: 0 }
  const chars = html.length
  const expanded: ActorView = { frameId, updatedAt, kind: 'expanded', html }
  const map = upgraded ? undefined : tracedMap(stored, html, trace)
  if (!map || !sendableSource(map)) return { view: expanded, chars }
  const digest = {
    frameId,
    source: viewDigest(stored),
    components: JSON.stringify([...trace.used].map((def) => [def.id, versionOf(def)])),
    digest: viewDigest(html),
    chars,
  }
  return { view: whole ? expanded : sourceView(frame, digest.digest), chars, digest }
}
