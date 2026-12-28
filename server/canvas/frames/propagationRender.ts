import { slotsOf } from '../../../shared/componentEngine.ts'
import { type ComponentDef, markRenderRev } from '../../../shared/components.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import { withCanvasSupplies, type CanvasSupplies } from '../../../shared/frameCommands.ts'
import { sameSource, storedForm } from '../../../shared/frameCompose.ts'
import { restingMap, wakingMap } from '../../../shared/frameLift.ts'
import type { FrameMap } from '../../../shared/frameMap.ts'
import { prepareFramePatch } from '../../../shared/framePatch.ts'
import { prepareFrameHtml, type FrameWriteStore } from '../../../shared/framePipeline.ts'
import { wakingHtml } from '../../../shared/frameWake.ts'
import { AttachedLibrary, takeUpNamed, type LibraryAttachment } from '../../../shared/libraryCommands.ts'
import { WorkBudgetError } from '../workBudget.ts'
import { restingHtml } from './frameRest.ts'
import { env } from '../../env.ts'
import { packWithDigest } from './viewDigest.ts'

export interface RenderInput {
  canvasId: string
  frameId: string
  /** left out where `held` is exact: written out from it here, off the main thread */
  html?: string
  by: string
  defs: ComponentDef[]
  supplies: CanvasSupplies
  /** what the frame is stored as, where the caller has it (server/canvas/frames/frameMaps.ts) */
  held?: HeldSource
}

interface HeldSource {
  source: string
  /** written out with `defs`, the source is the frame's HTML */
  exact: boolean
  /** how long that HTML is */
  length: number
  /** the definitions the frame was rendered from: the canvas's own objects, but for those that
   *  have changed since */
  defs: readonly ComponentDef[]
}

/** What a component change made of a frame: a `rerender` leaves what is stored for it as it is. */
export type FinishedRender =
  | { kind: 'unchanged'; icons?: string; map?: undefined }
  | { kind: 'rerender' | 'write'; html: string; icons?: string; map?: FrameMap }

const SLOT_TAGS = new RegExp(`<[^<>]* ${DOOP_ATTR.slot}="([^"]*)"[^<>]*>`, 'g')
const PART_KEY = new RegExp(` ${DOOP_ATTR.part}="([^"]*)"`)

/* every slot of the instances in a document, as `<part key> <name>` */
function slotsIn(html: string): Set<string> {
  const slots = new Set<string>()
  for (const [tag, name] of html.matchAll(SLOT_TAGS)) slots.add(`${PART_KEY.exec(tag)?.[1]} ${name}`)
  return slots
}

/** Both documents compact with the names slots have now. The row may have content under the
 *  earlier name alone, stored before slot content had keys: it is written with the new one. */
function renamesSlot(prior: string, html: string): boolean {
  const now = slotsIn(html)
  return [...slotsIn(prior)].some((slot) => !now.has(slot))
}

/** Identical finishing and comparison for a small frame here and a large one in the worker. */
export function finishRender(
  prepared: string,
  prior: string,
  defs: ComponentDef[],
  supplies: CanvasSupplies,
  priorSource?: string,
): FinishedRender {
  const composed = withCanvasSupplies(prepared, supplies)
  const html = storedForm(composed, defs, env.DOOP_LEAN_FRAME_STORAGE)
  const icons = composed.includes('/icons/iconify/') ? composed : undefined
  if (sameSource(html, prior, defs, env.DOOP_LEAN_FRAME_STORAGE)) return { kind: 'unchanged', icons }
  /* When the comparison runs out of budget, keep the ordinary write. */
  try {
    const { source, map } = restingMap(html, defs)
    const same = source === priorSource || (source === restingHtml(prior, defs) && !renamesSlot(prior, html))
    const kind = same ? 'rerender' : 'write'
    return { kind, html, icons, map }
  } catch (error) {
    if (!(error instanceof WorkBudgetError)) console.error('[frames] comparing a frame at rest failed', error)
  }
  return { kind: 'write', html, icons }
}

/** What the rest of the canvas would answer a write, sent ahead with it. */
export interface CanvasAnswers {
  /** by component id, of those asked about so far: does the frame its main is said to be in hold it? */
  mains: ReadonlyMap<string, boolean>
  /** what the workspace's libraries publish under the names asked about so far */
  library: LibraryAttachment | undefined
  /** filled with what the write asked and nobody answered yet */
  needs: { mains: Set<string>; names: Set<string> }
}

/** Each worker sees its own writes to a private copy of the definitions. What it asks of the rest of the canvas
 * is in `answers`. Without them such a question needs the live store: the entire speculative pass is discarded. */
