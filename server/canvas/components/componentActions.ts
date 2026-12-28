import { htmlComponentRuntime } from '../../../shared/htmlComponentRuntime.ts'
import { isApproved } from '../../../shared/frameStatuses.ts'
import {
  USE_TAG,
  activeComponents,
  componentSignature,
  isDeleted,
  type ComponentDef,
  type LibraryComponent,
} from '../../../shared/components.ts'
import * as commands from '../../../shared/componentCommands.ts'
import * as libraryCommands from '../../../shared/libraryCommands.ts'
import {
  ComponentError,
  fail,
  freeNameIn,
  type CreateFromElement,
  type CreateFromHtml,
  type CreateResult,
  type DeleteResult,
  type InsertInput,
  type InstanceChange,
  type RestoreResult,
  type UpdateInput,
  type UpdateResult,
} from '../../../shared/componentCommands.ts'
import { agentDocument, describeInstances, type AgentInstance } from '../../../shared/agentFrame.ts'
import { editInForms, frameForms, type FrameEdit, type FrameForms } from '../../../shared/frameCommands.ts'
import type { Actor, Canvas, Frame } from '../../../shared/types.ts'
import { decodeQuotes, familyKey, fontFaceRule, usesFamily, type CustomFont } from '../../../shared/fonts.ts'
import { fontsForCanvas } from '../../assets/fonts.ts'
import * as actions from '../actions.ts'
import { contextFor, writeStoreFor } from './components.ts'
import { componentStoreFor } from './componentCommandStore.ts'
import { withIdStream } from '../../../shared/elementId.ts'
import { tagBalance, BALANCED_TAGS, type BalancedTag, type TagCount } from './componentEngine.ts'
import {
  findInLibraries,
  libraryOrigin,
  isLibrary,
  libraryBlock,
  libraryChanges,
  librariesForCanvas,
  originOf,
  publishable,
  publishedOn,
  publishLibrary as writeLibrary,
  serves,
  snapshotClosure,
  unpublishLibrary as dropLibrary,
  workspaceCanvases,
  type LibraryChangeEntry,
} from './componentLibrary.ts'
import * as propagation from '../frames/propagation.ts'
import { WorkBudgetError } from '../workBudget.ts'
import { afterCommit, atomic } from '../../db/writes/journal.ts'
import { NOT_PLACED, placementsOf } from './componentPlacements.ts'
import { instancesOf, usageOf } from './componentUsage.ts'
import { RetryLaterError } from '../../lib/retryLater.ts'
import { store } from '../store.ts'
import { readAgentFrame } from '../frames/framePatch.ts'
import { mayPublishLibrary } from '../../workspaces/workspaces.ts'

/**
 * What a person or an agent can do with components. Each operation ends in an
 * ordinary frame write through actions.ts, so history, sign-off, the room and
 * propagation all behave as they do for any other edit. The MCP tools, the
 * resident agent and the REST routes share these, so they cannot drift apart.
 * The writes the canvas write entry runs as commands (made, changed, deleted,
 * restored; instances placed and changed) are
 * shared/componentCommands.ts, run here over the server's store
 * (server/canvas/components/componentCommandStore.ts) as a canvas actor runs them over its own.
 * Spec: .context/specs/components.md.
 */

export { ComponentError }

/** A library action on a canvas that may not have one: personal, or in a
 *  workspace whose plan lapsed. Routes turn it into the upgrade prompt. */
export class LibraryPlanError extends ComponentError {
  /** the workspace that needs a plan; undefined when the canvas is in none */
  readonly workspaceId?: string

  constructor(message: string, workspaceId?: string) {
    super(message)
    this.workspaceId = workspaceId
  }
}

/** Publishing where the workspace keeps it to its owner and admins. REST answers 403. */
export class LibraryPublisherError extends ComponentError {}

/** A component in use, by id or name. A deleted one is not found here: see findDeletedComponent. */
export function findComponent(canvasId: string, ref: string): ComponentDef | undefined {
  return commands.activeComponent(writeStoreFor(canvasId), ref)
}

/** A soft-deleted component, by id or name (a name an active component has means that one). */
export function findDeletedComponent(canvasId: string, ref: string): ComponentDef | undefined {
  return commands.deletedComponent(writeStoreFor(canvasId), ref)
}

function requireComponent(canvasId: string, ref: string): ComponentDef {
  return commands.requireComponent(writeStoreFor(canvasId), ref)
}

/** The name itself when no component here has it, else "<name> (library)",
 *  "<name> (library 2)", … so two imports of a shared name stay apart.
 *  @public */
export function freeName(canvasId: string, name: string, label = 'library'): string {
  return freeNameIn(store.getComponents(canvasId), name, label)
}

