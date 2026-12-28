import { inTransaction, postCommit } from '../../db/writes/journal.ts'
import { dedupeIssues, prepareFrameDocument, type PreparedHtml } from '../components/components.ts'
import { releasedMain, type ComponentDef, type ComponentIssue } from '../../../shared/components.ts'
import { store } from '../store.ts'
import type { PrepareOptions } from '../../../shared/framePipeline.ts'
import { withCanvasFaces } from '../frames/canvasFaces.ts'
import { frameMapOf } from '../frames/frameMaps.ts'
import { patchFrame } from '../frames/framePatch.ts'
import { warmHostedIcons } from '../../assets/iconProxy.ts'
import { libraryTokenInputs, libraryTokensMissing as missingLibraryTokens } from '../../../shared/libraryCommands.ts'
import type { DesignToken } from '../../../shared/designTokens.ts'
import type { Actor } from '../../../shared/types.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import { setKey, dropKey, resolveActor } from './effects.ts'
import { logComponent, broadcastComponent } from './componentEvents.ts'
import { createTokens } from './tokens.ts'

/** A deleted frame held a component's main: the component points at another
 *  frame carrying the marker if there is one, else at no main, so the catalog
 *  never hands out a frame that is gone. */
export function releaseMains(canvasId: string, frameId: string, actor: Actor) {
  for (const def of store.getComponents(canvasId)) {
    if (def.mainFrameId !== frameId) continue
    const marker = `${DOOP_ATTR.component}="${def.id}"`
    const elsewhere = store.getCanvas(canvasId)?.frames.find((frame) => frame.html.includes(marker))
    const released = releasedMain(def, elsewhere?.id ?? null, Date.now(), actor.name)
    store.saveComponent(canvasId, released)
    broadcastComponent(canvasId, released, actor)
  }
}

/* ------------------------------------------------------------------ */
/* Components: every frame write passes through prepareFrameHtml, and  */
/* a main that changed reaches every frame that uses it.               */
/* ------------------------------------------------------------------ */

const componentIssues = new Map<string, ComponentIssue[]>()

/** What the last write to this frame had to say about its components; reading clears it. */
export function takeComponentIssues(frameId: string): ComponentIssue[] {
  const issues = componentIssues.get(frameId) ?? []
  dropKey(componentIssues, frameId)
  return issues
}

/** What the last write to this frame had to say about its components, left for whoever takes them. */
export function peekComponentIssues(frameId: string): readonly ComponentIssue[] {
  return componentIssues.get(frameId) ?? []
}

/** Something found out about a frame's last write after it landed: heard with the rest. */
export function addComponentIssue(frameId: string, issue: ComponentIssue) {
  setKey(componentIssues, frameId, [...(componentIssues.get(frameId) ?? []), issue])
}

export function prepareWrite(
  canvasId: string,
  frameId: string,
  html: string,
  priorHtml: string,
  by: string,
  carried: readonly ComponentIssue[] = [],
  options: PrepareOptions = {},
) {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return { html, issues: [], changed: [], moved: [], adopted: [] } satisfies PreparedHtml
  const frame = store.getFrame(frameId)
  const patched =
    frame && frameMapOf(frame) && frame.html === priorHtml ? patchFrame(canvas, frame, html, by, options) : undefined
  if (patched?.icons) warmHostedIcons(patched.icons)
  if (patched) return recordPrepared(canvasId, frameId, by, patched.prepared, carried)
  /* faces after the components: an expanded <doop-use> may name a library family. The
     font scan reads the composed document (a component's rules, a font token's value);
     what is kept is its source (shared/framePipeline.ts) */
  const prepared = prepareFrameDocument(
    canvas,
    frameId,
    html,
    by,
    priorHtml,
    (composed) => withCanvasFaces(canvasId, composed),
    options,
  )
  return recordPrepared(canvasId, frameId, by, prepared, carried)
}

