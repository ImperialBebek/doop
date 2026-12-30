import { placedCounts, referenceNames } from '../../../shared/componentCommands.ts'
import { USE_TAG, type ComponentDef } from '../../../shared/components.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import type { Frame } from '../../../shared/types.ts'
import { styleIn } from './authoredCss.ts'
import { htmlKey, htmlLoaded, residentSource } from './frameHtml.ts'
import { standingMap } from './frameMaps.ts'
import { recordUndo } from '../../db/writes/journal.ts'
import { importedFromIn } from './importMarker.ts'
import { syncMarkerIn } from './syncMarker.ts'
import { runOperation } from '../workBudget.ts'

/**
 * What a frame's own text says of it, without what its components render: what lists of frames
 * and components need. It is written with every save of the frame (`component_refs` and the
 * columns beside `frames.outline_at`), so a list reads no HTML of a frame out of memory. A
 * component change leaves it as it is, because the text only names the component.
 */
export interface FrameOutline {
  /** 0 for a blank frame */
  length: number
  /** instances placed, by component id (`placedCounts`) */
  placed: ReadonlyMap<string, number>
  /** Every reference names an ID already recorded among the placements. */
  verified?: boolean
  colors: readonly string[]
  fonts: readonly string[]
  /** `<sync key id>/<page>` (server/canvas/frames/syncMarker.ts) */
  syncMarker?: string
  /** where it was imported from (server/canvas/frames/importMarker.ts), '' if it was not; missing where its row was
   *  last written by a release that did not say */
  importedFrom?: string
}

/** More values than this describe no style, and a row is no place for them. */
const MAX_VALUES = 256