export function facesToCarry(
  origin: Pick<ComponentDef, 'template' | 'rawCss'>,
  sourceLibrary: readonly CustomFont[],
  targetLibrary: readonly CustomFont[],
): string {
  const have = new Set(targetLibrary.map((font) => familyKey(font.family)))
  const text = decodeQuotes(`${origin.template}\n${origin.rawCss}`)
  const used = new Map<string, boolean>()
  return sourceLibrary
    .filter((font) => {
      const key = familyKey(font.family)
      if (have.has(key)) return false
      if (!used.has(key)) used.set(key, usesFamily(text, font.family))
      return used.get(key)
    })
    .map(fontFaceRule)
    .join('\n')
}

export function importedCss(targetCanvasId: string, sourceCanvasId: string, origin: ComponentDef): string {
  const target = store.getCanvas(targetCanvasId)
  const source = store.getCanvas(sourceCanvasId)
  if (!target || !source) return origin.rawCss
  const faces = facesToCarry(origin, fontsForCanvas(source), fontsForCanvas(target))
  return withCarriedFaces(origin.rawCss, faces)
}

/** A stylesheet's opening statements, which must stay first for the browser to
 *  honour them: @charset, @import and @layer statement lists. */
const LEADING_STATEMENTS = /^(?:\s*(?:@charset\s[^;]*;|@import\s[^;]*;|@layer\s[^{;]*;))*\s*/

/** The carried faces placed as the source canvas has them: after the sheet's
 *  leading @import statements (which the browser ignores once any other rule
 *  precedes them), before the component's own rules, so a face the CSS
 *  declares itself still wins. */
export function withCarriedFaces(rawCss: string, faces: string): string {
  if (!faces) return rawCss
  const lead = LEADING_STATEMENTS.exec(rawCss)?.[0] ?? ''
  const rest = rawCss.slice(lead.length)
  return `${lead}${lead && !lead.endsWith('\n') ? '\n' : ''}${faces}\n${rest}`
}

export { validProps } from '../../../shared/componentCommands.ts'

/* ------------------------------------------------------------------ */
/* Reading                                                             */
/* ------------------------------------------------------------------ */

export { usageOf }

export function usageExample(def: Pick<ComponentDef, 'name' | 'props' | 'slots'>): string {
  const props = def.props
    .filter((prop) => prop.type !== 'boolean')
    .slice(0, 4)
    .map((prop) => ` ${prop.name}="${prop.options?.[0] ?? `…`}"`)
    .join('')
  const slots = def.slots.map((slot) => `<template slot="${slot.name}">…</template>`).join('')
  return `<${USE_TAG} component="${def.name}"${props}>${slots}</${USE_TAG}>`
}

/** The catalog of a canvas (or of some of its components): where all of them are used comes from
 *  one pass over the canvas's frames, not one per component (server/canvas/components/componentPlacements.ts). */
export function catalog(
  canvas: Canvas,
  defs: ComponentDef[] = activeComponents(canvas.components),
  placements = placementsOf(canvas),
) {
  return defs.map((def) => catalogEntry(canvas, def, placements.get(def.id) ?? NOT_PLACED))
}

/** Deleted components something on the canvas still shows: their instances keep their look
 *  and follow nothing, until the component is restored or they are detached. */
export function deletedComponentsInUse(canvas: Canvas, placements = placementsOf(canvas)) {
  return (canvas.components ?? []).flatMap((def) => {
    const used = isDeleted(def) ? placements.get(def.id) : undefined
    return used?.inUse
      ? [
          {
            id: def.id,
            name: def.name,
            instances: used.instances,
            ...(used.inside.length ? { inside: used.inside } : {}),
            frames: used.frames.length,
            deleted_by: def.deletedBy ?? '',
            deleted_at: new Date(def.deletedAt ?? def.updatedAt).toISOString(),
          },
        ]
      : []
  })
}

/** The frames a write of this component touched: every instance's frame and the main's, and any
 *  others the write named, so a resident run counts the work and re-checks what it had verified. */
export function touchedFrames(canvas: Canvas, def: ComponentDef, extra: readonly string[] = []): Frame[] {
  const ids = new Set([...usageOf(canvas, def.id).frames.map((frame) => frame.id), ...extra])
  if (def.mainFrameId) ids.add(def.mainFrameId)
  return canvas.frames.filter((frame) => ids.has(frame.id))
}

/** The one-line catalog entry: little to read, enough to use the component without another call. */
export function catalogEntry(
  canvas: Canvas,
  def: ComponentDef,
  placement = placementsOf(canvas).get(def.id) ?? NOT_PLACED,
) {
  return {
    id: def.id,
    name: def.name,
    signature: componentSignature(def),
    ...(def.description ? { description: def.description } : {}),
    usage: usageExample(def),
    /* placed on the canvas: the copies inside other components are those components' */
    instances: placement.instances,
    ...(placement.inside.length ? { inside: placement.inside } : {}),
    ...(def.source?.library ? libraryLink(def) : def.mainFrameId ? {} : { main_missing: true }),
    ...(def.code ? { code: def.code } : {}),
    ...updateAvailable(canvas, def),
  }
}

/** A component on another canvas, as something to import: what it is and how to
 *  use it. Not how often it is used there: counting reads that canvas's frame
 *  HTML, which is loaded per canvas and is not this caller's to load. */
export function importableEntry(def: ComponentDef) {
  return {
    id: def.id,
    name: def.name,
    signature: componentSignature(def),
    ...(def.description ? { description: def.description } : {}),
    usage: usageExample(def),
    ...(def.code ? { code: def.code } : {}),
  }
}

/** Where a linked component is changed: its library canvas, not here. */
function libraryLink(def: ComponentDef) {
  const canvasId = def.source!.canvasId
  return {
    library: {
      canvas_id: canvasId,
      name: store.getCanvas(canvasId)?.name ?? canvasId,
      /* the publication this follows; `rev` beside it counts changes on this canvas */
      rev: def.source!.rev,
    },
  }
}

function updateAvailable(canvas: Canvas, def: ComponentDef) {
  if (!def.source) return {}
  const origin = def.source.library
    ? originOf(canvas, def)
    : store.componentsIfLoaded(def.source.canvasId)?.find((candidate) => candidate.id === def.source?.componentId)
  return origin && origin.rev > def.source.rev
    ? { library_update_available: { from_rev: def.source.rev, to_rev: origin.rev, canvas_id: def.source.canvasId } }
    : {}
}

export function componentDetail(canvas: Canvas, def: ComponentDef, placements = placementsOf(canvas)) {
  const { revision, props, slots, implementation, parts } = htmlComponentRuntime.inspect(def)
  const placement = placements.get(def.id) ?? NOT_PLACED
  return {
    ...catalogEntry(canvas, def, placement),
    rev: revision,
    props,
    slots,
    /* what update_component's html and find/replace work on */
    template: implementation.template,
    css: implementation.css,
    parts,
    main_frame_id: def.mainFrameId,
    main_image_url: def.mainFrameId ? `/i/${def.mainFrameId}.png?scale=2` : null,
    usage_by_frame: placement.frames,
    versions: def.history.map((entry) => ({ rev: entry.rev, saved_at: entry.savedAt, saved_by: entry.savedBy })),
    updated_by: def.updatedBy,
    updated_at: new Date(def.updatedAt).toISOString(),
  }
}

/** A frame's HTML the way agents read it: its source, with instances in the short form.
 *  Nothing the canvas supplies is in it, the token block included (a frame stored before
 *  lean storage still carries one): agents write `var(--name)` and never the block. */
export function compactFrameHtml(frame: Frame): string {
  const read = readAgentFrame(frame)
  if (read) return read.html
  return agentDocument(frame.html, contextFor(frame.canvasId), store.getCanvas(frame.canvasId)?.components ?? [])
}

/**
 * One exact find-and-replace in a frame, tried in each form an agent may have copied the
 * text from (shared/frameCommands.ts `editInForms`): the compact form, the stored source and
 * the composed document. An edit that only changed what the canvas supplies is refused.
 */
export function editFrameHtml(frame: Frame, find: string, replace: string): FrameEdit {
  return editInForms(serverFrameForms(frame), find, replace, store.getCanvas(frame.canvasId)?.components ?? [])
}

/** A frame's HTML in every form an agent may have read it in (shared/frameCommands.ts). */
export function serverFrameForms(frame: Frame): FrameForms {
  const canvas = store.getCanvas(frame.canvasId)
  const source = {
    components: canvas?.components ?? [],
    tokens: canvas?.tokens ?? [],
    themes: canvas?.tokenThemes ?? [],
  }
  return frameForms(frame.html, source, contextFor(frame.canvasId))
}

const SUPPLIED_EDIT =
  'that text is part of what Doop supplies to the frame (a component’s stylesheet or the design-token values), not of the frame itself: change the component with update_component or the token with set_tokens'

/** What went wrong with an edit, for the agent that asked for it; `find` names its parameter. */
export function frameEditProblem(edit: Exclude<FrameEdit, { html: string }>, find: string, read: string): string {
  if (edit.problem === 'ambiguous')
    return `${find} occurs ${edit.count} times — include more surrounding context so it matches exactly once.`
  if (edit.problem === 'supplied') return `${find}: ${SUPPLIED_EDIT}.`
  return `${find} not found in the frame HTML. Call ${read} to see the current content.`
}

/** Why an edit would leave `<doop-use>` or `<template>` tags unpaired: for each such tag, how
 *  the find text and the replacement open and close it (`TagCount`). */
export type Unbalanced = { tags: { tag: BalancedTag; find: TagCount; replace: TagCount }[] }

/**
 * Whether an edit's replacement leaves `<doop-use>` and `<template>` tags paired as the find text
 * had them: it opens as many more than it closes (`net`), and at no point closes more than the find
 * text did before opening them again (`low`), so the tags around the edit pair up as they did. An
 * unclosed `<doop-use>` is read as empty and an unclosed `<template>` swallows the rest of the
 * document, so such an edit is refused whole. It reads the command alone, so every host refuses
 * the same edits.
 */
export function unbalancedEdit(find: string, replace: string): Unbalanced | undefined {
  const before = tagBalance(find)
  const after = tagBalance(replace)
  const tags = BALANCED_TAGS.filter(
    (tag) => before[tag].net !== after[tag].net || after[tag].low < before[tag].low,
  ).map((tag) => ({ tag, find: before[tag], replace: after[tag] }))
  return tags.length ? { tags } : undefined
}

/** An unbalanced edit, worded for the agent that asked for it; `find` and `replace` name its
 *  parameters. */
export function unbalancedProblem(unbalanced: Unbalanced, find: string, replace: string): string {
  const advice = `Each edit must leave <doop-use> and <template> tags balanced: include the closing tags in this edit, or replace the whole instance in one call. Nothing was written.`
  const counts = unbalanced.tags.map(({ tag, find: before, replace: after }) => {
    const extra = after.net - before.net
    if (extra === 0)
      return `closes a <${tag}> before opening one where ${find} does not, so the tags around the edit would pair up wrongly`
    const [verb, other] = extra > 0 ? ['opens', 'closes'] : ['closes', 'opens']
    return `${verb} ${Math.abs(extra)} more <${tag}> than it ${other} (${find}: ${netWords(before.net)})`
  })
  return `${replace} ${counts.join(', and ')}. ${advice}`
}

/** A net open-minus-close count in words. */
function netWords(net: number): string {
  if (net === 0) return 'balanced'
  return net > 0 ? `${net} more opened than closed` : `${-net} more closed than opened`
}

/** Every instance in a frame: what each is, its props, what it overrides. */
export function instancesIn(frame: Frame): readonly AgentInstance[] {
  const read = readAgentFrame(frame)
  return read ? read.instances : describeInstances(frame.html, contextFor(frame.canvasId))
}

/* ------------------------------------------------------------------ */
/* Writing: the commands of shared/componentCommands.ts on this server  */
/* ------------------------------------------------------------------ */

export type {
  CommandIds,
  CreateFromElement,
  CreateFromHtml,
  CreateResult,
  InsertInput,
  InstanceChange,
  RestoreResult,
  UpdateInput,
  UpdateResult,
} from '../../../shared/componentCommands.ts'

/** A command's work over the server's store, its element ids and part keys drawn from the
 *  stream its ids seed (shared/elementId.ts `withIdStream`). */
function withStore<T>(
  canvasId: string,
  actor: Actor,
  ids: commands.CommandIds | undefined,
  work: (store: commands.ComponentCommandStore) => T,
): T {
  const store = componentStoreFor(canvasId, actor, ids)
  return withIdStream(store.ids.seed, () => work(store))
}

/** The canvas is there, or the command is refused before anything is read. */
function requireCanvas(canvasId: string): Canvas {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) fail('canvas not found')
  return canvas
}