export function recordPrepared<Prepared extends Omit<PreparedHtml, 'html'>>(
  canvasId: string,
  frameId: string,
  by: string,
  prepared: Prepared,
  carried: readonly ComponentIssue[] = [],
) {
  const issues = dedupeIssues([...carried, ...prepared.issues])
  if (issues.length) setKey(componentIssues, frameId, issues)
  else dropKey(componentIssues, frameId)
  /* no new revision, so no propagation either: only "Go to main" needs to hear of it */
  for (const def of prepared.moved) broadcastComponent(canvasId, def, resolveActor({ name: by, kind: 'user' }))
  announceAdopted(canvasId, prepared.adopted, resolveActor({ name: by, kind: 'user' }), true)
  return { ...prepared, issues }
}

/** Components a canvas just took up from its workspace library: the room gets
 *  the definitions, and the canvas the library's tokens they name and it lacks
 *  (an existing token of the same name is left alone). Inside a frame write the
 *  token pass waits for that write to land, since adding tokens restyles frames. */
export function announceAdopted(canvasId: string, adopted: ComponentDef[], actor: Actor, withinWrite = false) {
  if (!adopted.length) return
  for (const def of adopted) broadcastComponent(canvasId, def, actor)
  const names = adopted.map((def) => `“${def.name}”`).join(', ')
  logComponent(canvasId, actor, `added ${names} from the workspace library`)
  if (!withinWrite) return carryLibraryTokens(canvasId, adopted, actor)
  /* once the write has landed and been sent, as a write of its own: through the canvas write
     entry, which installs the carrier (`carryAdoptedTokensWith`) */
  const carry = () => carryAdopted(canvasId, adopted, actor)
  if (inTransaction()) postCommit(carry)
  else queueMicrotask(carry)
}

/* What carries the tokens of components a frame write took up, once that write has landed: the
   server's write entry installs it (`wireCanvasWrites`, server/canvas/canvasWrites.ts, called at boot),
   so that the carry runs through the entry like every other write. Unwired, the carry runs here
   as it did before the entry, and that it bypassed the entry is said, once. */
let adoptedTokenCarrier: ((canvasId: string, componentIds: string[], actor: Actor) => void) | undefined
let carryUnwiredSaid = false

function carryAdopted(canvasId: string, adopted: ComponentDef[], actor: Actor) {
  if (adoptedTokenCarrier)
    return adoptedTokenCarrier(
      canvasId,
      adopted.map((def) => def.id),
      actor,
    )
  /* unwired: carried here, as before the entry, rather than lost */
  if (!carryUnwiredSaid && libraryTokensMissing(canvasId, adopted).length) {
    carryUnwiredSaid = true
    console.error(
      '[library] carrying adopted components’ tokens outside the canvas write entry: wireCanvasWrites() was not called',
    )
  }
  carryLibraryTokens(canvasId, adopted, actor)
}

/** Carry the tokens of components a frame write took up with `carry`, once that write lands. */
export function carryAdoptedTokensWith(carry: (canvasId: string, componentIds: string[], actor: Actor) => void) {
  adoptedTokenCarrier = carry
}

/** Create the library's tokens these linked components name and the canvas
 *  lacks: on first use, and again when a pulled update starts naming new ones. */
export function carryLibraryTokens(canvasId: string, adopted: ComponentDef[], actor: Actor) {
  const missing = libraryTokensMissing(canvasId, adopted)
  if (!missing.length || !store.getCanvas(canvasId)) return []
  return createTokens(canvasId, libraryTokenInputs(missing), actor) ?? []
}

/** The library's tokens these linked components name and the canvas lacks, by name
 *  (shared/libraryCommands.ts, the rule a canvas actor's dry run carries them by). */
function libraryTokensMissing(canvasId: string, adopted: ComponentDef[]): DesignToken[] {
  return missingLibraryTokens(store.getTokens(canvasId), adopted, (sourceId) => store.tokensIfLoaded(sourceId))
}

/** A new frame has its id only after preparation has recorded its issues. */
export function assignComponentIssues(frameId: string) {
  const issues = takeComponentIssues('')
  if (issues.length) setKey(componentIssues, frameId, issues)
}
