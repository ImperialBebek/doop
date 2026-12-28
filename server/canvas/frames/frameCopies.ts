import { setImmediate as nextTurn } from 'node:timers/promises'
import type { ComponentDef } from '../../../shared/components.ts'
import { rendersFrom } from '../../../shared/frameLift.ts'
import type { FrameMap } from '../../../shared/frameMap.ts'
import { namesFrame, opensFrame, remapFrameTargets } from '../../../shared/prototype.ts'
import type { Frame, WireFrame } from '../../../shared/types.ts'
import { extractAssetIds } from '../../assets/assets.ts'
import { namesImport, withoutImportIdentity } from '../communityOrigins.ts'
import { assetsNamed } from '../../db/writes/frameRow.ts'
import { jobOutput } from './frameChange/run.ts'
import { frameMeta, htmlLoaded, loadedHtmlLength, setHtml, unloadHtml } from './frameHtml.ts'
import { MAX_PARSE_HERE, standingMap } from './frameMaps.ts'
import { WORKER_THRESHOLD } from './frameThread.ts'
import { writtenFrames } from './writeOut.ts'

/**
 * The frames of a copied page or canvas (`store.copyPage`, `store.duplicateCanvas`).
 *
 * A few small frames are copied as memory has them, and stay in memory. More than that is stored
 * and let go of: the copy's frames are out of memory from the start, like any page nobody has
 * opened, and a worker reads each page when someone does. A frame held as its references is copied
 * as those, so nothing writes it out: a canvas of 54 large frames is 34 MB written out, and a few
 * hundred KB as it is stored.
 */

/** What is stored of a copied frame memory does not hold: its text, and the assets it shows. */
export interface StoredCopy {
  html: string
  assets: ReadonlySet<string>
}

/** By the id of the copy. A frame that is not here has its HTML in memory. */
export type StoredCopies = ReadonlyMap<string, StoredCopy>

/** What is stored of a copied frame, wherever that is. */
export function storedCopy(frame: Frame, stored: StoredCopies): StoredCopy {
  return stored.get(frame.id) ?? { html: frame.html, assets: extractAssetIds(frame.html) }
}

/** Are these few enough characters to copy, send and answer in one go? */
function isSmallCopy(frames: readonly Frame[]): boolean {
  return frames.reduce((length, frame) => length + loadedHtmlLength(frame), 0) <= MAX_PARSE_HERE
}

/** Copied frames as the request that made them is answered: a few small ones whole, more than that by
 *  their fields alone. The browser reads the page when it shows it. */
export function answeredCopies(frames: readonly Frame[]): readonly WireFrame[] {
  return frames.every(htmlLoaded) && isSmallCopy(frames) ? frames : frames.map(frameMeta)
}

/** The frames to copy, as they are at one moment. */
export interface CopySources {
  canvasId: string
  small: boolean
  /** without their HTML */
  frames: readonly Frame[]
  /** of each frame, its HTML, or its references when they say all it shows (`map` is theirs) */
  texts: readonly { text: string; map?: FrameMap }[]
}

/** Have the frames `select` names ready to copy, all of them as they are when this resolves. `isStored`
 *  says which definitions a stored frame may refer to. */
export async function copySources(
  canvasId: string,
  select: () => readonly Frame[],
  isStored: (def: ComponentDef) => boolean,
  definitions: () => readonly ComponentDef[],
): Promise<CopySources> {
  /* asked again after every wait for the worker: looked through once for one set of frames */
  let copied = ''
  let links = new Map<FrameMap, boolean>()
  const referencesOf = (frames: readonly Frame[]) => {
    const ids = new Set(frames.map((frame) => frame.id))
    const key = [...ids].join()
    if (key !== copied) links = new Map()
    copied = key
    const defs = definitions()
    return (frame: Frame) => {
      const map = standingMap(frame)
      if (!map || !rendersFrom(map, defs, { stored: isStored })) return undefined
      let linked = links.get(map)
      if (linked === undefined) links.set(map, (linked = linksThroughInstances(map, ids)))
      return linked ? undefined : map
    }
  }
  const written = await writtenFrames(canvasId, () => {
    const frames = select()
    if (isSmallCopy(frames)) return frames
    const references = referencesOf(frames)
    return frames.filter((frame) => !references(frame))
  })
  const frames = select()
  const small = isSmallCopy(frames)
  const references = small ? () => undefined : referencesOf(frames)
  const texts = frames.map((frame) => {
    const map = references(frame)
    return { text: map ? map.source : written.whole(frame).html, map }
  })
  return { canvasId, small, frames: frames.map((frame) => frameMeta(frame) as Frame), texts }
}