/** A component made from an element. */
export const createComponentFromElement = atomic(function createComponentFromElement(
  canvasId: string,
  input: CreateFromElement,
  actor: Actor,
  ids?: commands.CommandIds,
): CreateResult {
  return withStore(canvasId, actor, ids, (host) => commands.createFromElement(host, input))
})

/** A new design with nowhere to live yet: its main goes on the Components page, as a frame of its own. */
export const createComponentFromHtml = atomic(function createComponentFromHtml(
  canvasId: string,
  input: CreateFromHtml,
  actor: Actor,
  ids?: commands.CommandIds,
): CreateResult {
  return withStore(canvasId, actor, ids, (host) => commands.createFromHtml(host, input))
})

/** Several components from new markup, each its own unit (shared/componentCommands.ts
 *  `createComponentsIn`); `after` runs right after each is made, before the next. */
export function createComponents<T extends commands.CreatedEntry>(
  canvasId: string,
  entries: readonly CreateFromHtml[],
  actor: Actor,
  after?: (made: Extract<commands.CreatedEntry, { ok: true }>, entry: CreateFromHtml) => T,
  ids?: commands.CommandIds,
) {
  return withStore(canvasId, actor, ids, (host) => commands.createComponentsIn(host, entries, after))
}

export const updateComponent = atomic(function updateComponent(
  canvasId: string,
  ref: string,
  input: UpdateInput,
  actor: Actor,
  ids?: commands.CommandIds,
): UpdateResult {
  requireCanvas(canvasId)
  return withStore(canvasId, actor, ids, (host) => commands.updateComponentIn(host, ref, input))
})

