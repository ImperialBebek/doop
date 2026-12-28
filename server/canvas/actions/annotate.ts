import type { FrameFields } from '../../../shared/frameFields.ts'
import type { FrameMap } from '../../../shared/frameMap.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { noteRefsUnknown } from '../actor/actorRefs.ts'
import type { ContentWriter } from '../frames/contentVersion.ts'
import { frameMeta, htmlLoaded } from '../frames/frameHtml.ts'
import { keepFrameMap } from '../frames/frameMaps.ts'
import { afterCommit } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import { broadcast, dropThumb } from './effects.ts'
import { frameForViewers, isFrameStreaming, rewindReveal, sharedSpan } from './playback.ts'

/** What a command left of a frame, here or in the canvas's actor. */
export interface FrameWrite {
  fields: FrameFields
  /** its document, where the command wrote it */
  html?: string
  map?: FrameMap
  /** the canvas's actor has it already, at the version `fields` say */
  committed?: {
    /** its document changed, given here or not */
    changed: boolean
    /** what that replaced, where it is known of a frame whose document is not in memory */
    replaced?: string
  }
}

export interface AnnotationFiling {
  actor: Actor
  /** the frame looks different for it (its tokens changed): the preview kept of it goes */
  restyled?: boolean
  /** the room is told later, by whoever files this */
  untold?: boolean
  /** an id for a text someone opens: no change of the design to anyone */
  opened?: boolean
}

/** Keep the frame as the write left it. `by`: who changed what its document says, if anyone did
 *  (server/canvas/frames/contentVersion.ts). */
export function keepWrite(
  frame: Frame,
  { fields, html, map, committed }: FrameWrite,
  by: ContentWriter | null,
  how: { annotation?: boolean; stored?: boolean } = {},
) {
  const changed = committed ? committed.changed : html !== undefined
  store.keepFrame(frame, fields, { ...how, html, committed: !!committed, changedBy: changed ? by : null })
  if (map) keepFrameMap(frame, map)
}

/** Has the canvas's actor written a document that is not in memory here? */
export function isUnread(frame: Frame, { committed }: FrameWrite): boolean {
  return !!committed?.changed && !htmlLoaded(frame)
}

/** The room hears of a frame whose design stands, or whose document is not in memory. */
export function tellFrame(frame: Frame, actor: Actor) {
  const seen = htmlLoaded(frame) ? frameForViewers(frame) : (frameMeta(frame) as Frame)
  broadcast(frame.canvasId, { type: 'frame:updated', frame: seen, actor })
}

/** A frame marked up, its design edited by nobody (an element id stamped in, a token renamed): sign-off and author
 *  stand, and it is no version and no activity. An agent that rewrites the frame has to have read it since, also the one
 *  whose command this was. */
export function fileAnnotation(frame: Frame, write: FrameWrite, { actor, restyled, untold, opened }: AnnotationFiling) {
  const { html } = write
  /* read only where viewers are being shown the frame bit by bit: a large one is written out to be read */
  const shown = html !== undefined && isFrameStreaming(frame.id) ? frame.html : ''
  const unread = isUnread(frame, write)
  keepWrite(frame, write, opened ? null : { writer: actor.name }, { annotation: true })
  if (restyled) dropThumb(frame.id)
  /* its row is written without its document, so its asset refs are worked out from the document read back */
  if (unread) afterCommit(() => noteRefsUnknown(frame))
  const rewound = html !== undefined && rewindReveal(frame, () => sharedSpan(shown, html).prefix)
  if (!rewound && !untold) tellFrame(frame, actor)
}