/** Does an instance show a link to one of these frames that `remapFrameTargets` would not find in the
 *  references? Its component's markup has it, or a prop, an override or a slot of the reference does.
 *  Such a frame is copied written out (shared/frameMetaCommands.ts `copiedHtml`, the actor's copy). */
function linksThroughInstances({ source, defs }: FrameMap, ids: ReadonlySet<string>): boolean {
  if (defs.some((def) => opensFrame(def, ids))) return true
  if (!namesFrame(source, ids)) return false
  /* what is left once the links it can find point elsewhere */
  return namesFrame(remapFrameTargets(source, new Map([...ids].map((id) => [id, '-']))), ids)
}

export interface CopyOptions {
  /** by the id of the frame copied, the id of its copy */
  ids: ReadonlyMap<string, string>
  /** what the copy has of its own */
  fields: (source: Frame) => Partial<Frame> & Pick<Frame, 'id'>
  /** for Community: leave out what ties the design to where it was imported from */
  withoutImports?: boolean
}

/** The copies, links between them following (`remapFrameTargets`), and what is stored of the ones that
 *  memory does not hold. The sources may change meanwhile. */
export async function copyFrames(
  { canvasId, small, frames: sources, texts }: CopySources,
  { ids, fields, withoutImports }: CopyOptions,
): Promise<{ frames: Frame[]; stored: StoredCopies }> {
  const frames: Frame[] = []
  const stored = new Map<string, StoredCopy>()
  let chars = 0
  for (const [at, source] of sources.entries()) {
    const { text, map } = texts[at]!
    chars += text.length
    if (chars > MAX_PARSE_HERE) {
      await nextTurn()
      chars = text.length
    }
    const shared = withoutImports ? await withoutImportsOf(canvasId, text) : text
    const html = remapFrameTargets(shared, ids)
    const frame: Frame = { ...source, ...fields(source) }
    if (small) setHtml(frame, html)
    else {
      unloadHtml(frame)
      stored.set(frame.id, { html, assets: map ? assetsNamed(canvasId, map) : extractAssetIds(html) })
    }
    frames.push(frame)
  }
  return { frames, stored }
}

async function withoutImportsOf(canvasId: string, html: string): Promise<string> {
  if (!namesImport(html)) return html
  if (html.length < WORKER_THRESHOLD) return withoutImportIdentity(html)
  return jobOutput(canvasId, 'withoutImports', { canvasId, html }, 'editor')
}

/** The components of a Community copy, their earlier revisions included. */
export async function componentsWithoutImports(defs: readonly ComponentDef[]): Promise<ComponentDef[]> {
  const cleaned: ComponentDef[] = []
  for (const def of defs) {
    const history: ComponentDef['history'] = []
    for (const version of def.history) history.push(await versionWithoutImports(version))
    cleaned.push({ ...(await versionWithoutImports(def)), history })
  }
  return cleaned
}

/** One with something to leave out is parsed in a turn of its own. */
async function versionWithoutImports<Version extends Pick<ComponentDef, 'template' | 'head'>>(version: Version) {
  if ([version.template, ...version.head].some(namesImport)) await nextTurn()
  return {
    ...version,
    template: withoutImportIdentity(version.template),
    head: version.head.map(withoutImportIdentity),
  }
}
