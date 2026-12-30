import { htmlComponentRuntime } from '../../../shared/htmlComponentRuntime.ts'
import {
  USE_TAG,
  activeComponents,
  componentSignature,
  isDeleted,
  type ComponentDef,
  type LibraryComponent,
} from '../../../shared/components.ts'
import type { LibraryStatus } from '../../../shared/api/components.ts'
import * as commands from '../../../shared/componentCommands.ts'
import * as libraryCommands from '../../../shared/libraryCommands.ts'
import {
  ComponentError,
  fail,
  freeNameIn,
  type CreateFromHtml,
  type DeleteResult,
} from '../../../shared/componentCommands.ts'
import { agentDocument, describeInstances, type AgentInstance } from '../../../shared/agentFrame.ts'
import type { FrameEdit } from '../../../shared/frameCommands.ts'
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
} from './componentLibrary.ts'
import * as propagation from '../frames/propagation.ts'
import { WorkBudgetError } from '../workBudget.ts'
import { afterCommit, atomic } from '../../db/writes/journal.ts'
import { NOT_PLACED, placementOf, placementsOf } from './componentPlacements.ts'
import { usageOf } from './componentUsage.ts'
import { store } from '../store.ts'
import { readAgentFrame } from '../frames/framePatch.ts'
import { mayPublishLibrary } from '../../workspaces/workspaces.ts'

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

