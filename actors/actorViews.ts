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

/**
 * A canvas's stored frames as a browser is sent them to show (shared/frameViews.ts): a frame of references goes as
 * its source, which the browser renders from the components it has, with the digest of what that comes to, so that it
 * never shows or saves another rendering than this one.
 *
 * Rendering a frame here only to say what it comes to would be most of a read, so its digest is kept beside it
 * (`frame_digests`) with what it was made from: the source, and each component at its version. It is worked out again
 * once one of those is another. The engine itself may change between deploys, which no version here tells: a browser
 * whose rendering does not match asks for the frame `whole`, which renders it and replaces the digest.
 */

/** About how much HTML one answer stands for once the browser has written it out, in characters: as much as a
 *  page of the server's own views (server/canvas/frames/frameViews.ts). One larger frame still goes, alone. */
export const VIEWS_ANSWER_CHARS = 2 * 1024 * 1024

type StoredFrame = Pick<ActorFrame, 'id' | 'updatedAt' | 'html'>

/** `chars`: the length of the frame's HTML. `digest`: the row to keep, when it was worked out. */
export type ReadView = { view: ActorView; chars: number; digest?: FrameDigestRow }

export interface ViewOptions extends Pick<ReadOptions, 'budget' | 'notify'> {
  /** answer HTML, never a source: the browser could not make the same of it */
  whole?: boolean
}

/** Reads these frames as views; the canvas's definitions are asked for only when one has to be rendered, which
 *  `rendered` says, whatever came of it. */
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
    if (row?.source !== viewDigest(frame.html) || !JSON.parse(row.components).every(isHeld)) {
      return { ...renderedView(frame, definitions(), options), rendered: true }
    }
    return { view: sourceView(frame, row.digest), chars: row.chars, rendered: false }
  }

  function isHeld([id, version]: [string, string]) {
    return versions.get(id) === version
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

/** A frame rendered: its source where that is one a browser can render, else its HTML. One that cannot be rendered
 *  in full is `unavailable`, and the browser asks the server for it. */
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