// Names, lost uses and previously expanded markup can resolve differently when
// another component appears. Their saved counts alone cannot exclude a frame.
function verifiedPlacements(text: string, placed: ReadonlyMap<string, number>, refs = referenceNames(text)) {
  if (text.includes(DOOP_ATTR.lostUse) || text.includes(DOOP_ATTR.instance)) return false
  if (/<doop-use\b(?![^>]*\scomponent="[^"]+")/i.test(text)) return false
  for (const ref of refs.keys()) if (!placed.has(ref)) return false
  return true
}

export function outlineIn(text: string, defs: readonly ComponentDef[]): FrameOutline {
  const refs = referenceNames(text)
  const placed = placedCounts(text, defs, refs)
  return {
    length: lengthOf(text),
    placed,
    verified: verifiedPlacements(text, placed, refs),
    ...ownStyle(text),
    syncMarker: syncMarkerIn(text),
    importedFrom: importedFromIn(text),
  }
}

const lengthOf = (text: string) => (text.trim() ? text.length : 0)

function ownStyle(text: string) {
  const { colors, fonts } = styleIn(text)
  return { colors: colors.slice(0, MAX_VALUES), fonts: fonts.slice(0, MAX_VALUES) }
}

/** The parts of it asked for so far, and the frame they are of: its version (`at`), and while its
 *  HTML is in memory which one (`key`), since a move writes the frame and changes no text. */
interface Known extends Partial<Omit<FrameOutline, 'syncMarker'>> {
  at: number
  rendered?: number
  key?: symbol
  syncMarker?: string | null
  /** all of it, as the frame's row holds it */
  filed?: FrameOutline
}
const known = new WeakMap<Frame, Known>()

/** Frames whose HTML changed where it is not at hand (an actor's, out of memory): their rows no
 *  longer say what they use, until it is read back (server/canvas/actor/actorRefs.ts). */
const undescribed = new WeakSet<Frame>()
export const noteUndescribed = (frame: Frame) => void undescribed.add(frame)

/** Does the row of a frame whose HTML is out of memory still say what it uses? */
export const describedStill = (frame: Frame): boolean => !undescribed.has(frame)

/** The outline the frame was last saved with, if its text is still the same. */
export const filedOutline = (frame: Frame): FrameOutline | undefined => knownOf(frame)?.filed

function knownOf(frame: Frame): Known | undefined {
  const entry = known.get(frame)
  if (!entry) return undefined
  if (!htmlLoaded(frame)) return entry.at === frame.updatedAt ? entry : undefined
  const key = htmlKey(frame)
  if (entry.key !== key) {
    /* read from storage since, or rendered again because a component it uses changed: its own text
       is the one it had. Anything else that gave it other HTML wrote it */
    const sameText = entry.at === frame.updatedAt && (entry.key === undefined || entry.rendered !== frame.rendered)
    if (!sameText) return undefined
  }
  return Object.assign(entry, stampOf(frame))
}

const stampOf = (frame: Frame) => ({
  at: frame.updatedAt,
  rendered: frame.rendered,
  key: htmlLoaded(frame) ? htmlKey(frame) : undefined,
})

/** What a save of the frame writes with this text, which is what it was last saved with when only
 *  its place or name has changed. Undefined where the text names a component and `defs` cannot say
 *  which: the row is then written as not known. Never fails the save. */
export function outlineToFile(
  frame: Frame,
  text: string,
  defs: readonly ComponentDef[] | undefined,
): FrameOutline | undefined {
  const filed = filedOutline(frame)
  /* the same HTML is stored as other text once one of its components is deleted */
  if (filed?.verified && filed.length === lengthOf(text))
    return { ...filed, importedFrom: filed.importedFrom ?? importedFromIn(text) }
  if (!defs && NAMES_COMPONENT.test(text)) return undefined
  try {
    /* its own work: the edit that caused the save has been answered (db/writes/restingHtml.ts `atRest`) */
    return runOperation('describe frame', frame.canvasId, () => outlineIn(text, defs ?? []))
  } catch (error) {
    console.error('[db] what a frame uses could not be read from its HTML', frame.id, error)
    return undefined
  }
}

const NAMES_COMPONENT = new RegExp(`<${USE_TAG}\\b|\\s${DOOP_ATTR.instance}=`)

/** The frame as it stands now has this outline: its row said so, or was just written with it. */
export function keepOutline(frame: Frame, outline: FrameOutline) {
  undescribed.delete(frame)
  known.set(frame, {
    filed: outline,
    ...outline,
    syncMarker: outline.syncMarker ?? null,
    ...stampOf(frame),
  })
}

/** A frame was read from storage: how long its text is there, which memory may not hold. */
export function noteStoredLength(frame: Frame, stored: string) {
  const entry = knownOf(frame)
  if (entry) {
    entry.length ??= lengthOf(stored)
    if (entry.filed && !entry.filed.verified && entry.filed.length === lengthOf(stored) && describedStill(frame))
      entry.filed.verified = verifiedPlacements(stored, entry.filed.placed)
  } else known.set(frame, { ...stampOf(frame), length: lengthOf(stored) })
}

/** Can a list ask anything of the frame: is it as its row says, or its text here to read? */
export function outlineKnown(frame: Frame): boolean {
  return htmlLoaded(frame) || filedOutline(frame) !== undefined
}

/** The frame's text, as it is stored where memory has that, else as it is held. Reading it of a
 *  frame out of memory throws, as reading its HTML does. */
const textOf = (frame: Frame): string => standingMap(frame)?.source ?? residentSource(frame) ?? frame.html

/** Is the component's main in this frame? Its marker is always in the frame's own text: a main is never written as a
 *  reference, and no component renders one. */
export const holdsMain = (frame: Frame, componentId: string): boolean =>
  textOf(frame).includes(`${DOOP_ATTR.component}="${componentId}"`)

function part<K extends 'length' | 'placed' | 'colors' | 'fonts' | 'importedFrom'>(
  frame: Frame,
  name: K,
  read: (text: string) => NonNullable<Known[K]>,
) {
  const entry = knownOf(frame)
  const value = entry?.[name]
  if (value !== undefined) return value as NonNullable<Known[K]>
  const found = read(textOf(frame))
  const next: Known = entry ?? stampOf(frame)
  next[name] = found
  if (!entry) {
    known.set(frame, next)
    /* a write taken back may leave its version to the next one */
    recordUndo(() => known.delete(frame))
  }
  return found
}

export const frameLength = (frame: Frame): number => part(frame, 'length', lengthOf)

export const placedIn = (frame: Frame, defs: readonly ComponentDef[]): ReadonlyMap<string, number> =>
  /* its own work: a list in the answer to an edit must not fail the edit for the time it took */
  part(frame, 'placed', (text) => runOperation('describe frame', frame.canvasId, () => placedCounts(text, defs)))

export function frameStyle(frame: Frame): Pick<FrameOutline, 'colors' | 'fonts'> {
  const colors = part(frame, 'colors', (text) => ownStyle(text).colors)
  return { colors, fonts: part(frame, 'fonts', (text) => ownStyle(text).fonts) }
}

/** `<sync key id>/<page>` of a synced frame. */
export function frameSyncMarker(frame: Frame): string | undefined {
  const entry = knownOf(frame)
  if (entry?.syncMarker !== undefined) return entry.syncMarker ?? undefined
  return syncMarkerIn(textOf(frame))
}

/** Where the frame was imported from, '' if it was not. Asked of every frame of a canvas, so it never reads `html`,
 *  which would write out each large frame of components on the way. */
export const frameImportedFrom = (frame: Frame): string => part(frame, 'importedFrom', importedFromIn)

/** Can `frameImportedFrom` answer: does the frame's row say, or is its text here to read? */
export const importedFromKnown = (frame: Frame): boolean =>
  htmlLoaded(frame) || knownOf(frame)?.importedFrom !== undefined