export function restoreComponentVersion(
  canvasId: string,
  ref: string,
  rev: number,
  actor: Actor,
  ids?: commands.CommandIds,
): UpdateResult {
  return withStore(canvasId, actor, ids, (host) => commands.restoreComponentVersionIn(host, ref, rev))
}

export const insertInstance = atomic(function insertInstance(
  canvasId: string,
  input: InsertInput,
  actor: Actor,
  ids?: commands.CommandIds,
): { frame: Frame; instanceId: string } {
  return withStore(canvasId, actor, ids, (host) => commands.insertInstanceIn(host, input))
})

/** One frame write however many instances change, so the whole batch is one undo step. */
export const changeInstances = atomic(function changeInstances(
  canvasId: string,
  frameId: string,
  changes: InstanceChange[],
  actor: Actor,
  ids?: commands.CommandIds,
  detachComponents?: readonly string[],
): { frame: Frame; missing: string[]; detached?: number } {
  return withStore(canvasId, actor, ids, (host) => commands.changeInstancesIn(host, frameId, changes, detachComponents))
})

/** Delete a component, softly (shared/componentCommands.ts `deleteComponentIn`): no frame is
 *  written and its instances keep their look. restoreComponent undoes it; cutting the instances
 *  loose is its own act (detachAllInstances). */
