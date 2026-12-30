import { inTransaction, postCommit } from '../../db/writes/journal.ts'
import { dedupeIssues, prepareFrameDocument, type PreparedHtml } from '../components/components.ts'
import type { ComponentDef, ComponentIssue } from '../../../shared/components.ts'
import { store } from '../store.ts'
import type { PrepareOptions } from '../../../shared/framePipeline.ts'
import { withCanvasFaces } from '../frames/canvasFaces.ts'
import { frameMapOf } from '../frames/frameMaps.ts'
import { patchFrame } from '../frames/framePatch.ts'
import { warmHostedIcons } from '../../assets/iconProxy.ts'
import { libraryTokenInputs, libraryTokensMissing as missingLibraryTokens } from '../../../shared/libraryCommands.ts'
import type { DesignToken } from '../../../shared/designTokens.ts'
import type { Actor } from '../../../shared/types.ts'
import { setKey, dropKey, resolveActor } from './effects.ts'
import { logComponent, broadcastComponent } from './componentEvents.ts'
import { createTokens } from './tokens.ts'

const componentIssues = new Map<string, ComponentIssue[]>()

/** Reading consumes the pending issues. */
export function takeComponentIssues(frameId: string): ComponentIssue[] {
  const issues = componentIssues.get(frameId) ?? []
  dropKey(componentIssues, frameId)
  return issues
}

export function peekComponentIssues(frameId: string): readonly ComponentIssue[] {
  return componentIssues.get(frameId) ?? []
}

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
  /* Scan fonts after expansion because a component or token can introduce a font family. */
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

/** Adding tokens can restyle frames. During a frame write, defer that work until the write lands. */
export function announceAdopted(canvasId: string, adopted: ComponentDef[], actor: Actor, withinWrite = false) {
  if (!adopted.length) return
  for (const def of adopted) broadcastComponent(canvasId, def, actor)
  const names = adopted.map((def) => `“${def.name}”`).join(', ')
  logComponent(canvasId, actor, `added ${names} from the workspace library`)
  if (!withinWrite) return carryLibraryTokens(canvasId, adopted, actor)
  const carry = () => carryAdopted(canvasId, adopted, actor)
  if (inTransaction()) postCommit(carry)
  else queueMicrotask(carry)
}

let adoptedTokenCarrier: ((canvasId: string, componentIds: string[], actor: Actor) => void) | undefined
let carryUnwiredSaid = false

function carryAdopted(canvasId: string, adopted: ComponentDef[], actor: Actor) {
  if (adoptedTokenCarrier)
    return adoptedTokenCarrier(
      canvasId,
      adopted.map((def) => def.id),
      actor,
    )
  if (!carryUnwiredSaid && libraryTokensMissing(canvasId, adopted).length) {
    carryUnwiredSaid = true
    console.error(
      '[library] carrying adopted components’ tokens outside the canvas write entry: wireCanvasWrites() was not called',
    )
  }
  carryLibraryTokens(canvasId, adopted, actor)
}

export function carryAdoptedTokensWith(carry: (canvasId: string, componentIds: string[], actor: Actor) => void) {
  adoptedTokenCarrier = carry
}

/** A later library update can introduce new token dependencies. */
export function carryLibraryTokens(canvasId: string, adopted: ComponentDef[], actor: Actor) {
  const missing = libraryTokensMissing(canvasId, adopted)
  if (!missing.length || !store.getCanvas(canvasId)) return []
  return createTokens(canvasId, libraryTokenInputs(missing), actor) ?? []
}

function libraryTokensMissing(canvasId: string, adopted: ComponentDef[]): DesignToken[] {
  return missingLibraryTokens(store.getTokens(canvasId), adopted, (sourceId) => store.tokensIfLoaded(sourceId))
}

/** A new frame has its id only after preparation has recorded its issues. */
export function assignComponentIssues(frameId: string) {
  const issues = takeComponentIssues('')
  if (issues.length) setKey(componentIssues, frameId, issues)
}