export function inFrameSnapshot<T>(
  { canvasId, defs, supplies }: Pick<RenderInput, 'canvasId' | 'defs' | 'supplies'>,
  run: (snapshot: FrameWriteStore, saved: ComponentDef[]) => T,
  answers?: CanvasAnswers,
): T | undefined {
  const saved: ComponentDef[] = []
  const needsStore = new Error('render needs the live store')
  function external(): never {
    throw needsStore
  }
  const library = new AttachedLibrary(answers?.library ?? {})
  const snapshot: FrameWriteStore = {
    canvasId,
    components: () => defs,
    frameHtml: external,
    frameHoldsMain(_frameId, id) {
      if (!answers) return external()
      const held = answers.mains.get(id)
      if (held === undefined) answers.needs.mains.add(id)
      return held ?? false
    },
    missingComponent(ref, adoption, issues) {
      if (!answers) return external()
      const resolved = library.named(ref)
      if (resolved !== 'unasked') return takeUpNamed(snapshot, resolved, adoption, issues, library.origin, Date.now())
      answers.needs.names.add(ref)
      return undefined
    },
    iconOrigin: supplies.iconOrigin,
    leanFrames: env.DOOP_LEAN_FRAME_STORAGE,
    compactFrames: true,
    saveComponent(def) {
      const index = defs.findIndex((other) => other.id === def.id)
      if (index < 0 && !answers) throw needsStore
      markRenderRev(def, defs[index])
      if (index < 0) defs.push(def)
      else defs[index] = def
      saved.push(def)
    },
  }
  try {
    return run(snapshot, saved)
  } catch (error) {
    if (error === needsStore) return undefined
    throw error
  }
}

export function renderSnapshot(given: RenderInput) {
  const { frameId, by, defs, supplies, held } = given
  return inFrameSnapshot(given, (snapshot, saved) => {
    const fromSource = renderSource(snapshot, given)
    const html = fromSource ? '' : priorHtml(given)
    const prepared = fromSource ? undefined : prepareFrameHtml(snapshot, frameId, html, by, html)
    const { map, ...result } = fromSource ?? finishRender(prepared!.html, html, defs, supplies, held?.source)
    const packed = map && 'html' in result && packWithDigest(map, result.html, defs)
    return { saved, changed: prepared?.changed ?? [], result, map: packed ? { source: map.source, packed } : undefined }
  })
}

/**
 * The frame rendered from what is stored for it, as its page would be read now. The references
 * are small and each is rendered once, where the whole way expands, reconciles, renders and
 * compacts every instance of the document. Undefined for a change only the whole way can carry:
 * one that drops something the references may assign, and any frame a map cannot describe.
 */
export function renderSource(snapshot: FrameWriteStore, input: RenderInput): FinishedRender | undefined {
  const { frameId, by, defs, supplies, held } = input
  if (!held?.exact || !changedSince(held, defs).every((was) => keepsAssignments(was, defs))) return undefined
  let icons: string | undefined
  const finish = (composed: string) => {
    const finished = withCanvasSupplies(composed, supplies)
    if (finished.includes('/icons/iconify/')) icons = finished
    return finished
  }
  try {
    const { view, map } = wakingMap(held.source, defs, frameId, undefined, () => {})
    const prepared = map && prepareFramePatch(snapshot, frameId, view, by, map, finish)
    if (!prepared?.map) return undefined
    const { html, map: next } = prepared
    const kind = next.source === held.source ? 'rerender' : 'write'
    /* what is stored stays and the HTML is not as long: it shows something else, and the HTML
       before it need not be written out to tell */
    const differs = kind === 'rerender' && html.length !== held.length
    if (!differs && sameSource(html, priorHtml(input), defs, env.DOOP_LEAN_FRAME_STORAGE))
      return { kind: 'unchanged', icons }
    return { kind, html, icons, map: next }
  } catch (error) {
    /* markup nested past the call stack */
    if (error instanceof RangeError) return undefined
    throw error
  }
}

/** The frame's HTML before the change. */
function priorHtml({ html, frameId, held }: RenderInput): string {
  if (html !== undefined) return html
  if (!held?.exact) throw new Error('A frame sent without its HTML needs an exact source')
  return wakingHtml(held.source, held.defs, frameId)
}

function changedSince(held: HeldSource, defs: readonly ComponentDef[]): ComponentDef[] {
  const current = new Set(defs)
  return held.defs.filter((def) => !current.has(def))
}

/** Does everything a reference could say of the component mean the same now: every slot under
 *  its key and name, every prop with the values it took? */
function keepsAssignments(was: ComponentDef, defs: readonly ComponentDef[]): boolean {
  const now = defs.find((def) => def.id === was.id)
  if (!now || JSON.stringify(slotsOf(now.template)) !== JSON.stringify(slotsOf(was.template))) return false
  return was.props.every(({ name, type, options = [] }) => {
    const prop = now.props.find((each) => each.name === name)
    return prop?.type === type && options.every((option) => prop.options?.includes(option))
  })
}