/** Keep leading @import rules ahead of font declarations or browsers will ignore them. */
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
export function catalogEntry(canvas: Canvas, def: ComponentDef, placement = placementOf(canvas, def.id)) {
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

/** Counting usage would require loading the source canvas's frames. */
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

export function componentDetail(canvas: Canvas, def: ComponentDef, placements?: ReturnType<typeof placementsOf>) {
  const { revision, props, slots, implementation, parts } = htmlComponentRuntime.inspect(def)
  const placement = placements ? (placements.get(def.id) ?? NOT_PLACED) : placementOf(canvas, def.id)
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

export function compactFrameHtml(frame: Frame): string {
  const read = readAgentFrame(frame)
  if (read) return read.html
  return agentDocument(frame.html, contextFor(frame.canvasId), store.getCanvas(frame.canvasId)?.components ?? [])
}

const SUPPLIED_EDIT =
  'that text is part of what Doop supplies to the frame (a component’s stylesheet or the design-token values), not of the frame itself: change the component with update_component or the token with set_tokens'

/** The current HTML is evidence for a retry. The agent still has to choose an exact, unique old_str. */
export function frameEditProblem(edit: Exclude<FrameEdit, { html: string }>, find: string, read: string): string {
  if (edit.problem === 'ambiguous')
    return `old_str occurs ${edit.count} times. Use ${read} with query to find the right occurrence and include enough surrounding HTML to match exactly once.`
  if (edit.problem === 'supplied') return `old_str: ${SUPPLIED_EDIT}.`
  const instance = /<\/?doop-use\b/i.test(find) || edit.excerpt?.includes('<doop-use ')
  const hint = instance
    ? ' Saving a <doop-use> adds an id if missing and sorts its props. Keep the id when editing the tag.'
    : ''
  const excerpt = edit.excerpt ? `\nCurrent HTML around a unique fragment of old_str\n${edit.excerpt}` : ''
  return `old_str not found in the frame HTML.${hint} Copy a unique exact substring or call ${read} with query to find a label or other literal text.${excerpt}`
}

/** Why an edit would leave `<doop-use>` or `<template>` tags unpaired: for each such tag, how
 *  the find text and the replacement open and close it (`TagCount`). */
export type Unbalanced = { tags: { tag: BalancedTag; find: TagCount; replace: TagCount }[] }

/**
 * Preserve both net nesting and the deepest unmatched close. Otherwise a replacement can consume surrounding
 * markup.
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
  InsertInput,
  InstanceChange,
  UpdateInput,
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

/** Several components from new markup, each its own unit (shared/componentCommands.ts
 *  `createComponentsIn`). */
export function createComponents(
  canvasId: string,
  entries: readonly CreateFromHtml[],
  actor: Actor,
  ids?: commands.CommandIds,
): commands.CreatedEntry[] {
  return withStore(canvasId, actor, ids, (host) => commands.createComponentsIn(host, entries))
}

/** Soft deletion keeps existing instances intact. */
export const deleteComponent = atomic(function deleteComponent(
  canvasId: string,
  ref: string,
  actor: Actor,
  ids?: commands.CommandIds,
): DeleteResult {
  requireCanvas(canvasId)
  return withStore(canvasId, actor, ids, (host) => commands.deleteComponentIn(host, ref))
})

export interface DetachQueued {
  /** false when nothing on the canvas uses the component */
  queued: boolean
  instances: number
  frames: number
  /** the frames it queued: those using the component */
  frameIds: string[]
}

/** Detachment is queued. Returning does not mean every frame has changed. */
export function detachAllInstances(canvasId: string, ref: string, actor: Actor): DetachQueued {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) fail('canvas not found')
  const def = findDeletedComponent(canvasId, ref) ?? requireComponent(canvasId, ref)
  const usage = usageOf(canvas, def.id)
  /* queued with the commit of the operation that asked */
  const frameIds = usage.frames.map((frame) => frame.id)
  if (usage.instances)
    afterCommit(() => {
      // A live stream might still add an instance before its deferred turn.
      const streams = canvas.frames.filter((frame) => actions.isFrameMidStream(frame.id)).map((frame) => frame.id)
      propagation.enqueue('detach', canvasId, [def.id], actor, { onlyFrameIds: [...frameIds, ...streams] })
    })
  return {
    queued: usage.instances > 0,
    instances: usage.instances,
    frames: usage.frames.length,
    frameIds,
  }
}

/* ------------------------------------------------------------------ */
/* Libraries: another canvas's component, pulled in on request.         */
/* ------------------------------------------------------------------ */

/**
 * Imported definitions stay linked. Pulling is explicit so a source edit cannot change an approved design
 * silently.
 */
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
  if (shared) return importLibraryComponent(target, sourceCanvasId, ref, actor)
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

/** Report committed work even when the rest of the import exceeded its budget. */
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
/* See .context/reference/component-libraries.md.                   */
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
export async function mayPublishFrom(
  canvas: Pick<Canvas, 'workspaceId'>,
  userId: string | undefined,
): Promise<boolean> {
  return !canvas.workspaceId || mayPublishLibrary(canvas.workspaceId, userId)
}

/** The one gate on who publishes and withdraws: REST, MCP and the resident
 *  agent all reach the library through the two functions that call it. */
export async function requireLibraryPublisher(canvas: Canvas, userId: string | undefined): Promise<void> {
  if (await mayPublishFrom(canvas, userId)) return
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
const importLibraryComponent = atomic(function importLibraryComponent(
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

/** Publishing makes an update available. Consumers must still pull it. */
export async function publishToLibrary(
  canvasId: string,
  refs: readonly string[] | undefined,
  actor: Actor,
  publisherId: string | undefined,
) {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) fail('canvas not found')
  requireLibraryPlan(canvas, 'Publishing a library')
  await requireLibraryPublisher(canvas, publisherId)
  return publish(canvasId, refs, actor)
}

const publish = atomic(function publish(canvasId: string, refs: readonly string[] | undefined, actor: Actor) {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) fail('canvas not found')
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
export async function unpublishFromLibrary(
  canvasId: string,
  refs: readonly string[] | undefined,
  actor: Actor,
  publisherId: string | undefined,
) {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) fail('canvas not found')
  await requireLibraryPublisher(canvas, publisherId)
  return unpublish(canvasId, refs, actor)
}

const unpublish = atomic(function unpublish(canvasId: string, refs: readonly string[] | undefined, actor: Actor) {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) fail('canvas not found')
  const ids = refs?.map(
    (ref) => publishedOn(canvasId).find((entry) => entry.id === ref || entry.name === ref)?.id ?? ref,
  )
  const gone = dropLibrary(canvas, ids)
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

/** Pull the library's publication into one loaded canvas. A refusal part of the way
 *  leaves what was already pulled in place, so both halves are returned. */
export function pullIntoConsumer(canvas: Canvas, from: Canvas, actor: Actor) {
  const pulled = libraryCommands.pullLibraryIn(waitingLibraryUpdates(canvas), from.id, (def) =>
    pullFromLibrary(canvas.id, def, actor, true),
  )
  const { updated, frames, refusal } = pulled
  if (updated.length)
    actions.logComponent(
      canvas.id,
      actor,
      `updated ${updated.map((name) => `“${name}”`).join(', ')} from the workspace library “${from.name}”, which was updated on every canvas using it`,
    )
  const approvalsWithdrawn = [...frames.values()].filter(Boolean).length
  return { updated, framesChanged: frames.size, approvalsWithdrawn, refusal }
}