export const deleteComponent = atomic(function deleteComponent(
  canvasId: string,
  ref: string,
  actor: Actor,
  ids?: commands.CommandIds,
): DeleteResult {
  requireCanvas(canvasId)
  return withStore(canvasId, actor, ids, (host) => commands.deleteComponentIn(host, ref))
})

/** Bring a deleted component back (shared/componentCommands.ts `restoreComponentIn`). */
export const restoreComponent = atomic(function restoreComponent(
  canvasId: string,
  ref: string,
  actor: Actor,
  ids?: commands.CommandIds,
): RestoreResult {
  requireCanvas(canvasId)
  return withStore(canvasId, actor, ids, (host) => commands.restoreComponentIn(host, ref))
})

export interface DetachQueued {
  /** false when nothing on the canvas uses the component */
  queued: boolean
  instances: number
  frames: number
  /** the frames it queued: those using the component */
  frameIds: string[]
}

/** Cut every instance of a component loose, keeping its look: plain markup, no longer linked.
 *  Runs in the background queue, a frame per tick (server/canvas/frames/propagation.ts), so it returns
 *  what it queued, not what it did. For a deleted component this is how its leftovers stop
 *  being instances; for one in use it leaves the component with none. */
export function detachAllInstances(canvasId: string, ref: string, actor: Actor): DetachQueued {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) fail('canvas not found')
  const def = findDeletedComponent(canvasId, ref) ?? requireComponent(canvasId, ref)
  const usage = usageOf(canvas, def.id)
  /* queued with the commit of the operation that asked */
  if (usage.instances) afterCommit(() => propagation.enqueue('detach', canvasId, [def.id], actor))
  return {
    queued: usage.instances > 0,
    instances: usage.instances,
    frames: usage.frames.length,
    frameIds: usage.instances ? usage.frames.map((frame) => frame.id) : [],
  }
}

type Detached = Pick<ReturnType<typeof changeInstances>, 'frame' | 'detached'>

/** One frame's turn in the detach queue: an ordinary write, so history is filed, sign-off on
 *  an approved frame goes back to review and the room sees it. `detach` cuts the instances of
 *  these components loose, on this thread when it is left out. */
export async function detachInFrame(
  canvasId: string,
  frameId: string,
  componentIds: string[],
  actor: Actor,
  turn?: propagation.FrameTurn,
  detach: (componentIds: string[]) => Detached | Promise<Detached> = (ids) =>
    changeInstances(canvasId, frameId, [], actor, undefined, ids),
): Promise<propagation.FrameOutcome> {
  turn?.signal.throwIfAborted()
  const canvas = store.getCanvas(canvasId)
  const frame = store.getFrame(frameId)
  if (!canvas || !frame || frame.canvasId !== canvasId) return {}
  /* a frame an agent is streaming into is not rewritten under it. The request is kept until
     the stream closes (actions.finishStream resumes it), not dropped and not retried meanwhile */
  if (actions.isFrameMidStream(frameId)) return { defer: true }
  const used = componentIds.filter((id) => instancesOf(canvas, frame, id))
  if (!used.length) return {}
  const approvalLost = isApproved(frame.approval)
  try {
    const { frame: updated, detached } = await detach(used)
    if (!detached) return {}
    return { count: detached, touched: { id: updated.id, name: updated.name, approvalLost } }
  } catch (error) {
    if (error instanceof RetryLaterError) return { requeue: true }
    throw error
  }
}

function detachDrained(canvasId: string, report: propagation.DrainReport, actor: Actor) {
  if (!report.count) return
  const names = report.components.flatMap((id) => {
    const def = store.getComponents(canvasId).find((candidate) => candidate.id === id)
    return def ? [`“${def.name}”`] : []
  })
  const frames = report.frames.length
  actions.logComponent(
    canvasId,
    actor,
    `detached ${report.count} instance${report.count === 1 ? '' : 's'} of ${names.join(', ')} in ${frames} frame${frames === 1 ? '' : 's'}; ${report.count === 1 ? 'it keeps its' : 'they keep their'} look as plain markup`,
  )
}

propagation.registerFrameTask('detach', { frame: detachInFrame, drained: detachDrained })

/* ------------------------------------------------------------------ */
/* Libraries: another canvas's component, pulled in on request.         */
/* ------------------------------------------------------------------ */

/** Copy a component (and what it is built from) from a canvas this person can read.
 *  It is linked to its origin: changes there show as an available update here and
 *  arrive only when someone pulls them, so a library can never silently change a
 *  canvas, or withdraw its approvals. The rules are shared/libraryCommands.ts's, which a
 *  canvas actor's dry run runs with what the server attaches (server/canvas/components/libraryAttachment.ts). */
export function importComponent(
  targetCanvasId: string,
  sourceCanvasId: string,
  ref: string,
  actor: Actor,
  ids?: commands.CommandIds,
): ComponentDef {
  const target = store.getCanvas(targetCanvasId)
  if (!target) fail('canvas not found')
  const shared = librariesForCanvas(target).find((library) => library.canvasId === sourceCanvasId)
  if (shared) return useLibraryComponent(target, sourceCanvasId, ref, actor)
  const progress = libraryCommands.newImportProgress()
  return withStore(targetCanvasId, actor, ids, (host) => {
    try {
      /* one unit: what is not sub-committed is undone when the import is refused */
      return libraryCommands.importCopy(host, copySource(targetCanvasId, sourceCanvasId), ref, progress)
    } catch (error) {
      throw afterImportRefusal(progress, error)
    }
  })
}

/** Another canvas as a copy from it reads it: every definition there, deleted ones too, each
 *  stylesheet with the source's library faces this canvas lacks carried along. */
function copySource(targetCanvasId: string, sourceCanvasId: string): libraryCommands.CopySource {
  return {
    canvasId: sourceCanvasId,
    find: (ref) => contextFor(sourceCanvasId).find(ref),
    css: (def) => importedCss(targetCanvasId, sourceCanvasId, def),
  }
}

/** An import of several components ran out of work budget. What it had sub-committed stays,
 *  and the error says so; everything after that was undone by its write boundary, so an
 *  import that only makes new components lands whole or not at all. */
function afterImportRefusal(progress: libraryCommands.ImportProgress, error: unknown): unknown {
  if (!(error instanceof WorkBudgetError) || !progress.kept.length) return error
  return error.afterPartialWork(progress.kept.join(', '))
}

/** Bring an imported component up to its library's current revision. */
export function syncComponent(
  canvasId: string,
  ref: string,
  actor: Actor,
  canRead: (canvasId: string) => boolean,
  ids?: commands.CommandIds,
) {
  const def = requireComponent(canvasId, ref)
  if (!def.source) fail(`“${def.name}” was not imported from a library`)
  if (def.source.library) {
    const { component, updated } = pullFromLibrary(canvasId, def, actor)
    return { component, updated }
  }
  const source = canRead(def.source.canvasId) ? copySource(canvasId, def.source.canvasId) : undefined
  const progress = libraryCommands.newImportProgress()
  const updated = withStore(canvasId, actor, ids, (host) => {
    try {
      return libraryCommands.syncCopy(host, def, source, progress)
    } catch (error) {
      throw afterImportRefusal(progress, error)
    }
  })
  return { component: requireComponent(canvasId, def.id), updated }
}

/* ------------------------------------------------------------------ */
/* Workspace libraries: published once, used on every canvas there.     */
/* Spec: .context/specs/workspace-component-library.md.                 */
/* ------------------------------------------------------------------ */

export function requireLibraryPlan(canvas: Canvas, doing: string) {
  const block = libraryBlock(canvas)
  if (!block) return
  if (block.reason === 'no_workspace')
    throw new LibraryPlanError(
      `${doing} needs this canvas to be in a workspace: shared component libraries are part of the Team plan. Tell the person, who can move the canvas into a workspace from Home.`,
    )
  throw new LibraryPlanError(
    `${doing} needs this canvas's workspace to be on the Team plan. Tell the person, who can upgrade it from the workspace's billing page.`,
    block.workspaceId,
  )
}

/** Whether the workspace's publish setting lets this person publish from the
 *  canvas (true where there is no workspace: the plan check speaks there). */
export function mayPublishFrom(canvas: Pick<Canvas, 'workspaceId'>, userId: string | undefined): boolean {
  return !canvas.workspaceId || mayPublishLibrary(canvas.workspaceId, userId)
}

/** The one gate on who publishes and withdraws: REST, MCP and the resident
 *  agent all reach the library through the two functions that call it. */
export function requireLibraryPublisher(canvas: Canvas, userId: string | undefined) {
  if (mayPublishFrom(canvas, userId)) return
  throw new LibraryPublisherError(
    "Publishing to this workspace's library is limited to its owner and admins. One of them can publish this, or change who may publish in the workspace's General settings.",
  )
}

/** A published component as the catalog lists it, ready to use by name. */
export function libraryEntry(snapshot: LibraryComponent) {
  return {
    id: snapshot.id,
    name: snapshot.name,
    signature: componentSignature(snapshot),
    ...(snapshot.description ? { description: snapshot.description } : {}),
    usage: usageExample(snapshot),
    /* the publication's version: what a preview of it is keyed by */
    rev: snapshot.rev,
    ...(snapshot.code ? { code: snapshot.code } : {}),
  }
}

/** What the canvas's workspace libraries publish that it does not use yet. */
export function libraryCatalog(canvas: Canvas) {
  const linked = new Set(
    (canvas.components ?? []).flatMap((def) => (def.source?.library ? [`${def.source.canvasId}:${def.id}`] : [])),
  )
  return librariesForCanvas(canvas).flatMap((library) => {
    const components = library.components.filter((entry) => !linked.has(`${entry.canvasId}:${entry.id}`))
    return components.length
      ? [{ canvas_id: library.canvasId, canvas_name: library.name, components: components.map(libraryEntry) }]
      : []
  })
}

/** The publication a canvas takes up under this name from one of its libraries, or the
 *  refusal: no plan for libraries, or that library does not publish it. */
export function librarySnapshotFor(canvas: Canvas, libraryCanvasId: string, ref: string): LibraryComponent {
  requireLibraryPlan(canvas, 'Using a library component')
  const snapshot = findInLibraries(canvas, ref).find((entry) => entry.canvasId === libraryCanvasId)
  if (snapshot) return snapshot
  const names = publishedOn(libraryCanvasId).map((entry) => entry.name)
  fail(
    `that library does not publish “${ref}”${names.length ? ` — it publishes: ${names.join(', ')}` : ''}. Its owner may need to publish it first.`,
  )
}

/** Take a published component up on this canvas (a no-op when it already is). */
const useLibraryComponent = atomic(function useLibraryComponent(
  canvas: Canvas,
  libraryCanvasId: string,
  ref: string,
  actor: Actor,
): ComponentDef {
  const snapshot = librarySnapshotFor(canvas, libraryCanvasId, ref)
  return withStore(canvas.id, actor, undefined, (host) =>
    libraryCommands.adoptIn(host, snapshotClosure(snapshot), libraryOrigin),
  )
})

/** `quiet` leaves the activity line to the caller (updateLibraryConsumers writes one per canvas).
 *  The pull itself is shared/libraryCommands.ts `pullLinked`, over the server's store. */
function pullFromLibrary(canvasId: string, def: ComponentDef, actor: Actor, quiet: boolean = false) {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) fail('canvas not found')
  const origin = originOf(canvas, def)
  return withStore(canvasId, actor, undefined, (host) =>
    libraryCommands.pullLinked(host, def, origin && snapshotClosure(origin), libraryOrigin, quiet),
  )
}

export interface LibraryStatus {
  /** whether this canvas has published anything */
  library: boolean
  changes: LibraryChangeEntry[]
  published_at?: number
  published_by?: string
}

/** A canvas as a library: what it has published and what publishing now would change. */
export function libraryStatus(canvas: Canvas): LibraryStatus {
  const snapshots = publishedOn(canvas.id)
  const latest = snapshots.reduce<LibraryComponent | undefined>(
    (newest, entry) => (!newest || entry.publishedAt > newest.publishedAt ? entry : newest),
    undefined,
  )
  return {
    library: isLibrary(canvas.id),
    changes: libraryChanges(canvas),
    ...(latest ? { published_at: latest.publishedAt, published_by: latest.publishedBy } : {}),
  }
}

/** The workspace's canvases using what this library publishes, and which of their
 *  links are behind its latest publication: where a publish still has to be pulled.
 *  Only canvases it still serves: one past the private folder it moved into is not.
 *  Every canvas of the workspace is read to ask (componentLibrary `workspaceCanvases`). */
export async function libraryConsumers(canvas: Canvas) {
  return canvas.workspaceId ? consumersAmong(canvas, await workspaceCanvases(canvas.workspaceId)) : []
}

/** `libraryConsumers` among canvases already read. */
export function consumersAmong(canvas: Canvas, others: readonly Canvas[]) {
  const snapshots = publishedOn(canvas.id)
  return others.flatMap((other) => {
    if (other.id === canvas.id || !serves(canvas, other)) return []
    /* one whose components are not in memory is left out (componentLibrary `workspaceCanvases`) */
    const linked = activeComponents(store.componentsIfLoaded(other.id) ?? []).filter(
      (def) => def.source?.library && def.source.canvasId === canvas.id,
    )
    if (!linked.length) return []
    const behind = linked.filter((def) => {
      const snapshot = snapshots.find((entry) => entry.id === def.source?.componentId)
      return !!snapshot && snapshot.rev > (def.source?.rev ?? 0)
    })
    return [
      {
        canvas_id: other.id,
        canvas_name: other.name,
        components: linked.map((def) => def.name),
        ...(behind.length ? { update_waiting: behind.map((def) => def.name) } : {}),
      },
    ]
  })
}

/** The linked components on a canvas whose library has published something newer. */
export function waitingLibraryUpdates(canvas: Canvas): ComponentDef[] {
  return libraryCommands.waitingUpdates(canvas.components ?? [], (def) => originOf(canvas, def))
}

/** Publish this canvas's components to its workspace: all of them, or the ones named
 *  (each with what it is built from). Other canvases see an update and pull it when they choose.
 *  `publisherId` is the account acting (the agent's person, for an agent), checked against the
 *  workspace's publish setting. */
export const publishToLibrary = atomic(function publishToLibrary(
  canvasId: string,
  refs: readonly string[] | undefined,
  actor: Actor,
  publisherId: string | undefined,
) {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) fail('canvas not found')
  requireLibraryPlan(canvas, 'Publishing a library')
  requireLibraryPublisher(canvas, publisherId)
  const ids = refs?.map((ref) => {
    const def = requireComponent(canvasId, ref)
    if (def.source?.library)
      fail(`“${def.name}” comes from another library and is published there, not from this canvas`)
    if (!publishable(def)) fail(`“${def.name}” has no design yet, so there is nothing to publish`)
    return def.id
  })
  if (!ids && !(canvas.components ?? []).some(publishable) && !isLibrary(canvasId))
    fail('this canvas has no components of its own to publish — make one with create_component first')
  const result = writeLibrary(canvas, ids, actor.name)
  if (result.published.length || result.removed.length) {
    const count = result.published.length
    actions.logComponent(
      canvasId,
      actor,
      count
        ? `published ${count} component${count === 1 ? '' : 's'} to the workspace library`
        : 'removed components from the workspace library',
    )
    actions.broadcastLibrary(canvas, actor)
  }
  return { ...result, library: libraryStatus(canvas) }
})

/** Stop offering this canvas's components to the workspace. Nothing changes on canvases using them. */
export const unpublishFromLibrary = atomic(function unpublishFromLibrary(
  canvasId: string,
  refs: readonly string[] | undefined,
  actor: Actor,
  publisherId: string | undefined,
) {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) fail('canvas not found')
  requireLibraryPublisher(canvas, publisherId)
  const ids = refs?.map(
    (ref) => publishedOn(canvasId).find((entry) => entry.id === ref || entry.name === ref)?.id ?? ref,
  )
  const gone = dropLibrary(canvasId, ids)
  if (gone.length) {
    actions.logComponent(
      canvasId,
      actor,
      `stopped sharing ${gone.length} component${gone.length === 1 ? '' : 's'} with the workspace`,
    )
    actions.broadcastLibrary(canvas, actor)
  }
  return { unpublished: gone.map((entry) => ({ id: entry.id, name: entry.name })), library: libraryStatus(canvas) }
})

/* ---- update everywhere: the one way a publication is pushed ---- */

export interface LibraryUpdateOptions {
  /** may the acting account change that canvas? one it may not is skipped and reported. Asked
   *  as each canvas is reached, so access lost during the walk counts */
  canEdit: (canvasId: string) => boolean | Promise<boolean>
  /** may it open that canvas? one it may not is reported without its id and name */
  canRead: (canvasId: string) => boolean | Promise<boolean>
  /** who is acting: where a workspace keeps publishing to its owner and admins,
   *  sending a library's changes to every canvas is theirs too */
  publisherId: string | undefined
}

export interface LibraryConsumerUpdate {
  canvas_id: string
  canvas_name: string
  /** the linked components brought up to the publication */
  updated: string[]
  /** frames that show the update: rendered again from their components, and written only
   *  where what they store changed too */
  frames_changed: number
  /** always 0: a frame following its components keeps its sign-off (2026-11-12). Kept so
   *  readers of the report do not break */
  approvals_withdrawn: number
}

export interface LibrarySkippedConsumer {
  /** absent for a canvas the account cannot open */
  canvas_id?: string
  canvas_name?: string
  /** `not_reached`: the update stopped at an earlier canvas, and left this one as it was */
  reason: 'no_edit_access' | 'failed' | 'not_reached'
  message: string
}

export interface LibraryUpdateReport {
  library: { canvas_id: string; canvas_name: string }
  canvases: LibraryConsumerUpdate[]
  skipped: LibrarySkippedConsumer[]
}

/** Pull the library's publication into one loaded canvas. A refusal part of the way
 *  leaves what was already pulled in place, so both halves are returned. */
export function pullIntoConsumer(canvas: Canvas, from: Canvas, actor: Actor) {
  const pulled = libraryCommands.pullLibraryIn(waitingLibraryUpdates(canvas), from.id, (def) =>
    pullFromLibrary(canvas.id, def, actor, true),
  )
  const updated = new Set(pulled.updated)
  const { frames, refusal } = pulled
  if (updated.size)
    actions.logComponent(
      canvas.id,
      actor,
      `updated ${[...updated].map((name) => `“${name}”`).join(', ')} from the workspace library “${from.name}”, which was updated on every canvas using it`,
    )
  const update: LibraryConsumerUpdate | undefined = updated.size
    ? {
        canvas_id: canvas.id,
        canvas_name: canvas.name,
        updated: [...updated],
        frames_changed: frames.size,
        approvals_withdrawn: [...frames.values()].filter(Boolean).length,
      }
    : undefined
  return { update, refusal }
}
